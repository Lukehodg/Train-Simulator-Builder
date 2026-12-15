"""Write a route file (config/routes/<id>.yaml) for every DB Fernverkehr line in Germany's open long-distance timetable.

    python scripts/db_routes.py                    # every line
    python scripts/db_routes.py --only "ICE 22" --only "EC 95"
    python scripts/db_routes.py --feed fv.zip      # a feed already downloaded
    python scripts/db_routes.py --abroad NL=nl.zip --abroad CH=ch.zip --abroad FR=fr.zip   # neighbours' feeds on disk
    python scripts/db_routes.py --no-abroad        # stop where the German feed stops

The timetable is gtfs.de's "Schienenfernverkehr Deutschland" feed (DELFI e.V.'s national timetable as GTFS, CC BY 4.0).
Each line is represented by one real weekday train: the one that calls at the most stations (the full run, end to
end), on the busiest ordinary weekday in the feed. The file carries what the build needs and the feed knows: the
stations in order with their positions (so stations abroad work too), the train's calling times, and a sample spacing
that keeps every route at about 20,000 samples or fewer. The track itself is found in OpenStreetMap at build time,
near the straight line between stations; on a long leg without a stop where the line runs far off it, the stations
other trains stop at on that leg are added as passed (stop: false) to lead the search (passing() below).

Trains that leave Germany keep their stations abroad as far as the feed has them (Basel, Strasbourg, Salzburg,
Brussels, Arnhem, ...). Coverage there is the German networks roaming on the local ones (config/countries/DE).
Border points the feed lists as timing points ("Emmerich(Gr)") are not stations and are left out. The feed stops many
of these trains at the first station abroad, so the neighbours' own open timetables carry them on to where they really
end (FOREIGN below: the Netherlands, Switzerland, France): the same train is found there by calling at the same two
stations at the same times on the same day, and its stations beyond are added. A feed that starts the train afresh at
the border (the Swiss one does at Basel, for the trains on to Italy) cannot be followed without train numbers, and
Austria, Denmark, Poland and the Czech Republic have no current open timetable of that kind, so those trains end where
the German feed ends them.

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
    n = re.sub(r"\s*\(FlixTrain\)$", "", n)                       # FlixTrain's names for the same stations
    n = re.sub(r"\s+Central Station$", " Hbf", n)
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


YAML_WORDS = {"YES", "OFF", "NUL"}        # read back as true, false and null, not as a code (Offenburg)


def codes(names: list[str]) -> list[str]:
    """Short unique labels for a route's stations: the first letters of the town, then of the next significant word."""
    out, used = [], set()
    for nm in names:
        words = [w for w in re.findall(r"[A-Za-z]+", ascii_(nm)) if w.lower() not in GENERIC] or re.findall(r"[A-Za-z]+", ascii_(nm))
        w0 = words[0].upper()
        cands = [w0[:3]] + [w0[:2] + w[0].upper() for w in words[1:]] + [w0[0] + w[:2].upper() for w in words[1:]]
        cands += [w0[:2] + c for c in w0[2:]] + [w0[:2] + str(k) for k in range(2, 10)]
        c = next(x for x in cands if len(x) == 3 and x not in used and x not in YAML_WORDS)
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


# The neighbours' open timetables (GTFS) that carry DB's trains on past the border, with what to read from each: only
# their long-distance trains. The Swiss link is for the 2027 timetable year (13 Dec 2026 - 11 Dec 2027).
FOREIGN = {
    "NL": {"url": "https://gtfs.ovapi.nl/nl/gtfs-nl.zip", "credit": "OVapi's Dutch GTFS (NDOV, CC0)", "agencies": {"NSI"}},
    "CH": {"url": "https://data.opentransportdata.swiss/dataset/timetable-2027-gtfs2020/permalink",
           "credit": "opentransportdata.swiss GTFS 2027 (Swiss open data terms)", "route_types": {"101", "102", "105"}},
    "FR": {"url": "https://eu.ftp.opendatasoft.com/sncf/plandata/Export_OpenData_SNCF_GTFS_NewTripId.zip",
           "credit": "SNCF Voyageurs' GTFS (ODbL)", "route_types": {"2"}, "stop_ids": r"^StopPoint:OCE(TGV INOUI|ICE|Lyria|OUIGO|EuroCity)-"},
}
MATCH_M = 600                # a station in another feed is the same within this distance
MATCH_MIN = 3                # and the train is the same if it calls at two of them within this many minutes
NOT_A_STATION = r"\(Gr\)|Grenze|Frontière|Grens"


