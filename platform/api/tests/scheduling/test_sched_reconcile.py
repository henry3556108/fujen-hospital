"""jobs 表的背景同步：沒人打開工作頁時，叢集已結束或已不存在的工作也要更新（不再殘留 running）。"""
from datetime import timedelta

from app.scheduling import reconcile
from app.scheduling.backend import BackendJob
from app.scheduling.models import Job
from app.scheduling.states import JobStatus


def _submit(client, project, headers, **body):
    r = client.post(f"/api/projects/{project.id}/jobs", headers=headers, json={"kind": "training", **body})
    assert r.status_code == 201, r.text
    return r.json()["id"]


def _project(make_project, member):
    p = make_project("P-sync", "gpu-exclusive")
    return p, member(p, "ra01")


def test_finished_jobs_are_synced_without_anyone_opening_the_page(client, backend, session, make_project, member):
    p, ra = _project(make_project, member)
    job_id = _submit(client, p, ra, duration_seconds=5)
    backend.advance(1)
    session.get(Job, job_id).status = JobStatus.RUNNING.value
    session.commit()
    backend.advance(10)                                  # 叢集已完成，資料庫仍是 running
    out = reconcile.sync_active_jobs(session, backend)
    assert out == {"checked": 1, "changed": 1, "errors": 0, "orphans": 0}   # orphans：孤兒 Job 清理件數
    assert session.get(Job, job_id).status == JobStatus.SUCCEEDED.value


def test_missing_job_is_failed_with_reason_only_after_grace(client, backend, session, make_project, member, monkeypatch):
    p, ra = _project(make_project, member)
    job_id = _submit(client, p, ra)
    job = session.get(Job, job_id)
    job.status = JobStatus.RUNNING.value
    session.commit()
    monkeypatch.setattr(backend, "get", lambda name: None)   # 叢集已沒有這個 Job
    # 剛建立（寬限時間內）：不動
    assert reconcile.sync_active_jobs(session, backend)["changed"] == 0
    assert session.get(Job, job_id).status == JobStatus.RUNNING.value
    # 超過寬限時間：標為失敗並記原因
    job = session.get(Job, job_id)
    job.created_at = job.created_at - timedelta(minutes=5)
    session.commit()
    assert reconcile.sync_active_jobs(session, backend)["changed"] == 1
    job = session.get(Job, job_id)
    assert job.status == JobStatus.FAILED.value and "找不到對應的 Kubernetes Job" in job.message
    assert job.finished_at is not None


def test_grace_is_configurable(client, backend, session, make_project, member, monkeypatch):
    p, ra = _project(make_project, member)
    job_id = _submit(client, p, ra)
    monkeypatch.setattr(backend, "get", lambda name: None)
    monkeypatch.setenv("JOB_MISSING_GRACE_SECONDS", "0")
    reconcile.sync_active_jobs(session, backend)
    assert session.get(Job, job_id).status == JobStatus.FAILED.value


def test_one_broken_job_does_not_stop_the_others(client, backend, session, make_project, member, monkeypatch):
    p, ra = _project(make_project, member)
    first, second = _submit(client, p, ra), _submit(client, p, ra)
    for job_id in (first, second):
        j = session.get(Job, job_id)
        j.created_at = j.created_at - timedelta(minutes=5)
    session.commit()
    bad = session.get(Job, first).k8s_name

    def get(name):
        if name == bad:
            raise RuntimeError("apiserver timeout")
        return None
    monkeypatch.setattr(backend, "get", get)
    out = reconcile.sync_active_jobs(session, backend)
    assert out["errors"] == 1 and out["changed"] == 1
    assert session.get(Job, first).status == JobStatus.QUEUED.value      # 查詢失敗：下一輪再試，不誤判
    assert session.get(Job, second).status == JobStatus.FAILED.value


def test_terminal_and_held_jobs_are_not_touched(client, backend, session, make_project, member, monkeypatch):
    p, ra = _project(make_project, member)
    job_id = _submit(client, p, ra)
    job = session.get(Job, job_id)
    job.status = JobStatus.SUCCEEDED.value
    session.commit()
    monkeypatch.setattr(backend, "get", lambda name: BackendJob(state=JobStatus.RUNNING))
    assert reconcile.sync_active_jobs(session, backend)["checked"] == 0


def test_start_respects_settings(app):
    assert reconcile.start(app, {"JOB_SYNC_SECONDS": "0", "JOB_BACKEND": "kubernetes"}) is None
    assert reconcile.start(app, {"JOB_SYNC_SECONDS": "60"}) is None           # 沒有排程後端
    assert reconcile.sync_seconds({}) == 30 and reconcile.sync_seconds({"JOB_SYNC_SECONDS": "x"}) == 30
