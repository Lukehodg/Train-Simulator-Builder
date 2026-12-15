"""Train the simulator on real measurements: `tcs train <files>`.

Give it measurement files taken along routes that are built (`tcs run --route <id>`), in any column layout: the reader
recognises the usual names and `--columns` maps any others. A file may carry signal strength (RSRP), throughput (Mbps)
or both, per network. Two things are learnt, each only where the data allow:

- signal: each network's offset on the model's signal scale and, with enough points, the rail terms (what a cutting
  costs, how far signal carries from the serving mast and into a tunnel). This is the national calibration's fit
  (national.py), pooled over whichever routes the data cover.
- throughput: each network's capacity at full signal (per radio, 4G or 5G, where there are enough points for one) and
  how steeply throughput falls with signal (`cellular.throughput.curve_exponent`). Nothing else learns these: without
  training they are the networks file's assumptions.

The data are split first: by date where they span several days (the later part tests), otherwise every third 5 km of
route. Each stage is fitted on the one part and tested on the other, and adopted only if it predicts the held-out part
better than the model as it stands. Measurements come from a device (`--device`): a phone inside the carriage hears
less and carries less than a roof antenna, so the model is run as that device and what is learnt is the network.

The result goes to the country's calibration file (`simulation.cellular.national_calibration` in its profile):
parameters, provenance and accuracy only, never the measurements. config.load_settings() applies the throughput part
and the rail terms to every route of the country; rebuild a route (`tcs run --route <id>`) to see it.
"""
from __future__ import annotations

import copy
import datetime
from dataclasses import dataclass, field
from pathlib import Path

import numpy as np
import pandas as pd
import yaml

from . import national
from .config import ROOT, Settings, list_routes, load_settings
from .model import calibration
from .model.cellular import cellular_observations
from .sources.measurements import attach_to_route, detect_format, load_measurements, near_route, route_bbox

DEVICES = {"handset": "PASSENGER_HANDSET_INSIDE_CARRIAGE", "rooftop": "EXTERNAL_ROOFTOP_ANTENNA", "edge_rail": "EDGE_RAIL_ACTIVE_ANTENNA"}
MIN_SIGNAL = 200                    # fit-part signal points before the signal stage runs at all
ENVIRONMENT_MIN = 2000              # ... and before the rail terms are searched too (fewer would over-fit them)
MIN_TPUT = 60                       # fit-part throughput points before the throughput stage runs
MIN_TPUT_NETWORK = 20               # a network's own capacity needs this many; fewer keep its assumption
MIN_TPUT_RADIO = 30                 # a radio's (4G, 5G) own capacity within a network needs this many
OUTAGE_MBPS = 0.5                   # below this a test is an outage, not a slow link
EXPONENTS = [0.5, 0.75, 1.0, 1.25, 1.5, 2.0, 2.5, 3.0]
BLOCK_M = 5000                      # without dates: every third block of this length is held out
GEOMETRY_OK = ("osm", "file")       # track a measurement can be placed on (not straight lines or a stand-in)
HEADER = ("# Cellular model calibration, written by `tcs train` (in GB also `tcs calibrate-national` and `tcs check-national`):\n"
          "# re-run them rather than editing. Fitted parameters and accuracy only; the measurements themselves are not kept.\n"
          "# `capacity` and, where `apply_environment` is set, `environment` are applied to every route of the country.\n")


@dataclass
class TrainRoute:
    settings: Settings                 # as the measuring device (vehicle profile set)
    samples: pd.DataFrame
    prior: pd.DataFrame
    serving: pd.DataFrame
    rows: pd.DataFrame                 # measurements on the route: sample_id, provider_id, rsrp_dbm, throughput_mbps, timestamp
    cells: pd.DataFrame | None = None
    before: tuple[dict, dict | None] | None = field(default=None, repr=False)   # (environment, calibration) as configured now


def device_profile(settings: Settings, device: str) -> str:
    name = DEVICES.get(device, device)
    if name not in settings.sim["vehicle"]["profiles"]:
        raise ValueError(f"unknown device {device!r}: use {', '.join(DEVICES)} or one of {', '.join(settings.sim['vehicle']['profiles'])}")
    return name


def as_device(settings: Settings, profile: str) -> Settings:
    out = copy.copy(settings)
    out.sim = copy.deepcopy(settings.sim)
    out.sim["vehicle"]["profile"] = profile
    return out


# ---------------------------------------------------------------- data