def _mins(t: str) -> int:
    h, m = t.split(":")[:2]
    return (int(h) * 60 + int(m)) % 1440


def _gap(a: int, b: int) -> int:
    """b - a in minutes on the clock, in -720..719."""
    return (b - a + 720) % 1440 - 720


def foreign_feed(data: bytes, sel: dict) -> dict:
    """The long-distance trains of a neighbour's GTFS: trips with their stops in order (names and positions of the
    stations, not platforms) and the days they run."""
    with zipfile.ZipFile(io.BytesIO(data)) as z:
        read = lambda n, **kw: pd.read_csv(z.open(n), dtype=str, encoding="utf-8-sig", **kw)   # noqa: E731
        routes = read("routes.txt")
        keep = pd.Series(True, index=routes.index)
        if sel.get("agencies"):
            keep &= routes["agency_id"].isin(sel["agencies"])
        if sel.get("route_types"):
            keep &= routes["route_type"].isin(sel["route_types"])
        trips = read("trips.txt", usecols=["route_id", "service_id", "trip_id"])
        trips = trips[trips["route_id"].isin(routes.loc[keep, "route_id"])]
        ids = set(trips["trip_id"])
        cols = ["trip_id", "arrival_time", "departure_time", "stop_id", "stop_sequence"]
        st = pd.concat(ch[ch["trip_id"].isin(ids)] for ch in read("stop_times.txt", usecols=cols, chunksize=2_000_000))
        if sel.get("stop_ids"):              # a feed of every train (SNCF's): the long-distance ones by their stops' mode
            ids = set(st.loc[st["stop_id"].str.contains(sel["stop_ids"], regex=True), "trip_id"])
            st, trips = st[st["trip_id"].isin(ids)], trips[trips["trip_id"].isin(ids)]
        stops = read("stops.txt").set_index("stop_id")
        cal = read("calendar.txt") if "calendar.txt" in z.namelist() else None
        cd = read("calendar_dates.txt") if "calendar_dates.txt" in z.namelist() else None
    par = stops["parent_station"].where(stops["parent_station"].isin(stops.index)) if "parent_station" in stops else None
    at = stops.loc[par.fillna(pd.Series(stops.index, index=stops.index))] if par is not None else stops
    st = st.assign(seq=st["stop_sequence"].astype(int), name=st["stop_id"].map(stops["stop_name"]),
                   lat=st["stop_id"].map(at["stop_lat"].set_axis(stops.index)).astype(float),
                   lon=st["stop_id"].map(at["stop_lon"].set_axis(stops.index)).astype(float))
    st = st[~st["name"].str.contains(NOT_A_STATION, regex=True)].sort_values(["trip_id", "seq"])
    return {"trips": trips, "stop_times": st, "calendar": cal, "calendar_dates": cd}


def _runs_on(feed: dict, day: dt.date) -> set[str]:
    ymd, wd = day.strftime("%Y%m%d"), day.strftime("%A").lower()
    on = set()
    if feed["calendar"] is not None:
        c = feed["calendar"]
        on |= set(c.loc[(c[wd] == "1") & (c["start_date"] <= ymd) & (c["end_date"] >= ymd), "service_id"])
    if feed["calendar_dates"] is not None:
        d = feed["calendar_dates"]
        on |= set(d.loc[(d["date"] == ymd) & (d["exception_type"] == "1"), "service_id"])
        on -= set(d.loc[(d["date"] == ymd) & (d["exception_type"] == "2"), "service_id"])
    return set(feed["trips"].loc[feed["trips"]["service_id"].isin(on), "trip_id"])


