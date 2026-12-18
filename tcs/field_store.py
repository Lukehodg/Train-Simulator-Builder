"""Field tests sent from phones, for the workflows that keep the site's store and train the model on what is in it.

field.html sends each run (and any Android app log) to the site's Worker, which keeps it in a Workers KV namespace
(web/src/field/server.ts): runs/<CC>/<day>/<run>.csv, in the CSV `tcs train` reads, and files/<CC>/<day>/<id>.csv,
as the app wrote it. The publish workflow makes that namespace and binds it to the Worker; the weekly training
workflow (.github/workflows/train-field.yml) collects everything in it, checks it, and trains on it.

The repository is public, so what this prints, and what the training workflow's pull request says, is counts and
fitted numbers only: never a test's position or time.

    python -m tcs.field_store ensure [--create]           # the namespace's id (made with --create), else nothing
    python -m tcs.field_store deploy-config KV_ID OUT     # wrangler.jsonc plus the FIELD binding, as OUT (JSON)
    python -m tcs.field_store pull DIR                    # every run and log in the store, into DIR
    python -m tcs.field_store prepare DIR OUT             # check them and group them for tcs train: OUT/plan.json
    python -m tcs.field_store route-data COUNTRY ...      # each built route's model data, from the workflow artifacts
    python -m tcs.field_store report LOG OUT              # the training's tables for the pull request

ensure and pull need CLOUDFLARE_API_TOKEN (with Account > Workers KV Storage > Edit) and CLOUDFLARE_ACCOUNT_ID;
route-data needs GH_TOKEN and GITHUB_REPOSITORY (gh).
"""
from __future__ import annotations

import csv
import hashlib
import io
import json
import os
import re
import subprocess
import sys
import urllib.error
import urllib.parse
import urllib.request
import zipfile
from collections import Counter
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
NAMESPACE_TITLE = "train-link-simulator-field"
BINDING = "FIELD"
API = "https://api.cloudflare.com/client/v4"

# What makes a test usable for training (the page's own checks are in web/src/field/measure.ts and isp.ts)
MAX_ACCURACY_M = 100       # the position's accuracy: worse can't say which stretch of track the test was on
MAX_FIX_AGE_S = 30         # at 200 km/h a 30 s old position is 1.7 km behind
MIN_TESTS = 10             # a run with fewer usable tests is left out (a few tests say little and may be a set-up mistake)
NOT_THE_LINK = {"signed out", "test file missing", "server error"}   # failures that say nothing about the link
DEVICES = {"handset", "rooftop"}                                      # train Wi-Fi tests have no network to train

# The networks a connection's AS number belongs to: the same table as web/src/field/isp.ts (a test checks they agree)
ISP_NETWORK: dict[int, tuple[str, str]] = {
    12576: ("GB", "EE"), 25135: ("GB", "Vodafone"), 35228: ("GB", "O2"), 206067: ("GB", "Three"), 60339: ("GB", "Three"),
    20057: ("US", "AT&T"), 22394: ("US", "Verizon"), 6167: ("US", "Verizon"), 21928: ("US", "T-Mobile"),
    3320: ("DE", "Telekom"), 3209: ("DE", "Vodafone"), 6805: ("DE", "O2"),
}
NOT_A_NETWORK_ASN = {398830, 14593}                                   # Icomera (train Wi-Fi), Starlink
NOT_A_NETWORK_ORG = re.compile(r"icomera|nomad digital|\b21net\b|spacex|starlink|oneweb|viasat", re.I)


# ---------------------------------------------------------------- Cloudflare
class StoreError(RuntimeError):
    pass


def _cf(method: str, path: str, body: dict | None = None, raw: bool = False):
    token, account = os.environ.get("CLOUDFLARE_API_TOKEN"), os.environ.get("CLOUDFLARE_ACCOUNT_ID")
    if not token or not account:
        raise StoreError("CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID are not set")
    req = urllib.request.Request(f"{API}/accounts/{account}{path}", method=method,
                                 data=json.dumps(body).encode() if body is not None else None,
                                 headers={"authorization": f"Bearer {token}", "content-type": "application/json"})
    try:
        with urllib.request.urlopen(req, timeout=60) as r:
            data = r.read()
    except urllib.error.HTTPError as e:
        detail = e.read()[:400].decode("utf-8", "replace")
        if e.code in (401, 403):
            raise StoreError("the Cloudflare API token can't use Workers KV: add Account > Workers KV Storage > Edit "
                             f"to it (docs/hosting.md) [{e.code}]") from None
        raise StoreError(f"Cloudflare answered {e.code}: {detail}") from None
    return data if raw else json.loads(data)