def collect(route_ids: list[str], files: list[Path], fmt: str = "auto", mapping: dict | None = None, device: str = "handset",
            max_distance_m: float = 50.0, log=print) -> tuple[list[TrainRoute], dict[str, str]]:
    """Each built route with the measurements that lie on it (within max_distance_m of the track)."""
    from .pipeline.sample_route import load_bundle

    routes, skipped = [], {}
    for rid in route_ids:
        s = load_settings(route_id=rid)
        interim = s.paths()["interim"]
        if not (interim / "coverage_prior.parquet").exists():
            skipped[rid] = "not built"
            continue
        b = load_bundle(interim, s.route["country"])
        if b.geometry_source not in GEOMETRY_OK:
            skipped[rid] = f"approximate track geometry ({b.geometry_source})"
            continue
        parts = []
        for f in files:
            preset = detect_format(f) if fmt == "auto" else fmt
            m = load_measurements(f, preset, s.operators, mapping=mapping, bbox=route_bbox(b.samples), near=near_route(b.samples, b.proj, max_distance_m))
            parts.append(attach_to_route(m, b.samples, b.proj, max_distance_m=max_distance_m))
        m = pd.concat(parts, ignore_index=True)
        try:
            m = m[~m["sample_id"].isin(national.straight_samples(s, b.samples, b.provenance.get("straight_legs") or []))]
        except FileNotFoundError:
            pass
        m = m[m["provider_id"].notna() & (np.isfinite(m["rsrp_dbm"]) | np.isfinite(m["throughput_mbps"]))]
        if m.empty:
            skipped[rid] = "no measurements along the route"
            continue
        cells = pd.read_parquet(interim / "cells.parquet") if (interim / "cells.parquet").exists() else None
        r = TrainRoute(as_device(s, device_profile(s, device)), b.samples, pd.read_parquet(interim / "coverage_prior.parquet"),
                       pd.read_parquet(interim / "serving.parquet"), m[["sample_id", "provider_id", "rsrp_dbm", "throughput_mbps", "timestamp"]].copy(), cells)
        r.before = (national.environment_of(s), calibration.for_route(s, interim))
        routes.append(r)
        log(f"{rid}: {len(m):,} measurements on the route ({int(np.isfinite(m['rsrp_dbm']).sum()):,} signal, "
            f"{int(np.isfinite(m['throughput_mbps']).sum()):,} throughput)")
    return routes, skipped


