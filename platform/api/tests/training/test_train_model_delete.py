"""刪除模型（模型清單清理舊的測試模型）：需要 Training；部署中或批次推論未結束回 409；
刪除推論紀錄與結果檔、從推論服務卸下、寫稽核；訓練紀錄與訓練產物（含模型檔）保留。"""
import pytest
from sqlalchemy import select

from app.models import AuditLog
from app.permissions import Role
from app.project_cleanup import StorageCleanupTask
from app.training.inference import InferenceUnavailable
from app.training.models import InferenceBatch, InferenceRecord, TrainedModel
from conftest_training import finish, ok, setting_body, start

ROWS = [{"age": 60, "bmi": 25, "glucose": 100, "sbp": 130}]
CSV = b"age,bmi,glucose,sbp\n60,25,100,130\n"


@pytest.fixture
def trained(client, pi, project, backend, inference, table, tmp_path):
    run = finish(client, backend, pi, start(client, pi, project.id,
                                            setting_body("tabular_classification", dataset_id=table)), tmp_path)
    model = ok(client.get(f"/api/projects/{project.id}/models/{run['model_id']}", headers=pi))
    return run, model


def _url(project, model):
    return f"/api/projects/{project.id}/models/{model['id']}"


def _audits(session, action):
    session.expire_all()
    return session.scalars(select(AuditLog).where(AuditLog.action == action).order_by(AuditLog.id)).all()


def test_delete_model_keeps_training_run_and_removes_history(client, pi, project, trained, inference, app, session):
    run, model = trained
    upload = ok(client.post(f"{_url(project, model)}/inference/upload", headers=pi,
                            files=[("files", ("one.csv", CSV, "text/csv"))]), 201)
    store = app.state.store
    result_keys = store.list(f"projects/{project.id}/inference/{upload['id']}/")
    assert result_keys
    assert model["id"] in inference.models
    listed = ok(client.get(f"/api/projects/{project.id}/models", headers=pi))
    assert [m["deployed"] for m in listed if m["id"] == model["id"]] == [False]

    assert client.delete(_url(project, model), headers=pi).status_code == 204

    assert client.get(_url(project, model), headers=pi).status_code == 404
    assert all(m["id"] != model["id"] for m in ok(client.get(f"/api/projects/{project.id}/models", headers=pi)))
    session.expire_all()
    assert session.get(TrainedModel, model["id"]) is None
    assert session.scalars(select(InferenceRecord).where(InferenceRecord.model_id == model["id"])).all() == []
    assert store.list(f"projects/{project.id}/inference/{upload['id']}/") == []
    assert model["id"] not in inference.models, "從推論服務卸下"
    # 訓練紀錄與訓練產物保留（模型檔就是訓練產物，仍可在建模管理下載）
    kept = ok(client.get(f"/api/projects/{project.id}/training/runs/{run['id']}", headers=pi))
    assert kept["status"] == "succeeded" and kept["model_id"] is None
    assert store.list(f"projects/{project.id}/training/runs/{run['id']}/")
    [entry] = _audits(session, "model.delete")
    assert entry.actor == "pi01" and entry.target == f"model:{model['id']}"
    assert entry.detail["name"] == model["name"] and entry.detail["inference_records"] == 1
    assert entry.detail["run_id"] == run["id"]


def test_deployed_model_cannot_be_deleted(client, pi, project, trained, session):
    _, model = trained
    created = ok(client.post(f"/api/projects/{project.id}/deployments", headers=pi,
                             json={"model_id": model["id"], "name": "diagnosis-rf", "allowed_users": ["pi01"]}), 201)
    listed = ok(client.get(f"/api/projects/{project.id}/models", headers=pi))
    assert [m["deployed"] for m in listed if m["id"] == model["id"]] == [True]

    response = client.delete(_url(project, model), headers=pi)
    assert response.status_code == 409
    assert "請先到「模型部署」停止部署" in response.json()["detail"] and "diagnosis-rf" in response.json()["detail"]
    assert ok(client.post(created["endpoint"], headers=pi, json={"rows": ROWS}))
    assert not _audits(session, "model.delete")

    assert client.delete(f"/api/projects/{project.id}/deployments/{created['id']}", headers=pi).status_code == 204
    assert client.delete(_url(project, model), headers=pi).status_code == 204


