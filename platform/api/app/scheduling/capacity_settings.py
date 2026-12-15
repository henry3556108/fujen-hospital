"""GPU 容量設定（docs/specs/gpu-ticket-vram.md 第 3 節、9.1、9.7）：資料庫的設定列 → capacity.Layout。

- 設定存在 gpu_capacity_settings（單列 id=1）；第一次建立時從舊的 shared_scheduling_settings 搬
  time_slice_replicas → max_concurrent_shared、job_timeout_minutes（舊表保留，相容 API 讀寫時同步）。
- 實體卡清單是部署事實：環境變數 GPU_CARDS（capacity.cards_from_env）；沒設時由後端回報（backend.cards()）。
- apply()：把 Layout 交給後端（configure_capacity），API 啟動時、設定儲存後呼叫；後端沒有這個方法就跳過。
"""
from __future__ import annotations

import logging
import weakref
from dataclasses import replace

from sqlalchemy.orm import Session

from app.models import utcnow
from app.scheduling import capacity
from app.scheduling.capacity import (POOLS, BlockDef, Card, CapacityError, CapacitySettings, Layout)
from app.scheduling.models import GpuCapacitySettings, GpuTicket, SharedSchedulingSettings

log = logging.getLogger(__name__)

POOL_LABELS = {capacity.EXCLUSIVE: "獨佔池", capacity.SHARED: "共享池"}


# 部署時自動建立、還沒有人改過的設定，「最後修改」顯示這個（smoke G5-12：原本顯示「—」）
SYSTEM_ACTOR = "系統（部署時自動建立）"


def ensure_settings(session: Session) -> GpuCapacitySettings:
    """取得設定列；第一次使用時建立（搬舊設定），也一併建立兩個池的號碼牌計數器。不 commit 以外的變更。"""
    row = session.get(GpuCapacitySettings, 1)
    if row is not None:
        return row
    old = session.get(SharedSchedulingSettings, 1)
    row = GpuCapacitySettings(
        id=1, driver_reserve_mib=capacity.DEFAULT_DRIVER_RESERVE_MIB,
        safety_margin_pct=capacity.DEFAULT_SAFETY_MARGIN_PCT,
        resident_reserve=dict(capacity.DEFAULT_RESIDENT_RESERVE), blocks=[],
        max_concurrent_shared=old.time_slice_replicas if old else capacity.DEFAULT_MAX_CONCURRENT_SHARED,
        job_timeout_minutes=old.job_timeout_minutes if old else capacity.DEFAULT_JOB_TIMEOUT_MINUTES,
        updated_by=SYSTEM_ACTOR, updated_at=utcnow())
    session.add(row)
    for pool in POOLS:
        if session.get(GpuTicket, pool) is None:
            session.add(GpuTicket(pool=pool, next_no=1))
    session.flush()
    return row


def to_settings(row: GpuCapacitySettings) -> CapacitySettings:
    return CapacitySettings(
        driver_reserve_mib=int(row.driver_reserve_mib), safety_margin_pct=float(row.safety_margin_pct),
        resident_reserve={str(k): int(v) for k, v in (row.resident_reserve or {}).items()},
        blocks=tuple(BlockDef.from_dict(d) for d in (row.blocks or [])),
        max_concurrent_shared=int(row.max_concurrent_shared), job_timeout_minutes=int(row.job_timeout_minutes))


def settings_dict(s: CapacitySettings, cards: list[Card] | None = None) -> dict:
    """API 輸出。blocks 沒有設定時回依卡數算的預設區塊，blocks_default=true。"""
    blocks = [b.to_dict() for b in s.blocks]
    is_default = not blocks
    if is_default and cards:
        blocks = [b.to_dict() for b in capacity.default_blocks(cards)]
    return {"driver_reserve_mib": s.driver_reserve_mib, "safety_margin_pct": s.safety_margin_pct,
            "resident_reserve": dict(s.resident_reserve), "blocks": blocks, "blocks_default": is_default,
            "max_concurrent_shared": s.max_concurrent_shared, "job_timeout_minutes": s.job_timeout_minutes}


def row_out(row: GpuCapacitySettings, cards: list[Card] | None = None) -> dict:
    return settings_dict(to_settings(row), cards) | {
        "updated_by": row.updated_by or SYSTEM_ACTOR, "updated_at": row.updated_at.isoformat() if row.updated_at else None}


