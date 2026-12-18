"""France: the four French networks' 4G coverage from ARCEP's Mon réseau mobile, for routes that run on into France.

A German route that leaves Germany has its networks roaming on the local ones (tcs/roaming.py): EU roaming lets a
German SIM use any French partner network. Without a map that is the site-distance estimate from the local OpenCellID
masts. ARCEP, France's telecoms regulator, publishes each French network's 4G coverage every quarter as open data
(Licence Ouverte / Etalab 2.0): polygons at three levels, très bonne couverture (TBC), bonne couverture (BC) and
couverture limitée (CL), per département, in Lambert-93 (EPSG:2154). Orange (OF), SFR (SFR0), Bouygues Telecom (BOUY)
and Free Mobile (FREE): 115 to 330 MB each as 7z archives, about a gigabyte each unpacked.

That is too much to fetch in every route's build. `build` turns the four maps into one 50 m grid of metropolitan
France (a band per network, 0 = none, 1 = CL, 2 = BC, 3 = TBC; about 50 MB), once per edition, and the publish
workflow keeps it in the Actions cache. A route's build then only reads the grid under its samples (`arcep_prior`).

Each German network abroad in France takes the best level of the French networks it roams on (`arcep.partners`,
all four by default), and that level sets the band its score may move in (`arcep.bands`); the site-distance estimate
places it within the band, as the Bundesnetzagentur's map does at home (sources/bnetza_coverage.py). The bands are
assumptions until field tests in France calibrate them.

ARCEP's maps stop at the border, so a sample counts as in France where any French network covers it, or in a gap
between such samples (a dead zone, a tunnel) no longer than GAP_MAX_M. Elsewhere abroad (Switzerland, Belgium) the
site-distance estimate stays.

    python -m tcs.sources.arcep_coverage edition        # prints the latest edition, e.g. 2026_T3
    python -m tcs.sources.arcep_coverage build DIR      # makes DIR/fr_4g_<edition>.tif if it is not there yet
"""
from __future__ import annotations

import json
import re
import shutil
import sys
import tempfile
import time
from pathlib import Path

import numpy as np
import pandas as pd
import requests

from .base import USER_AGENT, SourceUnavailable, console

SOURCE = "arcep_roaming"
LISTING = "https://data.arcep.fr/mobile/couvertures_theoriques/last/Metropole/00_Metropole/"
FILE = re.compile(r"(\d{4}_T[1-4])_couv_Metropole_(OF|SFR0|BOUY|FREE)_4G_data\.gpkg\.7z")
NETWORKS = {"OF": "Orange", "SFR0": "SFR", "BOUY": "Bouygues Telecom", "FREE": "Free Mobile"}   # band order in the grid
LEVELS = {"CL": 1, "BC": 2, "TBC": 3}
LEVEL_NAMES = {0: "none", 1: "CL", 2: "BC", 3: "TBC"}
GRID_EPSG = 2154                                     # RGF93 / Lambert-93, the maps' own projection
GRID_RES_M = 50.0
GRID_BOUNDS = (99_000.0, 6_046_000.0, 1_243_000.0, 7_111_000.0)   # metropolitan France and Corsica, in Lambert-93
GAP_MAX_M = 15_000.0
DEFAULT = {
    "bands": {"TBC": [0.60, 0.92], "BC": [0.45, 0.82], "CL": [0.15, 0.48], "none": [0.02, 0.12]},
    "defaults": {"TBC": 0.78, "BC": 0.64, "CL": 0.32, "none": 0.06},
    "partners": None,                                # {german network id: [OF, SFR0, BOUY, FREE]}; None = all four
    "attribution": "Mon réseau mobile © Arcep (Licence Ouverte / Etalab 2.0)",
}


