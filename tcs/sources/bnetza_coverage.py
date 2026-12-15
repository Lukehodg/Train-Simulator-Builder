"""Germany: each network's coverage from the Bundesnetzagentur's Mobilfunk-Monitoring, as the coverage prior.

The German counterpart of Ofcom's and the FCC's predictions. The networks report to the regulator, every quarter,
the 100 m grid cells they cover outdoors with 2G, 4G and 5G (at least about 2 Mbit/s at the cell edge, 5 Mbit/s
above 3 GHz). The downloads on the Gigabit-Grundbuch give only how many networks cover a cell; which networks do
is published as the public map's tile layers, one per network and technology (`DT_Tech4G`, `VF_Tech5G`, ...), drawn
on the same UTM 32 grid. A covered cell is opaque in its layer, an uncovered one transparent, so a pixel at about
20 m (level 6) under each route sample says whether that network covers it.

Coverage at so low a threshold says where a network is usable, not how good it is. So each sample's prior is the
cell-site-distance estimate (sources/cell_prior.py) held inside the band of the best technology the network covers
there (`bnetza.bands` in the country's networks file), or that band's default where no site is known.

Tiles are cached in data/raw/shared/bnetza_tiles (a missing tile is a fully uncovered one and is remembered too), so
a later build reads only what is new. © Bundesnetzagentur.
"""
from __future__ import annotations

import io
import json
import time
from pathlib import Path

import numpy as np
import pandas as pd
import requests
from pyproj import Transformer

from .base import USER_AGENT, SourceUnavailable, console

SOURCE = "bnetza_mobilfunk"
GRID_EPSG = 25832                          # ETRS89 / UTM 32N, the grid of the monitoring and of its map tiles
TECHS = ("5G", "4G", "2G")                 # best first
TTL_DAYS = 30                              # the data are refreshed quarterly
DEFAULT = {
    "service": "https://tiles-eu1.arcgis.com/TJm8oSvOdJUQvQT5/arcgis/rest/services",
    "layer": "{network}_Tech{tech}", "level": 6, "covered_alpha": 96,
    "bands": {"5G": [0.50, 0.90], "4G": [0.45, 0.85], "2G": [0.10, 0.30], "none": [0.02, 0.12]},
    "defaults": {"5G": 0.74, "4G": 0.66, "2G": 0.22, "none": 0.06},
}


class TileScheme:
    """One layer's tiling: origin, pixel size at the level used, tile size."""

    def __init__(self, origin_x: float, origin_y: float, resolution: float, size: int = 256):
        self.ox, self.oy, self.res, self.size = float(origin_x), float(origin_y), float(resolution), int(size)

    @classmethod
    def from_service(cls, info: dict, level: int) -> "TileScheme":
        ti = info["tileInfo"]
        if int(ti["spatialReference"].get("latestWkid") or ti["spatialReference"]["wkid"]) != GRID_EPSG:
            raise SourceUnavailable(f"BNetzA tiles are no longer in EPSG:{GRID_EPSG} ({ti['spatialReference']})")
        lod = next((x for x in ti["lods"] if int(x["level"]) == level), None)
        if lod is None:
            raise SourceUnavailable(f"BNetzA tiles have no level {level}")
        return cls(ti["origin"]["x"], ti["origin"]["y"], lod["resolution"], ti.get("rows", 256))

    def locate(self, x: np.ndarray, y: np.ndarray) -> tuple[np.ndarray, np.ndarray, np.ndarray, np.ndarray]:
        """(row, col, pixel row, pixel column) of each point. Rows count down from the origin, columns right."""
        span = self.size * self.res
        fx, fy = (np.asarray(x, float) - self.ox) / span, (self.oy - np.asarray(y, float)) / span
        col, row = np.floor(fx).astype(np.int64), np.floor(fy).astype(np.int64)
        pc = np.clip(np.floor((fx - col) * self.size).astype(np.int64), 0, self.size - 1)
        pr = np.clip(np.floor((fy - row) * self.size).astype(np.int64), 0, self.size - 1)
        return row, col, pr, pc


