"""DB Fernverkehr's lines (scripts/db_routes.py, config/routes/*.yaml with `country: DE`) and roaming abroad
(tcs/roaming.py): which samples are outside Germany, the local networks' cells the German SIMs roam on there, and the
coverage prior, confidence and in-tunnel coverage that follow. Hermetic: no network."""
import dataclasses
import importlib.util
import io
import zipfile
from pathlib import Path
from types import SimpleNamespace

import numpy as np
import pandas as pd
import pytest
import yaml

from tcs import roaming
from tcs.config import ROOT, list_routes, load_settings

CROSS_BORDER = "ice79_frankfurt_bruxelles"


def _db_routes():
    spec = importlib.util.spec_from_file_location("db_routes", ROOT / "scripts" / "db_routes.py")
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


# ---- the generated route files ---------------------------------------------------------------------------------------

def test_generated_db_routes_are_complete():
    """Every generated DB line: positions for every station, its calls in order, codes unique, abroad stations named."""
    gen = [r for r in list_routes() if r["country"] == "DE" and r["id"] != "krm_ffh_khb"]
    assert len(gen) >= 60
    s = load_settings(offline=True, route_id=CROSS_BORDER)
    area = roaming._area(str(roaming.home_area_path(s)))
    for r in gen:
        route = yaml.safe_load(open(r["file"], encoding="utf-8"))["route"]
        codes = [st["crs"] for st in route["stations"]]
        assert all(isinstance(c, str) and len(c) == 3 for c in codes), r["id"]          # never a YAML word (OFF -> false)
        assert len(set(codes)) == len(codes) and all("lat" in st and "lon" in st for st in route["stations"]), r["id"]
        stops = [st["crs"] for st in route["stations"] if st["stop"]]
        assert list(route["timetable"]["calls"]) == stops, r["id"]                    # passed stations have no call
        assert route["stations"][0]["stop"] and route["stations"][-1]["stop"], r["id"]
        assert route["origin_crs"] == codes[0] and route["destination_crs"] == codes[-1], r["id"]
        assert route["geometry"]["source"] == "osm" and route["country"] == "DE", r["id"]
        times = list(route["timetable"]["calls"].values())
        assert all(len(t) == 5 and t[2] == ":" for t in times), r["id"]
        # the stations it calls abroad are the ones outside Germany's outline
        import shapely
        lon = np.array([st["lon"] for st in route["stations"]]); lat = np.array([st["lat"] for st in route["stations"]])
        out = [c for c, inside in zip(codes, shapely.contains_xy(area, lon, lat)) if not inside]
        assert out == list(route.get("abroad") or []), r["id"]
    ids = {r["id"] for r in gen}
    assert {"ice79_frankfurt_bruxelles", "ice22_stuttgart_kiel", "ec95_rzepin_berlin"} <= ids


def test_clean_names_read_like_the_station_boards():
    m = _db_routes()
    assert m.clean_name("Hauptbahnhof", "Köln Hbf") == "Köln Hbf"
    assert m.clean_name("Bahnhof, Kassel-Wilhelmshöhe", None) == "Kassel-Wilhelmshöhe"
    assert m.clean_name("Mannheim, Hauptbahnhof", None) == "Mannheim Hbf"
    assert m.clean_name("Berlin Hbf (tief)", None) == "Berlin Hbf"
    assert m.place("Ostseebad Binz") == "binz" and m.place("Frankfurt(Main)Hbf") == "frankfurt"
    assert len(set(m.codes(["Köln Hbf", "Köln Messe/Deutz", "Köln/Bonn Flughafen"]))) == 3
    assert m.codes(["Offenburg"]) != ["OFF"]


