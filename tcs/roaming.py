"""Roaming: a route that leaves its country.

A country profile can name its land (`home_area`, a GeoJSON outline next to the profile). Samples outside it are
abroad: the country's own coverage maps stop at the border, and its networks' SIMs roam on the local networks. The
networks file's `roaming` list names the neighbouring countries' mobile country codes (MCC), each with a rough
bounding box, so a route reads only the cell files of the countries it enters. Abroad, every home network is taken to
reach every local network's masts (EU roaming lets a SIM use any partner network there), so their coverage abroad
is the local masts' site-distance estimate, flagged as such.
"""
from __future__ import annotations

import json
from functools import lru_cache
from pathlib import Path

import numpy as np

ROAMING_SOURCE = "opencellid_sites_roaming"


@lru_cache(maxsize=8)
def _area(path: str):
    from shapely.geometry import shape
    from shapely.ops import unary_union

    doc = json.loads(Path(path).read_text(encoding="utf-8"))
    feats = doc.get("features") or [doc]
    return unary_union([shape(f.get("geometry") or f) for f in feats])


def home_area_path(settings) -> Path | None:
    prof = settings.country_profile or {}
    return prof["dir"] / prof["home_area"] if prof.get("home_area") and prof.get("dir") else None


def abroad(settings, lon: np.ndarray, lat: np.ndarray) -> np.ndarray:
    """True for the points outside the route's country (all False where the profile has no home_area)."""
    import shapely

    lon, lat = np.asarray(lon, dtype=float), np.asarray(lat, dtype=float)
    path = home_area_path(settings)
    if path is None or not path.exists():
        return np.zeros(len(lon), dtype=bool)
    return ~shapely.contains_xy(_area(str(path)), lon, lat)


def roaming_mccs(settings, lon: np.ndarray, lat: np.ndarray) -> list[int]:
    """The MCCs of the countries whose bounding box holds any of these (abroad) points."""
    lon, lat = np.asarray(lon, dtype=float), np.asarray(lat, dtype=float)
    out = []
    for c in settings.networks.get("roaming") or []:
        x0, y0, x1, y1 = c["bbox"]
        if len(lon) and ((lon >= x0) & (lon <= x1) & (lat >= y0) & (lat <= y1)).any():
            out.append(int(c["mcc"]))
    return sorted(set(out))


def all_roaming_mccs(settings) -> list[int]:
    return sorted({int(c["mcc"]) for c in settings.networks.get("roaming") or []})


def abroad_of(samples) -> np.ndarray:
    """The samples' `abroad` column, or all False for a bundle built before it existed."""
    return samples["abroad"].to_numpy(dtype=bool) if "abroad" in samples else np.zeros(len(samples), dtype=bool)


def resolve_das(entries: list[str], samples) -> list[str]:
    """das_tunnels with `home` spelled out as `km:<from>-<to>` ranges over the stretches inside the country, for readers
    that only know names and ranges (the viewer)."""
    if "home" not in entries:
        return list(entries)
    smp = samples.sort_values("distance_m")
    km = smp["distance_m"].to_numpy(dtype=float) / 1000.0
    home = ~abroad_of(smp)
    out = [e for e in entries if e != "home"]
    run = np.flatnonzero(np.diff(np.r_[0, home.astype(np.int8), 0]))   # starts and ends of the home stretches
    for a, b in zip(run[::2], run[1::2]):
        out.append(f"km:{np.floor(km[a] * 1000) / 1000:g}-{np.ceil(km[b - 1] * 1000) / 1000:g}")
    return out
