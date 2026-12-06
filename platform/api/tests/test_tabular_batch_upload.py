"""CSV 多檔上傳（第一階段）：暫存一次 → 依欄名分組 → 合併推斷／逐檔預檢／建立資料集。"""
import json
from datetime import datetime, timedelta, timezone

from sqlalchemy import select

from app.models import AuditLog, Membership, Project, User
from app.tabular_api import batch
from tabular_helpers import PROJECT_ONLY, member  # noqa: F401

A1 = "病歷號,年齡,診斷\nZZ001,40,正常\nZZ002,51,異常\n".encode()
A2 = "診斷,病歷號,年齡\n異常,ZZ003,62\n正常,ZZ001,70\n".encode()      # 同欄名、不同順序；ZZ001 跨檔重複
A3_BIG5 = "病歷號,年齡,診斷\nZZ004,33,正常\n".encode("cp950")
B = "病歷號,身高,體重\nZZ001,170,60\n".encode()
NEAR = "病歷號,年齡,診斷,吸菸\nZZ005,45,正常,否\n".encode()


def _stage(client, pid, headers, files):
    return client.post(f"/api/projects/{pid}/tabular/uploads", headers=headers,
                       files=[("files", (name, data, "text/csv")) for name, data in files])


def _schema(client, pid, headers, upload_id, indices, source=True):
    r = client.post(f"/api/projects/{pid}/tabular/schema/infer", headers=headers,
                    data={"upload_id": upload_id, "files": json.dumps(indices), "source_column": str(source).lower()})
    assert r.status_code == 200, r.text
    return r.json()


def test_stage_groups_by_column_names(client, member):
    pid, headers = member("pi01")
    r = _stage(client, pid, headers, [("檢驗_01.csv", A1), ("檢驗_02.csv", A2), ("基本.csv", B), ("檢驗_03.csv", NEAR)])
    assert r.status_code == 201, r.text
    body = r.json()
    assert len(body["upload_id"]) == 32 and body["expires_at"]
    assert [f["columns"] for f in body["files"]][:2] == [["病歷號", "年齡", "診斷"], ["診斷", "病歷號", "年齡"]]
    groups = body["groups"]
    assert [g["files"] for g in groups] == [[0, 1], [2], [3]]
    # 欄位接近（多一欄吸菸）的組互相提示，但不自動合併
    assert groups[0]["similar"] == [{"group": 2, "missing": ["吸菸"], "extra": []}]
    assert body["files"][0]["sha256"] and body["files"][0]["encoding"] == "utf-8"


def test_merged_group_infer_check_and_create_with_source_column(client, member, store, session):
    pid, headers = member("pi01")
    up = _stage(client, pid, headers, [("檢驗_01.csv", A1), ("檢驗_02.csv", A2), ("檢驗_03.csv", A3_BIG5)]).json()
    inferred = _schema(client, pid, headers, up["upload_id"], [0, 1, 2])
    assert inferred["row_count"] == 5 and inferred["source_column"] == "來源檔名"
    assert [c["name"] for c in inferred["schema"]["columns"]] == ["病歷號", "年齡", "診斷", "來源檔名"]
    assert any("檢驗_03.csv" in w["message"] for w in inferred["report"]["warnings"])   # Big5 提醒標出是哪個檔
    schema = json.dumps(inferred["schema"])
    data = {"upload_id": up["upload_id"], "files": "[0, 1, 2]", "source_column": "true", "schema": schema}
    checked = client.post(f"/api/projects/{pid}/tabular/schema/check", headers=headers,
                          data={**data, "id_column": "病歷號"}).json()
    assert [f["filename"] for f in checked["files"]] == ["檢驗_01.csv", "檢驗_02.csv", "檢驗_03.csv"]
    assert [f["report"]["valid_rows"] for f in checked["files"]] == [2, 2, 1]
    assert checked["duplicates"] == {"column": "病歷號", "count": 1,
                                     "examples": [{"value": "ZZ001", "files": ["檢驗_01.csv", "檢驗_02.csv"]}]}
    r = client.post(f"/api/projects/{pid}/tabular/datasets", headers=headers, data={**data, "name": "檢驗_合併"})
    assert r.status_code == 201, r.text
    ds = r.json()["dataset"]
    assert ds["total_rows"] == 5 and ds["valid_rows"] == 5 and ds["original_filename"] == "檢驗_01.csv 等 3 個檔案"
    assert [s["filename"] for s in ds["sources"]] == ["檢驗_01.csv", "檢驗_02.csv", "檢驗_03.csv"]
    assert all(len(s["sha256"]) == 64 for s in ds["sources"])
    clean = store.get(ds["object_key"]).decode()
    assert clean.splitlines()[0] == "病歷號,年齡,診斷,來源檔名"
    assert "ZZ003,62,異常,檢驗_02.csv" in clean                     # 依第一個檔的欄序對齊
    prefix = f"projects/{pid}/tabular/{ds['id']}/"
    assert store.get(prefix + "sources/2.csv") == A3_BIG5          # 各來源原檔保留
    audit = session.scalars(select(AuditLog).where(AuditLog.action == "tabular_upload")).all()[-1]
    assert [s["filename"] for s in audit.detail["sources"]] == ["檢驗_01.csv", "檢驗_02.csv", "檢驗_03.csv"]


