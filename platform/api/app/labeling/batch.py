"""批次自動影像標注：一次送出多張影像（一個序列的全部或部分切面、可跨多個研究），背景逐張處理。

- 送出（create_batch）在請求內完成身分、Labeling 權限（路由）、專案邊界與每張影像的存取檢查，
  再把每張影像記成一筆待處理項目，立即回應批次編號。
- 背景（run_pending）逐張呼叫單張的 service.submit_autolabel，沿用取代舊草稿規則與稽核；一次只送一張給
  自動影像標注服務。多副本 API 以 PostgreSQL advisory lock 確保同一時間只有一個程序在處理。
- 卡住的項目：處理中（running）的項目在取得鎖時一定是上一個程序中斷留下的（同時間只有一個程序處理），
  一律退回待處理後續跑。API 重新啟動後背景執行緒也會自動接手未完成的批次。
- 取消：未處理的項目標成「已取消」，不再送出；正在處理的那一張會做完。
"""
import logging
import os
import threading
from datetime import datetime, timezone

from sqlalchemy import func, select, text, update
from sqlalchemy.orm import Session

from app import audit
from app.admin_service import Conflict, NotFound
from app.audit import AuditCategory
from app.labeling import service
from app.labeling.autolabel import AutolabelClient, autolabel_from_env
from app.labeling.models import Annotation, AutolabelBatch, AutolabelBatchItem
from app.labeling.payloads import InvalidPayload
from app.models import utcnow

log = logging.getLogger(__name__)

MAX_ITEMS = 5000   # 約 25～50 位病人的 CT 序列；背景逐張處理
ACTIVE = ("queued", "running")
# 這些原因代表「這張影像不適用」而不是故障：記為略過
SKIP_REASONS = {"empty", "rejected"}
LOCK_KEY = 0x41555442          # 'AUTB'：pg_try_advisory_lock 的鍵
POLL_SECONDS = 5.0


def _iso(value: datetime | None) -> str | None:
    if value is None:
        return None
    return (value if value.tzinfo else value.replace(tzinfo=timezone.utc)).isoformat()


def batch_out(b: AutolabelBatch) -> dict:
    done = b.succeeded + b.skipped + b.failed
    return {"id": b.id, "project_id": b.project_id, "model": b.model, "replace": b.replace, "scope": b.scope,
            "status": b.status, "total": b.total, "processed": done, "succeeded": b.succeeded,
            "skipped": b.skipped, "failed": b.failed, "created_by": b.created_by, "created_at": _iso(b.created_at),
            "updated_at": _iso(b.updated_at), "finished_at": _iso(b.finished_at), "cancelled_by": b.cancelled_by}


def item_out(i: AutolabelBatchItem, annotation_status: str | None = None) -> dict:
    return {"id": i.id, "position": i.position, "study_instance_uid": i.study_instance_uid,
            "sop_instance_uid": i.sop_instance_uid, "label": i.label, "status": i.status, "reason": i.reason,
            "run_id": i.run_id, "annotation_id": i.annotation_id, "annotation_status": annotation_status,
            "duration_ms": i.duration_ms}


def create_batch(session: Session, client: AutolabelClient, *, project_id: int, actor: str, source_ip: str | None,
                 model: str, items: list[dict], replace: bool = True, scope: str = "") -> AutolabelBatch:
    """items：[{study_instance_uid, sop_instance_uid, label?}]，依畫面順序。每張都要在本專案、可存取。"""
    if not items:
        raise InvalidPayload("請至少選一張影像")
    if len(items) > MAX_ITEMS:
        raise InvalidPayload(f"一次最多 {MAX_ITEMS} 張，這次選了 {len(items)} 張；請縮小範圍或分批送出")
    seen: set[str] = set()
    for it in items:
        sop = it["sop_instance_uid"]
        if sop in seen:
            raise InvalidPayload(f"影像 {sop} 重複選了兩次")
        seen.add(sop)
        # 專案邊界：研究要在本專案且可存取（Accession 清單），影像要屬於該研究；不符一律 404，不透露其他專案的資料
        service.resolve_target(session, project_id, it["study_instance_uid"], None, sop)
    models = {m["name"] for m in service.autolabel_models(client)}
    if model not in models:
        raise service.AutolabelFailed(404, f"自動影像標注服務沒有模型 {model}", "unknown_model")
    batch = AutolabelBatch(project_id=project_id, model=model, replace=replace, scope=scope[:500],
                           total=len(items), created_by=actor, source_ip=source_ip)
    session.add(batch)
    session.flush()
    for n, it in enumerate(items, start=1):
        session.add(AutolabelBatchItem(batch_id=batch.id, project_id=project_id, position=n,
                                       study_instance_uid=it["study_instance_uid"],
                                       sop_instance_uid=it["sop_instance_uid"], label=(it.get("label") or "")[:128]))
    audit.record(session, actor=actor, category=AuditCategory.DATASET, action="autolabel.batch_create",
                 target=f"project:{project_id}/autolabel-batch:{batch.id}", source_ip=source_ip,
                 detail={"model": model, "total": len(items), "replace": replace, "scope": batch.scope})
    session.commit()
    return batch


