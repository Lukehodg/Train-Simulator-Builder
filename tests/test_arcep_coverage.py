"""sources/arcep_coverage.py: the French networks' 4G maps (ARCEP) as the coverage prior where a German route runs on
into France, on small made-up maps and grids; and the track search's look round a leg reaching a line that leaves a
station well off the straight leg."""
from types import SimpleNamespace

import numpy as np
import pandas as pd
import pytest

from tcs.sources import arcep_coverage as ac
from tcs.sources.base import SourceUnavailable

rasterio = pytest.importorskip("rasterio")


def _grid(path, levels: dict[str, np.ndarray], origin=(800_000.0, 6_700_000.0), res=50.0):
    """A small 4-band grid like `build`'s, its top-left at origin (Lambert-93)."""
    from rasterio.transform import from_origin

    first = next(iter(levels.values()))
    h, w = first.shape
    with rasterio.open(path, "w", driver="GTiff", width=w, height=h, count=4, dtype="uint8", crs="EPSG:2154",
                       transform=from_origin(origin[0], origin[1], res, res)) as ds:
        for band, code in enumerate(ac.NETWORKS, start=1):
            ds.write(levels.get(code, np.zeros((h, w), np.uint8)).astype(np.uint8), band)
            ds.set_band_description(band, code)
    return path


def _lonlat(x, y):
    from pyproj import Transformer

    return Transformer.from_crs(2154, 4326, always_xy=True).transform(np.asarray(x, float), np.asarray(y, float))


def test_a_gap_between_french_samples_is_france_but_not_one_at_the_border():
    lv = np.zeros((9, 4), np.uint8)
    lv[[0, 1, 4, 5], 0] = 3                    # covered, a 2-sample gap, covered, then nothing to the end
    d = np.arange(9) * 1000.0
    fr = ac.in_france(lv, d)
    assert fr.tolist() == [True, True, True, True, True, True, False, False, False]
    assert ac.in_france(lv, d, gap_max_m=2000.0)[2:4].tolist() == [False, False]   # a gap longer than allowed is not


def test_levels_are_read_under_each_point_and_zero_outside_the_grid(tmp_path):
    of = np.zeros((4, 6), np.uint8); of[:, :3] = 3; of[:, 3:] = 1
    free = np.full((4, 6), 2, np.uint8)
    g = _grid(tmp_path / "fr_4g_2026_T3.tif", {"OF": of, "FREE": free})
    lon, lat = _lonlat([800_025, 800_275, 700_000], [6_699_975, 6_699_975, 6_699_975])   # cell (0,0), cell (0,5), far west
    lv = ac.levels_at(g, lon, lat)
    assert lv.tolist() == [[3, 0, 0, 2], [1, 0, 0, 2], [0, 0, 0, 0]]


def test_a_grid_of_other_networks_is_refused(tmp_path):
    from rasterio.transform import from_origin

    with rasterio.open(tmp_path / "x.tif", "w", driver="GTiff", width=2, height=2, count=1, dtype="uint8", crs="EPSG:2154",
                       transform=from_origin(0, 0, 50, 50)) as ds:
        ds.write(np.zeros((2, 2), np.uint8), 1)
    with pytest.raises(SourceUnavailable):
        ac.levels_at(tmp_path / "x.tif", [2.0], [47.0])


def test_the_better_level_wins_where_a_networks_levels_overlap(tmp_path):
    gpd = pytest.importorskip("geopandas")
    from rasterio.transform import from_origin
    from shapely.geometry import box

    df = gpd.GeoDataFrame({"niveau": ["CL", "TBC", "BC", "BC"], "usage": ["data", "data", "data", "voix"]},
                          geometry=[box(0, 0, 300, 200), box(0, 0, 100, 200), box(100, 0, 200, 200), box(200, 0, 300, 200)], crs=2154)
    df.to_file(tmp_path / "x.gpkg", layer="couverture", driver="GPKG")
    out = np.zeros((4, 6), np.uint8)
    ac.rasterise(tmp_path / "x.gpkg", out, from_origin(0, 200, 50, 50))
    # TBC over CL, BC over CL, and the voice-only polygon left out (only data coverage counts)
    assert out[0].tolist() == [3, 3, 2, 2, 1, 1]


