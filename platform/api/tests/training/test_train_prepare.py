"""訓練送出後在背景準備資料（凍結）、背景同步訓練狀態、Job 記憶體上限。

- 資料凍結（從影像節點打包 DICOM）在 TRAINING_PREPARE_WAIT_SECONDS 內完成就照舊直接送進佇列；
  沒完成就先回「準備資料中」（preparing），背景完成後送出，失敗則記為失敗並寫明原因。
- 背景同步（reconcile）把工作已結束的訓練記為完成／失敗，不必等有人打開訓練頁。
"""
from dataclasses import replace
from datetime import timedelta

import pytest
from sqlalchemy import select

from app.models import AuditLog, utcnow
from app.training import service
from app.training.models import TrainingRun
from conftest_training import ok, setting_body, start


class DeferredPool:
    """代替背景執行緒池：工作先排著，測試呼叫 run() 才執行（不受執行緒時序影響）。"""

    def __init__(self):
        self.tasks = []

    def submit(self, fn, *args, **kwargs):
        self.tasks.append((fn, args, kwargs))

    def run(self):
        while self.tasks:
            fn, args, kwargs = self.tasks.pop(0)
            fn(*args, **kwargs)


@pytest.fixture
def deferred(app):
    app.state.training_prepare_pool = DeferredPool()
    app.state.training_prepare_wait = 0
    yield app.state.training_prepare_pool
    del app.state.training_prepare_pool, app.state.training_prepare_wait
    with service._PREPS_LOCK:          # 測試中刻意沒執行的背景工作不留給下一個測試
        service._PREPS.clear()


def runs(pid):
    return f"/api/projects/{pid}/training/runs"


def get(client, headers, run):
    return ok(client.get(f"{runs(run['project_id'])}/{run['id']}", headers=headers))


def test_submit_returns_preparing_then_background_queues(client, pi, project, backend, images, deferred, session):
    run = start(client, pi, project.id, setting_body("image_classification", synth=images))
    assert run["status"] == "preparing" and run["job_id"] is None and run["dataset_version_id"] is None
    assert "準備資料中" in run["message"] and not backend._jobs, "還沒送進排程"
    listed = ok(client.get(runs(project.id), headers=pi))
    assert [r["status"] for r in listed if r["id"] == run["id"]] == ["preparing"]
    # 準備中不能刪、不能暫存
    assert client.delete(f"{runs(project.id)}/{run['id']}", headers=pi).status_code == 409
    assert client.post(f"{runs(project.id)}/{run['id']}/hold", headers=pi).status_code == 409

    deferred.run()
    done = get(client, pi, run)
    assert done["status"] == "running" and done["job_id"] and done["dataset_version_id"]
    assert done["message"] == "" and done["dataset_version"]["item_count"] > 0
    assert done["config"]["image"]["labels"] == ["CT", "MR"]
    actions = {a.action for a in session.scalars(select(AuditLog).where(AuditLog.target == f"training_run:{run['id']}"))}
    assert {"training.submit", "training.prepared"} <= actions


def test_same_data_submitted_twice_is_frozen_once(client, pi, project, backend, images, deferred):
    body = setting_body("image_classification", synth=images)
    first = start(client, pi, project.id, body)
    second = start(client, pi, project.id, body | {"name": "第二份設定"})
    assert first["status"] == second["status"] == "preparing"
    assert len(deferred.tasks) == 1, "同一份資料同時送出只打包一次"
    deferred.run()
    a, b = get(client, pi, first), get(client, pi, second)
    assert a["job_id"] and b["job_id"] and a["dataset_version_id"] == b["dataset_version_id"]


def test_cancel_while_preparing_is_not_submitted_later(client, pi, project, backend, images, deferred):
    run = start(client, pi, project.id, setting_body("image_classification", synth=images))
    cancelled = ok(client.post(f"{runs(project.id)}/{run['id']}/cancel", headers=pi))
    assert cancelled["status"] == "cancelled" and "準備資料中" in cancelled["message"]
    deferred.run()
    assert get(client, pi, run)["status"] == "cancelled" and not backend._jobs