def get_batch(session: Session, project_id: int, batch_id: int) -> AutolabelBatch:
    b = session.get(AutolabelBatch, batch_id)
    if b is None or b.project_id != project_id:
        raise NotFound("找不到這個批次")
    return b


def list_batches(session: Session, project_id: int, limit: int = 50) -> list[AutolabelBatch]:
    return list(session.scalars(select(AutolabelBatch).where(AutolabelBatch.project_id == project_id)
                                .order_by(AutolabelBatch.id.desc()).limit(limit)))


def batch_items(session: Session, b: AutolabelBatch) -> list[dict]:
    """批次的每張結果；研究目前不可存取（例如移出 Accession 清單）的不列出。"""
    visible = service.accessible_study_uids(session, b.project_id)
    rows = [i for i in session.scalars(select(AutolabelBatchItem).where(AutolabelBatchItem.batch_id == b.id)
                                       .order_by(AutolabelBatchItem.position)) if i.study_instance_uid in visible]
    ids = [i.annotation_id for i in rows if i.annotation_id is not None]
    status = dict(session.execute(select(Annotation.id, Annotation.status).where(Annotation.id.in_(ids))).all()) \
        if ids else {}
    return [item_out(i, status.get(i.annotation_id)) for i in rows]


def cancel_batch(session: Session, b: AutolabelBatch, *, actor: str, source_ip: str | None) -> AutolabelBatch:
    if b.status not in ACTIVE:
        raise Conflict("這個批次已經結束，不能取消")
    now = utcnow()
    session.execute(update(AutolabelBatchItem).where(AutolabelBatchItem.batch_id == b.id,
                                                     AutolabelBatchItem.status == "pending")
                    .values(status="cancelled", reason="批次已取消", finished_at=now))
    b.status, b.cancelled_by, b.finished_at, b.updated_at = "cancelled", actor, now, now
    audit.record(session, actor=actor, category=AuditCategory.DATASET, action="autolabel.batch_cancel",
                 target=f"project:{b.project_id}/autolabel-batch:{b.id}", source_ip=source_ip,
                 detail={"total": b.total, "succeeded": b.succeeded, "skipped": b.skipped, "failed": b.failed})
    session.commit()
    return b


def confirm_batch(session: Session, b: AutolabelBatch, *, actor: str, source_ip: str | None) -> list[int]:
    """把這一批產生、目前仍是待確認的標註一次確認（每筆照單筆確認寫稽核）。回傳確認的標註 id。"""
    ids = [i for i in session.scalars(select(AutolabelBatchItem.annotation_id).where(
        AutolabelBatchItem.batch_id == b.id, AutolabelBatchItem.annotation_id.is_not(None))
        .order_by(AutolabelBatchItem.position))]
    visible = service.accessible_study_uids(session, b.project_id)
    done = []
    for a_id in ids:
        a = session.get(Annotation, a_id)
        if a is None or a.status != "draft" or a.study_instance_uid not in visible:
            continue
        service.confirm_annotation(session, project_id=b.project_id, annotation_id=a_id, actor=actor,
                                   source_ip=source_ip)
        done.append(a_id)
    return done


# ---------- 背景處理 ----------

def _client(state) -> AutolabelClient | None:
    client = getattr(state, "autolabel", None)
    if client is None:
        client = autolabel_from_env(os.environ)
        if client is not None:
            state.autolabel = client
    return client


def _finish_if_done(session: Session, b: AutolabelBatch) -> None:
    left = session.scalar(select(func.count()).select_from(AutolabelBatchItem).where(
        AutolabelBatchItem.batch_id == b.id, AutolabelBatchItem.status.in_(("pending", "running"))))
    if left == 0 and b.status in ACTIVE:
        now = utcnow()
        b.status, b.finished_at, b.updated_at = "done", now, now
        audit.record(session, actor=b.created_by, category=AuditCategory.DATASET, action="autolabel.batch_complete",
                     target=f"project:{b.project_id}/autolabel-batch:{b.id}", source_ip=b.source_ip,
                     detail={"total": b.total, "succeeded": b.succeeded, "skipped": b.skipped, "failed": b.failed})


def _claim(session: Session) -> AutolabelBatchItem | None:
    """下一張待處理影像（最早的批次先做），標成處理中。"""
    q = (select(AutolabelBatchItem).join(AutolabelBatch, AutolabelBatch.id == AutolabelBatchItem.batch_id)
         .where(AutolabelBatch.status.in_(ACTIVE), AutolabelBatchItem.status == "pending")
         .order_by(AutolabelBatch.id, AutolabelBatchItem.position).limit(1).with_for_update(skip_locked=True))
    item = session.scalars(q).first()
    if item is None:
        return None
    b = session.get(AutolabelBatch, item.batch_id)
    now = utcnow()
    item.status, item.started_at = "running", now
    if b.status == "queued":
        b.status = "running"
    b.updated_at = now
    session.commit()
    return item


