"""`tcs train` (tcs/train.py): reading any measurement layout, the held-out split, recovering a known network from
noisy measurements (signal offset, capacity, throughput curve), adopting only what helps, and applying the result when
settings load. Hermetic: an offline-built route and synthetic measurements."""
import copy
from types import SimpleNamespace

import numpy as np
import pandas as pd
import pytest
import yaml

from tcs import config
from tcs import train as tr
from tcs.config import load_settings
from tcs.model.cellular import cellular_observations
from tcs.pipeline.join_cells import candidate_cells, corridor_cells, serving_cells
from tcs.pipeline.join_coverage import coverage_prior
from tcs.pipeline.movement import movement
from tcs.pipeline.obstruction import enrich_terrain
from tcs.pipeline.sample_route import build_route
from tcs.sources.measurements import _throughput_scale, detect_format, load_measurements

# ---------------------------------------------------------------- reading

def test_a_generic_file_is_read_whatever_its_column_names(tmp_path):
    ops = load_settings(offline=True, route_id="krm_ffh_khb").operators
    f = tmp_path / "drive.csv"
    pd.DataFrame({"Date": ["2026-11-02", "2026-11-02", "2026-11-03"], "Time": ["08:00:01", "08:00:02", "09:10:00"],
                  "Lat": [50.38, 50.39, 50.40], "Lon": [8.09, 8.08, 8.07], "NetworkType": ["LTE", "NR", "LTE"],
                  "Operator": ["Telekom.de", "Vodafone.de", "o2 - de"], "RSRP": [-95, -101, -88], "DL_kbps": [24000, 51000, 800]}).to_csv(f, index=False)
    assert detect_format(f) == "generic"
    m = load_measurements(f, "generic", ops)
    assert m["provider_id"].tolist() == ["telekom", "vodafone", "o2"]
    assert m["throughput_mbps"].tolist() == [24.0, 51.0, 0.8]                         # kbit/s to Mbit/s, from the column's name
    assert m["timestamp"].iloc[0] == pd.Timestamp("2026-11-02 08:00:01", tz="UTC")     # date and time columns joined
    assert m["radio"].tolist() == ["LTE", "NR", "LTE"] and m["rsrp_dbm"].tolist() == [-95, -101, -88]


def test_german_column_names(tmp_path):
    ops = load_settings(offline=True, route_id="krm_ffh_khb").operators
    f = tmp_path / "fahrtlog.csv"
    pd.DataFrame({"Datum": ["2026-11-02"], "Uhrzeit": ["08:00:01"], "Breitengrad": [50.38], "Längengrad": [8.09],
                  "Netzbetreiber": ["Vodafone.de"], "RSRP": [-95], "Datenrate (kbit/s)": [24000]}).to_csv(f, index=False)
    m = load_measurements(f, detect_format(f), ops)
    assert m["longitude"].tolist() == [8.09] and m["provider_id"].tolist() == ["vodafone"] and m["throughput_mbps"].tolist() == [24.0]
    assert m["timestamp"].iloc[0] == pd.Timestamp("2026-11-02 08:00:01", tz="UTC")


def test_networks_are_found_by_mcc_and_mnc_where_no_name_matches(tmp_path):
    ops = load_settings(offline=True, route_id="krm_ffh_khb").operators       # German networks listed by PLMN
    f = tmp_path / "survey.csv"
    pd.DataFrame({"timestamp": ["2026-11-02T08:00:00Z"] * 3, "latitude": [50.4] * 3, "longitude": [8.1] * 3,
                  "mcc": [262, 262, 262], "mnc": [1, 2, 7], "download_mbps": [10, 20, 30]}).to_csv(f, index=False)
    m = load_measurements(f, "generic", ops)
    assert m["provider_id"].tolist() == ["telekom", "vodafone", "o2"] and m["throughput_mbps"].tolist() == [10, 20, 30]


def test_throughput_units():
    assert _throughput_scale("DL_kbps", None) == 1e-3 and _throughput_scale("Download (kbit/s)", None) == 1e-3
    assert _throughput_scale("throughput_bps", None) == 1e-6 and _throughput_scale("dl_mbps", None) == 1.0
    assert _throughput_scale("rate", "kbit/s") == 1e-3 and _throughput_scale("rate", "Mbps") == 1.0


# ---------------------------------------------------------------- the held-out split

def _route_rows(n, ts):
    samples = pd.DataFrame({"sample_id": np.arange(n), "distance_m": np.arange(n) * 500.0})
    rows = pd.DataFrame({"sample_id": np.arange(n), "provider_id": "a", "rsrp_dbm": -90.0, "throughput_mbps": 10.0, "timestamp": ts})
    return SimpleNamespace(samples=samples, rows=rows)


