"""時間區間彙總：長格式護理量測 + 就診（入院時間）→ 一列一次就診的衍生資料集。"""
import json
import math
import subprocess

import pytest
from sqlalchemy import select

from app.models import AuditLog
from tabular_helpers import PROJECT_ONLY, SYNTH_DIR, member  # noqa: F401

WINDOWS = [{"start": 0, "end": 3}, {"start": 0, "end": 12}, {"start": 0, "end": 24}]


@pytest.fixture(scope="session")
def nursing_synth(tmp_path_factory):
    out = tmp_path_factory.mktemp("synth-nursing")
    subprocess.run(["uv", "run", "python", "-m", "synth", "nursing", "--out", str(out)],
                   cwd=SYNTH_DIR, check=True, capture_output=True)
    return out


def _upload(client, pid, headers, path, name):
    raw = path.read_bytes()
    base = f"/api/projects/{pid}/tabular"
    inferred = client.post(f"{base}/schema/infer", headers=headers, files={"file": (path.name, raw, "text/csv")})
    assert inferred.status_code == 200, inferred.text
    response = client.post(f"{base}/datasets", headers=headers, files={"file": (path.name, raw, "text/csv")},
                           data={"schema": json.dumps(inferred.json()["schema"]), "name": name})
    assert response.status_code == 201, response.text
    return response.json()


@pytest.fixture
def uploaded(client, member, nursing_synth):
    pid, headers = member("pi01")
    enc = _upload(client, pid, headers, nursing_synth / "encounters.csv", "encounters")
    nur = _upload(client, pid, headers, nursing_synth / "nursing.csv", "nursing")
    return pid, headers, enc["dataset"]["id"], nur["dataset"]["id"], nur["report"]


def _records(preview):
    return [dict(zip(preview["columns"], row)) for row in preview["rows"]]


def _body(anchor, event, **spec_over):
    spec = {"anchor_key": "encounter_id", "anchor_time": "admit_time", "event_key": "encounter_id",
            "event_time": "measured_at", "item_column": "item_code", "value_column": "value",
            "items": ["HR"], "windows": WINDOWS, "aggregations": ["max"], "keep_columns": ["icu_transfer"]}
    spec.update(spec_over)
    return {"anchor_dataset_id": anchor, "event_dataset_id": event, "spec": spec}


def test_upload_keeps_the_bad_nursing_rows_for_the_aggregation_to_skip(client, uploaded, nursing_synth):
    """手冊重拍問題 7：長格式量測的非數字、時間錯、對不到就診號的列不在上傳擋下（整份照常上傳），
    由時間區間彙總略過並列出筆數（f4e4fd0 的設計）。"""
    pid, headers, *_, nursing_report = uploaded
    assert nursing_report["rejected_row_count"] == 0
    inferred = client.post(f"/api/projects/{pid}/tabular/schema/infer", headers=headers,
                           files={"file": ("nursing.csv", (nursing_synth / "nursing.csv").read_bytes(), "text/csv")}).json()
    assert inferred["layout"] == {"kind": "long_measurements", "item_column": "item_code",
                                  "value_column": "value", "time_column": "measured_at"}


def test_preview_matches_generator_expectations(client, uploaded, nursing_synth):
    pid, headers, enc, nur, _ = uploaded
    expected = json.loads((nursing_synth / "manifest.json").read_text())["expected"]
    response = client.post(f"/api/projects/{pid}/tabular/window-aggregate/preview", headers=headers,
                           json={**_body(enc, nur), "limit": 200})
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["row_count"] == 40
    assert [c["name"] for c in body["columns"]] == ["encounter_id", "admit_time", "icu_transfer",
                                                     "HR_max_0_3h", "HR_max_0_12h", "HR_max_0_24h"]
    rows = _records(body["preview"])
    assert len(rows) == 40
    for row in rows:
        for name, want in expected[row["encounter_id"]].items():
            assert row[name] == want, (row["encounter_id"], name)
    report = body["report"]
    # 刻意的問題列（HR 非數字、BT 時間錯、HR 對不到就診）：只算選到的項目 HR，彙總略過並計數
    assert (report["events_non_numeric"], report["events_bad_time"], report["events_unmatched_key"]) == (1, 0, 1)
    assert report["events_selected"] == (report["events_used"] + report["events_outside_windows"]
                                         + report["events_non_numeric"] + report["events_unmatched_key"])
    bt = client.post(f"/api/projects/{pid}/tabular/window-aggregate/preview", headers=headers,
                     json={**_body(enc, nur, items=["BT"]), "limit": 1}).json()["report"]
    assert (bt["events_non_numeric"], bt["events_bad_time"], bt["events_unmatched_key"]) == (0, 1, 0)