def test_prepare_failure_marks_run_failed_with_reason(client, pi, project, backend, images, deferred):
    """沒有任何影像帶標註：背景凍結失敗 → 訓練記為失敗並寫明原因（同步等待時這是 409）。"""
    run = start(client, pi, project.id, setting_body("image_classification"))   # 標註對不到本專案的研究
    assert run["status"] == "preparing"
    deferred.run()
    failed = get(client, pi, run)
    assert failed["status"] == "failed" and "沒有可用於訓練的資料" in failed["message"] and failed["finished_at"]
    assert not backend._jobs


def test_quick_preparation_still_fails_synchronously(client, pi, project, backend, images):
    """凍結在等待時間內完成（預設）：錯誤照常直接回應，不留下訓練紀錄。"""
    setting = ok(client.post(f"/api/projects/{project.id}/training/settings", headers=pi,
                             json=setting_body("image_classification")), 201)
    response = client.post(f"/api/projects/{project.id}/training/settings/{setting['id']}/runs", headers=pi,
                           json={"executor": "fake"})
    assert response.status_code == 409 and "沒有可用於訓練的資料" in response.json()["detail"]
    assert ok(client.get(runs(project.id), headers=pi)) == []


def test_background_sync_finishes_runs_nobody_looks_at(app, client, pi, project, backend, images):
    run = start(client, pi, project.id, setting_body("image_classification", synth=images))
    job = next(j for j in backend._jobs.values() if dict(j.spec.env).get("RUN_ID") == str(run["id"]))
    job.spec = replace(job.spec, fail=True)
    backend.advance(60)
    with app.state.sessionmaker() as s:
        out = service.sync_active_runs(s, app.state, backend)
        assert out["changed"] == 1 and out["errors"] == 0
    with app.state.sessionmaker() as s:
        row = s.get(TrainingRun, run["id"])
        assert row.status == "failed" and row.finished_at is not None
        assert service.sync_active_runs(s, app.state, backend)["checked"] == 0, "已結束的不再同步"


def test_stale_preparing_run_is_failed(app, client, pi, project, backend, images, deferred):
    run = start(client, pi, project.id, setting_body("image_classification", synth=images))
    deferred.tasks.clear()                                    # 模擬服務重啟：背景工作不見了
    with app.state.sessionmaker() as s:
        row = s.get(TrainingRun, run["id"])
        row.created_at = utcnow() - timedelta(seconds=service.PREPARE_STALE_SECONDS + 60)
        s.commit()
        service.sync_active_runs(s, app.state, backend)
    stale = get(client, pi, run)
    assert stale["status"] == "failed" and "重新送出" in stale["message"]


def test_job_memory_limits_are_configurable():
    defaults = {"image": 8192, "tabular": 4096}
    assert service.memory_limits("TRAINING_MEMORY_MB", defaults, {}) == defaults
    env = {"TRAINING_MEMORY_MB_IMAGE": "12288", "TRAINING_MEMORY_MB_TABULAR": "x"}
    assert service.memory_limits("TRAINING_MEMORY_MB", defaults, env) == {"image": 12288, "tabular": 4096}
    assert service.memory_limits("TRAINING_MEMORY_MB", defaults, {"TRAINING_MEMORY_MB_IMAGE": "10"})["image"] == 8192
    assert service.MEMORY_MB["image"] >= 8192, "影像訓練預設 8 GB（2 GB 時上千張 224×224 會 OOMKilled）"


def test_image_training_job_gets_the_image_memory_limit(client, pi, project, backend, images):
    run = start(client, pi, project.id, setting_body("image_classification", synth=images), executor="template")
    job = next(j for j in backend._jobs.values() if dict(j.spec.env).get("RUN_ID") == str(run["id"]))
    assert job.spec.memory_mb == service.MEMORY_MB["image"]