def _feed():
    """Two trains of a line on one Wednesday: the longer has a replacement-bus stop, so the shorter one is taken; a
    border timing point is dropped and a platform's position is its station's."""
    files = {
        "agency.txt": "agency_id,agency_name\nb,DB Fernverkehr AG\n",
        "routes.txt": "route_id,agency_id,route_short_name\nr1,b,ICE 99\n",
        "calendar.txt": "service_id,monday,tuesday,wednesday,thursday,friday,saturday,sunday,start_date,end_date\n"
                        "s1,0,0,1,0,0,0,0,20270113,20270113\n",
        "trips.txt": "route_id,service_id,trip_id\nr1,s1,t_bus\nr1,s1,t_train\n",
        "stops.txt": "stop_id,stop_name,stop_lat,stop_lon,parent_station\n"
                     "A,Köln Hbf,50.943,6.959,\nA1,Köln Hbf Gl. 4,50.944,6.960,A\nB,Aachen Hbf,50.768,6.091,\n"
                     "G,Aachen(Gr),50.75,6.02,\nC,Liège-Guillemins,50.624,5.566,\nX,Düren ZOB EV,50.80,6.48,\n",
        "stop_times.txt": "trip_id,arrival_time,departure_time,stop_id,stop_sequence\n"
                          "t_bus,08:00:00,08:00:00,A,1\nt_bus,08:20:00,08:21:00,X,2\nt_bus,08:40:00,08:41:00,B,3\n"
                          "t_bus,08:50:00,08:50:00,G,4\nt_bus,09:10:00,09:10:00,C,5\n"
                          "t_train,09:00:00,09:05:00,A1,1\nt_train,09:40:00,09:42:00,B,2\nt_train,09:50:00,09:50:00,G,3\n"
                          "t_train,10:10:00,10:12:00,C,4\n",
    }
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as z:
        for n, text in files.items():
            z.writestr(n, text)
    return buf.getvalue()


def test_representative_train_skips_bus_replacements_and_border_points():
    m = _db_routes()
    feed = m.load(_feed())
    days = m.service_days(feed)
    assert days[0][0] == pd.Timestamp("2027-01-13").date() and not days[1][1]        # the one day it runs, busiest first
    r = m.representative(feed, ["r1"], days[0][1])
    assert r["trip"] == "t_train" and r["names"] == ["Köln Hbf", "Aachen Hbf", "Liège-Guillemins"]
    assert r["times"] == ["09:05", "09:42", "10:10"]                    # departures, and the arrival at the end
    assert r["lat"][0] == pytest.approx(50.943)                       # the station's position, not platform 4's
    assert m.in_germany(np.array(r["lon"]), np.array(r["lat"])).tolist() == [True, True, False]


def _zip(files: dict[str, str]) -> bytes:
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as z:
        for n, text in files.items():
            z.writestr(n, text)
    return buf.getvalue()


def _neighbour():
    """A neighbour's feed: the same ICE running on from Arnhem to Amsterdam (calling at Oberhausen and Arnhem at the
    German feed's times), a local train at Arnhem at the same time, and a train leaving Hengelo just after one arrives."""
    return _zip({
        "routes.txt": "route_id,agency_id,route_short_name,route_long_name,route_type\nice,NSI,ICE,x,2\nloc,NS,SPR,x,2\nic,NSI,IC,x,2\n",
        "trips.txt": "route_id,service_id,trip_id\nice,wk,t1\nloc,wk,t2\nic,wk,t3\nice,we,t4\n",
        "calendar_dates.txt": "service_id,date,exception_type\nwk,20270113,1\nwe,20270116,1\n",
        "stops.txt": "stop_id,stop_name,stop_lat,stop_lon,parent_station\nob,Oberhausen Hbf,51.475,6.851,\nar,Arnhem Centraal,51.985,5.899,\n"
                     "ut,Utrecht Centraal,52.089,5.110,\nam,Amsterdam Centraal,52.379,4.900,\nhg,Hengelo,52.262,6.794,\n"
                     "ap,Apeldoorn,52.209,5.970,\n",
        "stop_times.txt": "trip_id,arrival_time,departure_time,stop_id,stop_sequence\n"
                          "t1,10:00:00,10:01:00,ob,1\nt1,11:00:00,11:02:00,ar,2\nt1,11:30:00,11:31:00,ut,3\nt1,12:00:00,12:00:00,am,4\n"
                          "t2,11:00:00,11:01:00,ar,1\nt2,11:20:00,11:20:00,ap,2\n"
                          "t3,14:10:00,14:12:00,hg,1\nt3,14:40:00,14:41:00,ap,2\nt3,15:30:00,15:30:00,am,3\n"
                          "t4,10:00:00,10:01:00,ob,1\nt4,11:00:00,11:02:00,ar,2\nt4,11:30:00,11:31:00,ut,3\nt4,13:00:00,13:00:00,am,4\n",
    })