def find_namespace(create: bool = False) -> str | None:
    page = 1
    while True:
        got = _cf("GET", f"/storage/kv/namespaces?per_page=100&page={page}")
        for ns in got.get("result") or []:
            if ns.get("title") == NAMESPACE_TITLE:
                return ns["id"]
        if page >= (got.get("result_info") or {}).get("total_pages", 1):
            break
        page += 1
    if not create:
        return None
    return _cf("POST", "/storage/kv/namespaces", {"title": NAMESPACE_TITLE})["result"]["id"]


def list_keys(ns: str, prefix: str) -> list[dict]:
    out, cursor = [], None
    while True:
        q = {"prefix": prefix, "limit": 1000, **({"cursor": cursor} if cursor else {})}
        got = _cf("GET", f"/storage/kv/namespaces/{ns}/keys?{urllib.parse.urlencode(q)}")
        out += got.get("result") or []
        cursor = (got.get("result_info") or {}).get("cursor")
        if not cursor:
            return out


def pull(dest: Path) -> int:
    """Every run and log in the store into dest (same key layout), with index.json holding each key's metadata."""
    ns = find_namespace()
    if not ns:
        raise StoreError(f"there is no {NAMESPACE_TITLE} namespace yet: the publish workflow makes it once the API token may")
    index = {}
    for prefix in ("runs/", "files/"):
        for k in list_keys(ns, prefix):
            name = k["name"]
            if not re.fullmatch(r"(runs|files)/[A-Z]{2}/\d{4}-\d{2}-\d{2}/[\w-]+\.csv", name):
                continue
            path = dest / name
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(_cf("GET", f"/storage/kv/namespaces/{ns}/values/{urllib.parse.quote(name, safe='')}", raw=True))
            index[name] = k.get("metadata") or {}
    dest.mkdir(parents=True, exist_ok=True)
    (dest / "index.json").write_text(json.dumps(index, indent=1), encoding="utf-8")
    return len(index)


def deploy_config(kv_id: str, src: Path = ROOT / "wrangler.jsonc") -> dict:
    """wrangler.jsonc with the FIELD binding added (its comments are whole lines; JSON has none)."""
    if not re.fullmatch(r"[0-9a-f]{32}", kv_id):
        raise StoreError("not a KV namespace id")
    text = "\n".join(line for line in src.read_text(encoding="utf-8").splitlines() if not line.lstrip().startswith("//"))
    cfg = json.loads(text)
    cfg["kv_namespaces"] = [b for b in cfg.get("kv_namespaces", []) if b.get("binding") != BINDING] + [{"binding": BINDING, "id": kv_id}]
    return cfg


# ---------------------------------------------------------------- checking the tests
def _num(x: str | None) -> float | None:
    try:
        v = float(x) if x not in (None, "") else None
    except ValueError:
        return None
    return v if v is not None and v == v else None


def row_problem(row: dict, country: str) -> str | None:
    """Why one field-test row can't train the model, or None."""
    if row.get("measured_with") not in DEVICES:
        return "train Wi-Fi (no network)"
    if row.get("error") in NOT_THE_LINK or _num(row.get("download_mbps")) is None:
        return "no result about the link"
    if _num(row.get("latitude")) is None or _num(row.get("longitude")) is None:
        return "no position"
    acc, age = _num(row.get("gps_accuracy_m")), _num(row.get("gps_age_s"))
    if acc is None or acc > MAX_ACCURACY_M:
        return "rough position"
    if age is not None and age > MAX_FIX_AGE_S:
        return "old position"
    if (row.get("connection_type") or "").lower() == "wifi":
        return "phone on Wi-Fi"
    asn = _num(row.get("isp_asn"))
    if (asn is not None and int(asn) in NOT_A_NETWORK_ASN) or NOT_A_NETWORK_ORG.search(row.get("isp_name") or ""):
        return "went through train Wi-Fi or satellite"
    seen = ISP_NETWORK.get(int(asn)) if asn is not None else None
    if seen and seen != (country, row.get("network")):
        return "went through another network"
    return None


