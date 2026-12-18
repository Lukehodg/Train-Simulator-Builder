"""Railway centreline + stations from OpenStreetMap via Overpass.

Strategy: fetch the rail network inside a corridor polygon around the ordered station chain, build a graph,
and route the shortest path station-to-station. This yields a true centreline (not a straight line) and keeps
the way tags we need for the obstruction model: tunnel=yes, cutting=yes, embankment=yes, bridge=yes, maxspeed.
"""
from __future__ import annotations

import json
import math
import random
import re
import time
from dataclasses import dataclass, field
from pathlib import Path

import networkx as nx
import numpy as np
import pandas as pd
from shapely.geometry import LineString

from ..geo import Projector, local_crs
from .base import Provenance, SourceUnavailable, cache_path, console, http_get, now_iso

DEFAULT_OVERPASS = "https://overpass-api.de/api/interpreter"
WIDER_CORRIDOR = 2.5          # second try, as a multiple of the corridor, when a leg has no rail path
# That second try looks round each leg without a rail path, in an ellipse with the two stations at its ends and as wide
# each side, at its middle, as LEG_SPREAD of the leg's length (no narrower than the wider corridor, no wider than
# LEG_MAX_OFF_M): Hamburg - Neumünster runs via Elmshorn, 23 km off the 58 km straight leg, and Lorraine TGV - Paris via
# Champagne-Ardenne TGV, 31 km off. With more than LEG_RETRY_MAX stretches of such legs the whole route is asked again.
LEG_SPREAD = 0.5
LEG_MAX_OFF_M = 45_000
LEG_LOOKS = ((LEG_SPREAD, LEG_MAX_OFF_M), (0.8, 60_000))    # a leg still without a path is looked at once more, wider
LEG_RETRY_MAX = 8
END_SHARE = 0.5               # the circle round each station of a leg looked at again, as a share of the ellipse's half-width
# It takes crossovers, spurs and sidings too (not yards), at LOOSE_PENALTY: where two lines are mapped as joined only
# through a crossover at a junction station, a path through it beats a straight line.
LOOSE_SKIP = "yard"
LOOSE_PENALTY = 3.0
SNAP_M = 90.0                 # a station is joined to every track node this close (each platform's track)
# ...and, when all of those lie on a piece of track shorter than MIN_LINE_M joined to nothing else (a stub mapped apart
# from the running lines), also to the nearest node of a longer line within SNAP_FAR_M
MIN_LINE_M = 5_000.0
SNAP_FAR_M = 1_000.0
OVERPASS_ENDPOINTS = (DEFAULT_OVERPASS, "https://maps.mail.ru/osm/tools/overpass/api/interpreter",
                      "https://overpass.private.coffee/api/interpreter")   # tried in turn while busy
# pauses after a busy answer before asking again (plus up to half again at random): about 25 minutes in all, because
# on 8 Oct all three instances were overloaded for over half an hour while 20 US routes built at once
OVERPASS_WAITS_S = (20, 40, 60, 90, 120, 180, 240, 300, 300)
BUSY = re.compile(r"\b(429|500|502|503|504)\b|timed? ?out|Gateway|Connection", re.I)   # 500: a mirror out of memory under load
OVERPASS_TTL_DAYS = 45
GUIDE_CHUNK_M = 120_000       # a guide line is searched in pieces of this length (one Overpass query each; 200 km pieces
                              # through cities were slow enough to draw 504s)


@dataclass
class RouteGeometry:
    line: LineString                      # WGS84 lon/lat
    segments: pd.DataFrame                # per graph edge along the route: lon0,lat0,lon1,lat1,tags
    stations: pd.DataFrame                # crs,name,lat,lon (resolved)
    source: str
    provenance: Provenance
    warnings: list[str] = field(default_factory=list)
    straight_legs: list[str] = field(default_factory=list)   # "BWK-DUN": legs with no rail path, drawn as a straight line