class _Tiles:
    """Tile reads through one connection, cached on disk; a 404 is a tile with nothing covered."""

    def __init__(self, service: str, cache: Path, offline: bool = False):
        self.service, self.cache, self.offline = service.rstrip("/"), cache, offline
        self.http = requests.Session()
        self.http.headers["User-Agent"] = USER_AGENT
        self.fetched = 0

    def info(self, layer: str) -> dict:
        f = self.cache / layer / "service.json"
        if f.exists() and (self.offline or time.time() - f.stat().st_mtime < TTL_DAYS * 86400):
            return json.loads(f.read_text())
        if self.offline:
            raise SourceUnavailable(f"offline mode and no cached BNetzA layer {layer}")
        try:
            r = self.http.get(f"{self.service}/{layer}/MapServer", params={"f": "json"}, timeout=60)
            r.raise_for_status()
            doc = r.json()
        except (requests.RequestException, ValueError) as exc:
            raise SourceUnavailable(f"BNetzA layer {layer}: {exc}") from exc
        if "tileInfo" not in doc:
            raise SourceUnavailable(f"BNetzA layer {layer}: {doc.get('error') or 'no tiles'}")
        f.parent.mkdir(parents=True, exist_ok=True)
        f.write_text(json.dumps(doc))
        return doc

    def alpha(self, layer: str, level: int, row: int, col: int) -> np.ndarray | None:
        """The tile's opacity (uint8, rows x cols), or None for a tile the service does not have (nothing covered)."""
        from PIL import Image

        d = self.cache / layer / str(level)
        png, none = d / f"{row}_{col}.png", d / f"{row}_{col}.none"
        for f in (png, none):
            if f.exists() and (self.offline or time.time() - f.stat().st_mtime < TTL_DAYS * 86400):
                return np.array(Image.open(f).convert("RGBA"))[:, :, 3] if f is png else None
        if self.offline:
            raise SourceUnavailable(f"offline mode and BNetzA tile {layer}/{level}/{row}/{col} not cached")
        last = None
        for attempt in range(3):
            try:
                r = self.http.get(f"{self.service}/{layer}/MapServer/tile/{level}/{row}/{col}", timeout=60)
            except requests.RequestException as exc:
                last = exc
                time.sleep(2 * (attempt + 1))
                continue
            d.mkdir(parents=True, exist_ok=True)
            self.fetched += 1
            if r.status_code == 404:
                none.touch()
                return None
            if r.status_code == 200 and r.content.startswith(b"\x89PNG"):
                png.write_bytes(r.content)
                return np.array(Image.open(io.BytesIO(r.content)).convert("RGBA"))[:, :, 3]
            last = f"HTTP {r.status_code}"
            time.sleep(5 * (attempt + 1) if r.status_code == 429 else 2)
        raise SourceUnavailable(f"BNetzA tile {layer}/{level}/{row}/{col}: {last}")


def covered(tiles: _Tiles, layer: str, x: np.ndarray, y: np.ndarray, level: int, min_alpha: int) -> tuple[np.ndarray, int]:
    """Whether each point (EPSG:25832) is in a covered cell of the layer, and how many of the tiles read had content."""
    scheme = TileScheme.from_service(tiles.info(layer), level)
    row, col, pr, pc = scheme.locate(x, y)
    out = np.zeros(len(row), dtype=bool)
    found = 0
    keys = pd.DataFrame({"r": row, "c": col}).groupby(["r", "c"]).indices
    for (r, c), idx in keys.items():
        a = tiles.alpha(layer, level, int(r), int(c))
        if a is not None:
            found += 1
            out[idx] = a[pr[idx], pc[idx]] >= min_alpha
    return out, found


def bnetza_prior(settings, samples: pd.DataFrame, raw_dir: Path, site: pd.DataFrame | None = None) -> pd.DataFrame:
    """Coverage prior rows (join_coverage's columns) for the networks with a `bnetza_id`. site: the site-distance rows,
    whose score places each sample within its band."""
    cfg = {**DEFAULT, **(settings.networks.get("bnetza") or {})}
    bands = {k: tuple(v) for k, v in {**DEFAULT["bands"], **(cfg.get("bands") or {})}.items()}
    defaults = {**DEFAULT["defaults"], **(cfg.get("defaults") or {})}
    level, min_alpha = int(cfg["level"]), int(cfg["covered_alpha"])
    tiles = _Tiles(cfg["service"], raw_dir.parent / "shared" / "bnetza_tiles", offline=settings.offline)
    x, y = Transformer.from_crs(4326, GRID_EPSG, always_xy=True).transform(samples["longitude"].to_numpy(float), samples["latitude"].to_numpy(float))
    by_site = {}
    if site is not None and len(site):
        for pid, g in site.groupby("provider_id"):
            by_site[pid] = g.set_index("sample_id")["prior_score"].reindex(samples["sample_id"]).to_numpy(float)
    frames = []
    for op in settings.operators:
        net = op.get("bnetza_id")
        if not net:
            continue
        flags, found = {}, 0
        for tech in TECHS:
            flags[tech], n = covered(tiles, cfg["layer"].format(network=net, tech=tech), x, y, level, min_alpha)
            found += n
        if not found:                        # not one tile with content anywhere along the line: a changed service, not "no coverage"
            raise SourceUnavailable(f"BNetzA: no coverage tiles found for {op['name']} along the route")
        best = np.select([flags["5G"], flags["4G"], flags["2G"]], ["5G", "4G", "2G"], "none")
        lo = np.array([bands[b][0] for b in best]); hi = np.array([bands[b][1] for b in best])
        est = by_site.get(op["id"])
        base = np.array([defaults[b] for b in best]) if est is None else np.where(np.isfinite(est), est, [defaults[b] for b in best])
        score = np.clip(base, lo, hi)
        frames.append(pd.DataFrame({
            "sample_id": samples["sample_id"].to_numpy(), "provider_id": op["id"], "prior_score": score.astype(np.float32),
            "level_4g": np.where(flags["4G"], 2.0, 0.0), "level_5g": np.where(flags["5G"], 2.0, 0.0),
            "radio_technology": np.where(flags["5G"], "5G", "4G"), "source": SOURCE, "postcode": None, "postcode_distance_m": np.nan,
        }))
        console.log(f"BNetzA {op['name']}: 5G on {flags['5G'].mean():.0%}, 4G on {flags['4G'].mean():.0%}, 2G only on "
                    f"{(flags['2G'] & ~flags['4G'] & ~flags['5G']).mean():.0%}, none on {(best == 'none').mean():.0%} of the samples")
    if tiles.fetched:
        console.log(f"BNetzA: {tiles.fetched} map tiles read (cached for later builds)")
    if not frames:
        raise SourceUnavailable("BNetzA: no network in the networks file has a bnetza_id")
    return pd.concat(frames, ignore_index=True)