def prepare(src: Path, out: Path) -> dict:
    """Check every run and log pulled into src and group what is usable for `tcs train`: one CSV of runs per country and
    device, and the logs (left as they are: tcs train keeps the readings on the track) beside them. Returns the plan,
    which is also written to out/plan.json: counts only."""
    index = json.loads((src / "index.json").read_text(encoding="utf-8")) if (src / "index.json").exists() else {}
    out.mkdir(parents=True, exist_ok=True)
    groups: dict[tuple[str, str], dict] = {}
    dropped: Counter = Counter()
    runs_left_out = 0
    header: list[str] | None = None
    rows_by: dict[tuple[str, str], list[dict]] = {}
    for path in sorted((src / "runs").glob("*/*/*.csv")) if (src / "runs").exists() else []:
        country = path.parent.parent.name
        with path.open(encoding="utf-8", newline="") as f:
            reader = csv.DictReader(f)
            header = header or list(reader.fieldnames or [])
            rows = list(reader)
        ok = []
        for r in rows:
            why = row_problem(r, country)
            if why:
                dropped[why] += 1
            else:
                ok.append(r)
        if len(ok) < MIN_TESTS:
            runs_left_out += 1
            dropped[f"in a run with under {MIN_TESTS} usable tests"] += len(ok)
            continue
        device = ok[0]["measured_with"]
        g = groups.setdefault((country, device), {"country": country, "device": device, "files": [], "runs": 0, "tests": 0, "logs": 0})
        g["runs"] += 1
        g["tests"] += len(ok)
        rows_by.setdefault((country, device), []).extend(ok)
    for (country, device), rows in rows_by.items():
        name = out / f"{country}-{device}-runs.csv"
        with name.open("w", encoding="utf-8", newline="") as f:
            w = csv.DictWriter(f, fieldnames=header or list(rows[0]), extrasaction="ignore")
            w.writeheader()
            w.writerows(rows)
        groups[(country, device)]["files"].append(str(name))
    seen_logs: set[str] = set()
    duplicate_logs = 0
    for path in sorted((src / "files").glob("*/*/*.csv")) if (src / "files").exists() else []:
        country = path.parent.parent.name
        digest = hashlib.sha256(path.read_bytes()).hexdigest()
        if digest in seen_logs:                       # the same log sent twice counts once
            duplicate_logs += 1
            continue
        seen_logs.add(digest)
        meta = index.get(path.relative_to(src).as_posix(), {})
        device = meta.get("device") if meta.get("device") in DEVICES else "handset"
        g = groups.setdefault((country, device), {"country": country, "device": device, "files": [], "runs": 0, "tests": 0, "logs": 0})
        dest = out / "logs" / country / f"{digest[:16]}.csv"
        dest.parent.mkdir(parents=True, exist_ok=True)
        dest.write_bytes(path.read_bytes())
        g["files"].append(str(dest))
        g["logs"] += 1
    plan = {
        "groups": sorted(groups.values(), key=lambda g: (g["country"], g["device"])),
        "dropped": dict(dropped.most_common()),
        "runs_left_out": runs_left_out,
        "duplicate_logs": duplicate_logs,
    }
    (out / "plan.json").write_text(json.dumps(plan, indent=1), encoding="utf-8")
    return plan


def summary(plan: dict) -> str:
    """The plan as markdown, for the run's summary and the pull request (counts only)."""
    lines = ["| country | measured with | runs | usable tests | app logs |", "|---|---|---|---|---|"]
    for g in plan["groups"]:
        lines.append(f"| {g['country']} | {g['device']} | {g['runs']} | {g['tests']:,} | {g['logs']} |")
    if not plan["groups"]:
        lines.append("| — | — | 0 | 0 | 0 |")
    if plan["dropped"]:
        lines += ["", "Tests left out: " + "; ".join(f"{why} {n:,}" for why, n in plan["dropped"].items()) + "."]
    if plan["runs_left_out"]:
        lines.append(f"{plan['runs_left_out']} run(s) had under {MIN_TESTS} usable tests and were left out.")
    if plan["duplicate_logs"]:
        lines.append(f"{plan['duplicate_logs']} app log(s) were sent more than once and counted once.")
    return "\n".join(lines) + "\n"