def test_trains_the_german_feed_stops_at_the_border_run_on_from_the_neighbours_feed():
    m = _db_routes()
    day = pd.Timestamp("2027-01-13").date()
    nl = {"NL": m.foreign_feed(_neighbour(), {"agencies": {"NSI"}})}
    to_arnhem = {"names": ["Köln Hbf", "Oberhausen Hbf", "Arnhem Centraal"], "lat": [50.943, 51.475, 51.985], "lon": [6.959, 6.851, 5.899],
                 "times": ["09:00", "10:01", "11:00"]}
    r, notes = m.continuation(to_arnhem, day, nl)
    assert r["names"] == ["Köln Hbf", "Oberhausen Hbf", "Arnhem Centraal", "Utrecht Centraal", "Amsterdam Centraal"]
    assert r["times"] == ["09:00", "10:01", "11:02", "11:31", "12:00"]       # Arnhem is now a departure; Saturday's train is not taken
    assert len(notes) == 1 and notes[0].startswith("on to Amsterdam Centraal")
    late = {**to_arnhem, "times": ["09:00", "10:09", "11:08"]}                # another train: no match, and the local is no ICE
    assert m.continuation(late, day, nl)[0]["names"] == to_arnhem["names"]
    to_hengelo = {"names": ["Berlin Hbf", "Bad Bentheim", "Hengelo"], "lat": [52.525, 52.307, 52.262], "lon": [13.369, 7.159, 6.794],
                  "times": ["10:00", "13:40", "13:55"]}
    r, notes = m.continuation(to_hengelo, day, nl)        # a train the neighbour's feed starts at the border: not followed,
    assert r == to_hengelo and notes == []                  # since the next one out cannot be told from the one it becomes



def _line():
    """Kassel - Frankfurt, as the German feed has it: our ICE runs non-stop in 90 min; another ICE stops at Fulda (46 km
    off the straight line) in 95 min, and an IC stops at Marburg and Gießen on the old line beside it in 140 min."""
    return _zip({
        "agency.txt": "agency_id,agency_name\nb,DB Fernverkehr AG\n",
        "routes.txt": "route_id,agency_id,route_short_name\nr,b,ICE 20\n",
        "calendar.txt": "service_id,monday,tuesday,wednesday,thursday,friday,saturday,sunday,start_date,end_date\n"
                        "s,0,0,1,0,0,0,0,20270113,20270113\n",
        "trips.txt": "route_id,service_id,trip_id\nr,s,ice\nr,s,via_fulda\nr,s,ic\n",
        "stops.txt": "stop_id,stop_name,stop_lat,stop_lon,parent_station\n"
                     "K,Kassel-Wilhelmshöhe,51.313,9.447,\nF,Frankfurt(Main)Hbf,50.107,8.663,\nFU,Fulda,50.555,9.684,\n"
                     "M,Marburg Hauptbahnhof,50.819,8.774,\nG,Gießen Bahnhof,50.579,8.663,\n",
        "stop_times.txt": "trip_id,arrival_time,departure_time,stop_id,stop_sequence\n"
                          "ice,10:00:00,10:00:00,K,1\nice,11:30:00,11:30:00,F,2\n"
                          "via_fulda,12:00:00,12:00:00,K,1\nvia_fulda,12:30:00,12:32:00,FU,2\nvia_fulda,13:35:00,13:35:00,F,3\n"
                          "ic,14:00:00,14:00:00,K,1\nic,14:50:00,14:52:00,M,2\nic,15:10:00,15:12:00,G,3\nic,16:20:00,16:20:00,F,4\n",
    })


def test_a_long_leg_without_a_stop_passes_the_stations_other_trains_stop_at_on_the_same_line(tmp_path, monkeypatch):
    """The track search looks for the line near the straight line between stations: Kassel - Frankfurt runs by Fulda,
    46 km off it, and was drawn straight. Fulda, from the fastest train that stops on the way, is passed (stop false)
    and leads the search along the real line; the IC on the old line by Marburg and Gießen is too slow to be the same line."""
    m = _db_routes()
    feed = m.load(_line())
    tables = [m.by_trip(m.stop_table(feed))]
    r = {"names": ["Kassel-Wilhelmshöhe", "Frankfurt(Main)Hbf"], "lat": [51.313, 50.107], "lon": [9.447, 8.663], "times": ["10:00", "11:30"]}
    out, legs = m.passing(r, tables)
    assert legs == 1 and out["names"] == ["Kassel-Wilhelmshöhe", "Fulda", "Frankfurt(Main)Hbf"]
    assert out["stop"] == [True, False, True] and out["times"] == ["10:00", None, "11:30"]
    slow = {**r, "times": ["10:00", "12:20"]}                      # a train as slow as the IC: the IC's stations are on its line
    assert m.passing(slow, tables)[0]["names"] == ["Kassel-Wilhelmshöhe", "Fulda", "Frankfurt(Main)Hbf"]   # but the fastest wins
    short = {"names": ["Fulda", "Frankfurt(Main)Hbf"], "lat": [50.555, 50.107], "lon": [9.684, 8.663], "times": ["12:32", "13:35"]}
    assert m.passing(short, tables) == ({**short, "stop": [True, True]}, 0)     # no train stops in between: left as it is
    # the route file: Fulda is a station passed, with no call
    monkeypatch.setattr(m, "ROOT", tmp_path)
    (tmp_path / "config" / "routes").mkdir(parents=True)
    path = m.write("ICE 20", out, [False, False, False], 190.0, pd.Timestamp("2027-01-13").date(), "test")
    route = yaml.safe_load(path.read_text(encoding="utf-8"))["route"]
    assert [s["stop"] for s in route["stations"]] == [True, False, True]
    assert list(route["timetable"]["calls"]) == [route["stations"][0]["crs"], route["stations"][2]["crs"]]


