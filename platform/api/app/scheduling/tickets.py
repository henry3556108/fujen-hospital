"""號碼牌、上限檢查、等待原因（docs/specs/gpu-ticket-vram.md 5.3、5.4、9.4）。

- limit_problem()：依 Layout 檢查一個工作的 (gpu_count, vram_mib)，超過上限回四段訊息（不允許什麼／為什麼／
  怎麼辦／技術代碼），送出時丟 CapacityRejected、改設定與同步迴圈的「排不到」也用同一段檢查。
- take()：取號（SELECT … FOR UPDATE），與建立 Job 同一交易；回滾時號碼一起回滾，不跳號。
- wait_info()：排隊中工作的順位（1 起算）與等待原因。
- pool_capacity()：佇列頁每個池的容量摘要。
"""
from __future__ import annotations

from dataclasses import dataclass

from sqlalchemy import select
from sqlalchemy.orm import Session

from app.scheduling.capacity import EXCLUSIVE, SHARED, Layout
from app.scheduling.estimate import SOURCE_LABELS, gb
from app.scheduling.models import GpuTicket, Job
from app.scheduling.states import JobStatus

GPU_POOLS = (EXCLUSIVE, SHARED)


@dataclass(frozen=True)
class Problem:
    code: str
    title: str
    reason: str
    action: str
    technical: str

    def detail(self) -> dict:
        return {"code": self.code, "title": self.title, "reason": self.reason, "action": self.action,
                "technical": self.technical}

    def text(self) -> str:
        return f"{self.title}。{self.reason}；{self.action}（{self.technical}）"


def _gb_int(mib: int) -> str:
    """給「改成 N GB 以下」用：無條件捨去到 0.1 GB，整數時不帶小數。"""
    value = int(mib * 10 / 1024) / 10
    return f"{value:g}"


def exclusive_same_card(layout: Layout | None) -> bool:
    """獨佔區塊都在同一張卡（驗收模式）：多塊的任務在同一個行程裡合併使用（上限＝每塊 × 塊數）。"""
    cards = {b.card.index for b in layout.exclusive} if layout else set()
    return len(cards) == 1 and len(layout.exclusive) > 1