def test_merge_without_source_column_and_name_collision_with_existing_column(client, member, store):
    pid, headers = member("pi01")
    clash = "病歷號,來源檔名\nZZ1,甲\n".encode()
    up = _stage(client, pid, headers, [("x.csv", clash), ("y.csv", clash)]).json()
    assert _schema(client, pid, headers, up["upload_id"], [0, 1])["source_column"] == "來源檔名_2"
    plain = _schema(client, pid, headers, up["upload_id"], [0, 1], source=False)
    assert plain["source_column"] is None and [c["name"] for c in plain["schema"]["columns"]] == ["病歷號", "來源檔名"]


def test_merge_rejects_different_columns(client, member):
    pid, headers = member("pi01")
    up = _stage(client, pid, headers, [("檢驗.csv", A1), ("基本.csv", B)]).json()
    r = client.post(f"/api/projects/{pid}/tabular/schema/infer", headers=headers,
                    data={"upload_id": up["upload_id"], "files": "[0, 1]"})
    assert r.status_code == 422
    detail = r.json()["detail"]
    assert detail["code"] == "header_mismatch" and "基本.csv" in detail["message"] and "分別建立" in detail["message"]


def test_separate_files_from_one_upload_each_become_a_dataset(client, member):
    pid, headers = member("pi01")
    up = _stage(client, pid, headers, [("檢驗.csv", A1), ("基本.csv", B)]).json()
    names = []
    for i, name in ((0, "檢驗"), (1, "基本")):
        schema = json.dumps(_schema(client, pid, headers, up["upload_id"], [i], source=False)["schema"])
        r = client.post(f"/api/projects/{pid}/tabular/datasets", headers=headers,
                        data={"upload_id": up["upload_id"], "files": json.dumps([i]), "schema": schema, "name": name})
        assert r.status_code == 201, r.text
        ds = r.json()["dataset"]
        assert len(ds["sources"]) == 1 and "來源檔名" not in [c["name"] for c in ds["schema"]["columns"]]
        names.append(ds["original_filename"])
    assert names == ["檢驗.csv", "基本.csv"]


def test_limits_on_count_and_total_size(client, member, app):
    pid, headers = member("pi01")
    r = _stage(client, pid, headers, [(f"f{i}.csv", A1) for i in range(batch.MAX_FILES + 1)])
    assert r.status_code == 413 and "一次最多 20 個檔案" in r.json()["detail"]
    app.state.tabular_max_batch_bytes = len(A1) + 10
    r = _stage(client, pid, headers, [("a.csv", A1), ("b.csv", A1)])
    assert r.status_code == 413 and "合計超過上限" in r.json()["detail"]


def test_staging_is_private_to_uploader_and_project(client, member, session):
    pid, headers = member("pi01")
    _, other = member("ra01")
    up = _stage(client, pid, headers, [("a.csv", A1), ("b.csv", A2)]).json()
    r = client.post(f"/api/projects/{pid}/tabular/schema/infer", headers=other, data={"upload_id": up["upload_id"]})
    assert r.status_code == 404
    # 同一個人在另一個專案也拿不到（暫存依專案分開）
    other_project = Project(name="P2-other")
    session.add(other_project)
    session.flush()
    user = session.scalar(select(User).where(User.username == "pi01"))
    session.add(Membership(user_id=user.id, project_id=other_project.id, role="research_assistant",
                           permissions=["project", "training"]))
    session.commit()
    r = client.post(f"/api/projects/{other_project.id}/tabular/schema/infer", headers=headers,
                    data={"upload_id": up["upload_id"]})
    assert r.status_code == 404
    r = client.post(f"/api/projects/{pid}/tabular/schema/infer", headers=headers, data={"upload_id": "../x"})
    assert r.status_code == 404