def test_running_batch_blocks_delete(client, pi, project, trained, session):
    _, model = trained
    record = ok(client.post(f"{_url(project, model)}/inference/batch", headers=pi, json={}), 202)
    response = client.delete(_url(project, model), headers=pi)
    assert response.status_code == 409 and "批次推論" in response.json()["detail"]

    ok(client.post(f"/api/projects/{project.id}/inference/{record['id']}/cancel", headers=pi))
    assert client.delete(_url(project, model), headers=pi).status_code == 204
    session.expire_all()
    assert session.scalars(select(InferenceBatch)).all() == []


def test_permission_project_boundary_and_unknown_model(client, member, project, trained, add_user, session):
    _, model = trained
    viewer = member("vw01", Role.VIEWER)            # 只有 Prediction：看得到清單，不能刪
    doctor = member("md01", Role.MEDICAL_DOCTOR)
    outsider = add_user("user01")[1]                # 不是專案成員
    assert client.get(f"/api/projects/{project.id}/models", headers=viewer).status_code == 200
    for headers in (viewer, doctor):
        assert client.delete(_url(project, model), headers=headers).status_code == 403
    assert client.delete(_url(project, model), headers=outsider).status_code in (403, 404)
    assert client.delete(_url(project, model)).status_code == 401
    assert client.delete(f"/api/projects/{project.id}/models/99999", headers=member("ra01", Role.RESEARCH_ASSISTANT)
                         ).status_code == 404
    session.expire_all()
    assert session.get(TrainedModel, model["id"]) is not None
    assert not _audits(session, "model.delete")


def test_model_of_another_project_is_not_found(client, pi, member, project, trained, session):
    from app.models import Project
    _, model = trained
    other = Project(name="P2-other")
    session.add(other)
    session.commit()
    headers = member("pi02", target=other)
    assert client.delete(f"/api/projects/{other.id}/models/{model['id']}", headers=headers).status_code == 404
    session.expire_all()
    assert session.get(TrainedModel, model["id"]) is not None


def test_unload_failure_is_queued_for_retry(client, pi, project, trained, inference, session, monkeypatch):
    _, model = trained
    ok(client.post(f"{_url(project, model)}/inference/upload", headers=pi,
                   files=[("files", ("one.csv", CSV, "text/csv"))]), 201)

    def down(model_id):
        raise InferenceUnavailable("推論服務目前無法連線，請稍後再試")
    monkeypatch.setattr(inference, "unload", down)

    assert client.delete(_url(project, model), headers=pi).status_code == 204   # 模型照樣刪除
    session.expire_all()
    assert [(t.kind, t.ref) for t in session.scalars(select(StorageCleanupTask))] == [
        ("inference_model", str(model["id"]))]


# ---------------------------------------------------------------- 刪除訓練紀錄

def _run_url(project, run_id):
    return f"/api/projects/{project.id}/training/runs/{run_id}"


def test_delete_succeeded_run_removes_model_and_files(client, pi, project, trained, inference, app, session):
    run, model = trained
    upload = ok(client.post(f"{_url(project, model)}/inference/upload", headers=pi,
                            files=[("files", ("one.csv", CSV, "text/csv"))]), 201)
    store = app.state.store
    assert store.list(f"projects/{project.id}/training/runs/{run['id']}/")

    assert client.delete(_run_url(project, run["id"]), headers=pi).status_code == 204

    assert client.get(_run_url(project, run["id"]), headers=pi).status_code == 404
    assert all(r["id"] != run["id"] for r in ok(client.get(f"/api/projects/{project.id}/training/runs", headers=pi)))
    assert client.get(_url(project, model), headers=pi).status_code == 404
    assert store.list(f"projects/{project.id}/training/runs/{run['id']}/") == []
    assert store.list(f"projects/{project.id}/inference/{upload['id']}/") == []
    assert model["id"] not in inference.models
    [entry] = _audits(session, "training.delete")
    assert entry.actor == "pi01" and entry.target == f"training_run:{run['id']}"
    assert entry.detail["status"] == "succeeded" and entry.detail["model_id"] == model["id"]
    assert entry.detail["inference_records"] == 1
    assert not _audits(session, "model.delete"), "模型隨訓練刪除，只寫一筆 training.delete"


