"""The field-test page's CSV (web/field.html, web/src/field/measure.ts toCsv) is read by `tcs train` as it is: the
generic reader finds the time, position, network and download speed, matches each country's network names, and leaves
the notes alone. web/tests/field.test.mjs checks the page writes this header; keep the two the same."""
import pandas as pd

from tcs.config import load_settings
from tcs.sources.measurements import detect_format, load_measurements

HEADER = ("timestamp,latitude,longitude,gps_accuracy_m,gps_age_s,speed_kmh,network,measured_with,download_mbps,latency_ms,"
          "test_bytes,test_seconds,connection_type,error,service,isp_asn,isp_name,headcode,service_id,route_id")
TRAIN = ",25135,Vodafone Limited,1P23,gb-nr:P12345:2026-12-17,tpe_man_ncl"   # the notes the page adds since 2026-12


def _file(tmp_path, network, rows=None):
    rows = rows or [
        f"2026-12-17T14:05:10.000Z,53.79551,-1.549103,8,1.2,152.3,{network},handset,23.46,41,8000000,2.728,cellular,,\"'=1A23, coach \"\"C\"\"\"" + TRAIN,
        f"2026-12-17T14:05:40.000Z,53.80451,-1.539103,12,0.5,,{network},handset,0,,0,10.001,,no connection," + TRAIN,
        f"2026-12-17T14:06:10.000Z,,,,,,{network},handset,,,0,0,,signed out," + TRAIN,
        f"2026-12-17T14:06:40.000Z,53.81351,-1.529103,40,0.8,120,{network},handset,4.1,60,1500000,2.9,,," + TRAIN,
    ]
    f = tmp_path / "field-test.csv"
    f.write_text("\n".join([HEADER, *rows]) + "\n", encoding="utf-8")
    return f


def test_the_field_test_file_reads_as_a_generic_log(tmp_path):
    ops = load_settings(offline=True).operators                     # GB
    f = _file(tmp_path, "Vodafone")
    assert detect_format(f) == "generic"
    m = load_measurements(f, "generic", ops)
    assert len(m) == 3                                              # the row with no position is dropped
    assert m["provider_id"].tolist() == ["vodafone"] * 3
    assert m["throughput_mbps"].tolist() == [23.46, 0.0, 4.1]       # Mbit/s as written; 0 is an outage to tcs train
    assert m["latency_ms"].iloc[0] == 41
    assert m["timestamp"].iloc[0] == pd.Timestamp("2026-12-17 14:05:10", tz="UTC")
    assert m["latitude"].iloc[0] == 53.79551 and m["longitude"].iloc[0] == -1.549103
    assert m["rsrp_dbm"].isna().all() and m["radio"].isna().all()   # a browser can't see signal or radio: speed only
    assert m["cell_id"].isna().all() and m["mcc"].isna().all()      # the train and network notes aren't taken for cell ids


def test_every_country_s_networks_are_matched(tmp_path):
    for route, names, ids in [(None, ["EE", "O2", "Vodafone", "Three"], ["ee", "o2", "vodafone", "three"]),
                              ("krm_ffh_khb", ["Telekom", "Vodafone", "O2"], ["telekom", "vodafone", "o2"]),
                              ("adirondack_nyp_mtr", ["AT&T", "Verizon", "T-Mobile"], ["att", "verizon", "tmobile"])]:
        ops = load_settings(offline=True, route_id=route).operators
        rows = [f"2026-12-17T14:0{i}:00.000Z,50.1,8.6,10,1,100,{n},handset,12.5,40,6000000,3,,,,,,,," for i, n in enumerate(names)]
        m = load_measurements(_file(tmp_path, "", rows), "generic", ops)
        assert m["provider_id"].tolist() == ids, route


def test_train_wifi_rows_are_not_taken_for_a_network(tmp_path):
    ops = load_settings(offline=True).operators
    m = load_measurements(_file(tmp_path, "Train Wi-Fi"), "generic", ops)
    assert m["provider_id"].isna().all()                            # tcs train drops them; they check the Wi-Fi estimate