def _overpass(query: str, raw_dir: Path, name: str, url: str | None, offline: bool, timeout: int, *, start: int = 0) -> dict:
    """The answer to an Overpass query, with the server that gave it under "_from" ("cache" when it was kept from before).
    start: which of OVERPASS_ENDPOINTS to ask first (a second look at a leg goes to another server than the first)."""
    # overpass-api.de hands out a few query slots per address and answers 504 when it is loaded. US routes are built
    # twenty at a time from GitHub's runners, and a long route asks a dozen queries or more, so a 429 or a 504 means
    # "busy", not "no": wait (up to ~10 minutes in all), alternating with a second public instance, rather than fall
    # back to the generalised NTAD line for 3,000 km. Half of the first all-Amtrak build did (8 Oct 2026).
    endpoints = [url] if url else list(OVERPASS_ENDPOINTS[start % len(OVERPASS_ENDPOINTS):] + OVERPASS_ENDPOINTS[:start % len(OVERPASS_ENDPOINTS)])
    kept = cache_path(raw_dir, name, f"overpass|{query}", "json")
    kept = kept.exists() and (offline or time.time() - kept.stat().st_mtime < OVERPASS_TTL_DAYS * 86400)
    for k, wait in enumerate([*OVERPASS_WAITS_S, None]):
        source = "cache" if kept else endpoints[k % len(endpoints)]
        try:
            # cached by the query, not the mirror that answered it; kept 45 days so a monthly publish reuses the last
            # one's railway (the 30-day default had always just expired), and an older copy beats none when every
            # mirror is down on the last try
            path = http_get(endpoints[k % len(endpoints)], raw_dir=raw_dir, name=name, data={"data": query}, ext="json",
                            timeout=timeout + 30, offline=offline, cache_key=f"overpass|{query}", ttl_days=OVERPASS_TTL_DAYS,
                            stale_ok=wait is None)
            doc = _answer(path, name)
            break
        except SourceUnavailable as exc:
            kept = False
            # A server that sends a broken answer is asked no differently from a busy one: the next one in turn is
            # asked after the pause. (overpass.private.coffee sent an HTML page for most second looks on 16 Dec 2026,
            # and those legs stayed straight while the other two servers had the track.)
            if wait is None or offline or not (isinstance(exc, _BadAnswer) or BUSY.search(str(exc))):
                raise
            what = "sent a broken answer" if isinstance(exc, _BadAnswer) else "is busy"
            console.log(f"[yellow]Overpass {what} ({str(exc)[:80]}); asking again in {wait:.0f} s")
            time.sleep(wait + random.uniform(0, wait / 2))
    kinds = [e.get("type") for e in doc.get("elements", []) if isinstance(e, dict)]
    host = source if source == "cache" else re.sub(r"^https?://([^/]+).*", r"\1", source)
    console.log(f"[dim]{name}[/dim]: {kinds.count('way')} ways, {kinds.count('node')} nodes from {host}")
    return {**doc, "_from": source}


class _BadAnswer(SourceUnavailable):
    """An Overpass answer that is not the railway asked for."""


def _answer(path: Path, name: str) -> dict:
    """The Overpass answer kept at path. A busy server answers 200 with an HTML error page, or with JSON whose `remark`
    says the query timed out and whose elements are cut short. Neither is the railway: it is dropped from the cache."""
    try:
        with open(path, "r", encoding="utf-8") as fh:
            doc = json.load(fh)
    except (OSError, json.JSONDecodeError, UnicodeDecodeError) as exc:
        Path(path).unlink(missing_ok=True)
        raise _BadAnswer(f"Overpass sent something other than JSON for {name} ({exc.__class__.__name__})") from exc
    remark = str(doc.get("remark", "")) if isinstance(doc, dict) else ""
    if not isinstance(doc, dict) or re.search(r"runtime error|timed out|out of memory", remark, re.I):
        Path(path).unlink(missing_ok=True)
        raise _BadAnswer(f"Overpass could not finish the {name} query: {remark[:160] or 'unexpected answer'}")
    return doc


