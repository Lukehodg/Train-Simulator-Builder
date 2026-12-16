"""Route bundles built outside the GB job (the US and Germany) kept between publishes, so a monthly publish rebuilds
only the routes that changed. The release is still called `us-bundles`: the US routes were the first kept there.

A US route takes no Ofcom data and its feeds (FCC coverage, USGS lidar, OSM track) change slowly, but building all of
them costs about 2,500 GitHub runner minutes, more than a private repository's monthly allowance. So each bundle built
on main is kept as an asset of the `us-bundles` release, named after the route and a fingerprint of what it was built
from (the route file, the US profile and the model settings), and a publish reuses it until that fingerprint changes or
the bundle is older than MAX_AGE_DAYS. A code change that should reach every US route is pushed through with the
workflow's `rebuild_us` input.

A bundle built on stand-in track, all or in part, is stored under a name a publish never reuses (`-standin`): it is on
the site until the next publish, which builds the route again. That is the synthetic track (every track source failed
during the build), a fallback line in place of the route's own source (the generalised NTAD line for a US route when
Overpass failed), or OSM track with legs drawn straight where no rail path was found. A publish's `rebuild` input
builds named routes again whatever is kept for them (after a fix that should reach those routes only).

    python -m tcs.bundle_store name ROUTE_ID [META_JSON]   # the asset name a build of the route is stored under
    python -m tcs.bundle_store plan IDS_JSON ASSETS_JSON [--force]
"""
from __future__ import annotations

import datetime as dt
import hashlib
import json
import sys
from pathlib import Path

from .config import CONFIG_DIR, list_routes, normalise_country

RELEASE_TAG = "us-bundles"
MAX_AGE_DAYS = 183           # FCC coverage files come out twice a year
INPUTS = ["countries/{country}", "simulation.yaml", "starlink.yaml", "report.yaml"]


def fingerprint(route_file: Path, config_dir: Path = CONFIG_DIR) -> str:
    """12 hex digits over the route file and the shared settings a build of it reads (its country's profile)."""
    import yaml

    country = normalise_country((yaml.safe_load(Path(route_file).read_text(encoding="utf-8")) or {}).get("route", {}).get("country"))
    h = hashlib.sha256()
    files = [Path(route_file)]
    for rel in (x.format(country=country) for x in INPUTS):
        p = config_dir / rel
        files += sorted(f for f in p.rglob("*") if f.is_file()) if p.is_dir() else [p] if p.exists() else []
    for f in files:
        h.update(f.name.encode() + b"\0" + f.read_bytes() + b"\0")
    return h.hexdigest()[:12]


def asset_name(route_id: str, fp: str, standin: bool = False) -> str:
    return f"{route_id}--{fp}{'-standin' if standin else ''}.tar.gz"


def built_on_standin(meta_path: Path, configured: str | None = None) -> bool:
    """The bundle's track stands in for the real line, all or in part: the synthetic track, a source other than the
    route's own (`configured`, e.g. "osm"), or legs drawn straight (see the module's docstring)."""
    try:
        meta = json.loads(Path(meta_path).read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return False
    src = meta.get("geometry_source")
    return src == "synthetic" or (configured is not None and src != configured) or bool(meta.get("geometry_straight_legs"))


def geometry_source(route_file: Path) -> str | None:
    """Where the route file says its track comes from ("osm", "file", ...)."""
    import yaml

    return ((yaml.safe_load(Path(route_file).read_text(encoding="utf-8")) or {}).get("route", {}).get("geometry") or {}).get("source")


def plan(route_ids: list[str], files: dict[str, Path], assets: list[dict], now: dt.datetime, *, force: bool = False,
         config_dir: Path = CONFIG_DIR, rebuild: frozenset[str] | set[str] = frozenset()) -> tuple[list[str], list[str]]:
    """(route ids to build, asset names to reuse). assets: the release's assets as {name, createdAt}. force: build every
    route; rebuild: build these whatever is kept for them."""
    stored = {a["name"]: dt.datetime.fromisoformat(a["createdAt"].replace("Z", "+00:00")) for a in assets}
    build, reuse = [], []
    for rid in route_ids:
        name = asset_name(rid, fingerprint(files[rid], config_dir))
        made = stored.get(name)
        if force or rid in rebuild or made is None or now - made > dt.timedelta(days=MAX_AGE_DAYS):
            build.append(rid)
        else:
            reuse.append(name)
    return build, reuse


def fallbacks(route_ids: list[str], assets: list[dict]) -> dict[str, str]:
    """route id -> its newest stored asset whatever its fingerprint or age: what a publish puts on the site when that
    route's rebuild fails, rather than dropping the route. The store keeps one asset a route (a build replaces it)."""
    newest: dict[str, tuple[str, str]] = {}
    for a in assets:
        rid = a["name"].split("--", 1)[0]
        if rid in route_ids and (rid not in newest or a["createdAt"] > newest[rid][0]):
            newest[rid] = (a["createdAt"], a["name"])
    return {rid: name for rid, (_, name) in newest.items()}


def _files() -> dict[str, Path]:
    return {r["id"]: Path(r["file"]) for r in list_routes()}


def main(argv: list[str]) -> int:
    if argv[:1] == ["name"] and len(argv) in (2, 3):
        f = _files()[argv[1]]
        print(asset_name(argv[1], fingerprint(f), standin=len(argv) == 3 and built_on_standin(Path(argv[2]), geometry_source(f))))
        return 0
    if argv[:1] == ["plan"] and len(argv) in (3, 4):
        build, reuse = plan(json.loads(argv[1]), _files(), json.loads(argv[2]), dt.datetime.now(dt.timezone.utc),
                            force="--force" in argv[3:])
        print(json.dumps({"build": build, "reuse": reuse}))
        return 0
    print(__doc__, file=sys.stderr)
    return 2


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