def test_the_latest_complete_edition_is_taken_from_the_file_list(monkeypatch):
    names = [f"{e}_couv_Metropole_{n}_4G_data.gpkg.7z" for e in ("2026_T2", "2026_T3") for n in ac.NETWORKS]
    names = [n for n in names if n != "2026_T3_couv_Metropole_FREE_4G_data.gpkg.7z"] + ["2026_T3_couv_Metropole_OF_2G_voix.gpkg.7z"]

    class R:
        text = "".join(f'<a href="{n}">{n}</a>' for n in names)

        def raise_for_status(self):
            pass

    monkeypatch.setattr(ac.requests, "get", lambda *a, **k: R())
    edition, urls = ac.latest()
    assert edition == "2026_T2"                                    # T3 lacks Free's map: not complete yet
    assert set(urls) == set(ac.NETWORKS) and urls["OF"].startswith(ac.LISTING)


def test_each_german_network_takes_the_best_partner_level_placed_by_the_site_estimate(tmp_path):
    shared = tmp_path / "shared" / "arcep"; shared.mkdir(parents=True)
    of = np.zeros((1, 10), np.uint8); of[0, :4] = 3; of[0, 4:6] = 1          # TBC, then limited, then none
    bouy = np.zeros((1, 10), np.uint8); bouy[0, 4:6] = 2                    # good where Orange is limited
    _grid(shared / "fr_4g_2026_T3.tif", {"OF": of, "BOUY": bouy})
    x = 800_025 + 50 * np.arange(12)                                        # 10 cells across the grid, then 2 off it
    lon, lat = _lonlat(x, np.full(12, 6_699_975))
    samples = pd.DataFrame({"sample_id": np.arange(12), "longitude": lon, "latitude": lat, "distance_m": 50.0 * np.arange(12)})
    settings = SimpleNamespace(operators=[{"id": "telekom"}, {"id": "o2"}],
                               networks={"arcep": {"partners": {"o2": ["OF"]}}})
    site = pd.DataFrame({"sample_id": np.arange(12), "provider_id": "telekom", "prior_score": 0.99, "source": "opencellid_sites_roaming"})
    rows = ac.arcep_prior(settings, samples, tmp_path / "route", site=site)
    assert set(rows["source"]) == {ac.SOURCE}
    tk = rows[rows["provider_id"] == "telekom"].set_index("sample_id")["prior_score"]
    o2 = rows[rows["provider_id"] == "o2"].set_index("sample_id")["prior_score"]
    assert sorted(tk.index) == list(range(6))                               # the 4 uncovered at the end are not in France
    assert tk[0] == pytest.approx(0.92) and tk[4] == pytest.approx(0.82)     # the site estimate held at the top of the band
    assert o2[0] == pytest.approx(0.78) and o2[4] == pytest.approx(0.32)     # no estimate: the band's default; Orange only


def test_no_grid_means_the_roaming_estimate_stays(tmp_path):
    settings = SimpleNamespace(operators=[{"id": "telekom"}], networks={"arcep": {}})
    samples = pd.DataFrame({"sample_id": [0], "longitude": [5.0], "latitude": [47.0], "distance_m": [0.0]})
    with pytest.raises(SourceUnavailable):
        ac.arcep_prior(settings, samples, tmp_path / "route")


def test_the_look_round_a_leg_reaches_a_line_that_leaves_the_station_well_off_it():
    """Chalon-sur-Saône - Besançon TGV: the line leaves Chalon north-west through Rully (12 km off the straight leg, by
    the station) and Chagny for Dijon; the ellipse alone narrowed to nothing there."""
    from shapely.geometry import Point

    from tcs.geo import Projector, local_crs
    from tcs.sources import osm_route

    proj = Projector(local_crs(6.5, 47.5, "DE"))
    cha, bes = proj.to_xy(4.843479, 46.781622), proj.to_xy(5.953613, 47.307215)
    for spread, off in osm_route.LEG_LOOKS:
        shape = osm_route._leg_shape(cha, bes, 8000, spread, off)
        for lon, lat in ((4.745, 46.875), (4.7535, 46.9113), (4.770, 46.977), (5.0272, 47.3235)):   # Rully, Chagny, Meursault, Dijon
            assert shape.contains(Point(proj.to_xy(lon, lat)))