def fetch_stations(crs_codes: list[str], country: str, raw_dir: Path, *, overpass_url: str | None, offline: bool, timeout: int) -> pd.DataFrame:
    codes = "|".join(re.escape(c) for c in crs_codes)
    iso = {"GB": "GB", "UK": "GB"}.get(country.upper(), country.upper())
    q = f"""[out:json][timeout:{timeout}];
area["ISO3166-1"="{iso}"]->.a;
(
  node(area.a)["railway"="station"]["ref:crs"~"^({codes})$"];
  way(area.a)["railway"="station"]["ref:crs"~"^({codes})$"];
);
out center tags;"""
    # A short answer is kept like any other: on 17 October 2026 Overpass answered CrossCountry's 11 stations with none
    # (they were all there on 9 October), and two publishes in a row drew the route as a curve from that cached
    # answer. So a short answer is dropped from the cache and asked once more, and never kept.
    cached = cache_path(raw_dir, "osm_stations", f"overpass|{q}", "json")
    for attempt in range(1 if offline else 2):
        doc = _overpass(q, raw_dir, "osm_stations", overpass_url, offline, timeout)
        rows = []
        for el in doc.get("elements", []):
            tags = el.get("tags", {})
            lat = el.get("lat") or el.get("center", {}).get("lat")
            lon = el.get("lon") or el.get("center", {}).get("lon")
            if lat is None:
                continue
            rows.append({"crs": tags.get("ref:crs"), "name": tags.get("name"), "lat": float(lat), "lon": float(lon)})
        df = pd.DataFrame(rows, columns=["crs", "name", "lat", "lon"]).drop_duplicates("crs")
        missing = sorted(set(crs_codes) - set(df["crs"]))
        if not missing:
            break
        if not offline:
            cached.unlink(missing_ok=True)
    if missing:
        raise SourceUnavailable(f"OSM has no station with ref:crs for: {missing}")
    return df.set_index("crs").loc[crs_codes].reset_index()


def _corridor_poly(stations: pd.DataFrame, proj: Projector, buffer_m: float) -> str:
    x, y = proj.to_xy(stations["lon"].values, stations["lat"].values)
    return _poly_string(LineString(np.column_stack([x, y])), proj, buffer_m)


def _poly_string(line_xy: LineString, proj: Projector, buffer_m: float) -> str:
    return _ring_string(line_xy.buffer(buffer_m, quad_segs=4), proj)


def _ring_string(shape, proj: Projector) -> str:
    """An Overpass poly: filter's "lat lon ..." for a shape in metric x/y (its largest part, without holes)."""
    shape = shape.simplify(500)
    ring = shape.exterior.coords if shape.geom_type == "Polygon" else max(shape.geoms, key=lambda g: g.area).exterior.coords
    lon, lat = proj.to_lonlat(np.array([c[0] for c in ring]), np.array([c[1] for c in ring]))
    return " ".join(f"{a:.5f} {b:.5f}" for a, b in zip(lat, lon))


def _leg_shape(a: tuple[float, float], b: tuple[float, float], corridor_m: float, spread: float = LEG_SPREAD,
               max_off: float = LEG_MAX_OFF_M):
    """Where the track between two stations (metric x/y) is looked for the second time: the corridor round the straight
    leg, and an ellipse with the stations at its ends (see LEG_SPREAD)."""
    from shapely import affinity
    from shapely.geometry import Point

    (ax, ay), (bx, by) = a, b
    length = float(np.hypot(bx - ax, by - ay))
    if length <= 0:
        return Point(a).buffer(corridor_m * WIDER_CORRIDOR, quad_segs=8)
    half = min(max(spread * length, corridor_m * WIDER_CORRIDOR), max_off)
    ellipse = affinity.scale(Point(0, 0).buffer(1.0, quad_segs=16), length / 2, half, origin=(0, 0))
    ellipse = affinity.rotate(ellipse, math.atan2(by - ay, bx - ax), origin=(0, 0), use_radians=True)
    ellipse = affinity.translate(ellipse, (ax + bx) / 2, (ay + by) / 2)
    # The ellipse narrows to a point at each station, but a line can leave a station well off the straight leg before
    # it turns towards the next one (Chalon-sur-Saône - Besançon TGV leaves north-west, via Rully and Chagny, 12 km off,
    # for Dijon): a circle round each end, END_SHARE of the ellipse's half-width, takes that in.
    ends = Point(a).buffer(half * END_SHARE, quad_segs=8).union(Point(b).buffer(half * END_SHARE, quad_segs=8))
    return LineString([a, b]).buffer(corridor_m, quad_segs=4).union(ellipse).union(ends)