def test_flixtrain_names_read_like_the_station_boards():
    m = _db_routes()
    assert m.clean_name("Bremen Central Station (FlixTrain)", None) == "Bremen Hbf"
    assert m.clean_name("Diepholz (FlixTrain)", None) == "Diepholz"

# ---- roaming ----------------------------------------------------------------------------------------------------------

def test_samples_outside_germany_are_abroad():
    s = load_settings(offline=True, route_id=CROSS_BORDER)
    lon, lat = np.array([8.66, 6.09, 5.57, 4.34]), np.array([50.11, 50.77, 50.62, 50.84])     # Frankfurt, Aachen, Liège, Brussels
    assert roaming.abroad(s, lon, lat).tolist() == [False, False, True, True]
    assert roaming.roaming_mccs(s, lon[2:], lat[2:]) == [204, 206, 208]                        # Belgium (and the boxes it overlaps)
    assert 206 in roaming.all_roaming_mccs(s) and 262 not in roaming.all_roaming_mccs(s)
    gb = load_settings(offline=True)                                                           # no home_area: never abroad
    assert not roaming.abroad(gb, lon, lat).any()


def _cells(rows):
    return pd.DataFrame(rows, columns=["mcc", "net", "area", "cell", "radio", "lon", "lat", "x", "y", "samples"])


def test_local_cells_abroad_are_roamed_on_by_every_home_network():
    from tcs.sources.opencellid import _normalise

    s = load_settings(offline=True, route_id=CROSS_BORDER)
    df = _cells([[262, 1, 10, 1, "LTE", 6.9, 50.9, 0, 0, 5],          # Telekom in Germany
                 [262, 99, 10, 2, "LTE", 6.9, 50.9, 0, 0, 5],         # a German MNC no network here has: dropped
                 [206, 1, 20, 3, "NR", 5.5, 50.6, 100, 0, 5]])        # Proximus in Belgium: every German network roams on it
    out = _normalise(df, s, None)
    home = out[~out["roaming"]]
    assert home["cell_key"].tolist() == ["262-1-10-1"] and home["provider_id"].tolist() == ["telekom"]
    away = out[out["roaming"]]
    assert sorted(away["provider_id"]) == ["o2", "telekom", "vodafone"]
    assert away["cell_key"].is_unique and set(away["cell_key"].str.split("@").str[0]) == {"206-1-20-3"}


def test_roaming_cells_serve_only_samples_abroad():
    from tcs.pipeline.join_cells import candidate_cells

    s = load_settings(offline=True, route_id=CROSS_BORDER)
    samples = pd.DataFrame({"sample_id": [0, 1], "x": [0.0, 0.0], "y": [0.0, 0.0], "abroad": [False, True]})
    cells = pd.DataFrame({"cell_key": ["home", "local@telekom"], "provider_id": ["telekom", "telekom"], "radio": ["LTE", "LTE"],
                          "x": [5000.0, 100.0], "y": [0.0, 0.0], "samples": [3, 3], "roaming": [False, True]})
    c = candidate_cells(s, samples, cells)
    assert set(c.loc[c["sample_id"] == 0, "cell_key"]) == {"home"}
    assert c.loc[c["sample_id"] == 1].sort_values("dist_m")["cell_key"].tolist() == ["local@telekom", "home"]


def _bundle(n=10):
    x = np.arange(n) * 1000.0
    return SimpleNamespace(samples=pd.DataFrame({
        "sample_id": np.arange(n), "x": x, "y": np.zeros(n), "distance_m": x, "longitude": np.linspace(6.3, 5.9, n),
        "latitude": np.full(n, 50.7), "urban_density": np.zeros(n), "abroad": np.arange(n) >= 6}))