def test_viewer_cannot_stage(client, member):
    pid, headers = member("vw01", permissions=PROJECT_ONLY)
    assert _stage(client, pid, headers, [("a.csv", A1)]).status_code == 403


def test_expired_staging_is_refused_and_cleaned(client, member, store, monkeypatch):
    pid, headers = member("pi01")
    up = _stage(client, pid, headers, [("a.csv", A1)]).json()
    later = datetime.now(timezone.utc) + timedelta(hours=3)
    monkeypatch.setattr(batch, "_now", lambda: later)
    r = client.post(f"/api/projects/{pid}/tabular/schema/infer", headers=headers, data={"upload_id": up["upload_id"]})
    assert r.status_code == 410
    _stage(client, pid, headers, [("b.csv", A1)])                    # 下一次暫存順便清掉過期的
    assert not any(up["upload_id"] in k for k in store.list(batch.staging_root(pid)))


def test_file_and_upload_id_are_mutually_exclusive(client, member):
    pid, headers = member("pi01")
    r = client.post(f"/api/projects/{pid}/tabular/schema/infer", headers=headers, data={})
    assert r.status_code == 422


def test_single_file_dataset_records_its_source(client, member):
    pid, headers = member("pi01")
    schema = json.dumps({"columns": [{"name": "病歷號", "type": "str"}, {"name": "年齡", "type": "int"},
                                     {"name": "診斷", "type": "category"}]})
    r = client.post(f"/api/projects/{pid}/tabular/datasets", headers=headers,
                    files={"file": ("單檔.csv", A1, "text/csv")}, data={"schema": schema})
    assert r.status_code == 201, r.text
    assert [s["filename"] for s in r.json()["dataset"]["sources"]] == ["單檔.csv"]


def test_merged_group_over_single_file_limit_is_413(client, member, app):
    """合併成一個資料集的檔案合計與單檔同一個上限（合併後是一份檔案在處理）；分開建立不受影響。"""
    pid, headers = member("pi01")
    app.state.tabular_max_upload_bytes = len(A1) + len(A2) - 1
    up = _stage(client, pid, headers, [("檢驗_01.csv", A1), ("檢驗_02.csv", A2)]).json()
    r = client.post(f"/api/projects/{pid}/tabular/schema/infer", headers=headers,
                    data={"upload_id": up["upload_id"], "files": "[0, 1]"})
    assert r.status_code == 413
    assert "合併成同一個資料集的檔案合計不能超過" in r.json()["detail"]
    assert _schema(client, pid, headers, up["upload_id"], [0])["row_count"] == 2


def test_heavy_csv_work_runs_one_at_a_time(monkeypatch):
    """大檔一次只處理一個；等不到回 503。小檔不排隊。"""
    import pytest
    from fastapi import HTTPException

    from app.tabular_api import service

    monkeypatch.setattr(service, "HEAVY_WAIT_SECONDS", 0.05)
    big = service.HEAVY_BYTES + 1
    with service.heavy_slot(big):
        with service.heavy_slot(10):     # 小檔照常
            pass
        with pytest.raises(HTTPException) as exc:
            with service.heavy_slot(big):
                pass
        assert exc.value.status_code == 503
    with service.heavy_slot(big):        # 釋放後可再進
        pass


def test_staged_size_respects_owner(client, member, store):
    from types import SimpleNamespace

    pid, headers = member("pi01")
    up = _stage(client, pid, headers, [("a.csv", A1), ("b.csv", A2)]).json()
    ctx = SimpleNamespace(project=SimpleNamespace(id=pid), user=SimpleNamespace(username="pi01"))
    assert batch.staged_size(ctx, store, up["upload_id"], "[0, 1]") == len(A1) + len(A2)
    other = SimpleNamespace(project=SimpleNamespace(id=pid), user=SimpleNamespace(username="ra01"))
    assert batch.staged_size(other, store, up["upload_id"], "[0, 1]") == 0