def latest(timeout: int = 60) -> tuple[str, dict[str, str]]:
    """(edition, {network code: download URL}) of the newest 4G maps ARCEP lists."""
    try:
        r = requests.get(LISTING, headers={"User-Agent": USER_AGENT}, timeout=timeout)
        r.raise_for_status()
    except requests.RequestException as exc:
        raise SourceUnavailable(f"ARCEP's file list could not be read ({type(exc).__name__})") from exc
    found: dict[str, dict[str, str]] = {}
    for m in FILE.finditer(r.text):
        found.setdefault(m.group(1), {})[m.group(2)] = LISTING + m.group(0)
    full = sorted(e for e, files in found.items() if set(files) == set(NETWORKS))
    if not full:
        raise SourceUnavailable("ARCEP's file list names no edition with all four networks' 4G maps")
    return full[-1], found[full[-1]]


def grid_path(directory: Path, edition: str) -> Path:
    return Path(directory) / f"fr_4g_{edition}.tif"


def newest_grid(directory: Path) -> Path | None:
    """The grid of the latest edition in directory, if any (names sort by edition)."""
    grids = sorted(Path(directory).glob("fr_4g_*.tif")) if Path(directory).is_dir() else []
    return grids[-1] if grids else None


def _download(url: str, dest: Path, timeout: int = 600) -> None:
    for attempt in range(3):
        try:
            with requests.get(url, headers={"User-Agent": USER_AGENT}, stream=True, timeout=timeout) as r:
                r.raise_for_status()
                with open(dest, "wb") as fh:
                    for chunk in r.iter_content(1 << 20):
                        fh.write(chunk)
            return
        except requests.RequestException as exc:
            if attempt == 2:
                raise SourceUnavailable(f"ARCEP download failed: {dest.name} ({type(exc).__name__})") from exc
            time.sleep(20 * (attempt + 1))


def _unpack(archive: Path, into: Path) -> Path:
    """The GeoPackage inside a 7z archive, unpacked into its own empty folder (`into`)."""
    seven = shutil.which("7z") or shutil.which("7zz") or shutil.which("7za")
    if seven:
        import subprocess

        subprocess.run([seven, "x", "-y", f"-o{into}", str(archive)], check=True, stdout=subprocess.DEVNULL)
    else:
        try:
            import py7zr
        except ImportError as exc:
            raise SourceUnavailable("ARCEP's maps are 7z archives: install 7-Zip or `pip install py7zr`") from exc
        with py7zr.SevenZipFile(archive) as z:
            z.extractall(into)
    found = [p for p in into.rglob("*.gpkg") if p.resolve().is_relative_to(into.resolve())]
    if len(found) != 1:
        raise SourceUnavailable(f"{archive.name} holds {len(found)} GeoPackages, not one")
    return found[0]


def rasterise(gpkg: Path, out: np.ndarray, transform) -> None:
    """Burn one network's levels into `out` (uint8, 0 = none), the better level winning where they overlap."""
    import pyogrio
    from rasterio import features

    for name, value in sorted(LEVELS.items(), key=lambda kv: kv[1]):
        df = pyogrio.read_dataframe(gpkg, where=f"niveau = '{name}' AND usage = 'data'", columns=["niveau"])
        if len(df) and df.crs is not None and df.crs.to_epsg() != GRID_EPSG:
            df = df.to_crs(GRID_EPSG)
        geoms = [g for g in df.geometry if g is not None and not g.is_empty]
        if geoms:
            features.rasterize(((g, value) for g in geoms), out=out, transform=transform)
        del df, geoms