def cards_of(backend) -> list[Card]:
    """GPU_CARDS 環境變數優先；沒設時問後端（假後端、Kubernetes 後端由節點回報）。讀不到回空清單。"""
    try:
        cards = capacity.cards_from_env()
    except ValueError:
        log.warning("GPU_CARDS 格式不正確（應為 編號:UUID:總量MiB@節點，以逗號分隔），改用後端回報", exc_info=True)
        cards = []
    if cards:
        return cards
    fn = getattr(backend, "cards", None) if backend is not None else None
    if fn is None:
        return []
    try:
        return list(fn() or [])
    except Exception:  # noqa: BLE001  叢集暫時連不上：當作沒有卡（不檢查上限）
        log.warning("讀取 GPU 卡片清單失敗", exc_info=True)
        return []


def layout_for(cards: list[Card], s: CapacitySettings) -> tuple[Layout | None, list[str] | None]:
    """(layout, None) 或 (None, 錯誤清單)。沒有任何卡時回 (None, None)：不做容量檢查（舊行為）。"""
    if not cards:
        return None, None
    try:
        return capacity.compute(cards, s), None
    except CapacityError as exc:
        return None, exc.errors


def current(session: Session, backend) -> tuple[Layout | None, list[str] | None, list[Card], CapacitySettings]:
    row = ensure_settings(session)
    s = to_settings(row)
    cards = cards_of(backend)
    layout, errors = layout_for(cards, s)
    return layout, errors, cards, s


def current_layout(session: Session, backend) -> Layout | None:
    return current(session, backend)[0]


# 每個後端物件只在第一次用到時自動套用一次（API 啟動、測試換後端）；設定儲存後由 apply() 明確再套用
_applied: "weakref.WeakKeyDictionary[object, bool]" = weakref.WeakKeyDictionary()


def apply(backend, layout: Layout | None) -> None:
    """把 Layout 交給後端。後端沒有 configure_capacity（舊版）或沒有 Layout 時跳過。例外往上丟。"""
    if backend is None or layout is None:
        return
    fn = getattr(backend, "configure_capacity", None)
    if fn is None:
        return
    fn(layout)
    try:
        _applied[backend] = True
    except TypeError:   # 不支援弱參照的物件：之後每次都會再套用，不影響正確性
        pass


def ensure_applied(session: Session, backend) -> None:
    """第一次用到這個後端時套用目前的設定；失敗只寫 log（下次再試），不擋送出。"""
    if backend is None:
        return
    try:
        if _applied.get(backend):
            return
    except TypeError:
        pass
    try:
        apply(backend, current_layout(session, backend))
    except Exception:  # noqa: BLE001
        log.warning("套用 GPU 區塊設定到排程後端失敗（下次再試）", exc_info=True)


def merged(row: GpuCapacitySettings, changes: dict) -> CapacitySettings:
    """目前設定套上變更（None 的欄位不改）。blocks 給空清單＝改回預設區塊。"""
    s = to_settings(row)
    values = {}
    for key in ("driver_reserve_mib", "safety_margin_pct", "max_concurrent_shared", "job_timeout_minutes"):
        if changes.get(key) is not None:
            values[key] = changes[key]
    if changes.get("resident_reserve") is not None:
        values["resident_reserve"] = {str(k): int(v) for k, v in changes["resident_reserve"].items()}
    if changes.get("blocks") is not None:
        values["blocks"] = tuple(BlockDef.from_dict(d) for d in changes["blocks"])
    return replace(s, **values)


def store(row: GpuCapacitySettings, s: CapacitySettings, actor: str) -> None:
    row.driver_reserve_mib, row.safety_margin_pct = s.driver_reserve_mib, s.safety_margin_pct
    row.resident_reserve = dict(s.resident_reserve)
    row.blocks = [b.to_dict() for b in s.blocks]
    row.max_concurrent_shared, row.job_timeout_minutes = s.max_concurrent_shared, s.job_timeout_minutes
    row.updated_by, row.updated_at = actor, utcnow()
    session = _session_of(row)
    if session is not None:   # 舊表同步（相容 API 與舊程式讀）
        old = session.get(SharedSchedulingSettings, 1)
        if old is not None:
            old.time_slice_replicas, old.job_timeout_minutes = s.max_concurrent_shared, s.job_timeout_minutes


def _session_of(row):
    from sqlalchemy.orm import object_session

    return object_session(row)


def cards_out(cards: list[Card]) -> list[dict]:
    return [{"index": c.index, "uuid": c.uuid, "total_mib": c.total_mib, "node": c.node}
            for c in sorted(cards, key=lambda c: c.index)]
