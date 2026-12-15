"""背景同步排程工作狀態（jobs 表）。

工作狀態原本只在有人打開工作清單、佇列頁或訓練頁時才向叢集查詢；沒人看的專案，工作在叢集已結束
或被刪除，資料庫仍一直是 queued／running（例如 GPU 測試工作）。這裡每 JOB_SYNC_SECONDS 秒（預設 30，0＝關閉）
把所有 queued／running 的工作同步一次：叢集已結束的照實記為完成／失敗；叢集找不到 Job、且建立已超過
JOB_MISSING_GRACE_SECONDS（預設 120 秒）的記為失敗並寫原因。一筆失敗不影響其他筆。
接著同步訓練紀錄（training_runs）：工作結束（含記憶體不足被 OOMKilled）就把訓練記為完成／失敗、登記模型，
不必等有人打開訓練頁；多副本 API 以列鎖（SKIP LOCKED）避免重複處理。

GPU 區塊（docs/specs/gpu-ticket-vram.md 9.4、9.5）：每一輪先 sync_capacity()——
- 後端 ensure_capacity()（kubelet 清掉的節點自訂資源補回）、place_admitted()（放行前選區塊）；後端沒有就跳過
- 記錄放行的區塊（jobs.gpu_blocks）與執行中工作的最高 VRAM 用量（jobs.peak_vram_mib，用量來自 gpu_usage()）
- 共享池工作實際用量 > 宣告 + 1 GB 持續 30 秒 → 停止並標失敗（附建議值）；獨佔池只記錄不停止
- 排隊中的工作需求超過目前的區塊上限（區塊改小、常駐調高、卡移除）→ 失敗並通知
sync_capacity 每 GPU_USAGE_SECONDS 秒（預設 10）跑一次，比工作同步（JOB_SYNC_SECONDS）頻繁。
工作同步最後清理孤兒 Job（cleanup_orphans）：叢集有、資料庫沒有、建立超過 120 秒的平台 Job。
"""
import logging
import os
import threading
import time

from sqlalchemy import select

from app.scheduling import capacity_settings, service, tickets
from app.scheduling.capacity import SHARED
from app.scheduling.estimate import gb, suggested_mib
from app.scheduling.models import Job
from app.scheduling.states import JobStatus

log = logging.getLogger(__name__)

DEFAULT_SYNC_SECONDS = 30


DEFAULT_USAGE_SECONDS = 10


def usage_seconds(env=None) -> float:
    """GPU_USAGE_SECONDS：執行期監控（sync_capacity：讀 VRAM 用量、超用判斷、放行區塊）的頻率，預設 10 秒
    （規格 docs/specs/gpu-ticket-vram.md 執行期監控）；≤0 或無效時跟工作同步（JOB_SYNC_SECONDS）同頻率。"""
    env = os.environ if env is None else env
    try:
        value = float(env.get("GPU_USAGE_SECONDS", DEFAULT_USAGE_SECONDS))
    except ValueError:
        value = float(DEFAULT_USAGE_SECONDS)
    return value if value > 0 else sync_seconds(env)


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
    out["orphans"] = cleanup_orphans(session, backend)
    return out


ORPHAN_GRACE_SECONDS = 120.0