def build(directory: Path, *, edition: str | None = None, urls: dict[str, str] | None = None) -> Path:
    """Make the grid for the latest edition (or the one given, with its URLs) in directory, unless it is there. Older
    editions' grids are removed once the new one is written."""
    import rasterio
    from rasterio.transform import from_origin

    if edition is None or urls is None:
        edition, urls = latest()
    directory = Path(directory)
    directory.mkdir(parents=True, exist_ok=True)
    out = grid_path(directory, edition)
    if out.exists():
        console.log(f"ARCEP {edition}: grid already made ({out.name})")
        return out
    x0, y0, x1, y1 = GRID_BOUNDS
    w, h = int(round((x1 - x0) / GRID_RES_M)), int(round((y1 - y0) / GRID_RES_M))
    transform = from_origin(x0, y1, GRID_RES_M, GRID_RES_M)
    profile = dict(driver="GTiff", width=w, height=h, count=len(NETWORKS), dtype="uint8", crs=f"EPSG:{GRID_EPSG}",
                   transform=transform, compress="deflate", zlevel=9, tiled=True, blockxsize=512, blockysize=512, nodata=None)
    part = out.with_suffix(".part.tif")
    with rasterio.open(part, "w", **profile) as ds:
        for band, code in enumerate(NETWORKS, start=1):
            started = time.time()
            with tempfile.TemporaryDirectory(dir=directory) as tmp:   # each archive in its own empty folder, gone after
                tmp = Path(tmp)
                archive = tmp / f"{code}.7z"
                _download(urls[code], archive)
                gpkg = _unpack(archive, tmp / "unpacked")
                archive.unlink()
                grid = np.zeros((h, w), dtype=np.uint8)
                rasterise(gpkg, grid, transform)
            ds.write(grid, band)
            ds.set_band_description(band, code)
            share = np.bincount(grid.ravel(), minlength=4) / grid.size
            console.log(f"ARCEP {edition} {NETWORKS[code]}: grid made in {time.time() - started:.0f} s "
                        f"(TBC {share[3]:.0%}, BC {share[2]:.0%}, CL {share[1]:.0%} of the grid's area)")
            del grid
        ds.update_tags(edition=edition, source=LISTING, licence="Licence Ouverte / Etalab 2.0", networks=",".join(NETWORKS))
    part.replace(out)
    (directory / "edition.json").write_text(json.dumps({"edition": edition, "grid": out.name, "networks": list(NETWORKS)}))
    for old in directory.glob("fr_4g_*.tif"):
        if old != out:
            old.unlink()
    return out


def levels_at(grid: Path, lon: np.ndarray, lat: np.ndarray) -> np.ndarray:
    """(n, 4) levels (0 = none or outside France, 1 = CL, 2 = BC, 3 = TBC) of each network at each point, in NETWORKS'
    order."""
    import rasterio
    from pyproj import Transformer
    from rasterio.windows import Window

    lon, lat = np.asarray(lon, dtype=float), np.asarray(lat, dtype=float)
    out = np.zeros((len(lon), len(NETWORKS)), dtype=np.uint8)
    if not len(lon):
        return out
    x, y = Transformer.from_crs(4326, GRID_EPSG, always_xy=True).transform(lon, lat)
    with rasterio.open(grid) as ds:
        if ds.count != len(NETWORKS) or [d for d in ds.descriptions] != list(NETWORKS):
            raise SourceUnavailable(f"{Path(grid).name} is not a grid of {', '.join(NETWORKS)}")
        t = ds.transform                                                 # north up, no rotation (as `build` writes it)
        col = np.floor((np.asarray(x) - t.c) / t.a).astype(int)
        row = np.floor((np.asarray(y) - t.f) / t.e).astype(int)
        inside = (row >= 0) & (row < ds.height) & (col >= 0) & (col < ds.width)
        if not inside.any():
            return out
        r0, r1, c0, c1 = row[inside].min(), row[inside].max() + 1, col[inside].min(), col[inside].max() + 1
        block = ds.read(window=Window(c0, r0, c1 - c0, r1 - r0))        # (bands, rows, cols) under the route only
        out[inside] = block[:, row[inside] - r0, col[inside] - c0].T
    return out