def _process(state, client: AutolabelClient, item_id: int) -> None:
    with state.sessionmaker() as session:
        item = session.get(AutolabelBatchItem, item_id)
        b = session.get(AutolabelBatch, item.batch_id)
        status, reason, run_id, annotation_id, duration = "failed", "", None, None, 0
        try:
            run, annotation = service.submit_autolabel(
                session, client, project_id=b.project_id, actor=b.created_by, source_ip=b.source_ip, model=b.model,
                study_uid=item.study_instance_uid, sop_uid=item.sop_instance_uid, replace=b.replace)
            status, run_id, annotation_id, duration = "succeeded", run.id, annotation.id, run.duration_ms
            replaced = getattr(annotation, "replaced_ids", [])
            if replaced:
                reason = "取代舊草稿 #" + "、#".join(str(x) for x in replaced)
        except service.AutolabelFailed as exc:
            status = "skipped" if exc.reason in SKIP_REASONS else "failed"
            reason = exc.message
        except NotFound as exc:
            reason = f"影像已不在本專案或無法存取：{exc}"
        except Exception as exc:  # noqa: BLE001  單張失敗不影響其他張
            session.rollback()
            log.warning("批次自動影像標注 #%s 第 %s 張失敗：%s", b.id, item.position, exc, exc_info=True)
            reason = f"處理失敗：{type(exc).__name__}"
    with state.sessionmaker() as session:
        item = session.get(AutolabelBatchItem, item_id)
        b = session.get(AutolabelBatch, item.batch_id)
        item.status, item.reason, item.run_id, item.annotation_id = status, reason[:500], run_id, annotation_id
        item.duration_ms, item.finished_at = duration, utcnow()
        setattr(b, status, getattr(b, status) + 1)
        b.updated_at = utcnow()
        _finish_if_done(session, b)
        session.commit()


def _recover(session: Session) -> None:
    """上一個程序中斷留下的「處理中」項目退回待處理（呼叫時已持有處理鎖）。"""
    session.execute(update(AutolabelBatchItem).where(AutolabelBatchItem.status == "running")
                    .values(status="pending", started_at=None))
    for b in session.scalars(select(AutolabelBatch).where(AutolabelBatch.status.in_(ACTIVE))):
        _finish_if_done(session, b)
    session.commit()


def run_pending(state, max_items: int | None = None) -> int:
    """處理待處理的項目直到沒有（或達 max_items）。回傳處理張數。多副本時拿不到鎖就直接返回。"""
    client = _client(state)
    if client is None:
        return 0
    with state.sessionmaker() as probe:
        bind = probe.get_bind()
    postgres = bind.dialect.name == "postgresql"
    if not postgres:
        return _drain(state, client, max_items)
    # advisory lock 是「連線層級」的：取鎖、處理、解鎖必須在同一條連線上。
    # 不能用 Session 取鎖後 commit——commit 會把連線還回連線池，之後解鎖跑在別條連線上解不掉，
    # 鎖就留在池裡的閒置連線，背景執行緒從此拿不到鎖，新批次永遠停在「等待中」。
    with bind.connect().execution_options(isolation_level="AUTOCOMMIT") as lock_conn:
        if not lock_conn.execute(text("SELECT pg_try_advisory_lock(:k)"), {"k": LOCK_KEY}).scalar():
            return 0
        try:
            return _drain(state, client, max_items)
        finally:
            lock_conn.execute(text("SELECT pg_advisory_unlock(:k)"), {"k": LOCK_KEY})


def _drain(state, client: AutolabelClient, max_items: int | None) -> int:
    """（已持有處理鎖）接手中斷的項目，再逐張處理直到沒有或達 max_items。"""
    with state.sessionmaker() as session:
        _recover(session)
    count = 0
    while max_items is None or count < max_items:
        with state.sessionmaker() as session:
            item = _claim(session)
            item_id = item.id if item is not None else None
        if item_id is None:
            break
        _process(state, client, item_id)
        count += 1
    return count


def kick(state) -> None:
    """通知背景執行緒有新批次。測試或未啟動背景執行緒時（autolabel_batch_inline）直接在呼叫端處理。"""
    if getattr(state, "autolabel_batch_inline", False):
        run_pending(state)
        return
    event = getattr(state, "autolabel_batch_event", None)
    if event is None:
        start(state)
        event = state.autolabel_batch_event
    event.set()


def start(state) -> threading.Thread | None:
    """啟動背景執行緒（每個程序一條）；啟動時也會接手未完成的批次。"""
    if getattr(state, "autolabel_batch_event", None) is not None:
        return None
    event = threading.Event()
    state.autolabel_batch_event = event

    def loop() -> None:
        while True:
            event.wait(POLL_SECONDS)
            event.clear()
            try:
                run_pending(state)
            except Exception as exc:  # noqa: BLE001  資料庫或服務暫時連不上不應讓執行緒結束
                log.warning("批次自動影像標注背景處理失敗（%s 秒後再試）：%s", POLL_SECONDS, exc)

    thread = threading.Thread(target=loop, name="autolabel-batch", daemon=True)
    thread.start()
    return thread