def _near(st: pd.DataFrame, lat: float, lon: float) -> np.ndarray:
    dy = (st["lat"].to_numpy() - lat) * 111_195.0
    dx = (st["lon"].to_numpy() - lon) * 111_195.0 * math.cos(math.radians(lat))
    return np.hypot(dx, dy) <= MATCH_M


def continuation(r: dict, day: dt.date, feeds: dict[str, dict]) -> tuple[dict, list[str]]:
    """The train carried on from the neighbours' feeds where the German feed stops it: r with the stations it calls at
    beyond either end added, and a note per end continued. The same train is one that calls at r's last two stations
    (or first two) within MATCH_MIN minutes of r's times on the same day. A feed that starts the train afresh at the
    border (the Swiss one does at Basel) is not followed: without train numbers in the German feed, the train leaving
    Basel next cannot be told from the one this train becomes (tried: it sent the München ICE on to Amsterdam)."""
    notes = []
    for end in ("last", "first"):
        last = end == "last"
        i, j = (-1, -2) if last else (0, 1)
        t_here, t_there = _mins(r["times"][i]), _mins(r["times"][j])
        best = None                          # (stations beyond, departure from r's end station, feed)
        for cc, f in feeds.items():
            st = f["stop_times"][f["stop_times"]["trip_id"].isin(_runs_on(f, day))]
            if st.empty:
                continue
            here = pd.Series(_near(st, r["lat"][i], r["lon"][i]), index=st.index)
            there = pd.Series(_near(st, r["lat"][j], r["lon"][j]), index=st.index)
            for tid in st.loc[here, "trip_id"].unique():
                trip = st[st["trip_id"] == tid]
                k = int(np.flatnonzero(here.loc[trip.index].to_numpy())[0 if last else -1])
                beyond = trip.iloc[k + 1:] if last else trip.iloc[:k]
                if beyond.empty:
                    continue
                at = _mins(trip["arrival_time"].iloc[k] if last else trip["departure_time"].iloc[k])
                near_next = trip.iloc[:k] if last else trip.iloc[k + 1:]
                through = abs(_gap(t_here, at)) <= MATCH_MIN and any(
                    abs(_gap(t_there, _mins(x))) <= MATCH_MIN for x in near_next.loc[there.loc[near_next.index].to_numpy(), "departure_time"])
                if through and (best is None or len(beyond) > len(best[0])):
                    best = (beyond, trip["departure_time"].iloc[k], cc)
        if best is None:
            continue
        beyond, dep_here, cc = best
        names = [clean_name(n, None) for n in beyond["name"]]
        if last:
            times = list(beyond["departure_time"].iloc[:-1]) + [beyond["arrival_time"].iloc[-1]]
            r = {**r, "names": r["names"] + names, "lat": r["lat"] + list(beyond["lat"]), "lon": r["lon"] + list(beyond["lon"]),
                 "times": r["times"][:-1] + [hhmm(dep_here)] + [hhmm(x) for x in times]}
        else:
            r = {**r, "names": names + r["names"], "lat": list(beyond["lat"]) + r["lat"], "lon": list(beyond["lon"]) + r["lon"],
                 "times": [hhmm(x) for x in beyond["departure_time"]] + r["times"]}
        notes.append(f"{'on to ' + names[-1] if last else 'from ' + names[0]}: {FOREIGN[cc]['credit']}")
    return r, notes



