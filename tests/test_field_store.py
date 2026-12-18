"""The field-test store's side of the training pipeline (tcs/field_store.py): what the workflows pull from the site's
Workers KV store, which tests may train the model, and what may be said about them in a public repository."""
import json
import re
from pathlib import Path

import pytest

from tcs import field_store as fs
from tcs.config import load_settings
from tcs.sources.measurements import load_measurements

ROOT = Path(__file__).resolve().parents[1]
HEADER = ("timestamp,latitude,longitude,gps_accuracy_m,gps_age_s,speed_kmh,network,measured_with,download_mbps,latency_ms,"
          "test_bytes,test_seconds,connection_type,error,service,isp_asn,isp_name,headcode,service_id,route_id")


def _row(i, network="EE", device="handset", mbps="12.5", acc="10", age="1", conn="cellular", err="", asn="12576", lat="53.79", org="EE Limited"):
    return (f"2026-12-17T14:{i // 2:02d}:{30 * (i % 2):02d}.000Z,{lat},-1.54,{acc},{age},120,{network},{device},{mbps},40,"
            f"6000000,3,{conn},{err},,{asn},{org},1P23,gb-nr:P1:2026-12-17,tpe_man_ncl")


def test_the_isp_table_is_the_page_s():
    page = (ROOT / "web/src/field/isp.ts").read_text(encoding="utf-8")
    block = page[page.index("const BY_ASN"):page.index("}", page.index("const BY_ASN"))]
    on_page = {int(a): (c, n) for a, c, n in re.findall(r"(\d+): \['(\w\w)', '([^']+)'\]", block)}
    assert on_page == fs.ISP_NETWORK
    for asn in fs.NOT_A_NETWORK_ASN:
        assert re.search(rf"\b{asn}: '", page), asn


@pytest.mark.parametrize("change, why", [
    ({}, None),
    ({"device": "train-wifi", "network": "Train Wi-Fi"}, "train Wi-Fi (no network)"),
    ({"err": "signed out", "mbps": ""}, "no result about the link"),
    ({"lat": ""}, "no position"),
    ({"acc": "250"}, "rough position"),
    ({"acc": ""}, "rough position"),
    ({"age": "45"}, "old position"),
    ({"conn": "wifi"}, "phone on Wi-Fi"),
    ({"asn": "25135", "org": "Vodafone Limited"}, "went through another network"),
    ({"asn": "398830", "org": "Icomera US, Inc."}, "went through train Wi-Fi or satellite"),
    ({"asn": "64512", "org": "Nomad Digital Ltd"}, "went through train Wi-Fi or satellite"),
    ({"asn": "14593", "org": "SpaceX Services"}, "went through train Wi-Fi or satellite"),
    ({"asn": "", "org": ""}, None),                                  # no network check (an older page): kept
    ({"asn": "2856", "org": "British Telecommunications PLC"}, None),   # a network the table doesn't know: kept
    ({"mbps": "0", "err": "no connection"}, None),                    # an outage is a result
])
def test_which_tests_can_train_the_model(change, why):
    import csv
    import io

    kw = {"network": "EE", "device": "handset", "mbps": "12.5", "acc": "10", "age": "1", "conn": "cellular", "err": "", "asn": "12576", "lat": "53.79", "org": "EE Limited"}
    kw.update(change)
    row = next(csv.DictReader(io.StringIO(HEADER + "\n" + _row(0, **kw) + "\n")))
    assert fs.row_problem(row, "GB") == why


def _store(tmp_path):
    src = tmp_path / "pulled"
    good = [_row(i) for i in range(12)] + [_row(12, acc="300"), _row(13, conn="wifi")]
    small = [_row(i, network="O2", asn="35228", org="Telefonica UK Limited") for i in range(4)]
    wifi = [_row(i, network="Train Wi-Fi", device="train-wifi", asn="398830", org="Icomera") for i in range(20)]
    files = {
        "runs/GB/2026-12-17/aaaaaaaa-1.csv": "\n".join([HEADER, *good]) + "\n",
        "runs/GB/2026-12-17/bbbbbbbb-2.csv": "\n".join([HEADER, *small]) + "\n",
        "runs/GB/2026-12-17/cccccccc-3.csv": "\n".join([HEADER, *wifi]) + "\n",
        "files/GB/2026-12-17/log-1.csv": "time,latitude,longitude,provider,rsrp\n2026-12-17T14:00:00Z,53.79,-1.54,EE,-95\n",
        "files/GB/2026-12-18/log-2.csv": "time,latitude,longitude,provider,rsrp\n2026-12-17T14:00:00Z,53.79,-1.54,EE,-95\n",
    }
    for name, text in files.items():
        (src / name).parent.mkdir(parents=True, exist_ok=True)
        (src / name).write_text(text, encoding="utf-8")
    (src / "index.json").write_text(json.dumps({k: {"device": "handset"} for k in files}), encoding="utf-8")
    return src