def _guide_polys(guide: np.ndarray, proj: Projector, buffer_m: float, chunk_m: float = GUIDE_CHUNK_M) -> list[str]:
    """Corridor polygons around a guide line (lon/lat, e.g. the operator's GTFS shape), cut into overlapping pieces: one
    band over thousands of km is more than Overpass answers in one query, and a guide follows the track far more closely
    than the straight chain between stations a hundred km apart."""
    from shapely.ops import substring

    x, y = proj.to_xy(guide[:, 0], guide[:, 1])
    line = LineString(np.column_stack([x, y]))
    cuts = list(np.arange(0.0, line.length, chunk_m)[1:])
    if cuts and line.length - cuts[-1] < chunk_m * 0.2:      # a short tail joins the piece before it
        cuts.pop()
    edges = [0.0, *cuts, line.length]
    return [_poly_string(substring(line, max(0.0, a - buffer_m), min(line.length, b + buffer_m)), proj, buffer_m)
            for a, b in zip(edges[:-1], edges[1:])]


def _stitch_guide(guide: np.ndarray, stations: pd.DataFrame, proj: Projector, max_off_m: float = 15_000) -> np.ndarray:
    """The guide line made to pass through every station, in order: each leg follows the guide between the two stations'
    places on it, and is a straight station-to-station line where the guide misses a station (a shape borrowed from a
    shorter train, a stop off the generalised line) or runs backwards. A guide drawn the other way round is turned first. So the search band always holds every station,
    whatever the guide covers. Places are found in order along the guide, so a line that doubles back on itself (the
    Floridian into Tampa and out again) keeps both passes."""
    from shapely.geometry import Point
    from shapely.ops import substring

    gx, gy = proj.to_xy(guide[:, 0], guide[:, 1])
    line = LineString(np.column_stack([gx, gy]))
    sx, sy = proj.to_xy(stations["lon"].to_numpy(dtype=float), stations["lat"].to_numpy(dtype=float))
    if line.project(Point(sx[0], sy[0])) > line.project(Point(sx[-1], sy[-1])):   # a shape borrowed from the other direction
        line = LineString(line.coords[::-1])
    pos: list[float | None] = []
    at = 0.0
    for x, y in zip(sx, sy):
        rest = substring(line, at, line.length) if at < line.length else None
        p = Point(x, y)
        if rest is not None and rest.length > 0 and rest.distance(p) <= max_off_m:
            at += rest.project(p)
            pos.append(at)
        else:
            pos.append(None)
    out = [(sx[0], sy[0])]
    for i in range(len(sx) - 1):
        a, b = pos[i], pos[i + 1]
        if a is not None and b is not None and b > a:
            piece = substring(line, a, b)
            out += list(piece.coords) if piece.geom_type == "LineString" else []
        out.append((sx[i + 1], sy[i + 1]))
    xy = np.array(out, dtype=float)
    lon, lat = proj.to_lonlat(xy[:, 0], xy[:, 1])
    return np.column_stack([lon, lat])


def _parse_maxspeed(v: str | None) -> float | None:
    if not v:
        return None
    m = re.match(r"\s*([\d.]+)\s*(mph)?", v)
    if not m:
        return None
    kph = float(m.group(1)) * (1.609344 if m.group(2) else 1.0)
    return kph


