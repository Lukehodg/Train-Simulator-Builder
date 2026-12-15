"""Write processed outputs: Parquet tables, GeoJSON, and the web bundle (Arrow IPC + meta.json)."""
from __future__ import annotations

import json
from pathlib import Path

import numpy as np
import pandas as pd
import pyarrow as pa
import pyarrow.feather as feather

from .. import roaming
from ..config import Settings
from ..masts import SOURCE as FITTED_SOURCE
from ..model.calibration import describe as describe_calibration
from ..model.cellular import das_mask
from ..schema import PROVIDER_OBSERVATION, ROUTE_CONNECTIVITY
from .sample_route import RouteBundle

SAMPLE_COLS = ["sample_id", "distance_m", "latitude", "longitude", "elevation_m", "terrain_m", "bearing_deg", "in_tunnel", "tunnel_name",
               "cutting_depth_m", "embankment_height_m", "on_bridge", "canopy_probability", "urban_density", "sky_visibility", "horizon_deg",
               "lidar", "overhead_fraction", "capacity_scale", "speed_kph", "sim_seconds", "next_station", "time_to_next_station_s", "station_nearby"]
PROVIDER_COLS = ["quality_score", "quality_base", "signal_primary", "signal_secondary", "capacity_mbps", "latency_ms", "packet_loss_pct",
                 "available", "confidence", "reason_code", "serving_cell", "serving_distance_m", "handover", "handover_penalty",
                 "radio_technology", "source_flags", "rsrp_slope", "rsrp_intercept", "measured_correction_db",
                 "learned_adjustment_db"]
SHORT = {"quality_score": "q", "quality_base": "qb", "signal_primary": "sig", "signal_secondary": "sig2", "capacity_mbps": "cap", "latency_ms": "lat",
         "packet_loss_pct": "loss", "available": "avail", "confidence": "conf", "reason_code": "reason", "serving_cell": "cell",
         "serving_distance_m": "celld", "handover": "ho", "handover_penalty": "hp", "radio_technology": "tech", "source_flags": "src",
         "rsrp_slope": "rsrp_slope", "rsrp_intercept": "rsrp_intercept", "measured_correction_db": "meas",
         "learned_adjustment_db": "adj"}


def _cast(df: pd.DataFrame, schema: pa.Schema) -> pa.Table:
    cols = [f.name for f in schema if f.name in df.columns]
    t = pa.Table.from_pandas(df[cols], preserve_index=False)
    return t.cast(pa.schema([schema.field(c) for c in cols]), safe=False)


