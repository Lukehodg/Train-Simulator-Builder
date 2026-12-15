"""Germany: the country profile (config/countries/DE), the Frankfurt–Köln route file with its own station positions,
track and tunnels, and the BNetzA Mobilfunk-Monitoring prior (tile maths, tile cache, technology bands). Hermetic: no
network."""
import io
from types import SimpleNamespace

import numpy as np
import pandas as pd
import pytest

from tcs.config import load_settings
from tcs.sources import bnetza_coverage as bn
from tcs.sources.base import SourceUnavailable

DE_ROUTE = "krm_ffh_khb"


def test_de_profile_replaces_gb_inputs():
    s = load_settings(offline=True, route_id=DE_ROUTE)
    assert s.country == "DE" and not s.is_gb
    assert [op["id"] for op in s.operators] == ["telekom", "vodafone", "o2"]
    assert [op["bnetza_id"] for op in s.operators] == ["DT", "VF", "TF"]
    assert s.country_profile["bnetza_prior"] and s.country_profile["stations"] == "route_file"
    assert s.sim["cellular"]["national_calibration"] == "config/countries/DE/calibration.yaml"   # its own, from `tcs train`, never GB's
    assert s.sim["cellular"]["measured_corrections"] is None
    assert s.sim["presets"]["edge_rail_fleet_connect"]["fitted_networks"] == ["telekom", "vodafone", "o2"]
    assert s.terrain["source"] == "copernicus_glo30"


def test_de_route_builds_offline_from_its_file_with_its_stations_and_tunnels():
    from tcs.pipeline.sample_route import build_route

    s = load_settings(offline=True, route_id=DE_ROUTE)
    s.route["sample_spacing_m"] = 200
    b = build_route(s)
    assert b.geometry_source == "file" and not b.warnings
    assert list(b.stations["crs"]) == ["FFH", "FFL", "LMS", "MTB", "SIB", "KMD", "KHB"]
    km = b.stations.set_index("crs")["distance_m"] / 1000
    assert km["FFH"] < 0.5 and abs(km["SIB"] - 155.1) < 1 and abs(km["KHB"] - 180.4) < 1
    tun = b.samples[b.samples["in_tunnel"]]
    sw = tun.loc[tun["tunnel_name"] == "Schulwald-Tunnel", "distance_m"] / 1000
    assert len(sw) and 30 < sw.min() and sw.max() < 35.5                # 4.5 km, by its DLM250 portals
    assert 35 < b.samples["in_tunnel"].mean() * 180.4 < 50               # about 44 km of the line is in tunnel


def test_tile_scheme_locates_points_from_the_service_origin():
    ti = {"rows": 256, "origin": {"x": -5120900.0, "y": 900709927374.099}, "spatialReference": {"wkid": 102099, "latestWkid": 25832},
          "lods": [{"level": 5, "resolution": 39.6875793751587}, {"level": 6, "resolution": 19.843789687579378}]}
    t = bn.TileScheme.from_service({"tileInfo": ti}, 6)
    span = 256 * t.res
    x = np.array([t.ox + 3 * span + 10.5 * t.res, t.ox + 0.25 * t.res])
    y = np.array([t.oy - 7 * span - 200.5 * t.res, t.oy - 0.25 * t.res])
    row, col, pr, pc = t.locate(x, y)
    assert row.tolist() == [7, 0] and col.tolist() == [3, 0] and pr.tolist() == [200, 0] and pc.tolist() == [10, 0]
    with pytest.raises(SourceUnavailable):
        bn.TileScheme.from_service({"tileInfo": {**ti, "spatialReference": {"wkid": 3857}}}, 6)
    with pytest.raises(SourceUnavailable):
        bn.TileScheme.from_service({"tileInfo": ti}, 9)


class _Reply:
    def __init__(self, status_code, content=b""):
        self.status_code, self.content = status_code, content


