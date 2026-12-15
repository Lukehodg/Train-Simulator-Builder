"""Write a route file (config/routes/<id>.yaml) for every DB Fernverkehr line in Germany's open long-distance timetable.

    python scripts/db_routes.py                    # every line
    python scripts/db_routes.py --only "ICE 22" --only "EC 95"
    python scripts/db_routes.py --feed fv.zip      # a feed already downloaded

The timetable is gtfs.de's "Schienenfernverkehr Deutschland" feed (DELFI e.V.'s national timetable as GTFS, CC BY 4.0).
Each line is represented by one real weekday train: the one that calls at the most stations (the full run, end to
end), on the busiest ordinary weekday in the feed. The file carries what the build needs and the feed knows: the
stations in order with their positions (so stations abroad work too), the train's calling times, and a sample spacing
that keeps every route at about 20,000 samples or fewer. The track itself is found in OpenStreetMap at build time.

Trains that leave Germany keep their stations abroad as far as the feed has them (Basel, Strasbourg, Salzburg,
Brussels, Arnhem, ...). Coverage there is the German networks roaming on the local ones (config/countries/DE).
Border points the feed lists as timing points ("Emmerich(Gr)") are not stations and are left out.

Station codes are short labels made from the station names for this route file only, not DB's DS100 codes.
Run it again after the timetable changes: files are rewritten in place. krm_ffh_khb (hand-written) is left alone.
"""
from __future__ import annotations

import argparse
import datetime as dt
import io
import json
import math
import re
import sys
import unicodedata
import zipfile
from pathlib import Path

import numpy as np
import pandas as pd
import requests

ROOT = Path(__file__).resolve().parents[1]
FEED_URL = "https://download.gtfs.de/germany/fv_free/latest.zip"
AGENCY = "DB Fernverkehr AG"
BOUNDARY = ROOT / "config" / "countries" / "DE" / "boundary.geojson"
SKIP = {
    "sylt": "car-carrying shuttle (Sylt Shuttle), not a passenger line",
}
MIN_KM = 20                 # shorter "lines" are pieces of longer trains (Basel Bad Bf - Basel SBB)
MAX_SAMPLES = 20_000
SPEED_KPH = {"ICE": 300, "default": 200}      # OSM maxspeed tags lower it where present; the calls set the pace
BUS = r"\bEV\b|\bZOB\b|\bBus\b|Ersatz"         # a stop of a replacement bus: not the line's own train


def ordinary(d: dt.date) -> bool:
    """Tuesday to Thursday outside the Christmas and New Year weeks."""
    return d.weekday() in (1, 2, 3) and not ((d.month == 12 and d.day >= 20) or (d.month == 1 and d.day <= 6))


GENERIC = {"hbf", "hauptbahnhof", "bahnhof", "bf", "fernbf", "centraal", "centrale", "hl", "n", "st", "sbb", "station",
           "gl", "s", "tief", "main", "m"}


def ascii_(text: str) -> str:
    t = text.replace("ä", "ae").replace("ö", "oe").replace("ü", "ue").replace("Ä", "Ae").replace("Ö", "Oe").replace("Ü", "Ue").replace("ß", "ss")
    return unicodedata.normalize("NFKD", t).encode("ascii", "ignore").decode()


def slug(text: str) -> str:
    return re.sub(r"[^a-z0-9]+", "_", ascii_(text).lower()).strip("_")


def clean_name(name: str, parent: str | None) -> str:
    """A station's name without the platform ("München Hbf Gl.27-36", "Hamburg-Altona(S)"); a bare "Hauptbahnhof" takes
    its parent station's name ("Kiel Hauptbahnhof")."""
    n = re.sub(r"\s*\(tief\)", "", name)
    n = re.sub(r"\s+Gl\.?\s*[\d/ \-]+$", "", n)
    n = re.sub(r"\s*\(S\)$", "", n)
    n = re.sub(r"\s+[A-Z]\d$", "", n).strip()
    n = re.sub(r"\s+Ringbahn Fernbahn$", "", n)
    if parent and re.fullmatch(r"(Haupt)?[Bb]ahnhof", n):
        n = parent
    if m := re.fullmatch(r"(.+?),\s*Hauptbahnhof", n):            # "Erfurt, Hauptbahnhof"
        return f"{m.group(1)} Hbf"
    if m := re.fullmatch(r"Bahnhof,\s*(.+)", n):                    # "Bahnhof, Oranienburg"
        return m.group(1)
    if m := re.fullmatch(r"(\S+)\s.*,\s*(\S[^,]*)", n):               # "Gesundbrunnen Bahnhof Badstr., Berlin"
        return f"{m.group(2)} {m.group(1)}"
    return n


