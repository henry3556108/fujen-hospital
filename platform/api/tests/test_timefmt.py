"""給人看的時間一律以台灣時間顯示（招標審查 3.8：自動影像標注紀錄、訓練報表、告警時間不能是 UTC）。"""
from datetime import datetime, timedelta, timezone

from app.timefmt import taipei_time
from app.training import report


def test_taipei_time_converts_utc_and_naive_values():
    assert taipei_time(datetime(2026, 12, 3, 3, 4, 5, tzinfo=timezone.utc)) == "2026-12-03 11:04:05"
    assert taipei_time(datetime(2026, 12, 3, 20, 0, 0)) == "2026-12-04 04:00:00"   # 沒有時區＝UTC
    assert taipei_time("2026-12-03T03:04:05Z") == "2026-12-03 11:04:05"
    assert taipei_time("2026-12-03T11:04:05+08:00") == "2026-12-03 11:04:05"
    assert taipei_time(datetime(2026, 12, 3, 1, 0, tzinfo=timezone(timedelta(hours=-5)))) == "2026-12-03 14:00:00"
    assert taipei_time(None) == "—" and taipei_time("") == "—" and taipei_time("不是時間") == "不是時間"


def test_training_report_shows_taiwan_time():
    run = {"id": 9, "name": "r", "kind": "tabular_classification", "config": {}, "metrics": {}, "artifacts": {},
           "dataset_version_id": 1, "seed": 1, "created_by": "ra01",
           "started_at": "2026-12-03T01:00:00+00:00", "finished_at": "2026-12-03T01:05:30+00:00"}
    html = report.build(run=run, charts=None, generated_by="ra01",
                        now=datetime(2026, 12, 3, 2, 0, tzinfo=timezone.utc))
    assert "產生時間 2026-12-03 10:00（台灣時間）" in html
    assert "開始／結束（台灣時間）" in html and "2026-12-03 09:00:00 ／ 2026-12-03 09:05:30" in html
    assert "UTC" not in html