# The track is searched for in OpenStreetMap in a band around the straight line from station to station. A line that
# swings far off it on a long leg without a stop (Kassel - Frankfurt runs by Fulda, 46 km east of that line) is not
# found there and is drawn straight. Other trains stop on such a leg: their stations, passed without stopping (stop:
# false), lead the search along the real line.
VIA_MIN_KM = 30             # legs at least this long are looked at
VIA_OFF_KM = 6              # and given passing stations when those run at least this far off the straight line
VIA_DEPTH = 3               # legs between those stations are looked at again, this deep
VIA_SLOWER = 1.3            # taken from the fastest train that stops on the leg, if at most this much slower over it
VIA_SLACK_MIN = 5           # (+ VIA_SLACK_MIN): an IC stopping everywhere on the old line beside a high-speed one is
                            # slower, and is not taken (Kassel - Frankfurt: Fulda, not Marburg and Gießen)
VIA_DETOUR = 1.6            # and no more roundabout than this


def stop_table(feed: dict[str, pd.DataFrame]) -> pd.DataFrame:
    """Every train's calls in the German feed, as foreign_feed() reads a neighbour's: in order, with the name and position
    of the station (not the platform). Trains with a replacement-bus stop and border timing points are left out."""
    stops = feed["stops"].set_index("stop_id")
    par = stops["parent_station"].where(stops["parent_station"].isin(stops.index)) if "parent_station" in stops else None
    at = stops.loc[par.fillna(pd.Series(stops.index, index=stops.index))] if par is not None else stops
    st = feed["stop_times"]
    st = st.assign(name=[clean_name(str(n), p if isinstance(p, str) else None) for n, p in
                         zip(st["stop_id"].map(stops["stop_name"]), st["stop_id"].map(at["stop_name"].set_axis(stops.index)))],
                   lat=st["stop_id"].map(at["stop_lat"].set_axis(stops.index)).astype(float),
                   lon=st["stop_id"].map(at["stop_lon"].set_axis(stops.index)).astype(float))
    st = st[~st["trip_id"].isin(st.loc[st["name"].str.contains(BUS, regex=True), "trip_id"])]
    return st[~st["name"].str.contains(NOT_A_STATION, regex=True)].sort_values(["trip_id", "seq"])


def by_trip(st: pd.DataFrame) -> pd.DataFrame:
    """A stop table indexed by train, for passing()."""
    return st[["trip_id", "seq", "name", "lat", "lon", "arrival_time", "departure_time"]].set_index("trip_id").sort_index()