def test_run_with_deployed_model_cannot_be_deleted(client, pi, project, trained, session):
    run, model = trained
    ok(client.post(f"/api/projects/{project.id}/deployments", headers=pi,
                   json={"model_id": model["id"], "name": "diagnosis-rf", "allowed_users": ["pi01"]}), 201)
    response = client.delete(_run_url(project, run["id"]), headers=pi)
    assert response.status_code == 409
    assert f"訓練 #{run['id']} 產生的模型" in response.json()["detail"]
    assert "請先到「模型部署」停止部署" in response.json()["detail"]
    assert ok(client.get(_run_url(project, run["id"]), headers=pi))
    assert not _audits(session, "training.delete")


def test_active_run_must_be_cancelled_first(client, pi, project, backend, table, session):
    run = start(client, pi, project.id, setting_body("tabular_classification", dataset_id=table))
    response = client.delete(_run_url(project, run["id"]), headers=pi)
    assert response.status_code == 409 and "請先按「取消」" in response.json()["detail"]

    ok(client.post(f"{_run_url(project, run['id'])}/cancel", headers=pi))
    assert client.delete(_run_url(project, run["id"]), headers=pi).status_code == 204
    [entry] = _audits(session, "training.delete")
    assert entry.detail["status"] == "cancelled" and "model_id" not in entry.detail


def test_failed_run_can_be_deleted(client, pi, project, backend, table, tmp_path):
    run = finish(client, backend, pi, start(client, pi, project.id,
                                            setting_body("tabular_classification", dataset_id=table)),
                 tmp_path, status="failed", message="測試失敗")
    assert run["status"] == "failed" and run["model_id"] is None
    assert client.delete(_run_url(project, run["id"]), headers=pi).status_code == 204


def test_rerun_keeps_shared_source(client, pi, project, trained, app, session):
    """依原版本重跑沿用同一份原始碼：刪掉來源訓練時，被共用的原始碼不刪。"""
    from app.training.models import TrainingRun
    run, _ = trained
    row = session.get(TrainingRun, run["id"])
    key = f"projects/{project.id}/training/runs/{run['id']}/source.zip"
    app.state.store.put(key, b"zip")
    other = TrainingRun(project_id=project.id, dataset_version_id=row.dataset_version_id, name="child", kind=row.kind,
                        executor="fake", config={}, seed=1, status="failed", source_key=key, created_by="pi01")
    session.add(other)
    session.commit()
    assert client.delete(_run_url(project, run["id"]), headers=pi).status_code == 204
    assert app.state.store.list(f"projects/{project.id}/training/runs/{run['id']}/") == [key]


def test_run_delete_permission_and_boundary(client, member, project, trained, add_user, session):
    from app.models import Project
    run, _ = trained
    viewer = member("vw01", Role.VIEWER)
    doctor = member("md01", Role.MEDICAL_DOCTOR)
    for headers in (viewer, doctor):
        assert client.delete(_run_url(project, run["id"]), headers=headers).status_code == 403
    assert client.delete(_run_url(project, run["id"])).status_code == 401
    assert client.delete(_run_url(project, run["id"]), headers=add_user("user01")[1]).status_code in (403, 404)
    other = Project(name="P2-other")
    session.add(other)
    session.commit()
    pi2 = member("pi02", target=other)
    assert client.delete(f"/api/projects/{other.id}/training/runs/{run['id']}", headers=pi2).status_code == 404
    assert client.delete(f"/api/projects/{other.id}/training/runs/99999", headers=pi2).status_code == 404
    assert not _audits(session, "training.delete")
