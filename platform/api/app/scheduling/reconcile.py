"""背景同步排程工作狀態（jobs 表）。

工作狀態原本只在有人打開工作清單、佇列頁或訓練頁時才向叢集查詢；沒人看的專案，工作在叢集已結束
或被刪除，資料庫仍一直是 queued／running（例如 GPU 測試工作）。這裡每 JOB_SYNC_SECONDS 秒（預設 30，0＝關閉）
把所有 queued／running 的工作同步一次：叢集已結束的照實記為完成／失敗；叢集找不到 Job、且建立已超過
JOB_MISSING_GRACE_SECONDS（預設 120 秒）的記為失敗並寫原因。一筆失敗不影響其他筆。
接著同步訓練紀錄（training_runs）：工作結束（含記憶體不足被 OOMKilled）就把訓練記為完成／失敗、登記模型，
不必等有人打開訓練頁；多副本 API 以列鎖（SKIP LOCKED）避免重複處理。
"""
import logging
import os
import threading

from sqlalchemy import select

from app.scheduling import service
from app.scheduling.models import Job
from app.scheduling.states import JobStatus

log = logging.getLogger(__name__)

DEFAULT_SYNC_SECONDS = 30


def sync_seconds(env=None) -> float:
    env = os.environ if env is None else env
    try:
        return max(0.0, float(env.get("JOB_SYNC_SECONDS", DEFAULT_SYNC_SECONDS)))
    except ValueError:
        return float(DEFAULT_SYNC_SECONDS)


def sync_active_jobs(session, backend) -> dict[str, int]:
    """同步所有 queued／running 的工作，每筆各自 commit。回傳 {checked, changed, errors}。"""
    ids = session.scalars(select(Job.id).where(Job.status.in_(
        [JobStatus.QUEUED.value, JobStatus.RUNNING.value])).order_by(Job.id)).all()
    out = {"checked": 0, "changed": 0, "errors": 0}
    for job_id in ids:
        job = session.get(Job, job_id)
        if job is None:
            continue
        before = job.status
        try:
            service.sync_job(backend, job)
            session.commit()
        except Exception as exc:  # noqa: BLE001  叢集暫時查不到這一筆：下一輪再試，不影響其他筆
            session.rollback()
            out["errors"] += 1
            log.warning("同步工作 %s 狀態失敗（下一輪再試）：%s", job_id, exc)
            continue
        out["checked"] += 1
        if job.status != before:
            out["changed"] += 1
            log.info("工作 %s 狀態 %s → %s：%s", job_id, before, job.status, job.message)
    return out


def sync_active_runs(session, state, backend) -> dict[str, int]:
    from app.training import service as training

    return training.sync_active_runs(session, state, backend)


def start(app, env=None) -> threading.Thread | None:
    """啟動背景同步執行緒；JOB_SYNC_SECONDS=0 或沒有設定排程後端（JOB_BACKEND）時不啟動。"""
    from app import project_cleanup

    env = os.environ if env is None else env
    interval = sync_seconds(env)
    if interval <= 0 or not env.get("JOB_BACKEND"):
        return None
    stop = threading.Event()

    def loop() -> None:
        while not stop.wait(interval):
            try:
                backend = project_cleanup.job_backend(app.state)
                if backend is None:
                    continue
                with app.state.sessionmaker() as session:
                    sync_active_jobs(session, backend)
                with app.state.sessionmaker() as session:
                    sync_active_runs(session, app.state, backend)
            except Exception as exc:  # noqa: BLE001  資料庫或叢集暫時連不上不應讓執行緒結束
                log.warning("排程工作背景同步失敗（%s 秒後再試）：%s", interval, exc)

    thread = threading.Thread(target=loop, name="job-sync", daemon=True)
    thread.start()
    app.state.job_sync_stop = stop
    return thread