def test_create_dataset_is_usable_and_traceable(client, uploaded, session):
    pid, headers, enc, nur, _ = uploaded
    body = {**_body(enc, nur, items=["HR", "BT", "SPO2"], aggregations=["max", "mean", "last", "count"]),
            "name": "就診_24h特徵"}
    response = client.post(f"/api/projects/{pid}/tabular/window-aggregate", headers=headers, json=body)
    assert response.status_code == 201, response.text
    created = response.json()
    ds = created["dataset"]
    assert ds["name"] == "就診_24h特徵" and ds["valid_rows"] == 40 and ds["rejected_rows"] == 0
    assert ds["original_filename"] == "window_aggregate.csv"
    assert len(created["derivation"]["report"]["features"]) == 3 * 3 * 4

    detail = client.get(f"/api/projects/{pid}/tabular/datasets/{ds['id']}", headers=headers).json()
    cols = {c["name"]: c for c in detail["columns"]}
    assert cols["HR_mean_0_24h"]["kind"] == "numeric" and cols["SPO2_count_0_3h"]["missing"] == 0

    derivation = client.get(f"/api/projects/{pid}/tabular/datasets/{ds['id']}/derivation", headers=headers).json()
    assert derivation["derivation"]["anchor_dataset"] == {"id": enc, "name": "encounters"}
    assert derivation["derivation"]["spec"]["items"] == ["HR", "BT", "SPO2"]
    plain = client.get(f"/api/projects/{pid}/tabular/datasets/{enc}/derivation", headers=headers).json()
    assert plain == {"derivation": None}

    # 衍生資料集可直接做統計：ICU 轉入 vs 24h 最高心跳
    stats = client.post(f"/api/projects/{pid}/tabular/datasets/{ds['id']}/stats/logistic", headers=headers,
                        json={"target": "icu_transfer", "features": ["HR_max_0_24h"]})
    assert stats.status_code == 200, stats.text

    audit = session.scalars(select(AuditLog).where(AuditLog.action == "tabular_window_aggregate")).all()
    assert len(audit) == 1 and audit[0].detail["event_dataset_id"] == nur


def test_monitor_wide_layout(client, member, nursing_synth):
    pid, headers = member("pi01")
    enc = _upload(client, pid, headers, nursing_synth / "encounters.csv", "encounters")["dataset"]["id"]
    mon = _upload(client, pid, headers, nursing_synth / "monitor.csv", "monitor")["dataset"]["id"]
    spec = {"anchor_key": "encounter_id", "anchor_time": "admit_time", "event_key": "encounter_id",
            "event_time": "timestamp", "value_columns": ["heart_rate", "spo2"],
            "windows": [{"start": 0, "end": 6}], "aggregations": ["max", "min"]}
    body = client.post(f"/api/projects/{pid}/tabular/window-aggregate/preview", headers=headers,
                       json={"anchor_dataset_id": enc, "event_dataset_id": mon, "spec": spec, "limit": 40}).json()
    rows = _records(body["preview"])
    with_monitor = [r for r in rows if r["heart_rate_max_0_6h"] is not None]
    assert len(with_monitor) == 6
    assert all(r["spo2_min_0_6h"] <= 100 for r in with_monitor)
    assert all(r["heart_rate_max_0_6h"] is None or not math.isnan(r["heart_rate_max_0_6h"]) for r in rows)


@pytest.mark.parametrize("over, code", [
    ({"windows": []}, "invalid_window_spec"),
    ({"aggregations": ["mode"]}, "invalid_window_spec"),
    ({"event_time": "when"}, "column_not_found"),
    ({"anchor_key": "patient_id", "event_key": "patient_id"}, None),  # 每位病人一次就診：合法
])
def test_invalid_spec_is_422(client, uploaded, over, code):
    pid, headers, enc, nur, _ = uploaded
    response = client.post(f"/api/projects/{pid}/tabular/window-aggregate/preview", headers=headers,
                           json=_body(enc, nur, **over))
    if code is None:
        assert response.status_code == 200
    else:
        assert response.status_code == 422 and response.json()["detail"]["code"] == code


def test_create_requires_name_and_training_permission(client, uploaded, member):
    pid, headers, enc, nur, _ = uploaded
    no_name = client.post(f"/api/projects/{pid}/tabular/window-aggregate", headers=headers, json=_body(enc, nur))
    assert no_name.status_code == 422 and no_name.json()["detail"]["code"] == "name_required"
    _, viewer = member("ra09", permissions=PROJECT_ONLY)
    preview = client.post(f"/api/projects/{pid}/tabular/window-aggregate/preview", headers=viewer,
                          json=_body(enc, nur))
    assert preview.status_code == 200
    denied = client.post(f"/api/projects/{pid}/tabular/window-aggregate", headers=viewer,
                         json={**_body(enc, nur), "name": "x"})
    assert denied.status_code == 403


def test_other_projects_dataset_is_404(client, uploaded, member, nursing_synth):
    pid, headers, enc, nur, _ = uploaded
    other_pid, other_headers = member("pi02", project_name="P9-other")
    foreign = _upload(client, other_pid, other_headers, nursing_synth / "encounters.csv", "x")["dataset"]["id"]
    response = client.post(f"/api/projects/{pid}/tabular/window-aggregate/preview", headers=headers,
                           json=_body(foreign, nur))
    assert response.status_code == 404