def cleanup_orphans(session, backend, *, now: float | None = None) -> int:
    """刪除叢集裡帶 platform/job-id 標籤、但資料庫找不到這個名稱（jobs.k8s_name）的 Job。

    來源：送出時回應遺失、補償刪除也失敗；或建好 Job 後資料庫 commit 失敗。不刪的情況：
    - 建立未滿 ORPHAN_GRACE_SECONDS（120 秒）：可能是別的交易剛建立、還沒 commit（送出、reorder 重建）
    - 名稱以資料庫「目前」的 k8s_name 比對（reorder／hold 恢復會改名）；暫存（held）的工作叢集本來就沒有 Job
    後端沒有 list_job_names 或讀取失敗就跳過。回傳刪除件數。"""
    lister = getattr(backend, "list_job_names", None)
    if lister is None:
        return 0
    try:
        cluster = dict(lister() or {})
    except Exception as exc:  # noqa: BLE001
        log.warning("列出叢集平台 Job 失敗（下一輪再試）：%s", exc)
        return 0
    now = time.time() if now is None else now
    old = [name for name, created in cluster.items() if created is not None and now - float(created) >= ORPHAN_GRACE_SECONDS]
    if not old:
        return 0
    known = set(session.scalars(select(Job.k8s_name).where(Job.k8s_name.in_(old))).all())
    removed = 0
    for name in old:
        if name in known:
            continue
        try:
            backend.cancel(name)
        except Exception as exc:  # noqa: BLE001
            log.warning("刪除孤兒 Job %s 失敗（下一輪再試）：%s", name, exc)
            continue
        removed += 1
        log.warning("刪除叢集孤兒 Job %s（資料庫沒有這個名稱，建立已超過 %d 秒）", name, int(ORPHAN_GRACE_SECONDS))
    return removed


OVERUSE_MARGIN_MIB = 1024
OVERUSE_SECONDS = 30.0
_over_since: dict[int, float] = {}       # job_id → 第一次看到超用的時間（time.monotonic）
_over_lock = threading.Lock()


def _call(backend, name: str):
    fn = getattr(backend, name, None)
    if fn is None:
        return None
    try:
        return fn()
    except Exception as exc:  # noqa: BLE001  一項失敗不影響其他項
        log.warning("排程後端 %s 失敗（下一輪再試）：%s", name, exc)
        return None


def _overuse_message(job: Job, used: int) -> str:
    suggest = suggested_mib(max(used, job.peak_vram_mib or 0), job.vram_mib)
    return (f"實際用到 {gb(used)}，超過宣告 {gb(job.vram_mib)}（共享池容許多 1 GB）超過 {int(OVERUSE_SECONDS)} 秒，"
            f"平台已停止這個工作以免影響同一張卡上的其他工作；建議把 VRAM 需求改成 {gb(suggest)} 後重新送出"
            f"（vram_overuse：用量 {used} MiB，宣告 {job.vram_mib} MiB）")


def _unplaceable_message(problem: tickets.Problem) -> str:
    return (f"GPU 容量設定已改變（區塊大小、常駐服務保留或實體卡），這個排隊中的工作已排不到，標為失敗："
            f"{problem.reason}；{problem.action}（{problem.technical}）")