def _segment(p0: tuple[float, float], p1: tuple[float, float], tags: dict, way_id) -> dict:
    """One piece of the routed line with the OSM tags the obstruction and movement models use."""
    return {
        "lon0": p0[0], "lat0": p0[1], "lon1": p1[0], "lat1": p1[1],
        "tunnel": tags.get("tunnel") in ("yes", "building_passage"),
        "tunnel_name": (tags.get("tunnel:name") or tags.get("bridge:name") or ("tunnel" if tags.get("tunnel") else None)) if tags.get("tunnel") else None,
        "cutting": tags.get("cutting") in ("yes", "both", "left", "right"),
        "embankment": tags.get("embankment") in ("yes", "both", "left", "right"),
        "bridge": tags.get("bridge") in ("yes", "viaduct"),
        "maxspeed_kph": _parse_maxspeed(tags.get("maxspeed")),
        "line_name": tags.get("name"),
        "way_id": way_id,
    }


def fetch_route(crs_codes: list[str], country: str, raw_dir: Path, *, corridor_m: float = 8000, overpass_url: str | None = None,
                offline: bool = False, timeout: int = 180, stations: pd.DataFrame | None = None, guide: np.ndarray | None = None) -> RouteGeometry:
    """stations: already resolved (crs, name, lat, lon), e.g. from NTAD for a US route; None = look them up in OSM by ref:crs.
    guide: (n, 2) lon/lat of a line near the track (an operator's GTFS shape): the rail network is searched around it, in
    pieces, instead of around the straight chain between stations."""
    if stations is None:
        stations = fetch_stations(crs_codes, country, raw_dir, overpass_url=overpass_url, offline=offline, timeout=timeout)
    stations = stations.reset_index(drop=True)
    proj = Projector(local_crs(stations["lon"].mean(), stations["lat"].mean(), country))

    def polys(buffer_m: float) -> list[str]:
        return [_corridor_poly(stations, proj, buffer_m)] if guide is None else _guide_polys(_stitch_guide(guide, stations, proj), proj, buffer_m)

    nodes, ways, source = _rail_ways(polys(corridor_m), raw_dir, overpass_url, offline, timeout)
    coords, seg_rows, straight = _route(stations, proj, nodes, ways)
    warnings: list[str] = []
    failed: list[str] = []
    if straight:
        # The corridor is a band around the straight station-to-station chain, so a line that swings far off it between
        # two stations (round a hill, an estuary) is clipped away; and an answer can come back with a line missing. Look
        # again round those legs, wider, more loosely, and asking another server first; then once more, wider still.
        first = list(straight)
        after = OVERPASS_ENDPOINTS.index(source) + 1 if source in OVERPASS_ENDPOINTS else 0
        xy = [proj.to_xy(lo, la) for lo, la in zip(stations["lon"], stations["lat"])]
        for spread, max_off in LEG_LOOKS:
            if not straight:
                break
            runs: list[list[int]] = []
            for i in straight:
                if runs and runs[-1][-1] == i - 1:
                    runs[-1].append(i)
                else:
                    runs.append([i])
            if len(runs) > LEG_RETRY_MAX:
                asks = [(polys(corridor_m * WIDER_CORRIDOR), False)]
            else:
                asks = []
                for run in runs:
                    shape = _leg_shape(xy[run[0]], xy[run[0] + 1], corridor_m, spread, max_off)
                    for i in run[1:]:
                        shape = shape.union(_leg_shape(xy[i], xy[i + 1], corridor_m, spread, max_off))
                    asks.append(([_ring_string(shape, proj)], True))
            answered = 0
            for where, loose in asks:
                try:
                    more_nodes, more_ways, _ = _rail_ways(where, raw_dir, overpass_url, offline, timeout, loose=loose, start=after)
                except SourceUnavailable as exc:
                    failed.append(str(exc))
                    continue
                finally:
                    after += 1                           # each look starts at the next server, spreading the load
                answered += 1
                nodes.update(more_nodes)
                ways.update(more_ways)
            if answered:
                retry = _route(stations, proj, nodes, ways)
                if len(retry[2]) < len(straight):
                    coords, seg_rows, straight = retry
            if len(asks) == 1 and not asks[0][1]:
                break                                    # the whole route was asked again: no closer look after that
        found = [i for i in first if i not in straight]
        if found:
            console.log(f"a second look found the track for {', '.join(_leg_names(stations, found))}")
    names = _leg_names(stations, straight)
    if straight and failed:
        warnings.append(f"no rail path for {', '.join(names)} within {corridor_m / 1000:g} km, and the wider search failed ({failed[0]})")
    if straight:
        warnings.append(f"no rail path found for {', '.join(names)}; drawn as a straight line between the stations, so tunnels, "
                        "cuttings and line speeds are missing there")
    line = LineString(coords)
    prov = Provenance(source="openstreetmap", url=overpass_url or DEFAULT_OVERPASS, fetched_at=now_iso(),
                      notes="ODbL. Rail network routed station-to-station; tags carried per edge.")
    return RouteGeometry(line=line, segments=pd.DataFrame(seg_rows), stations=stations, source="osm", provenance=prov, warnings=warnings,
                         straight_legs=names)