# ---------------------------------------------------------------- each route's model data, from the publish runs
def _gh(*args: str) -> bytes:
    return subprocess.run(["gh", *args], check=True, capture_output=True).stdout


def _latest_artifact(repo: str, name: str) -> dict | None:
    got = json.loads(_gh("api", f"repos/{repo}/actions/artifacts?name={urllib.parse.quote(name)}&per_page=20"))
    live = [a for a in got.get("artifacts") or [] if not a.get("expired")]
    return max(live, key=lambda a: a.get("created_at") or "", default=None)


def route_data(countries: list[str], repo: str, data_dir: Path = ROOT / "data") -> dict[str, int]:
    """Unpack each route's data/interim/<route> from the newest workflow artifact holding it: `route-data` (the GB
    routes, from the publish run's gb job) and `route-data-<route>` (each US or German route, from the run that built
    it). Returns how many routes each country has data for."""
    from .config import list_routes

    want = {c.upper() for c in countries}
    routes = [r for r in list_routes() if str(r.get("country", "GB")).upper() in want]
    have: Counter = Counter()

    def unpack(artifact: dict, into: Path) -> None:
        blob = _gh("api", f"repos/{repo}/actions/artifacts/{artifact['id']}/zip")
        with zipfile.ZipFile(io.BytesIO(blob)) as z:
            for m in z.infolist():
                target = (into / m.filename).resolve()
                if not target.is_relative_to(into.resolve()) or m.is_dir():
                    continue
                target.parent.mkdir(parents=True, exist_ok=True)
                target.write_bytes(z.read(m))

    if "GB" in want and (a := _latest_artifact(repo, "route-data")):
        unpack(a, data_dir)                 # holds interim/<route>/... and processed/<route>/...
    for r in routes:
        rid = r["id"]
        if not (data_dir / "interim" / rid / "coverage_prior.parquet").exists() and (a := _latest_artifact(repo, f"route-data-{rid}")):
            unpack(a, data_dir / "interim" / rid)
        if (data_dir / "interim" / rid / "coverage_prior.parquet").exists():
            have[str(r.get("country", "GB")).upper()] += 1
    return dict(have)


# ---------------------------------------------------------------- the training's tables, for the pull request
_TABLE = re.compile(r"[┃│┏┡└┗┌├━─╇╈┼]")
_ROUTE_LINE = re.compile(r"tcs run --route|^\s*\S+: (no |too few|not built)", re.I)


def report(log: str) -> str:
    """The tables and adopted / not adopted lines from `tcs train` output (no route-by-route lines)."""
    keep = []
    for line in log.splitlines():
        line = re.sub(r"\x1b\[[0-9;]*m", "", line).rstrip()
        if _ROUTE_LINE.search(line):
            continue
        if _TABLE.search(line) or re.search(r"\b(Signal \(RSRP\)|Throughput) ·|adopted|curve exponent|nothing adopted", line):
            keep.append(re.sub(r"\s{2,}\S+\.py:\d+\s*$", "", line))
    return "\n".join(keep)


def main(argv: list[str]) -> int:
    if not argv:
        print(__doc__)
        return 2
    cmd, args = argv[0], argv[1:]
    try:
        if cmd == "ensure":
            ns = find_namespace(create="--create" in args)
            print(ns or "")
        elif cmd == "deploy-config":
            Path(args[1]).write_text(json.dumps(deploy_config(args[0]), indent=2), encoding="utf-8")
        elif cmd == "pull":
            n = pull(Path(args[0]))
            print(f"{n} run(s) and log(s) in the store")
        elif cmd == "prepare":
            plan = prepare(Path(args[0]), Path(args[1]))
            print(summary(plan))
        elif cmd == "route-data":
            print(json.dumps(route_data(args, os.environ["GITHUB_REPOSITORY"])))
        elif cmd == "report":
            Path(args[1]).write_text(report(Path(args[0]).read_text(encoding="utf-8", errors="replace")), encoding="utf-8")
        else:
            print(__doc__)
            return 2
    except StoreError as e:
        print(f"::warning::{e}", file=sys.stderr)
        return 3
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