def sync_capacity(session, backend, *, now: float | None = None) -> dict[str, int]:
    """GPU 區塊的同步（見模組說明）。回傳 {peaks, overuse, unplaceable}。"""
    now = time.monotonic() if now is None else now
    out = {"peaks": 0, "overuse": 0, "unplaceable": 0}
    _call(backend, "ensure_capacity")
    _call(backend, "place_admitted")
    service.record_blocks(session, tickets.block_usage(backend))
    session.commit()
    usage = _call(backend, "gpu_usage") or {}
    notices: list[tuple[Job, str, str, str]] = []
    if usage:
        running = session.scalars(select(Job).where(Job.status.in_([JobStatus.RUNNING.value, JobStatus.QUEUED.value]),
                                                    Job.k8s_name.in_(list(usage)))).all()
        seen = set()
        for job in running:
            used = int(usage.get(job.k8s_name) or 0)
            if job.status == JobStatus.QUEUED.value and used > 0:
                # 有 VRAM 用量＝容器已在卡上執行，只是資料庫還沒同步到 running（本函式在工作同步之前跑，
                # 而且用量的頻率比工作同步高）：先同步這一筆，否則剛開始執行的共享工作超用會漏判
                try:
                    service.sync_job(backend, job)
                except Exception as exc:  # noqa: BLE001
                    log.warning("同步工作 %s 狀態失敗（下一輪再試）：%s", job.id, exc)
            if used > (job.peak_vram_mib or 0):
                job.peak_vram_mib = used
                out["peaks"] += 1
            if job.queue != SHARED or not job.vram_mib or job.status != JobStatus.RUNNING.value:
                continue
            seen.add(job.id)
            with _over_lock:
                if used <= job.vram_mib + OVERUSE_MARGIN_MIB:
                    _over_since.pop(job.id, None)
                    continue
                since = _over_since.setdefault(job.id, now)
            if now - since >= OVERUSE_SECONDS:
                message = _overuse_message(job, used)
                if service.fail_job(session, backend, job, message=message, actor="system",
                                    action="job.vram_overuse", detail={"used_mib": used, "vram_mib": job.vram_mib}):
                    out["overuse"] += 1
                    notices.append((job, "工作已停止：VRAM 用量超過宣告", message, "vram_overuse"))
                with _over_lock:
                    _over_since.pop(job.id, None)
        with _over_lock:   # 已結束或不在用量清單的工作不再追蹤
            for job_id in [k for k in _over_since if k not in seen]:
                _over_since.pop(job_id, None)
        session.commit()
    try:
        layout = capacity_settings.current_layout(session, backend)
    except Exception as exc:  # noqa: BLE001
        log.warning("讀取 GPU 區塊設定失敗：%s", exc)
        layout = None
    for job, problem in service.affected_jobs(session, backend, layout):
        message = _unplaceable_message(problem)
        if service.fail_job(session, backend, job, message=message, actor="system", action="job.unplaceable",
                            detail={"code": problem.code}):
            out["unplaceable"] += 1
            notices.append((job, "工作已失敗：GPU 容量設定改變後排不到", message, problem.code))
    session.commit()
    for job, title, message, code in notices:
        service.notify_failed(job, title, message, code)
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

    def apply_capacity(backend) -> bool:
        """把目前的區塊設定交給後端（API 啟動時）；成功回 True。"""
        try:
            with app.state.sessionmaker() as session:
                service.ensure_defaults(session)
                capacity_settings.apply(backend, capacity_settings.current_layout(session, backend))
                session.commit()
            return True
        except Exception as exc:  # noqa: BLE001
            log.warning("套用 GPU 區塊設定到排程後端失敗（下一輪再試）：%s", exc)
            return False

    # GPU 用量（sync_capacity）每 GPU_USAGE_SECONDS 秒；工作與訓練同步仍每 JOB_SYNC_SECONDS 秒
    usage_interval = min(usage_seconds(env), interval)

    def loop() -> None:
        applied = False
        backend = project_cleanup.job_backend(app.state)
        if backend is not None:
            applied = apply_capacity(backend)
        next_jobs = time.monotonic() + interval
        while not stop.wait(usage_interval):
            try:
                backend = project_cleanup.job_backend(app.state)
                if backend is None:
                    continue
                if not applied:
                    applied = apply_capacity(backend)
                with app.state.sessionmaker() as session:
                    try:
                        sync_capacity(session, backend)
                    except Exception as exc:  # noqa: BLE001
                        session.rollback()
                        log.warning("GPU 區塊同步失敗（下一輪再試）：%s", exc)
                if time.monotonic() < next_jobs:
                    continue
                next_jobs = time.monotonic() + interval
                with app.state.sessionmaker() as session:
                    sync_active_jobs(session, backend)
                with app.state.sessionmaker() as session:
                    sync_active_runs(session, app.state, backend)
            except Exception as exc:  # noqa: BLE001  資料庫或叢集暫時連不上不應讓執行緒結束
                log.warning("排程工作背景同步失敗（%s 秒後再試）：%s", usage_interval, exc)

    thread = threading.Thread(target=loop, name="job-sync", daemon=True)
    thread.start()
    app.state.job_sync_stop = stop
    return thread