def _leg_names(stations: pd.DataFrame, legs: list[int]) -> list[str]:
    return [f"{stations.crs[i]}-{stations.crs[i + 1]}" for i in legs]


def _rail_ways(polys: list[str], raw_dir: Path, overpass_url: str | None, offline: bool, timeout: int, *, loose: bool = False,
               start: int = 0) -> tuple[dict[int, tuple[float, float]], dict[int, dict], str | None]:
    """The railway inside each polygon: node positions (lon, lat), ways by id, and the server that gave the last answer.
    loose: crossovers, spurs and sidings too."""
    skip = LOOSE_SKIP if loose else "yard|siding|spur|crossover"
    nodes: dict[int, tuple[float, float]] = {}
    found: dict[int, dict] = {}
    source = None
    for poly in polys:
        q = f"""[out:json][timeout:{timeout}];
way["railway"="rail"]["service"!~"{skip}"](poly:"{poly}");
out body;
>;
out skel qt;"""
        doc = _overpass(q, raw_dir, "osm_rail", overpass_url, offline, timeout, start=start)
        source = doc.get("_from")
        for el in doc.get("elements", []):
            if el["type"] == "node":
                nodes[el["id"]] = (el["lon"], el["lat"])
            elif el["type"] == "way":
                found[el["id"]] = el                     # pieces overlap: a way in two of them is one way
    if not found:
        raise SourceUnavailable("Overpass returned no railway ways for the corridor")
    dangling = sum(n not in nodes for w in found.values() for n in w["nodes"])
    if dangling:
        console.log(f"[yellow]osm_rail: the answer leaves out {dangling} of its ways' nodes")
    return nodes, found, source