def test_split_by_date_where_the_measurements_span_several_days():
    days = pd.to_datetime(["2026-11-01", "2026-11-02", "2026-11-03", "2026-11-04", "2026-11-05"] * 40, utc=True)
    r = _route_rows(200, days)
    sp = tr.split([r], "auto")
    assert sp == {"mode": "date", "test_from": "2026-11-04"} and (r.rows["period"] == "fit").mean() == pytest.approx(0.6)
    assert tr.split([r], "2026-11-05")["test_from"] == "2026-11-05" and (r.rows["period"] == "test").mean() == pytest.approx(0.2)


def test_split_by_blocks_without_dates():
    r = _route_rows(300, pd.NaT)
    assert tr.split([r], "auto")["mode"] == "blocks"
    test = r.rows["period"].to_numpy() == "test"
    assert test.mean() == pytest.approx(1 / 3, abs=0.02)
    assert test[(r.samples["distance_m"] // 5000).astype(int) % 3 == 2].all()          # whole 5 km blocks held out


# ---------------------------------------------------------------- recovering a known network

@pytest.fixture(scope="module")
def built():
    s = load_settings(offline=True)
    s.route["sample_spacing_m"] = 500
    s.terrain["horizon_azimuths"] = 8
    s.terrain["horizon_reach_m"] = 1500
    b = build_route(s)
    b.samples = enrich_terrain(s, b)
    prior, b.samples = coverage_prior(s, b)
    cells = corridor_cells(s, b, b.samples)
    serving = serving_cells(s, b.samples, candidate_cells(s, b.samples, cells), cells)
    b.samples, _ = movement(s, b.samples, b.stations)
    return s, b.samples, prior, serving


TRUE_BIAS = {"ee": 0.05}
TRUE_SCALE = {"ee": 1.6, "o2": 0.7, "vodafone": 1.0, "three": 1.3}
TRUE_EXPONENT = 1.5


def _truth(s):
    t = copy.deepcopy(s)
    t.sim = copy.deepcopy(s.sim)
    t.networks = copy.deepcopy(s.networks)
    for op in t.operators:
        op["capacity_prior_mbps"] = {k: v * TRUE_SCALE[op["id"]] for k, v in op["capacity_prior_mbps"].items()}
    t.sim["cellular"]["throughput"]["curve_exponent"] = TRUE_EXPONENT
    return t, {"bias": TRUE_BIAS, "sections": {}, "rsrp_map": {}, "section_km": 10}


@pytest.fixture(scope="module")
def trained(built):
    s, samples, prior, serving = built
    dev = tr.as_device(s, tr.device_profile(s, "rooftop"))
    truth, cal = _truth(dev)
    obs = cellular_observations(truth, samples, prior, serving, calibration=cal)
    obs = obs[obs["provider_type"] == "cellular"]
    rng = np.random.default_rng(7)
    rows = []
    for k in range(3):                                         # three passes on different days
        m = obs[["sample_id", "provider_id", "signal_primary", "capacity_mbps"]].copy()
        m["rsrp_dbm"] = m["signal_primary"] + rng.normal(0, 3, len(m))
        m["throughput_mbps"] = m["capacity_mbps"] * rng.lognormal(0, 0.25, len(m))
        m["timestamp"] = pd.Timestamp("2026-11-02", tz="UTC") + pd.Timedelta(days=2 * k) + pd.to_timedelta(rng.integers(0, 3600, len(m)), unit="s")
        rows.append(m)
    rows = pd.concat(rows, ignore_index=True)[["sample_id", "provider_id", "rsrp_dbm", "throughput_mbps", "timestamp"]]
    r = tr.TrainRoute(dev, samples, prior, serving, rows)
    r.before = (tr.national.environment_of(dev), None)        # the model as it stands: uncalibrated, assumed capacities
    return dev, tr.train([r], how="auto", environment=False, log=lambda *_: None)


def test_training_recovers_the_signal_offset(trained):
    _, res = trained
    sig = res["signal"]
    assert res["split"]["mode"] == "date" and sig["adopted"], sig.get("reason")
    bias = sig["calibration"]["bias"]
    assert bias["ee"] == pytest.approx(TRUE_BIAS["ee"], abs=0.015)
    assert all(abs(v) < 0.015 for k, v in bias.items() if k != "ee")
    assert sig["after"]["mae_db"] < sig["before"]["mae_db"]


def test_training_recovers_capacity_and_the_throughput_curve(trained):
    dev, res = trained
    tp = res["throughput"]
    assert tp["adopted"], tp.get("reason")
    assert tp["curve_exponent"] == TRUE_EXPONENT
    now = {op["id"]: op["capacity_prior_mbps"] for op in dev.operators}
    for pid, scale in TRUE_SCALE.items():
        for radio in tp["networks"][pid]["radios_fitted"]:
            assert tp["capacity"][pid][radio] / now[pid][radio] == pytest.approx(scale, rel=0.08), (pid, radio)
    assert tp["after"]["mean_abs_log"] < tp["before"]["mean_abs_log"]
    assert abs(tp["after"]["bias_pct"]) < 5 and tp["after"]["within_2x"] > 0.95


def test_nothing_is_adopted_that_does_not_help(trained, built):
    s, samples, prior, serving = built
    dev = tr.as_device(s, tr.device_profile(s, "rooftop"))
    obs = cellular_observations(dev, samples, prior, serving)
    obs = obs[obs["provider_type"] == "cellular"]
    rng = np.random.default_rng(3)
    rows = obs[["sample_id", "provider_id"]].assign(rsrp_dbm=obs["signal_primary"].to_numpy() + rng.normal(0, 3, len(obs)),
                                                    throughput_mbps=obs["capacity_mbps"].to_numpy() * rng.lognormal(0, 0.25, len(obs)),
                                                    timestamp=pd.NaT)
    r = tr.TrainRoute(dev, samples, prior, serving, rows)
    r.before = (tr.national.environment_of(dev), None)
    res = tr.train([r], how="auto", environment=False, keep_signal=True, log=lambda *_: None)
    assert res["split"]["mode"] == "blocks"
    assert not res["signal"]["adopted"] and "kept" in res["signal"]["reason"]
    # measurements that match the model already: a refit may not beat it on the held-out blocks by chance alone
    tp = res["throughput"]
    assert tp["adopted"] == (tp["after"]["mean_abs_log"] < tp["before"]["mean_abs_log"])
    for pid in TRUE_SCALE:
        for radio in tp["networks"][pid]["radios_fitted"]:
            assert tp["capacity"][pid][radio] / tp["networks"][pid]["capacity_now"][radio] == pytest.approx(1.0, abs=0.06)


# ---------------------------------------------------------------- the file and its use

def test_the_trained_file_is_applied_when_settings_load(trained, tmp_path):
    dev, res = trained
    prev = {"calibration": {"bias": {"ee": 0.01}}, "five_g": {"x": 1}, "other": "kept"}
    doc = tr.document(res, prev, [tmp_path / "drive_log.csv"], "generic", 50.0)
    assert doc["other"] == "kept" and "five_g" not in doc                            # the replaced calibration's check goes with it
    assert doc["calibration"]["bias"]["ee"] == pytest.approx(TRUE_BIAS["ee"], abs=0.015)
    assert doc["capacity"]["curve_exponent"] == TRUE_EXPONENT and doc["training"]["files"] == ["drive_log.csv"]
    out = tmp_path / "calibration.yaml"
    tr.write(doc, out)
    assert "rsrp_dbm" not in out.read_text() or "measurements themselves are not kept" in out.read_text()
    assert yaml.safe_load(out.read_text())["capacity"]["networks"]["ee"]

    s = load_settings(offline=True)
    s.sim["cellular"]["national_calibration"] = str(out)                             # absolute: ROOT / abs is abs
    before = {op["id"]: dict(op["capacity_prior_mbps"]) for op in s.operators}
    config.apply_trained(s)
    assert s.sim["cellular"]["throughput"]["curve_exponent"] == TRUE_EXPONENT
    for op in s.operators:
        assert op["capacity_prior_mbps"] == {k: pytest.approx(v) for k, v in doc["capacity"]["networks"][op["id"]].items()}
        assert op["capacity_prior_mbps"] != before[op["id"]]
    assert s.sim["cellular"]["terrain"]["cutting_penalty_max"] == doc["environment"]["cutting_penalty_max"]


def test_rail_terms_apply_only_where_the_file_says_so(tmp_path):
    out = tmp_path / "calibration.yaml"
    out.write_text(yaml.safe_dump({"environment": {"cutting_penalty_max": 0.99, "cutting_full_depth_m": 3, "portal_decay_m": 10, "tunnel_floor": 0.0}}))
    s = load_settings(offline=True)
    s.sim["cellular"]["national_calibration"] = str(out)
    was = s.sim["cellular"]["terrain"]["cutting_penalty_max"]
    config.apply_trained(s)                                    # GB's calibrate-national file: simulation.yaml carries its terms
    assert s.sim["cellular"]["terrain"]["cutting_penalty_max"] == was


def test_the_country_file_is_its_own():
    assert tr.output_path(load_settings(offline=True, route_id="krm_ffh_khb")).as_posix().endswith("config/countries/DE/calibration.yaml")
    assert tr.output_path(load_settings(offline=True)).as_posix().endswith("config/calibration.yaml")
    with pytest.raises(ValueError, match="unknown device"):
        tr.device_profile(load_settings(offline=True), "toaster")