def test_prepare_groups_what_can_train_and_counts_the_rest(tmp_path):
    plan = fs.prepare(_store(tmp_path), tmp_path / "train")
    assert [(g["country"], g["device"], g["runs"], g["tests"], g["logs"]) for g in plan["groups"]] == [("GB", "handset", 1, 12, 1)]
    assert plan["runs_left_out"] == 2 and plan["duplicate_logs"] == 1         # the small run and the Wi-Fi one
    assert plan["dropped"] == {"train Wi-Fi (no network)": 20, "rough position": 1, "phone on Wi-Fi": 1,
                               f"in a run with under {fs.MIN_TESTS} usable tests": 4}
    runs = Path(plan["groups"][0]["files"][0])
    m = load_measurements(runs, "generic", load_settings(offline=True).operators)
    assert len(m) == 12 and set(m["provider_id"]) == {"ee"}
    # what may be published: counts only, never a time or a position
    text = fs.summary(plan) + json.dumps(plan)
    assert not re.search(r"53\.79|2026-12-1\d|14:0\d", text)


def test_pull_keeps_the_store_s_layout(tmp_path, monkeypatch):
    values = {"runs/GB/2026-12-17/aaaaaaaa-1.csv": b"x", "files/DE/2026-12-17/0a-b.csv": b"y", "runs/../../etc.csv": b"z"}

    def fake(method, path, body=None, raw=False):
        if path.startswith("/storage/kv/namespaces?"):
            return {"result": [{"id": "0" * 32, "title": fs.NAMESPACE_TITLE}], "result_info": {"total_pages": 1}}
        if "/keys?" in path:
            prefix = re.search(r"prefix=([^&]+)", path).group(1).replace("%2F", "/")
            return {"result": [{"name": k, "metadata": {"kind": k.split("/")[0]}} for k in values if k.startswith(prefix)], "result_info": {}}
        key = path.rsplit("/values/", 1)[1].replace("%2F", "/")
        return values[key]

    monkeypatch.setattr(fs, "_cf", fake)
    assert fs.pull(tmp_path / "f") == 2                                # a key outside the layout is not written
    assert (tmp_path / "f/runs/GB/2026-12-17/aaaaaaaa-1.csv").read_bytes() == b"x"
    assert json.loads((tmp_path / "f/index.json").read_text())["files/DE/2026-12-17/0a-b.csv"] == {"kind": "files"}


def test_a_token_without_kv_rights_says_what_to_add(monkeypatch):
    monkeypatch.delenv("CLOUDFLARE_API_TOKEN", raising=False)
    with pytest.raises(fs.StoreError, match="not set"):
        fs.find_namespace()


def test_the_deploy_config_adds_the_store_and_keeps_the_rest():
    cfg = fs.deploy_config("0123456789abcdef0123456789abcdef")
    assert cfg["kv_namespaces"] == [{"binding": "FIELD", "id": "0123456789abcdef0123456789abcdef"}]
    assert cfg["main"] == "./worker/index.ts" and cfg["assets"]["run_worker_first"] == ["/api/*"] and cfg["preview_urls"] is False
    with pytest.raises(fs.StoreError):
        fs.deploy_config("not-an-id")


def test_the_report_keeps_the_tables_and_leaves_out_the_routes():
    log = "\n".join([
        "[04:41:02] tpe_man_ncl: 1,234 measurements on the route (0 signal, 1,234 throughput)        cli.py:540",
        "[04:41:02] cornish_pad_pnz: no measurements along the route",
        "        Throughput · 800 usable points to fit, 400 held out",
        "┏━━━━━━━━━┳━━━━━━━━━━━━━━━━━━━━━┓",
        "┃ network ┃ capacity now (Mbps) ┃",
        "│ EE      │ lte 60              │",
        "└─────────┴─────────────────────┘",
        "[04:41:05] adopted (throughput)                                                      cli.py:570",
        "[04:41:05] wrote config/calibration.yaml; rebuild the routes to use it: tcs run --route tpe_man_ncl",
    ])
    got = fs.report(log)
    assert "tpe_man_ncl" not in got and "cornish" not in got
    assert "│ EE      │ lte 60" in got and "adopted (throughput)" in got and "Throughput · 800" in got