def _live_cells():
    rows = []
    for op in ("telekom", "vodafone", "o2"):
        rows.append({"cell_key": f"de-{op}", "provider_id": op, "radio": "LTE", "x": 1000.0, "y": 200.0, "samples": 3,
                     "source": "opencellid", "roaming": False})
        rows.append({"cell_key": f"be@{op}", "provider_id": op, "radio": "LTE", "x": 8000.0, "y": 200.0, "samples": 3,
                     "source": "opencellid", "roaming": True})
    return pd.DataFrame(rows)


def test_prior_abroad_is_the_roaming_estimate_and_at_home_ignores_foreign_masts():
    from tcs.pipeline.join_coverage import _site_prior

    s = load_settings(offline=True, route_id=CROSS_BORDER)
    prior, _ = _site_prior(s, _bundle(), _live_cells())
    t = prior[prior["provider_id"] == "telekom"].set_index("sample_id")
    assert (t.loc[:5, "source"] == "opencellid_sites").all() and (t.loc[6:, "source"] == roaming.ROAMING_SOURCE).all()
    # sample 5 (home, 4 km from the German mast) is not lifted by the Belgian mast 3 km away; sample 8 abroad is
    assert t.loc[5, "prior_score"] < t.loc[4, "prior_score"] and t.loc[8, "prior_score"] > t.loc[6, "prior_score"]


def test_bnetza_prior_stops_at_the_border(monkeypatch):
    from tcs.pipeline import join_coverage
    from tcs.sources import bnetza_coverage

    seen = {}

    def fake(settings, samples, raw, site=None):
        seen["ids"] = samples["sample_id"].tolist()
        return pd.DataFrame({"sample_id": np.repeat(samples["sample_id"].to_numpy(), 3), "provider_id": ["telekom", "vodafone", "o2"] * len(samples),
                             "prior_score": 0.7, "source": bnetza_coverage.SOURCE})

    monkeypatch.setattr(bnetza_coverage, "bnetza_prior", fake)
    s = dataclasses.replace(load_settings(offline=True, route_id=CROSS_BORDER), offline=False)
    prior, _ = join_coverage._site_prior(s, _bundle(), _live_cells())
    assert seen["ids"] == [0, 1, 2, 3, 4, 5]                                     # only the samples in Germany are looked up
    src = prior.set_index(["sample_id", "provider_id"])["source"]
    assert src.loc[(2, "o2")] == bnetza_coverage.SOURCE and src.loc[(8, "o2")] == roaming.ROAMING_SOURCE
    assert prior.groupby(["sample_id", "provider_id"]).size().max() == 1


def test_roaming_is_less_confident_than_the_home_estimate():
    from tcs.model.confidence import cellular_confidence

    s = load_settings(offline=True, route_id=CROSS_BORDER)
    obs = pd.DataFrame({"serving_cell": [None, None, None], "_has_prior": True, "_in_tunnel": False, "sample_id": [0, 1, 2],
                        "_prior_source": ["bnetza_mobilfunk", "opencellid_sites", roaming.ROAMING_SOURCE]})
    conf = cellular_confidence(s, obs)
    assert conf[0] > conf[1] > conf[2] and conf[2] == pytest.approx(0.30)


def test_home_tunnels_have_in_tunnel_coverage_and_the_viewer_gets_ranges():
    from tcs.model.cellular import das_mask

    names = np.array(["A", None, "B", None], dtype=object)
    km = np.array([1.0, 2.0, 3.0, 4.0])
    abroad = np.array([False, False, True, True])
    assert das_mask({"home"}, names, km, abroad).tolist() == [True, True, False, False]
    assert das_mask({"home"}, names, km).all()                                  # no outline: the whole route is home
    assert das_mask({"B", "home"}, names, km, abroad).tolist() == [True, True, True, False]
    smp = pd.DataFrame({"distance_m": np.arange(10) * 500.0, "abroad": [False] * 3 + [True] * 4 + [False] * 3})
    assert roaming.resolve_das(["home", "Tunnel X"], smp) == ["Tunnel X", "km:0-1", "km:3.5-4.5"]
    assert roaming.resolve_das(["km:1-2"], smp) == ["km:1-2"]


def test_cross_border_route_builds_offline_with_its_abroad_stretch():
    from tcs.pipeline.sample_route import build_route

    s = load_settings(offline=True, route_id=CROSS_BORDER)
    s.route["sample_spacing_m"] = 500
    b = build_route(s)
    st = b.stations.set_index("crs")["distance_m"]
    away = b.samples.set_index("distance_m")["abroad"]
    assert not away.loc[:st["AAC"]].any() and away.loc[st["LIE"]:].all()
    assert s.sim["cellular"]["tunnels"]["das_tunnels"] == ["home"]
    assert Path(roaming.home_area_path(s)).name == "boundary.geojson"