def export_all(settings: Settings, bundle: RouteBundle, samples: pd.DataFrame, stations: pd.DataFrame, cells: pd.DataFrame,
               obs: pd.DataFrame, rc: pd.DataFrame, prior: pd.DataFrame, extra_meta: dict | None = None) -> dict[str, Path]:
    paths = settings.paths()
    out, web = paths["processed"], paths["web"]
    out.mkdir(parents=True, exist_ok=True)
    web.mkdir(parents=True, exist_ok=True)
    written: dict[str, Path] = {}

    samples.to_parquet(out / "route_samples.parquet", index=False)
    written["route_samples"] = out / "route_samples.parquet"
    pa.parquet.write_table(_cast(obs, PROVIDER_OBSERVATION), out / "provider_observation.parquet")
    written["provider_observation"] = out / "provider_observation.parquet"
    pa.parquet.write_table(_cast(rc, ROUTE_CONNECTIVITY), out / "route_connectivity.parquet")
    written["route_connectivity"] = out / "route_connectivity.parquet"
    cells.to_parquet(out / "cells.parquet", index=False)
    prior.to_parquet(out / "coverage_prior.parquet", index=False)
    stations.to_parquet(out / "stations.parquet", index=False)

    # GeoJSON for GIS tools / GeoLibre
    line = {"type": "FeatureCollection", "features": [{"type": "Feature", "properties": {"route_id": settings.route_id, "source": bundle.geometry_source},
                                                       "geometry": {"type": "LineString", "coordinates": [[float(a), float(b)] for a, b in bundle.line_lonlat]}}]}
    (out / "route.geojson").write_text(json.dumps(line), encoding="utf-8")
    st_fc = {"type": "FeatureCollection", "features": [
        {"type": "Feature", "properties": {k: (v.isoformat() if hasattr(v, "isoformat") else (None if pd.isna(v) else v)) for k, v in r.items() if k not in ("latitude", "longitude")},
         "geometry": {"type": "Point", "coordinates": [float(r["longitude"]), float(r["latitude"])]}} for r in stations.to_dict("records")]}
    (out / "stations.geojson").write_text(json.dumps(st_fc, default=str), encoding="utf-8")

    # ---- Web bundle: wide Arrow table (one row per sample) --------------------------------------
    wide = samples[[c for c in SAMPLE_COLS if c in samples.columns]].copy()
    providers = []
    for pid, g in obs.groupby("provider_id", sort=False):
        g = g.set_index("sample_id").reindex(wide["sample_id"].values)
        ptype = g["provider_type"].dropna().iloc[0]
        providers.append({"id": pid, "type": ptype})
        for c in PROVIDER_COLS:
            if c in g.columns:
                wide[f"{pid}_{SHORT[c]}"] = g[c].values
    rcw = rc.set_index("sample_id").reindex(wide["sample_id"].values)
    for c in ["active_links", "bonded_capacity_mbps", "effective_latency_ms", "packet_loss_pct", "per_user_mbps", "active_users", "wifi_service_score", "service_class", "confidence"]:
        wide[f"wan_{c}"] = rcw[c].values
    for c in wide.columns:
        if wide[c].dtype == object:
            wide[c] = wide[c].astype("string")
    table = pa.Table.from_pandas(wide, preserve_index=False)
    for i, f in enumerate(table.schema):            # dictionary-encode strings: ~5x smaller bundle, transparent in Arrow JS
        if pa.types.is_string(f.type) or pa.types.is_large_string(f.type):
            table = table.set_column(i, f.name, table.column(i).dictionary_encode())
    feather.write_feather(table, web / "route.arrow", compression="uncompressed")
    written["web_route"] = web / "route.arrow"
    cells_w = cells[["cell_key", "provider_id", "radio", "latitude", "longitude", "samples", "range_m", "source"]].copy()
    feather.write_feather(pa.Table.from_pandas(cells_w, preserve_index=False), web / "cells.arrow", compression="uncompressed")

    # Tunnels as spans
    tunnels = []
    if samples["in_tunnel"].any():
        t = samples[["sample_id", "distance_m", "in_tunnel", "tunnel_name"]]
        grp = (t["in_tunnel"] != t["in_tunnel"].shift()).cumsum()
        for _, g in t[t["in_tunnel"]].groupby(grp):
            tunnels.append({"name": g["tunnel_name"].dropna().iloc[0] if g["tunnel_name"].notna().any() else "tunnel",
                            "from_m": float(g["distance_m"].min()), "to_m": float(g["distance_m"].max()),
                            "das": bool(das_mask(set(settings.sim["cellular"]["tunnels"].get("das_tunnels", [])), g["tunnel_name"].values, g["distance_m"].values / 1000.0,
                                                    roaming.abroad_of(samples.loc[g.index])).any())})
    all_sat = settings.starlink["satcom"]["providers"]
    name_by_id = {op["id"]: op["name"] for op in settings.operators} | {p["id"]: p["name"] for p in all_sat}
    for p in providers:
        p["name"] = name_by_id.get(p["id"], p["id"])
        if p["type"] == "cellular":
            op = next(o for o in settings.operators if o["id"] == p["id"])
            p["capacity_prior_mbps"] = op["capacity_prior_mbps"]
        else:
            sp = next(s for s in all_sat if s["id"] == p["id"])
            p["terminal"] = sp["terminal"]
            p["terminals"] = int(sp.get("terminals", 1))
            p["capacity_prior_mbps"] = sp["capacity_prior_mbps"][sp["terminal"]]
            p["capacity_priors"] = sp["capacity_prior_mbps"]          # all terminal classes, so the viewer can switch designs
            dsp = next((d for d in settings.starlink_defaults.get("satcom", {}).get("providers", []) if d["id"] == p["id"]), sp)
            p["terminal_default"] = dsp["terminal"]
            p["enabled"] = sp.get("enabled", True)
            p["enabled_default"] = dsp.get("enabled", True)
            p["service_area"] = sp["service_area"]
            p["min_elevation_deg"] = sp["min_elevation_deg"]
            p["latency_prior_ms"] = sp["latency_prior_ms"]
            p["availability"] = sp["availability"]
    meta = {
        "route": {k: settings.route.get(k) for k in ("id", "name", "country", "operator", "service_id", "direction", "origin_crs", "destination_crs", "sample_spacing_m")},
        "geometry_source": bundle.geometry_source,
        "geometry_straight_legs": list(bundle.provenance.get("straight_legs") or []),   # OSM legs drawn straight: no rail path found
        "terrain_source": str(samples["terrain_source"].iloc[0]) if "terrain_source" in samples else "unknown",
        **_lidar_meta(samples),                     # open 2 m LiDAR near the track (GB): how much of the route it covers, and from which surveys
        "length_m": float(samples["distance_m"].max()),
        "duration_s": float(samples["sim_seconds"].max()),
        "departure": settings.route.get("timetable", {}).get("departure", "09:00"),
        "timetable": {k: v for k, v in (settings.route.get("timetable", {}).get("resolved") or {"source": settings.route.get("timetable", {}).get("source", "yaml")}).items() if k != "stops"},
        "n_samples": int(len(samples)),
        "providers": providers,
        "stations": [{"crs": r["crs"], "name": r["name"], "lat": float(r["latitude"]), "lon": float(r["longitude"]), "distance_m": float(r["distance_m"]),
                      "sample_id": int(r["sample_id"]), "stop": bool(r["stop"]), "trainshed": bool(r["trainshed"]),
                      "scheduled": (r["scheduled_time"].strftime("%H:%M") if pd.notna(r.get("scheduled_time")) else None)} for _, r in stations.iterrows()],
        "tunnels": tunnels,
        "line": [[round(float(a), 6), round(float(b), 6)] for a, b in bundle.line_lonlat[::3]],
        "sim": _viewer_sim(settings, samples),
        "sim_defaults": settings.sim_defaults or settings.sim,
        "provenance": bundle.provenance,
        "coverage_sources": sorted(set(prior["source"].dropna().astype(str))),
        "coverage_share": {str(k): round(float(v), 4) for k, v in prior["source"].fillna("no_coverage_record").value_counts(normalize=True).items()},
        "cell_source": _cell_source(cells),
        **_fitted_masts_meta(cells, obs),           # masts placed from scanner logs, standing in for OpenCellID's positions
        **_corrections_meta(settings, obs),         # measured corrections along the route (tcs/corrections.py)
        "model_version": settings.sim["model_version"],
        "calibration": describe_calibration(settings, paths["interim"]),   # what the predictions were calibrated against, and how well
        "warnings": bundle.warnings,
    }
    meta.update(extra_meta or {})
    (web / "meta.json").write_text(json.dumps(meta, indent=1, default=_json_default), encoding="utf-8")
    written["web_meta"] = web / "meta.json"
    return written