def _route(stations: pd.DataFrame, proj: Projector, nodes: dict[int, tuple[float, float]], ways: dict[int, dict]
           ) -> tuple[list[tuple[float, float]], list[dict], list[int]]:
    """Route station to station through the rail network. Returns the line's coordinates, one segment row per piece of
    it, and the legs (by the index of their first station) that had to be drawn straight."""
    # Graph in metric space
    G = nx.Graph()
    node_xy: dict[int, tuple[float, float]] = {}
    for w in ways.values():
        tags = w.get("tags", {})
        nds = [n for n in w["nodes"] if n in nodes]
        for a, b in zip(nds[:-1], nds[1:]):
            for n in (a, b):
                if n not in node_xy:
                    node_xy[n] = proj.to_xy(*nodes[n])
            (xa, ya), (xb, yb) = node_xy[a], node_xy[b]
            L = float(np.hypot(xb - xa, yb - ya))
            if L <= 0:
                continue
            # Prefer main running lines when several parallel tracks exist.
            penalty = 1.0
            if tags.get("usage") not in (None, "main", "branch"):
                penalty = 1.3
            if tags.get("service") in ("crossover", "spur", "siding"):
                penalty = LOOSE_PENALTY
            elif tags.get("service"):
                penalty = 1.5
            G.add_edge(a, b, length=L, weight=L * penalty, way=w["id"], tags=tags)
    if not node_xy:
        raise SourceUnavailable("Overpass returned no railway ways for the corridor")

    # How much track each node is joined to, before the stations join pieces together.
    piece: dict[int, int] = {}
    for k, comp in enumerate(nx.connected_components(G)):
        piece.update(dict.fromkeys(comp, k))
    piece_m = np.zeros(max(piece.values()) + 1)
    for a, b, L in G.edges(data="length"):
        piece_m[piece[a]] += L
    ids = np.array(list(node_xy.keys()))
    xy = np.array(list(node_xy.values()))
    on_line = piece_m[[piece[int(n)] for n in ids]] >= MIN_LINE_M

    # Stations as virtual nodes joined to every track node within SNAP_M: on double/quad track the platforms sit on
    # separate parallel ways, and snapping to a single node can force a detour to the next crossover.
    virtual, nearest = [], []
    for _, s in stations.iterrows():
        sx, sy = proj.to_xy(s["lon"], s["lat"])
        d = np.hypot(xy[:, 0] - sx, xy[:, 1] - sy)
        near = list(np.where(d <= SNAP_M)[0])
        if not on_line[near].any():
            far = np.where(on_line & (d <= SNAP_FAR_M))[0]
            if len(far):
                near.append(int(far[np.argmin(d[far])]))
            elif not near:
                near = [int(np.argmin(d))]
        vid = f"station:{s['crs']}"
        for j in near:
            G.add_edge(vid, int(ids[j]), length=0.0, weight=float(d[j]) * 0.01, way=None, tags={})
        virtual.append(vid)
        nearest.append((int(np.argmin(d)), float(d.min())))

    coords: list[tuple[float, float]] = []
    seg_rows: list[dict] = []
    straight: list[int] = []
    for i in range(len(virtual) - 1):
        try:
            path = [n for n in nx.shortest_path(G, virtual[i], virtual[i + 1], weight="weight") if not isinstance(n, str)]
        except nx.NetworkXNoPath:
            straight.append(i)
            # what each end is joined to, for whoever reads the build log
            console.log(f"[yellow]no rail path {stations.crs[i]}-{stations.crs[i + 1]}[/yellow]: " + "; ".join(
                f"{stations.crs[k]} has track {nearest[k][1]:.0f} m away, on {piece_m[piece[int(ids[nearest[k][0]])]] / 1000:.1f} km "
                "of joined track" for k in (i, i + 1)))
            path = [int(ids[nearest[i][0]]), int(ids[nearest[i + 1][0]])]
        for a, b in zip(path[:-1], path[1:]):
            tags = G.edges[a, b]["tags"] if G.has_edge(a, b) else {}
            (lon0, lat0), (lon1, lat1) = nodes[a], nodes[b]
            if not coords:
                coords.append((lon0, lat0))
            elif coords[-1] != (lon0, lat0):
                # Platform hop between parallel tracks: a short lateral jump. It is part of the line, so it gets an
                # (untagged) segment too; otherwise every flag after it is looked up at the wrong distance.
                seg_rows.append(_segment(coords[-1], (lon0, lat0), {}, None))
                coords.append((lon0, lat0))
            coords.append((lon1, lat1))
            seg_rows.append(_segment((lon0, lat0), (lon1, lat1), tags, G.edges[a, b]["way"] if G.has_edge(a, b) else None))
    return coords, seg_rows, straight


def load_route_file(path: Path, crs_codes: list[str], stations: pd.DataFrame) -> RouteGeometry:
    """GPX / GeoJSON / KML / Shapefile / GeoPackage / GeoParquet supplied by an infrastructure manager or curated."""
    import geopandas as gpd

    if path.suffix.lower() in {".parquet", ".geoparquet"}:
        gdf = gpd.read_parquet(path)
    else:
        gdf = gpd.read_file(path)
    gdf = gdf.to_crs(4326)
    geom = gdf.geometry.union_all() if hasattr(gdf.geometry, "union_all") else gdf.geometry.unary_union
    from shapely.ops import linemerge

    merged = linemerge(geom) if geom.geom_type == "MultiLineString" else geom
    if merged.geom_type == "MultiLineString":
        merged = max(merged.geoms, key=lambda g: g.length)
    prov = Provenance(source=f"file:{path.name}", url=None, fetched_at=now_iso())
    return RouteGeometry(line=merged, segments=pd.DataFrame(), stations=stations, source="file", provenance=prov)