def place(name: str) -> str:
    """The town in a station name, for route ids: "Frankfurt(Main)Hbf" -> frankfurt, "Hamburg-Altona" -> hamburg,
    "Ostseebad Binz" -> binz."""
    words = [w for w in re.split(r"[\s(,\-/]", name.strip()) if w]
    if len(words) > 1 and words[0].lower() in ("ostseebad", "lutherstadt", "hansestadt"):
        words = words[1:]
    return slug(words[0]) if words else slug(name)


def codes(names: list[str]) -> list[str]:
    """Short unique labels for a route's stations: the first letters of the town, then of the next significant word."""
    out, used = [], set()
    for nm in names:
        words = [w for w in re.findall(r"[A-Za-z]+", ascii_(nm)) if w.lower() not in GENERIC] or re.findall(r"[A-Za-z]+", ascii_(nm))
        w0 = words[0].upper()
        cands = [w0[:3]] + [w0[:2] + w[0].upper() for w in words[1:]] + [w0[0] + w[:2].upper() for w in words[1:]]
        cands += [w0[:2] + c for c in w0[2:]] + [w0[:2] + str(k) for k in range(2, 10)]
        c = next(x for x in cands if len(x) == 3 and x not in used)
        used.add(c)
        out.append(c)
    return out


def km(lon: np.ndarray, lat: np.ndarray) -> float:
    la, lo = np.radians(lat), np.radians(lon)
    return float((6371.0 * np.hypot(np.diff(la), np.diff(lo) * np.cos(la[1:]))).sum())


def hhmm(t: str) -> str:
    h, m = int(t.split(":")[0]), int(t.split(":")[1])
    return f"{h % 24:02d}:{m:02d}"


def direction(lon0: float, lat0: float, lon1: float, lat1: float) -> str:
    dx, dy = (lon1 - lon0) * math.cos(math.radians((lat0 + lat1) / 2)), lat1 - lat0
    return ("north" if dy > 0 else "south") + "bound" if abs(dy) >= abs(dx) else ("east" if dx > 0 else "west") + "bound"


def q(s: str) -> str:
    return json.dumps(s, ensure_ascii=False)


def in_germany(lon: np.ndarray, lat: np.ndarray) -> np.ndarray:
    import shapely
    from shapely.geometry import shape

    area = shape(json.loads(BOUNDARY.read_text(encoding="utf-8"))["features"][0]["geometry"])
    return shapely.contains_xy(area, np.asarray(lon, float), np.asarray(lat, float))


def service_days(feed: dict[str, pd.DataFrame]) -> list[tuple[dt.date, set[str]]]:
    """The ordinary weekdays (Tuesday to Thursday, not over Christmas and New Year) in the feed's first six weeks, busiest
    first, each with the services that run on it. A line takes its train from the first of them it runs on."""
    cal, cd = feed["calendar"], feed.get("calendar_dates", pd.DataFrame(columns=["service_id", "date", "exception_type"]))
    start = min(pd.to_datetime(cal["start_date"]).min(), pd.to_datetime(cd["date"]).min() if len(cd) else pd.Timestamp.max).date()
    days = []
    for k in range(42):
        d = start + dt.timedelta(days=k)
        if not ordinary(d):
            continue
        ymd, wd = d.strftime("%Y%m%d"), d.strftime("%A").lower()
        on = set(cal.loc[(cal[wd] == "1") & (cal["start_date"] <= ymd) & (cal["end_date"] >= ymd), "service_id"])
        on |= set(cd.loc[(cd["date"] == ymd) & (cd["exception_type"] == "1"), "service_id"])
        on -= set(cd.loc[(cd["date"] == ymd) & (cd["exception_type"] == "2"), "service_id"])
        days.append((d, on, int(feed["trips"]["service_id"].isin(on).sum())))
    if not days:
        raise SystemExit("the feed has no ordinary weekday in its first six weeks")
    return [(d, on) for d, on, _ in sorted(days, key=lambda x: (-x[2], x[0]))]