def _offsets_km(la0: float, lo0: float, la1: float, lo1: float, lat: np.ndarray, lon: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
    """For points near a leg: how far along it (0 at its start, 1 at its end) and how far off it (km)."""
    k = 111.195
    c = math.cos(math.radians((la0 + la1) / 2))
    bx, by = (lo1 - lo0) * k * c, (la1 - la0) * k
    px, py = (lon - lo0) * k * c, (lat - la0) * k
    L2 = bx * bx + by * by
    return (px * bx + py * by) / L2, np.abs(px * by - py * bx) / math.sqrt(L2)


def _via(la0: float, lo0: float, t0: str, la1: float, lo1: float, t1: str, tables: list[pd.DataFrame], depth: int = 1) -> pd.DataFrame | None:
    """The stations (name, lat, lon) another train stops at on a leg from (la0, lo0), left at t0, to (la1, lo1), reached
    at t1, when the leg is long and the line runs far off the straight line: from the fastest train that stops there, at
    most VIA_SLOWER slower. The legs between its stops are looked at again in turn (with its times), VIA_DEPTH deep:
    the sprinter that stops only at Erfurt between Frankfurt and Berlin leaves Frankfurt - Erfurt to a train that stops
    at Fulda and Eisenach."""
    straight = km(np.array([lo0, lo1]), np.array([la0, la1]))
    run = _gap(_mins(t0), _mins(t1))
    if straight < VIA_MIN_KM or run <= 0:
        return None
    best, best_key = None, None
    for tab in tables:
        both = tab[_near(tab, la0, lo0)].index.intersection(tab[_near(tab, la1, lo1)].index).unique()
        for tid in both:
            trip = tab.loc[[tid]]
            sa = trip.loc[_near(trip, la0, lo0), "seq"].min()
            sb = trip.loc[_near(trip, la1, lo1), "seq"].max()
            if not sa < sb:
                continue
            dep, arr = trip.loc[trip["seq"] == sa, "departure_time"].iloc[0], trip.loc[trip["seq"] == sb, "arrival_time"].iloc[0]
            took = _gap(_mins(dep), _mins(arr))
            if not 0 < took <= run * VIA_SLOWER + VIA_SLACK_MIN:
                continue
            mid = trip[(trip["seq"] > sa) & (trip["seq"] < sb)]
            mid = mid[~_near(mid, la0, lo0) & ~_near(mid, la1, lo1) & ~mid["name"].duplicated().to_numpy()]
            if mid.empty:
                continue
            along, _ = _offsets_km(la0, lo0, la1, lo1, mid["lat"].to_numpy(), mid["lon"].to_numpy())
            path = km(np.r_[lo0, mid["lon"].to_numpy(), lo1], np.r_[la0, mid["lat"].to_numpy(), la1])
            if path > VIA_DETOUR * straight or (along < -0.05).any() or (along > 1.05).any() or (np.diff(along) < -0.05).any():
                continue
            key = (-took, len(mid))
            if best_key is None or key > best_key:
                best, best_key = (mid, dep, arr), key
    if best is None:
        return None
    mid, dep, arr = best
    lat, lon = [la0, *mid["lat"], la1], [lo0, *mid["lon"], lo1]
    leave, reach = [dep, *mid["departure_time"]], [*mid["arrival_time"], arr]
    parts = []
    for k in range(len(lat) - 1):
        if k:
            parts.append(mid.iloc[[k - 1]][["name", "lat", "lon"]])
        sub = _via(lat[k], lon[k], leave[k], lat[k + 1], lon[k + 1], reach[k], tables, depth + 1) if depth < VIA_DEPTH else None
        if sub is not None:
            parts.append(sub)
    via = pd.concat(parts, ignore_index=True)
    via = via[~via["name"].duplicated()]
    _, off = _offsets_km(la0, lo0, la1, lo1, via["lat"].to_numpy(), via["lon"].to_numpy())
    return via if off.max() >= VIA_OFF_KM else None


def passing(r: dict, tables: list[pd.DataFrame]) -> tuple[dict, int]:
    """r with the stations it passes without stopping added on its long legs (see _via), each marked stop False with no
    time; and how many legs were given some."""
    out = {"names": [], "lat": [], "lon": [], "times": [], "stop": []}
    legs = 0
    stop = r.get("stop") or [True] * len(r["names"])
    for i in range(len(r["names"])):
        for k in ("names", "lat", "lon", "times"):
            out[k].append(r[k][i])
        out["stop"].append(stop[i])
        if i == len(r["names"]) - 1 or not (stop[i] and stop[i + 1]):
            continue
        via = _via(r["lat"][i], r["lon"][i], r["times"][i], r["lat"][i + 1], r["lon"][i + 1], r["times"][i + 1], tables)
        if via is None:
            continue
        legs += 1
        out["names"] += [clean_name(n, None) for n in via["name"]]
        out["lat"] += list(via["lat"])
        out["lon"] += list(via["lon"])
        out["times"] += [None] * len(via)
        out["stop"] += [False] * len(via)
    return {**r, **out}, legs

def route_id(line: str, r: dict) -> str:
    lslug = re.sub(r"[^a-z0-9]", "", line.lower())
    lslug = f"db{lslug}" if lslug.isdigit() else lslug
    return f"{lslug}_{place(r['names'][0])}_{place(r['names'][-1])}"


def write(line: str, r: dict, abroad: list[bool], length_km: float, day: dt.date, version: str | None, notes: list[str] = ()) -> Path:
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
             *[f"# Continued {n}." for n in notes],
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
    stop = r.get("stop") or [True] * len(cs)
    lines += ["  stations:"]
    if not all(stop):
        lines.append("  # stop: false - passed, not called at: other trains' stops on a long leg, so the track search follows the real line")
    for c, nm, la, lo, st in zip(cs, r["names"], r["lat"], r["lon"], stop):
        big = bool(re.search(r"Hbf|Hauptbahnhof|Centraal|Centrale|SBB|Midi|hl\.n\.", nm))
        lines.append(f"  - {{crs: {c}, name: {q(nm)}, lat: {la:.6f}, lon: {lo:.6f}, stop: {'true' if st else 'false'}, "
                     f"trainshed: {'true' if big else 'false'}}}")
    lines += ["  timetable:",
              f"    # The calls of the train with the most stops on {day:%d %b %Y} in gtfs.de's feed. Run scripts/db_routes.py again for",
              "    # a later timetable.",
              "    source: yaml",
              f"    departure: '{r['times'][0]}'",
              "    calls:"]
    seen = set()
    for c, t, st in zip(cs, r["times"], stop):
        if st and c not in seen:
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
    ap.add_argument("--abroad", action="append", default=[], metavar="CC=ZIP",
                    help=f"a neighbour's feed already downloaded ({', '.join(FOREIGN)}); the others are fetched")
    ap.add_argument("--no-abroad", action="store_true", help="end every train where the German feed ends it")
    args = ap.parse_args()
    data = args.feed.read_bytes() if args.feed else requests.get(FEED_URL, timeout=300).content
    feed = load(data)
    feeds = {}
    if not args.no_abroad:
        given = dict(a.split("=", 1) for a in args.abroad)
        for cc, sel in FOREIGN.items():
            raw = Path(given[cc]).read_bytes() if cc in given else requests.get(sel["url"], timeout=1800).content
            feeds[cc] = foreign_feed(raw, sel)
            print(f"{cc}: {feeds[cc]['trips']['trip_id'].nunique():,} long-distance trains in {sel['credit']}")
    tables = [by_trip(stop_table(feed))] + [by_trip(f["stop_times"]) for f in feeds.values()]   # for passing stations
    version = feed.get("feed_info", pd.DataFrame()).get("feed_version", pd.Series([None])).iloc[0]
    days = service_days(feed)
    agency = feed["agency"].loc[feed["agency"]["agency_name"] == AGENCY, "agency_id"]
    db = feed["routes"][feed["routes"]["agency_id"].isin(agency)]
    print(f"{len(db['route_short_name'].unique())} {AGENCY} lines; trains of {days[0][0]:%a %d %b %Y}, or the next busiest ordinary weekday")
    written = 0
    old = {f for f in (ROOT / "config" / "routes").glob("*.yaml") if "Generated by scripts/db_routes.py" in f.read_text(encoding="utf-8")[:400]}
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
        notes = []
        if feeds:
            r, notes = continuation(r, day, feeds)
        r, legs = passing(r, tables)
        home = in_germany(np.array(r["lon"]), np.array(r["lat"]))
        length = km(np.array(r["lon"]), np.array(r["lat"])) * 1.1      # stations in a straight chain, plus the track's bends
        if not home.any():
            print(f"skip  {line}: {r['names'][0]} - {r['names'][-1]} has no station in Germany")
            continue
        if length < MIN_KM or len(r["names"]) < 3:
            print(f"skip  {line}: {r['names'][0]} - {r['names'][-1]}, {length:.0f} km, is a piece of a longer train")
            continue
        path = write(line, r, list(~home), length, day, version, notes)
        old.discard(path)
        written += 1
        out = [n for n, h in zip(r["names"], home) if not h]
        print(f"wrote {path.relative_to(ROOT)}: {len(r['names'])} stations, ~{length:,.0f} km" + (f", abroad: {', '.join(out)}" if out else "")
              + (f", {r['stop'].count(False)} passed on {legs} long leg(s)" if legs else "")
              + "".join(f"\n      continued {n}" for n in notes))
    if not args.only:                    # a line that now ends elsewhere has a new id: its old file goes
        for f in sorted(old):
            f.unlink()
            print(f"removed {f.relative_to(ROOT)}")
    print(f"{written} route files")
    return 0


if __name__ == "__main__":
    sys.exit(main())