def in_france(levels: np.ndarray, distance_m: np.ndarray, gap_max_m: float = GAP_MAX_M) -> np.ndarray:
    """Which of these (route-ordered) samples are in France: covered by any French network, or in a gap no longer than
    gap_max_m with covered samples on both sides."""
    covered = levels.max(axis=1) > 0 if len(levels) else np.zeros(0, dtype=bool)
    out = covered.copy()
    idx = np.flatnonzero(covered)
    if len(idx) < 2:
        return out
    d = np.asarray(distance_m, dtype=float)
    for a, b in zip(idx[:-1], idx[1:]):
        if b - a > 1 and d[b] - d[a] <= gap_max_m:
            out[a + 1:b] = True
    return out


def arcep_prior(settings, samples: pd.DataFrame, raw_dir: Path, site: pd.DataFrame | None = None) -> pd.DataFrame:
    """Coverage prior rows (join_coverage's columns) for the samples (abroad, in route order) that are in France, one
    per German network. site: the roaming site-distance rows, which place each sample within its band."""
    cfg = {**DEFAULT, **(settings.networks.get("arcep") or {})}
    grid = newest_grid(Path(raw_dir).parent / "shared" / "arcep")
    if grid is None:
        raise SourceUnavailable("no France coverage grid in data/raw/shared/arcep (python -m tcs.sources.arcep_coverage build "
                                "data/raw/shared/arcep, or the publish workflow's cells job)")
    smp = samples.sort_values("distance_m")
    lv = levels_at(grid, smp["longitude"].to_numpy(float), smp["latitude"].to_numpy(float))
    fr = in_france(lv, smp["distance_m"].to_numpy(float))
    if not fr.any():
        raise SourceUnavailable("none of the route's samples abroad are in France")
    smp, lv = smp[fr], lv[fr]
    bands = {k: tuple(v) for k, v in {**DEFAULT["bands"], **(cfg.get("bands") or {})}.items()}
    defaults = {**DEFAULT["defaults"], **(cfg.get("defaults") or {})}
    partners = cfg.get("partners") or {}
    codes = list(NETWORKS)
    frames = []
    for op in settings.operators:
        use = [codes.index(c) for c in (partners.get(op["id"]) or codes) if c in codes]
        best = lv[:, use].max(axis=1) if use else np.zeros(len(lv), dtype=np.uint8)
        name = np.array([LEVEL_NAMES[int(v)] for v in best])
        lo = np.array([bands[n][0] for n in name]); hi = np.array([bands[n][1] for n in name])
        dflt = np.array([defaults[n] for n in name])
        est = None
        if site is not None and len(site):
            mine = site[site["provider_id"] == op["id"]].drop_duplicates("sample_id").set_index("sample_id")["prior_score"]
            est = mine.reindex(smp["sample_id"]).to_numpy(float)
        base = dflt if est is None else np.where(np.isfinite(est), est, dflt)
        frames.append(pd.DataFrame({
            "sample_id": smp["sample_id"].to_numpy(), "provider_id": op["id"], "prior_score": np.clip(base, lo, hi).astype(np.float32),
            "level_4g": np.nan, "level_5g": np.nan, "radio_technology": "4G", "source": SOURCE, "postcode": None,
            "postcode_distance_m": np.nan,
        }))
    share = {n: float((lv.max(axis=1) == v).mean()) for v, n in LEVEL_NAMES.items()}
    console.log(f"ARCEP {grid.stem.removeprefix('fr_4g_')}: {len(smp)} samples in France; best French network there: very good "
                f"{share['TBC']:.0%}, good {share['BC']:.0%}, limited {share['CL']:.0%}, none {share['none']:.0%}")
    return pd.concat(frames, ignore_index=True)


def main(argv: list[str]) -> int:
    if argv[:1] == ["edition"]:
        print(latest()[0])
        return 0
    if len(argv) == 2 and argv[0] == "build":
        print(build(Path(argv[1])))
        return 0
    print(__doc__.split("\n\n")[-1], file=sys.stderr)
    return 2


if __name__ == "__main__":
    try:
        raise SystemExit(main(sys.argv[1:]))
    except SourceUnavailable as exc:
        print(f"::warning::{exc}", file=sys.stderr)
        raise SystemExit(3)