def _viewer_sim(settings: Settings, samples: pd.DataFrame) -> dict:
    """The simulation config for the viewer, with das_tunnels' `home` spelled out as km ranges (the viewer has no
    per-sample abroad flag)."""
    das = settings.sim["cellular"]["tunnels"].get("das_tunnels") or []
    if "home" not in das:
        return settings.sim
    cell = settings.sim["cellular"]
    return {**settings.sim, "cellular": {**cell, "tunnels": {**cell["tunnels"], "das_tunnels": roaming.resolve_das(das, samples)}}}


def _cell_source(cells: pd.DataFrame) -> str:
    """The cell database behind the route (opencellid, or the synthetic stand-in); fitted masts refine it (below)."""
    src = [s for s in cells["source"].astype(str).unique() if s != FITTED_SOURCE] if len(cells) else []
    return src[0] if src else ("none" if not len(cells) else FITTED_SOURCE)


def _fitted_masts_meta(cells: pd.DataFrame, obs: pd.DataFrame) -> dict:
    if not len(cells) or not (cells["source"] == FITTED_SOURCE).any():
        return {}
    fitted = set(cells.loc[cells["source"] == FITTED_SOURCE, "cell_key"])
    serving = obs.loc[(obs["provider_type"] == "cellular") & obs["serving_cell"].notna(), "serving_cell"]
    return {"fitted_masts": {"masts": len(fitted), "serving_share": round(float(serving.isin(fitted).mean()), 4) if len(serving) else 0.0}}


def _corrections_meta(settings: Settings, obs: pd.DataFrame) -> dict:
    from .. import corrections

    if "measured_correction_db" not in obs:
        return {}
    cell = obs[(obs["provider_type"] == "cellular") & (obs["reason_code"] != "TUNNEL")]
    has = cell["measured_correction_db"].notna()
    if not has.any():
        return {}
    md = corrections.meta(corrections.path_of(settings))
    return {"measured_corrections": {"share": round(float(has.mean()), 4), "sources": md.get("sources", []), "built_on": md.get("built_on")}}


def _lidar_meta(samples: pd.DataFrame) -> dict:
    if "lidar" not in samples:
        return {}
    ok = samples["lidar"].fillna(False).astype(bool)
    src = samples.loc[ok, "lidar_source"].astype(str) if "lidar_source" in samples else pd.Series(dtype=str)
    return {"lidar_share": round(float(ok.mean()), 4), "lidar_sources": {k: round(float(v), 4) for k, v in src.value_counts(normalize=True).items()}}


def _json_default(o):
    if isinstance(o, (np.integer,)):
        return int(o)
    if isinstance(o, (np.floating,)):
        return None if np.isnan(o) else float(o)
    if isinstance(o, (np.bool_,)):
        return bool(o)
    if hasattr(o, "isoformat"):
        return o.isoformat()
    return str(o)