def split(routes: list[TrainRoute], how: str = "auto") -> dict:
    """Mark each measurement fit or test. `how`: a date (later is test), `blocks`, or `auto` (by date where the
    measurements span several days, else blocks)."""
    ts = pd.concat([r.rows["timestamp"] for r in routes]) if routes else pd.Series(dtype="datetime64[ns, UTC]")
    ts = pd.to_datetime(ts, utc=True, errors="coerce")
    cut = None
    if how not in ("auto", "blocks"):
        cut = pd.Timestamp(how, tz="UTC")
    elif how == "auto" and len(ts) and ts.notna().mean() >= 0.9:
        days = ts.dropna().dt.floor("D")
        share = days.value_counts().sort_index().cumsum() / len(days)
        if len(share) >= 2:
            i = min(int(np.argmax(share.to_numpy() >= 0.6)), len(share) - 2)
            cut = share.index[i + 1]
    for r in routes:
        d = r.rows["sample_id"].map(r.samples.set_index("sample_id")["distance_m"]).to_numpy(float)
        block = np.where((d // BLOCK_M).astype(int) % 3 == 2, "test", "fit")
        if cut is None:
            r.rows["period"] = block
        else:
            t = pd.to_datetime(r.rows["timestamp"], utc=True, errors="coerce")
            r.rows["period"] = np.where(t.isna(), block, np.where(t < cut, "fit", "test"))
    if cut is None:
        return {"mode": "blocks", "block_km": BLOCK_M / 1000, "test": "every third block along each route"}
    return {"mode": "date", "test_from": str(cut.date())}


def _points(r: TrainRoute, column: str) -> pd.DataFrame:
    """One median per route point, network and period."""
    m = r.rows[np.isfinite(r.rows[column])]
    return m.groupby(["sample_id", "provider_id", "period"], as_index=False).agg(**{column: (column, "median"), "n": (column, "size")})


def _span(routes: list[TrainRoute], period: str) -> dict:
    t = pd.concat([pd.to_datetime(r.rows.loc[r.rows["period"] == period, "timestamp"], utc=True, errors="coerce") for r in routes]).dropna()
    return {"from": str(t.min().date()), "to": str(t.max().date())} if len(t) else {}


# ---------------------------------------------------------------- signal

def _signal_routes(routes: list[TrainRoute]) -> list[national.RouteData]:
    out = []
    for r in routes:
        p = _points(r, "rsrp_dbm")
        if len(p):
            out.append(national.RouteData(r.settings, r.samples, r.prior, r.serving, p, {}, r.cells))
    return out


def _per_network(j: pd.DataFrame) -> dict:
    return {pid: national.accuracy(g) for pid, g in j.groupby("provider_id")}


def signal_stage(routes: list[TrainRoute], environment: bool | None = None, keep_existing: bool = False, log=print) -> dict:
    """Each network's signal offset (and, with enough points, the rail terms), tested on the held-out points."""
    sig = _signal_routes(routes)
    by_id = {r.settings.route_id: r for r in routes}
    n_fit = int(sum((d.points["period"] == "fit").sum() for d in sig))
    n_test = int(sum((d.points["period"] == "test").sum() for d in sig))
    out = {"points": {"fit": n_fit, "test": n_test}, "adopted": False}
    if n_fit < MIN_SIGNAL or n_test == 0:
        out["reason"] = f"too few signal points ({n_fit} to fit, {n_test} to test; needs {MIN_SIGNAL} and some)"
        return out
    base = by_id[sig[0].settings.route_id].before[0]
    search = environment if environment is not None else n_fit >= ENVIRONMENT_MIN
    if search:
        env, cal = national.search_environment(sig, base, log=log)
    else:
        env, cal = base, national.fit_networks(sig, base)
    if not cal.get("bias"):
        out["reason"] = "no network has enough signal points"
        return out
    before = pd.concat([national.predict(d, *by_id[d.settings.route_id].before) for d in sig])
    after = pd.concat([national.predict(d, env, cal) for d in sig])
    before, after = before[before["period"] == "test"], after[after["period"] == "test"]
    a, b = national.accuracy(after), national.accuracy(before)
    slope = float(sig[0].settings.sim["cellular"]["rsrp_dbm"]["at_one"] - sig[0].settings.sim["cellular"]["rsrp_dbm"]["at_zero"])
    out.update({
        "environment": env, "environment_searched": bool(search), "calibration": cal,
        "networks": {pid: {"offset_db": round(v * slope, 1), "points": cal["n_points"].get(pid)} for pid, v in cal["bias"].items()},
        "before": b, "after": a, "before_networks": _per_network(before), "after_networks": _per_network(after),
        "fit_period": _span(routes, "fit"), "test_period": _span(routes, "test"),
    })
    if keep_existing:
        out["reason"] = "the country already has a signal calibration: kept (pass --replace-signal to replace it)"
    elif a["points"] and b["points"] and a["mae_db"] >= b["mae_db"]:
        out["reason"] = f"held-out error not lower ({a['mae_db']} dB against {b['mae_db']} dB now)"
    else:
        out["adopted"] = True
    return out


# ---------------------------------------------------------------- throughput

def _usable(q: np.ndarray, floor: float, expo: float) -> np.ndarray:
    return np.clip((q - floor) / (1 - floor), 0, 1) ** expo


def _tput_rows(r: TrainRoute, env: dict, cal: dict | None) -> pd.DataFrame:
    """Measured throughput points joined to the model run as the measuring device."""
    p = _points(r, "throughput_mbps")
    obs = cellular_observations(national.with_environment(r.settings, env), r.samples, r.prior, r.serving, calibration=cal)
    j = p.merge(obs[["sample_id", "provider_id", "quality_score", "capacity_mbps", "radio_technology"]], on=["sample_id", "provider_id"])
    caps = {op["id"]: op["capacity_prior_mbps"] for op in r.settings.operators}
    j["prior"] = [caps[pid].get(t, caps[pid]["4G"]) for pid, t in zip(j["provider_id"], j["radio_technology"])]
    c = r.settings.sim["cellular"]["throughput"]
    u = _usable(j["quality_score"].to_numpy(float), float(c["score_floor"]), float(c["curve_exponent"]))
    # what multiplies capacity besides the network and the signal: speed, handover, antenna class, local scale
    j["rest"] = np.where(u > 0, j["capacity_mbps"] / np.maximum(j["prior"] * u, 1e-9), 0.0)
    j["route_id"] = r.settings.route_id
    return j


def _fit_scales(j: pd.DataFrame, floor: float, expo: float) -> tuple[dict, dict, float]:
    """Per network (and per network and radio, where there are enough points) the factor on the current capacity that
    best fits the measurements, as the median log ratio; and the mean absolute log error that leaves."""
    x = j["prior"].to_numpy(float) * _usable(j["quality_score"].to_numpy(float), floor, expo) * j["rest"].to_numpy(float)
    lr = np.log(j["mbps"].to_numpy(float)) - np.log(np.maximum(x, 1e-9))
    net, radio = {}, {}
    for pid, idx in j.groupby("provider_id").indices.items():
        if len(idx) >= MIN_TPUT_NETWORK:
            net[pid] = float(np.median(lr[idx]))
    for (pid, t), idx in j.groupby(["provider_id", "radio_technology"]).indices.items():
        if len(idx) >= MIN_TPUT_RADIO:
            radio[(pid, t)] = float(np.median(lr[idx]))
    k = np.array([radio.get((p, t), net.get(p, 0.0)) for p, t in zip(j["provider_id"], j["radio_technology"])])
    return net, radio, float(np.mean(np.abs(lr - k))) if len(lr) else float("inf")


def _tput_metrics(meas: np.ndarray, pred: np.ndarray) -> dict:
    """Predicted against measured throughput on held-out points both call a working link."""
    if not len(meas):
        return {"points": 0}
    lr = np.log(np.maximum(pred, 1e-9) / meas)
    return {"points": int(len(meas)), "measured_median_mbps": round(float(np.median(meas)), 1), "predicted_median_mbps": round(float(np.median(pred)), 1),
            "bias_pct": round(float(np.exp(np.median(lr)) - 1) * 100, 1), "mean_abs_log": round(float(np.mean(np.abs(lr))), 3),
            "within_2x": round(float((np.abs(lr) <= np.log(2)).mean()), 3), "mae_mbps": round(float(np.mean(np.abs(pred - meas))), 1)}


def throughput_stage(routes: list[TrainRoute], signal: dict | None = None, log=print) -> dict:
    """Each network's capacity at full signal and the throughput curve, tested on the held-out points. signal: the
    signal stage's result; where it was adopted the throughput is fitted on top of it."""
    adopted = bool(signal and signal.get("adopted"))
    rows_now, rows_new = [], []
    for r in routes:
        if not np.isfinite(r.rows["throughput_mbps"]).any():
            continue
        rows_now.append(_tput_rows(r, *r.before))
        rows_new.append(_tput_rows(r, signal["environment"], signal["calibration"]) if adopted else rows_now[-1])
    out = {"adopted": False}
    if not rows_now:
        out.update(points={"fit": 0, "test": 0}, reason="no throughput measurements")
        return out
    now, new = (pd.concat(x, ignore_index=True).rename(columns={"throughput_mbps": "mbps"}) for x in (rows_now, rows_new))
    s0 = routes[0].settings
    floor, e0 = float(s0.sim["cellular"]["throughput"]["score_floor"]), float(s0.sim["cellular"]["throughput"]["curve_exponent"])
    ok = (new["mbps"] >= OUTAGE_MBPS) & (new["quality_score"] > floor)
    fit = new[ok & (new["period"] == "fit")]
    n_test = int((new["period"] == "test").sum())
    out["points"] = {"fit": int(len(fit)), "test": n_test}
    if len(fit) < MIN_TPUT or n_test == 0:
        out["reason"] = f"too few throughput points ({len(fit)} usable to fit, {n_test} to test; needs {MIN_TPUT} and some)"
        return out
    best = min(((e, *_fit_scales(fit, floor, e)) for e in EXPONENTS), key=lambda t: (round(t[3], 4), abs(t[0] - e0)))
    expo, net, radio, _ = best
    if not net:
        out["reason"] = f"no network has {MIN_TPUT_NETWORK} usable throughput points to fit"
        return out
    caps = {}
    for op in s0.operators:
        old = op["capacity_prior_mbps"]
        caps[op["id"]] = {k: round(float(v) * float(np.exp(radio.get((op["id"], k), net.get(op["id"], 0.0)))), 1) for k, v in old.items()}

    keys = ["route_id", "sample_id", "provider_id", "period"]
    test_new = new[new["period"] == "test"].merge(now[keys + ["capacity_mbps"]].rename(columns={"capacity_mbps": "cap_now"}), on=keys)
    p_new = np.array([caps[pid].get(t, caps[pid]["4G"]) for pid, t in zip(test_new["provider_id"], test_new["radio_technology"])])
    pred_new = p_new * _usable(test_new["quality_score"].to_numpy(float), floor, expo) * test_new["rest"].to_numpy(float)
    pred_now = test_new["cap_now"].to_numpy(float)
    meas = test_new["mbps"].to_numpy(float)
    both = (meas >= OUTAGE_MBPS) & (pred_now > 0) & (pred_new > 0)
    a, b = _tput_metrics(meas[both], pred_new[both]), _tput_metrics(meas[both], pred_now[both])
    outage = {"measured_outage_share": round(float((meas < OUTAGE_MBPS).mean()), 3),
              "agreement_now": round(float(((meas < OUTAGE_MBPS) == (pred_now <= 0)).mean()), 3),
              "agreement_trained": round(float(((meas < OUTAGE_MBPS) == (pred_new <= 0)).mean()), 3)}
    per_net = {}
    for pid in sorted(set(test_new["provider_id"])):
        m = both & (test_new["provider_id"].to_numpy() == pid)
        per_net[pid] = {"capacity_now": {k: float(v) for k, v in next(op for op in s0.operators if op["id"] == pid)["capacity_prior_mbps"].items()},
                        "capacity_trained": caps[pid], "own_fit": pid in net,
                        "radios_fitted": sorted(t for (p, t) in radio if p == pid),
                        "before": _tput_metrics(meas[m], pred_now[m]), "after": _tput_metrics(meas[m], pred_new[m])}
    out.update({"curve_exponent": expo, "curve_exponent_now": e0, "capacity": caps, "networks": per_net, "before": b, "after": a, "outage": outage})
    if not a.get("points"):
        out["reason"] = "no held-out point where both models predict a working link"
    elif a["mean_abs_log"] >= b["mean_abs_log"]:
        out["reason"] = f"held-out error not lower (mean |log ratio| {a['mean_abs_log']} against {b['mean_abs_log']} now)"
    else:
        out["adopted"] = True
    return out


# ---------------------------------------------------------------- the whole run and its file

def train(routes: list[TrainRoute], how: str = "auto", environment: bool | None = None, keep_signal: bool = False, log=print) -> dict:
    sp = split(routes, how)
    log(f"held out: {'measurements from ' + sp['test_from'] if sp['mode'] == 'date' else 'every third ' + str(sp['block_km']) + ' km of route'}")
    sig = signal_stage(routes, environment=environment, keep_existing=keep_signal, log=log)
    tput = throughput_stage(routes, sig, log=log)
    return {"split": sp, "signal": sig, "throughput": tput, "device": routes[0].settings.sim["vehicle"]["profile"],
            "routes": [r.settings.route_id for r in routes]}


def output_path(settings: Settings) -> Path:
    """The country's calibration file: the profile's national_calibration, else config/countries/<CC>/calibration.yaml."""
    rel = settings.sim["cellular"].get("national_calibration")
    if rel:
        return ROOT / rel
    return ROOT / "config" / "countries" / settings.country / "calibration.yaml"


def document(result: dict, prev: dict, files: list[Path], fmt: str, max_distance_m: float) -> dict:
    """The calibration file after this training: the stages adopted replace their sections, everything else stays."""
    doc = dict(prev or {})
    sig, tput = result["signal"], result["throughput"]
    today = datetime.date.today().isoformat()
    source = "Field measurements: " + ", ".join(Path(f).name for f in files)
    if sig.get("adopted"):
        for k in ("source", "file", "preset", "current_check", "five_g"):    # they described the calibration being replaced
            doc.pop(k, None)
        doc.update({
            "source": source, "fitted_on": today,
            "calibration": {k: sig["calibration"][k] for k in ("version", "section_km", "rsrp_input", "bias", "rsrp_map", "residual_std", "sections", "n_points")},
            "environment": sig["environment"], "apply_environment": True,
            "fit_period": sig.get("fit_period"), "test_period": sig.get("test_period"), "routes": result["routes"],
            "max_distance_m": max_distance_m, "points": sig["points"],
            "validation": {"calibrated": {"overall": sig["after"], "networks": sig["after_networks"]},
                           "uncalibrated": {"overall": sig["before"], "networks": sig["before_networks"]}},
        })
    if tput.get("adopted"):
        doc["capacity"] = {"networks": tput["capacity"], "curve_exponent": tput["curve_exponent"], "device": result["device"],
                           "fitted_on": today, "source": source, "points": tput["points"],
                           "validation": {"trained": tput["after"], "before": tput["before"], "outage": tput["outage"]}}
    stage = lambda st: {k: v for k, v in st.items() if k not in ("calibration", "before_networks", "after_networks")}
    doc["training"] = {"trained_on": today, "files": [Path(f).name for f in files], "format": fmt, "device": result["device"],
                       "routes": result["routes"], "split": result["split"], "max_distance_m": max_distance_m,
                       "signal": stage(sig), "throughput": stage(tput)}
    return doc


def write(doc: dict, out: Path) -> None:
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(HEADER + yaml.safe_dump(national._plain(doc), sort_keys=False, allow_unicode=True, width=140), encoding="utf-8")


def country_routes(country: str) -> list[str]:
    return [r["id"] for r in list_routes() if r["country"] == country]