def representative(feed: dict[str, pd.DataFrame], route_ids: list[str], services: set[str]) -> dict | None:
    trips, st, stops = feed["trips"], feed["stop_times"], feed["stops"].set_index("stop_id")
    t = trips[trips["route_id"].isin(route_ids) & trips["service_id"].isin(services)].copy()
    if t.empty:
        return None
    s = st[st["trip_id"].isin(t["trip_id"])].sort_values(["trip_id", "seq"])
    nm = s["stop_id"].map(stops["stop_name"])
    t = t[~t["trip_id"].isin(s.loc[nm.str.contains(BUS, regex=True), "trip_id"])]      # a train replaced by buses in part
    if t.empty:
        return None
    s = s[s["trip_id"].isin(t["trip_id"]) & ~nm.str.contains(r"\(Gr\)", regex=True)]   # border timing points
    t["stops"] = t["trip_id"].map(s.groupby("trip_id").size())
    first = s.groupby("trip_id")["departure_time"].first().map(lambda x: abs(int(x.split(":")[0]) * 60 + int(x.split(":")[1]) - 540))
    t["from_nine"] = t["trip_id"].map(first)
    best = t.sort_values(["stops", "from_nine", "trip_id"], ascending=[False, True, True]).iloc[0]
    rows = s[s["trip_id"] == best["trip_id"]]
    names, lat, lon = [], [], []
    for sid in rows["stop_id"]:
        r = stops.loc[sid]
        par = r["parent_station"] if isinstance(r["parent_station"], str) and r["parent_station"] in stops.index else None
        names.append(clean_name(str(r["stop_name"]), str(stops.loc[par, "stop_name"]) if par else None))
        p = stops.loc[par] if par else r                     # the station, not one of its platforms
        lat.append(float(p["stop_lat"]))
        lon.append(float(p["stop_lon"]))
    times = list(rows["departure_time"].iloc[:-1]) + [rows["arrival_time"].iloc[-1]]
    return {"names": names, "lat": lat, "lon": lon, "times": [hhmm(x) for x in times], "trip": best["trip_id"]}


def route_id(line: str, r: dict) -> str:
    lslug = re.sub(r"[^a-z0-9]", "", line.lower())
    lslug = f"db{lslug}" if lslug.isdigit() else lslug
    return f"{lslug}_{place(r['names'][0])}_{place(r['names'][-1])}"


def write(line: str, r: dict, abroad: list[bool], length_km: float, day: dt.date, version: str | None) -> Path:
    cs = codes(r["names"])
    rid = route_id(line, r)
    kind = re.match(r"[A-Z]+", line)
    kind = kind.group(0) if kind else "DB"
    ice = kind == "ICE"
    spacing = 50 if length_km * 1000 / 50 <= MAX_SAMPLES else int(math.ceil(length_km * 1000 / MAX_SAMPLES / 25.0) * 25)
    title = line if kind != "DB" else f"DB {line}"
    countries = "Germany" + (" and abroad" if any(abroad) else "")
    lines = [f"# {title}, {r['names'][0]} -> {r['names'][-1]} ({countries}). Generated by scripts/db_routes.py from gtfs.de's",
             f"# long-distance feed (DELFI e.V., CC BY 4.0{f'; version {version}' if version else ''}), the train running on {day:%a %d %b %Y}:",
             "# edit that script, not this file, and run it again. Station codes are labels for this file, not DS100 codes.",
             "route:",
             f"  id: {rid}",
             f"  name: {q(title + ' ' + r['names'][0] + ' – ' + r['names'][-1])}",
             "  country: DE",
             "  operator: DB Fernverkehr",
             f"  direction: {direction(r['lon'][0], r['lat'][0], r['lon'][-1], r['lat'][-1])}",
             f"  origin_crs: {cs[0]}",
             f"  destination_crs: {cs[-1]}"]
    if spacing != 50:
        lines.append(f"  sample_spacing_m: {spacing}          # {length_km:,.0f} km: kept to ~{MAX_SAMPLES:,} samples")
    lines += ["  geometry:",
              "    source: osm                 # track routed through OpenStreetMap between the stations"]
    if any(abroad):
        lines.append(f"  abroad: [{', '.join(c for c, a in zip(cs, abroad) if a)}]   # stations outside Germany: German SIMs roam there")
    if ice:
        lines += ["  # Telekom: \"Auf den ICE-Strecken sind inzwischen alle Tunnel mit dem magenta Netz versorgt\" (16.05.2023); the three",
                  "  # networks share tunnel builds \"in aller Regel\". So every tunnel in Germany on an ICE line is taken to have",
                  "  # in-tunnel coverage, for all three networks (for Vodafone and O2 on the sharing, not a statement per line).",
                  "  das_tunnels: [home]"]
    lines += ["  stations:"]
    for c, nm, la, lo in zip(cs, r["names"], r["lat"], r["lon"]):
        big = bool(re.search(r"Hbf|Hauptbahnhof|Centraal|Centrale|SBB|Midi|hl\.n\.", nm))
        lines.append(f"  - {{crs: {c}, name: {q(nm)}, lat: {la:.6f}, lon: {lo:.6f}, stop: true, trainshed: {'true' if big else 'false'}}}")
    lines += ["  timetable:",
              f"    # The calls of the train with the most stops on {day:%d %b %Y} in gtfs.de's feed. Run scripts/db_routes.py again for",
              "    # a later timetable.",
              "    source: yaml",
              f"    departure: '{r['times'][0]}'",
              "    calls:"]
    seen = set()
    for c, t in zip(cs, r["times"]):
        if c not in seen:
            lines.append(f"      {c}: '{t}'")
            seen.add(c)
    speed = SPEED_KPH.get(kind, SPEED_KPH["default"])
    lines += ["    dwell_s: 90",
              "  line_speed_kph:",
              f"    default: {speed}                # the train's top speed: OSM maxspeed tags lower it where present, and the calls set the pace",
              "    restrictions: []",
              "  accel_mps2: 0.5",
              "  decel_mps2: 0.7",
              ""]
    path = ROOT / "config" / "routes" / f"{rid}.yaml"
    path.write_text("\n".join(lines), encoding="utf-8")
    return path


