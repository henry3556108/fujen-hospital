import math

import pandas as pd
import pytest

from tabular.errors import TabularError
from tabular.window import WindowSpec, aggregate, feature_name, parse_times, Window

ENCOUNTERS = pd.DataFrame({
    "encounter_id": ["E1", "E2", "E3"],
    "admit_time": ["2026-11-01T08:00:00", "2026-11-01T20:00:00+08:00", "2026-11-02T00:00:00Z"],
    "icu_transfer": ["yes", "no", "no"],
})

# E1：入院 08:00；E2：20:00；E3：UTC 00:00 = 台灣 08:00（11/2）
NURSING = pd.DataFrame({
    "record_id": [f"N{i}" for i in range(12)],
    "encounter_id": ["E1", "E1", "E1", "E1", "E1", "E2", "E2", "E2", "E9", "E1", "E1", "E3"],
    "item_code": ["HR", "HR", "HR", "HR", "BT", "HR", "HR", "HR", "HR", "HR", "SPO2", "HR"],
    "measured_at": [
        "2026-11-01T08:00:00",        # E1 +0h   HR 90
        "2026-11-01T10:30:00",        # E1 +2.5h HR 120
        "2026-11-01T15:00:00",        # E1 +7h   HR 100
        "2026-11-02T07:59:00",        # E1 +23.98h HR 80
        "2026-11-01T09:00:00",        # E1 BT
        "2026-11-01T19:00:00",        # E2 -1h   HR 70（入院前）
        "2026-11-01T21:00:00",        # E2 +1h   HR 75
        "2026-11-02T20:00:00",        # E2 +24h  HR 200（不含 24h 邊界）
        "2026-11-01T09:00:00",        # E9：沒有對應就診
        "not a time",                 # 時間錯誤
        "2026-11-01T09:00:00",        # SPO2：未選的項目
        "2026-11-02T09:00:00+08:00",  # E3 +1h HR 66
    ],
    "value": ["90", "120", "100", "80", "37.8", "70", "75", "200", "99", "88", "97", "abc"],
})

WINDOWS = [{"start": 0, "end": 3}, {"start": 0, "end": 12}, {"start": 0, "end": 24}]


def spec(**over):
    data = {"anchor_key": "encounter_id", "anchor_time": "admit_time", "event_key": "encounter_id",
            "event_time": "measured_at", "item_column": "item_code", "value_column": "value", "items": ["HR"],
            "windows": WINDOWS, "aggregations": ["max"], "keep_columns": ["icu_transfer"]}
    data.update(over)
    return WindowSpec.from_dict(data)


def test_max_heart_rate_in_3_12_24_hours():
    out, report = aggregate(ENCOUNTERS, NURSING, spec())
    assert list(out.columns) == ["encounter_id", "admit_time", "icu_transfer",
                                 "HR_max_0_3h", "HR_max_0_12h", "HR_max_0_24h"]
    e1, e2, e3 = out.to_dict("records")
    assert (e1["HR_max_0_3h"], e1["HR_max_0_12h"], e1["HR_max_0_24h"]) == (120, 120, 120)
    # E2：入院前的 70 與剛好 24h 的 200 都不算
    assert (e2["HR_max_0_3h"], e2["HR_max_0_12h"], e2["HR_max_0_24h"]) == (75, 75, 75)
    # E3：唯一一筆值是 abc（非數字）→ 沒有資料，留空不是 0
    assert all(math.isnan(e3[c]) for c in ("HR_max_0_3h", "HR_max_0_12h", "HR_max_0_24h"))
    assert e1["icu_transfer"] == "yes"
    assert report["events_unmatched_key"] == 1
    assert report["events_bad_time"] == 1
    assert report["events_non_numeric"] == 1
    assert report["events_selected"] == 10        # 12 筆裡 BT、SPO2 未選
    assert report["features"][0] == {"name": "HR_max_0_3h", "item": "HR", "aggregation": "max",
                                      "window": {"start": 0.0, "end": 3.0}, "missing": 1}