def per_block_vram(layout: Layout | None, pool: str, gpu_count: int, total_mib: int, source: str | None) -> int:
    """預估值（歷史、對照表、範本預設、管理員覆寫）是整個任務的用量；使用者在畫面填的是每塊。
    驗收模式（獨佔區塊同卡）申請多塊時，把整個任務的用量平分到每塊；區塊在不同卡時，平台範本只用一張卡，不平分。"""
    if pool != EXCLUSIVE or gpu_count <= 1 or source == "user" or not exclusive_same_card(layout):
        return total_mib
    return -(-total_mib // gpu_count)


def limit_problem(layout: Layout | None, pool: str, gpu_count: int, vram_mib: int, *,
                  source: str | None = None) -> Problem | None:
    """超過上限回 Problem；沒有 Layout（沒有卡的資訊）或 CPU 池不檢查。"""
    if layout is None or pool not in GPU_POOLS:
        return None
    note = f"（預估來源：{SOURCE_LABELS[source]}）" if source and source not in ("user",) and source in SOURCE_LABELS else ""
    if pool == EXCLUSIVE:
        blocks = layout.exclusive_count
        if gpu_count > blocks:
            if blocks == 0:
                return Problem("gpu_count_exceeds_pool", "不允許送出：獨佔池目前沒有區塊",
                               f"這個任務申請 {gpu_count} 塊，但目前的 GPU 區塊設定沒有獨佔區塊",
                               "請管理員在「GPU 容量設定」加入獨佔區塊，或把專案改綁共享池的 GPU 群組",
                               f"gpu_count_exceeds_pool（申請 {gpu_count} 塊，上限 0 塊）")
            return Problem("gpu_count_exceeds_pool", "不允許送出：申請的區塊數超過獨佔池",
                           f"這個任務申請 {gpu_count} 塊，獨佔池只有 {blocks} 塊",
                           f"把區塊數改成 {blocks} 以下，或請管理員增加獨佔區塊",
                           f"gpu_count_exceeds_pool（申請 {gpu_count} 塊，上限 {blocks} 塊）")
        limit = layout.exclusive_max_vram_mib
        if vram_mib > limit:
            total = vram_mib * gpu_count
            need = -(-total // limit) if limit else 0
            if exclusive_same_card(layout) and gpu_count < need <= blocks:
                action = (f"把區塊數改成 {need} 塊（驗收模式的獨佔區塊在同一張卡，多塊可合併使用，"
                          f"每塊 {gb(-(-total // need))}），或把 VRAM 需求改成 {_gb_int(limit)} GB 以下")
            else:
                action = f"把 VRAM 需求改成 {_gb_int(limit)} GB 以下，或請管理員調整區塊大小"
            return Problem("vram_exceeds_block", "不允許送出：VRAM 需求超過獨佔區塊上限",
                           f"這個任務每塊需要 {gb(vram_mib)}{note}，獨佔池每塊最多 {gb(limit)}",
                           action,
                           f"vram_exceeds_block（需要 {vram_mib} MiB，上限 {limit} MiB）")
        return None
    limit = layout.shared_max_vram_mib
    if vram_mib > limit:
        resident = layout.settings.resident_total
        extra = f"（已扣常駐服務 {gb(resident)}）" if resident else ""
        if not layout.shared:
            return Problem("vram_exceeds_pool", "不允許送出：共享池目前沒有區塊",
                           "目前的 GPU 區塊設定沒有共享區塊",
                           "請管理員在「GPU 容量設定」加入共享區塊，或把專案改綁獨佔池的 GPU 群組",
                           f"vram_exceeds_pool（需要 {vram_mib} MiB，上限 0 MiB）")
        return Problem("vram_exceeds_pool", "不允許送出：VRAM 需求超過共享池上限",
                       f"這個任務需要 {gb(vram_mib)}{note}，共享池單一任務最多 {gb(limit)}{extra}",
                       f"把 VRAM 需求改成 {_gb_int(limit)} GB 以下、改用獨佔池，或請管理員調整區塊大小或常駐保留",
                       f"vram_exceeds_pool（需要 {vram_mib} MiB，上限 {limit} MiB）")
    return None


def take(session: Session, pool: str) -> int:
    """取下一個號碼（同一交易內鎖住計數列）。不 commit。"""
    row = session.get(GpuTicket, pool, with_for_update=True)
    if row is None:
        row = GpuTicket(pool=pool, next_no=1)
        session.add(row)
        session.flush()
    number = row.next_no
    row.next_no = number + 1
    return number


def ticket_label(job: Job) -> str:
    return f"#{job.ticket_no}" if job.ticket_no is not None else f"工作 {job.id}"


# ---------------------------------------------------------------- 使用中

def block_usage(backend) -> dict[str, list[tuple[str, int]]] | None:
    fn = getattr(backend, "block_usage", None)
    if fn is None:
        return None
    try:
        return fn() or {}
    except Exception:  # noqa: BLE001  讀不到用量：等待原因只寫順位
        return None


def _jobs_by_name(session: Session, names: set[str]) -> dict[str, Job]:
    if not names:
        return {}
    return {j.k8s_name: j for j in session.scalars(select(Job).where(Job.k8s_name.in_(names)))}


def pool_capacity(layout: Layout | None, usage: dict | None, pool: str) -> dict | None:
    if layout is None or pool not in GPU_POOLS:
        return None
    usage = usage or {}
    if pool == EXCLUSIVE:
        used = sum(1 for b in layout.exclusive if usage.get(b.id))
        return {"blocks": layout.exclusive_count, "used_blocks": used, "max_vram_mib": layout.exclusive_max_vram_mib}
    used_mib = sum(v for b in layout.shared for _, v in usage.get(b.id, []))
    running = len({n for b in layout.shared for n, _ in usage.get(b.id, [])})
    total = layout.shared_total_mib
    return {"total_mib": total, "used_mib": used_mib, "resident_mib": layout.settings.resident_total,
            "free_mib": max(0, total - used_mib), "max_vram_mib": layout.shared_max_vram_mib,
            "running": running, "max_concurrent": layout.settings.max_concurrent_shared}


def _head_reason(job: Job, layout: Layout | None, usage: dict | None, names: dict[str, Job]) -> str:
    if layout is None or usage is None:
        return "輪到你了，等待資源"
    if job.queue == EXCLUSIVE:
        need = max(1, job.gpu_count or 1)
        free = [b for b in layout.exclusive if not usage.get(b.id) and b.task_limit_mib >= (job.vram_mib or 0)]
        if len(free) >= need:
            return "輪到你了，資源足夠，等待排程放行"
        busy = []
        for b in layout.exclusive:
            for name, _ in usage.get(b.id, []):
                other = names.get(name)
                busy.append(f"區塊 {b.number} 執行 {ticket_label(other) if other else name}")
        tail = f"（{'、'.join(busy)}）" if busy else ""
        return f"輪到你了，等待資源：需要 {need} 塊，目前空 {len(free)} 塊{tail}"
    running = len({n for b in layout.shared for n, _ in usage.get(b.id, [])})
    limit = layout.settings.max_concurrent_shared
    if running >= limit:
        return f"輪到你了，等待資源：共享池已有 {running} 件執行中（上限 {limit}）"
    best = max(layout.shared, key=lambda b: (b.task_limit_mib - sum(v for _, v in usage.get(b.id, [])), -b.number),
               default=None)
    if best is None:
        return "輪到你了，等待資源：目前沒有共享區塊"
    free = best.task_limit_mib - sum(v for _, v in usage.get(best.id, []))
    if (job.vram_mib or 0) > free:
        return f"輪到你了，等待資源：需要 {gb(job.vram_mib)}，可用最多 {gb(max(0, free))}（區塊 {best.number}）"
    return "輪到你了，資源足夠，等待排程放行"


_UNSET = object()


def wait_info(session: Session, backend, layout: Layout | None, queue: str, waiting: list[Job],
              usage=_UNSET) -> dict[int, dict]:
    """waiting：依實際佇列順序排好的排隊中工作。回 {job_id: {"position", "wait_reason"}}。
    usage：已讀好的 block_usage（None＝讀不到）；沒給時這裡讀。"""
    out: dict[int, dict] = {}
    if not waiting:
        return out
    if usage is _UNSET:
        usage = block_usage(backend) if queue in GPU_POOLS else None
    names = _jobs_by_name(session, {n for rows in (usage or {}).values() for n, _ in rows})
    for i, job in enumerate(waiting):
        if i:
            ahead = waiting[:i]
            shown = "、".join(ticket_label(j) for j in ahead[:5]) + ("…" if len(ahead) > 5 else "")
            reason = f"前面還有 {i} 個號碼（{shown}）" if queue in GPU_POOLS else f"前面還有 {i} 件工作"
        elif queue in GPU_POOLS:
            reason = _head_reason(job, layout, usage, names)
        else:
            reason = "輪到你了，等待 CPU 資源"
        out[job.id] = {"position": i + 1, "wait_reason": reason}
    return out


def queued_jobs(session: Session, queue: str) -> list[Job]:
    return list(session.scalars(select(Job).where(Job.queue == queue, Job.status == JobStatus.QUEUED.value)
                                .order_by(Job.id)))