def test_tiles_remember_missing_tiles_and_read_cached_ones_offline(tmp_path):
    from PIL import Image

    t = bn._Tiles("https://tiles.invalid/services", tmp_path)
    calls = []
    t.http.get = lambda url, timeout: calls.append(url) or _Reply(404)
    assert t.alpha("DT_Tech5G", 6, 1, 2) is None and (tmp_path / "DT_Tech5G" / "6" / "1_2.none").exists()
    assert t.alpha("DT_Tech5G", 6, 1, 2) is None and len(calls) == 1      # a missing tile is remembered, not re-read

    img = Image.new("RGBA", (256, 256), (0, 0, 0, 0))
    img.putpixel((5, 7), (226, 0, 116, 191))                              # one covered pixel at row 7, column 5
    buf = io.BytesIO()
    img.save(buf, "PNG")
    t.http.get = lambda url, timeout: _Reply(200, buf.getvalue())
    a = t.alpha("DT_Tech4G", 6, 3, 4)
    assert a.shape == (256, 256) and a[7, 5] == 191 and a[0, 0] == 0

    off = bn._Tiles("https://tiles.invalid/services", tmp_path, offline=True)
    assert off.alpha("DT_Tech4G", 6, 3, 4)[7, 5] == 191
    with pytest.raises(SourceUnavailable):
        off.alpha("DT_Tech4G", 6, 9, 9)


def _settings():
    ops = [{"id": "telekom", "name": "Telekom", "bnetza_id": "DT"}, {"id": "vodafone", "name": "Vodafone", "bnetza_id": "VF"},
           {"id": "other", "name": "Not in the monitoring"}]
    return SimpleNamespace(networks={"bnetza": {}}, offline=True, operators=ops)


def _samples(n=8):
    return pd.DataFrame({"sample_id": np.arange(n), "longitude": np.linspace(7.0, 8.0, n), "latitude": np.full(n, 50.5)})


def test_bnetza_prior_holds_each_sample_in_its_best_technologys_band(monkeypatch, tmp_path):
    cover = {"DT": {"5G": [0, 1], "4G": [0, 1, 2, 3], "2G": [0, 1, 2, 3, 4, 5]}, "VF": {"5G": [], "4G": [], "2G": []}}

    def fake_covered(tiles, layer, x, y, level, min_alpha):
        net, tech = layer.split("_Tech")
        out = np.zeros(len(x), dtype=bool)
        out[cover[net][tech]] = True
        return out, 1

    monkeypatch.setattr(bn, "covered", fake_covered)
    site = pd.DataFrame({"sample_id": np.arange(8), "provider_id": "telekom", "prior_score": [0.99, 0.6, 0.99, 0.2, 0.5, 0.05, 0.5, np.nan]})
    p = bn.bnetza_prior(_settings(), _samples(), tmp_path / "raw" / "route", site=site)
    assert set(p["provider_id"]) == {"telekom", "vodafone"} and (p["source"] == bn.SOURCE).all()
    dt = p[p["provider_id"] == "telekom"].set_index("sample_id")
    # 5G band 0.50-0.90, 4G 0.45-0.85, 2G 0.10-0.30, none 0.02-0.12; a sample without a site estimate takes its band's default
    assert np.round(dt["prior_score"].astype(float), 2).tolist() == [0.90, 0.60, 0.85, 0.45, 0.30, 0.10, 0.12, 0.06]
    assert dt["level_5g"].tolist() == [2, 2, 0, 0, 0, 0, 0, 0] and dt["level_4g"].tolist() == [2, 2, 2, 2, 0, 0, 0, 0]
    assert dt["radio_technology"].tolist()[:3] == ["5G", "5G", "4G"]
    vf = p[p["provider_id"] == "vodafone"]
    assert np.allclose(vf["prior_score"], 0.06)                           # no site rows: the "none" default throughout


def test_bnetza_prior_refuses_a_network_with_no_tiles_at_all(monkeypatch, tmp_path):
    monkeypatch.setattr(bn, "covered", lambda tiles, layer, x, y, level, min_alpha: (np.zeros(len(x), dtype=bool), 0))
    with pytest.raises(SourceUnavailable, match="no coverage tiles"):
        bn.bnetza_prior(_settings(), _samples(), tmp_path / "raw" / "route")