def test_all_aggregations_follow_time_order():
    out, _ = aggregate(ENCOUNTERS, NURSING, spec(
        windows=[{"start": 0, "end": 24}],
        aggregations=["min", "mean", "median", "first", "last", "count", "std", "sum"]))
    e1, e2, e3 = out.to_dict("records")
    assert e1["HR_min_0_24h"] == 80
    assert e1["HR_mean_0_24h"] == pytest.approx((90 + 120 + 100 + 80) / 4)
    assert e1["HR_median_0_24h"] == pytest.approx(95)
    assert e1["HR_first_0_24h"] == 90 and e1["HR_last_0_24h"] == 80
    assert e1["HR_count_0_24h"] == 4 and e3["HR_count_0_24h"] == 0
    assert e1["HR_std_0_24h"] == pytest.approx(pd.Series([90, 120, 100, 80]).std())
    assert e1["HR_sum_0_24h"] == 390
    assert math.isnan(e2["HR_std_0_24h"])      # 只有一筆：標準差無法計算
    assert out["HR_count_0_24h"].dtype == "int64"


def test_lookback_window_before_anchor():
    out, _ = aggregate(ENCOUNTERS, NURSING, spec(windows=[{"start": -24, "end": 0}], aggregations=["last"]))
    assert list(out.columns)[-1] == "HR_last_m24_0h"
    assert out.loc[1, "HR_last_m24_0h"] == 70
    assert math.isnan(out.loc[0, "HR_last_m24_0h"])


def test_wide_layout_monitor_columns():
    anchors = pd.DataFrame({"device_id": ["BED1"], "start": ["2026-11-01T00:00:00"]})
    monitor = pd.DataFrame({"device_id": ["BED1"] * 3,
                            "timestamp": ["2026-11-01T00:00:01", "2026-11-01T01:00:00", "2026-11-01T05:00:00"],
                            "heart_rate": [80, 110, 95], "spo2": [98, 91, None]})
    out, report = aggregate(anchors, monitor, WindowSpec.from_dict({
        "anchor_key": "device_id", "anchor_time": "start", "event_key": "device_id", "event_time": "timestamp",
        "value_columns": ["heart_rate", "spo2"], "windows": [{"start": 0, "end": 3}], "aggregations": ["max", "min"]}))
    row = out.to_dict("records")[0]
    assert row["heart_rate_max_0_3h"] == 110 and row["spo2_min_0_3h"] == 91
    assert report["events_non_numeric"] == 0     # 空值不算「非數字」


def test_rows_keep_anchor_order_and_unknown_items_reported():
    shuffled = ENCOUNTERS.iloc[[2, 0, 1]].reset_index(drop=True)
    out, report = aggregate(shuffled, NURSING, spec(items=["HR", "GCS"]))
    assert out["encounter_id"].tolist() == ["E3", "E1", "E2"]
    assert report["items_without_events"] == ["GCS"]


def test_parse_times_zones():
    got = parse_times(pd.Series(["2026-11-01T08:00:00", "2026-11-01T00:00:00Z", "2026-11-01", "", None, "x"]))
    assert got.iloc[0] == got.iloc[1] == pd.Timestamp("2026-11-01 08:00:00")
    assert got.iloc[2] == pd.Timestamp("2026-11-01 00:00:00")
    assert got.iloc[3:].isna().all()


def test_feature_name_sanitises_and_marks_negative_hours():
    assert feature_name("BP sys", "max", Window(-1.5, 0)) == "BP_sys_max_m1p5_0h"
    assert feature_name("心跳", "mean", Window(0, 24)) == "心跳_mean_0_24h"


@pytest.mark.parametrize("over, code", [
    ({"windows": []}, "invalid_window_spec"),
    ({"windows": [{"start": 3, "end": 3}]}, "invalid_window_spec"),
    ({"aggregations": ["mode"]}, "invalid_window_spec"),
    ({"items": []}, "invalid_window_spec"),
    ({"value_column": None}, "invalid_window_spec"),
    ({"value_columns": ["x"]}, "invalid_window_spec"),
    ({"items": [f"I{i}" for i in range(50)], "aggregations": ["max", "min", "mean", "last", "count"]},
     "too_many_features"),
])
def test_invalid_specs(over, code):
    with pytest.raises(TabularError) as err:
        spec(**over)
    assert err.value.code == code


def test_duplicate_anchor_keys_rejected():
    dup = pd.concat([ENCOUNTERS, ENCOUNTERS.iloc[[0]]])
    with pytest.raises(TabularError) as err:
        aggregate(dup, NURSING, spec())
    assert err.value.code == "duplicate_anchor_keys"


def test_missing_column_rejected():
    with pytest.raises(TabularError) as err:
        aggregate(ENCOUNTERS, NURSING, spec(event_time="when"))
    assert err.value.code == "column_not_found"


def test_spec_round_trip():
    s = spec()
    assert WindowSpec.from_dict(s.to_dict()) == s