def load(data: bytes) -> dict[str, pd.DataFrame]:
    with zipfile.ZipFile(io.BytesIO(data)) as z:
        feed = {n[:-4]: pd.read_csv(z.open(n), dtype=str) for n in z.namelist() if n.endswith(".txt")}
    feed["stop_times"]["seq"] = feed["stop_times"]["stop_sequence"].astype(int)
    return feed


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    ap.add_argument("--only", action="append", help="line (route_short_name, e.g. \"ICE 22\") to write; repeatable; default every line")
    ap.add_argument("--feed", type=Path, help="a downloaded feed zip (default: fetch gtfs.de's)")
    args = ap.parse_args()
    data = args.feed.read_bytes() if args.feed else requests.get(FEED_URL, timeout=300).content
    feed = load(data)
    version = feed.get("feed_info", pd.DataFrame()).get("feed_version", pd.Series([None])).iloc[0]
    days = service_days(feed)
    agency = feed["agency"].loc[feed["agency"]["agency_name"] == AGENCY, "agency_id"]
    db = feed["routes"][feed["routes"]["agency_id"].isin(agency)]
    print(f"{len(db['route_short_name'].unique())} {AGENCY} lines; trains of {days[0][0]:%a %d %b %Y}, or the next busiest ordinary weekday")
    written = 0
    for line, g in sorted(db.groupby("route_short_name"), key=lambda kv: kv[0]):
        if args.only and line not in args.only:
            continue
        if line.casefold() in SKIP:
            print(f"skip  {line}: {SKIP[line.casefold()]}")
            continue
        r, day = None, None
        for day, services in days:
            if (r := representative(feed, list(g["route_id"]), services)) is not None:
                break
        if r is None:
            print(f"skip  {line}: no train on an ordinary weekday")
            continue
        home = in_germany(np.array(r["lon"]), np.array(r["lat"]))
        length = km(np.array(r["lon"]), np.array(r["lat"])) * 1.1      # stations in a straight chain, plus the track's bends
        if not home.any():
            print(f"skip  {line}: {r['names'][0]} - {r['names'][-1]} has no station in Germany")
            continue
        if length < MIN_KM or len(r["names"]) < 3:
            print(f"skip  {line}: {r['names'][0]} - {r['names'][-1]}, {length:.0f} km, is a piece of a longer train")
            continue
        path = write(line, r, list(~home), length, day, version)
        written += 1
        out = [n for n, h in zip(r["names"], home) if not h]
        print(f"wrote {path.relative_to(ROOT)}: {len(r['names'])} stations, ~{length:,.0f} km" + (f", abroad: {', '.join(out)}" if out else ""))
    print(f"{written} route files")
    return 0


if __name__ == "__main__":
    sys.exit(main())
