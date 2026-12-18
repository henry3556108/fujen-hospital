import logging
import os
import re
import secrets
from datetime import timezone

from sqlalchemy import select, text
from sqlalchemy.orm import Session, object_session

from app.audit import AuditCategory, record
from app.models import Project, User, utcnow
from app.permissions import AccountType
from collections.abc import Callable

from dataclasses import dataclass, replace

from app.scheduling import capacity_settings, estimate as vram, failures, notify, resources, tickets
from app.scheduling.backend import BackendJob, JobBackend, JobSpec, NotWaiting, PartialReorder, Workload
from app.scheduling.capacity import EXCLUSIVE, SHARED, Layout
from app.scheduling.models import GpuCapacitySettings, GpuGroup, Job, JobHold, NodeSetting, SharedSchedulingSettings
from app.scheduling.states import TERMINAL, InvalidTransition, JobStatus, check_transition, path_to

# 兩個 GPU 池（架構決策：獨占 2 張、共享 1 張時間片；不用 MIG）
POOL_MODES = {"gpu-exclusive": "exclusive", "gpu-shared": "shared"}
DEFAULT_GROUPS = [("gpu-exclusive", "gpu-exclusive", 2, "exclusive"), ("gpu-shared", "gpu-shared", 1, "shared")]

log = logging.getLogger(__name__)

# 調整佇列與暫存會先刪除叢集中的 Job、之後才改資料庫（調整佇列要數秒）。這段期間其他請求同步狀態時
# 找不到 Job，不能當成工作消失。PostgreSQL 以 advisory lock 串起兩者（多個 API 副本也有效）；
# SQLite（單元測試）只有一條連線，不需要
CLUSTER_CHANGE_LOCK = 7_310_001

# 叢集找不到 Job 時，建立未滿這麼多秒的工作先不判失敗（剛送出、Job 可能還沒出現或 API 快取尚未更新）。
# JOB_MISSING_GRACE_SECONDS 可調，預設 120 秒。
DEFAULT_MISSING_GRACE_SECONDS = 120
MISSING_MESSAGE = "工作在叢集中消失（找不到對應的 Kubernetes Job，可能被手動刪除或叢集重建），已標為失敗"


def missing_grace_seconds(env=None) -> float:
    env = os.environ if env is None else env
    try:
        return max(0.0, float(env.get("JOB_MISSING_GRACE_SECONDS", DEFAULT_MISSING_GRACE_SECONDS)))
    except ValueError:
        return float(DEFAULT_MISSING_GRACE_SECONDS)


def _within_grace(job: Job) -> bool:
    created = job.created_at
    if created is None:
        return False
    if created.tzinfo is None:   # SQLite 讀回來沒有時區
        created = created.replace(tzinfo=timezone.utc)
    return (utcnow() - created).total_seconds() < missing_grace_seconds()


def lock_cluster_changes(session: Session) -> None:
    """取得到交易結束為止的鎖；同一交易內可重複取得。"""
    if session.get_bind().dialect.name == "postgresql":
        session.execute(text("SELECT pg_advisory_xact_lock(:key)"), {"key": CLUSTER_CHANGE_LOCK})


class SchedulingError(Exception):
    status_code = 400
    payload: dict | None = None     # 有值時 API 的 detail 回這個物件（例：四段拒絕訊息），否則回訊息字串


class Conflict(SchedulingError):
    status_code = 409


class NotFound(SchedulingError):
    status_code = 404


class Invalid(SchedulingError):
    status_code = 422


class Unavailable(SchedulingError):
    status_code = 503


class Forbidden(SchedulingError):
    status_code = 403


class CapacityRejected(Invalid):
    """送出時超過 GPU 池上限（R4）：HTTP 422，detail＝{code, title, reason, action, technical}。"""

    def __init__(self, code: str, title: str, reason: str, action: str, technical: str):
        self.code, self.title, self.reason, self.action, self.technical = code, title, reason, action, technical
        self.payload = {"code": code, "title": title, "reason": reason, "action": action, "technical": technical}
        super().__init__(f"{title}。{reason}；{action}（{technical}）")

    @classmethod
    def of(cls, problem: tickets.Problem) -> "CapacityRejected":
        return cls(problem.code, problem.title, problem.reason, problem.action, problem.technical)

    def detail(self) -> dict:
        return dict(self.payload)


class CapacityInvalid(Invalid):
    """GPU 容量設定不合法：HTTP 422，detail＝{code, message, errors}。"""

    def __init__(self, errors: list[str]):
        self.payload = {"code": "invalid_capacity", "message": "GPU 容量設定不合法", "errors": list(errors)}
        super().__init__("GPU 容量設定不合法：" + "；".join(errors))


class ConfirmRequired(Conflict):
    """改設定會讓排隊中的工作超過新上限：HTTP 409，detail＝{code, message, affected}，確認後再送一次。"""

    def __init__(self, affected: list[dict]):
        message = (f"有 {len(affected)} 件排隊中的工作會超過新的上限；確認後這些工作會標為失敗並通知送出者")
        self.payload = {"code": "confirm_required", "message": message, "affected": affected}
        super().__init__(message)


def ensure_defaults(session: Session) -> SharedSchedulingSettings:
    """首次使用排程功能時建立共享排程設定與種子基線的 2 個 GPU 群組。
    以設定列是否存在判斷「首次」，所以管理者刪掉預設群組後不會被自動加回。"""
    settings = session.get(SharedSchedulingSettings, 1)
    if settings is None:
        settings = SharedSchedulingSettings(id=1, time_slice_replicas=4, job_timeout_minutes=60)
        session.add(settings)
        existing = set(session.scalars(select(GpuGroup.name)))
        for name, pool, count, mode in DEFAULT_GROUPS:
            if name not in existing:
                session.add(GpuGroup(name=name, pool=pool, gpu_count=count, mode=mode))
        session.commit()
    if session.get(GpuCapacitySettings, 1) is None:
        # GPU 容量設定（第一次建立時搬舊的共享排程設定）與兩個池的號碼牌計數器
        capacity_settings.ensure_settings(session)
        session.commit()
    vram.load_benchmarks(session)     # VRAM 對照表初始資料（每個程序一次）
    return settings


def group_out(g: GpuGroup, detected: dict[str, list[str]] | None = None) -> dict:
    """detected：池 → 節點標籤回報的 GPU 型號（gpu_products）；群組沒填型號時以偵測到的為準。"""
    found = (detected or {}).get(g.pool, [])
    return {"name": g.name, "pool": g.pool, "gpu_count": g.gpu_count, "mode": g.mode, "queue": g.pool,
            "gpu_model": g.gpu_model or "", "detected_models": found,
            "model_label": g.gpu_model or "、".join(found), "gpu_tier": g.gpu_tier or ""}


def gpu_products(backend: JobBackend | None) -> dict[str, list[str]]:
    """每個 GPU 池的節點標籤 nvidia.com/gpu.product（去重、排序）。後端不可用時回空的。"""
    if backend is None:
        return {}
    try:
        nodes = backend.nodes()
    except Exception:  # noqa: BLE001  叢集暫時連不上不影響群組清單
        log.warning("讀取節點 GPU 型號失敗", exc_info=True)
        return {}
    found: dict[str, set[str]] = {}
    for n in nodes:
        if n.pool and n.gpu_product:
            found.setdefault(n.pool, set()).add(n.gpu_product)
    return {pool: sorted(models) for pool, models in found.items()}


def _clean_model(value: str | None) -> str:
    value = (value or "").strip()
    if len(value) > 128:
        raise Invalid("GPU 型號最長 128 字")
    return value


# GPU 等級：固定選項，分群一致（自由文字容易同義不同字）
GPU_TIERS = ("高階", "中階", "入門")


def _clean_tier(value: str | None) -> str:
    value = (value or "").strip()
    if value and value not in GPU_TIERS:
        raise Invalid(f"GPU 等級只能是{'、'.join(GPU_TIERS)}或空白（未設定）")
    return value


def _validate(pool: str, mode: str, gpu_count: int) -> None:
    if pool not in POOL_MODES:
        raise Invalid(f"不存在的 GPU 池：{pool}（可用：{', '.join(POOL_MODES)}）")
    if mode != POOL_MODES[pool]:
        raise Invalid(f"{pool} 只能使用 {POOL_MODES[pool]} 模式")
    if gpu_count < 1:
        raise Invalid("GPU 數量至少為 1")


def get_group(session: Session, name: str) -> GpuGroup:
    group = session.scalar(select(GpuGroup).where(GpuGroup.name == name))
    if group is None:
        raise NotFound(f"找不到 GPU 群組 {name}")
    return group


def create_group(session: Session, *, actor: str, name: str, pool: str, gpu_count: int, mode: str,
                 source_ip: str | None, gpu_model: str | None = None, gpu_tier: str | None = None) -> GpuGroup:
    _validate(pool, mode, gpu_count)
    if session.scalar(select(GpuGroup).where(GpuGroup.name == name)):
        raise Conflict(f"GPU 群組「{name}」已存在")
    group = GpuGroup(name=name, pool=pool, gpu_count=gpu_count, mode=mode, gpu_model=_clean_model(gpu_model),
                     gpu_tier=_clean_tier(gpu_tier))
    session.add(group)
    record(session, actor=actor, category=AuditCategory.PROJECT, action="gpu_group.create",
           target=f"gpu_group:{name}", source_ip=source_ip, detail=group_out(group))
    session.commit()
    return group


def update_group(session: Session, *, actor: str, name: str, changes: dict, source_ip: str | None) -> GpuGroup:
    group = get_group(session, name)
    if "gpu_model" in changes:
        changes = {**changes, "gpu_model": _clean_model(changes["gpu_model"])}
    if "gpu_tier" in changes:
        changes = {**changes, "gpu_tier": _clean_tier(changes["gpu_tier"])}
    merged = {"pool": group.pool, "mode": group.mode, "gpu_count": group.gpu_count} | changes
    _validate(merged["pool"], merged["mode"], merged["gpu_count"])
    for key, value in changes.items():
        setattr(group, key, value)
    record(session, actor=actor, category=AuditCategory.PROJECT, action="gpu_group.update",
           target=f"gpu_group:{name}", source_ip=source_ip, detail=changes)
    session.commit()
    return group


def delete_group(session: Session, *, actor: str, name: str, source_ip: str | None) -> None:
    group = get_group(session, name)
    bound = session.scalars(select(Project.name).where(Project.gpu_group == name)).all()
    if bound:
        raise Conflict(f"GPU 群組「{name}」仍綁定專案：{', '.join(bound)}")
    session.delete(group)
    record(session, actor=actor, category=AuditCategory.PROJECT, action="gpu_group.delete",
           target=f"gpu_group:{name}", source_ip=source_ip)
    session.commit()


# ---------- 叢集 ----------

# 節點用途（平台設定，不改節點標籤）
NODE_PURPOSES = {"gpu": "GPU 運算", "cpu-data": "CPU 資料處理", "cpu-web": "網頁服務", "control": "控制平面"}
NODE_POOLS = ("gpu-exclusive", "gpu-shared", "cpu-data", "cpu-web")


def node_setting_out(s: NodeSetting | None, name: str) -> dict:
    if s is None:
        return {"node_name": name, "purpose": "", "purpose_label": "", "pool": "", "note": "", "updated_by": "",
                "updated_at": None}
    return {"node_name": s.node_name, "purpose": s.purpose, "purpose_label": NODE_PURPOSES.get(s.purpose, ""),
            "pool": s.pool, "note": s.note, "updated_by": s.updated_by,
            "updated_at": s.updated_at.isoformat() if s.updated_at else None}


def list_node_settings(session: Session) -> list[dict]:
    return [node_setting_out(s, s.node_name)
            for s in session.scalars(select(NodeSetting).order_by(NodeSetting.node_name))]


def save_node_setting(session: Session, backend: JobBackend | None, *, actor: str, name: str, purpose: str, pool: str,
                      note: str, source_ip: str | None) -> NodeSetting:
    """儲存節點納管設定。只能設定叢集裡存在的節點（邊界檢查）；叢集暫時讀不到時拒絕，不寫入不明節點。"""
    purpose, pool, note = (purpose or "").strip(), (pool or "").strip(), (note or "").strip()
    if purpose and purpose not in NODE_PURPOSES:
        raise Invalid(f"節點用途只能是：{'、'.join(NODE_PURPOSES.values())}，或空白（未設定）")
    if pool and pool not in NODE_POOLS:
        raise Invalid(f"所屬池只能是：{'、'.join(NODE_POOLS)}，或空白（未設定）")
    if len(note) > 500:
        raise Invalid("備註最長 500 字")
    if backend is None:
        raise Unavailable("排程服務尚未設定，無法確認節點")
    try:
        names = {n.name for n in backend.nodes()}
    except Exception as exc:  # noqa: BLE001
        raise Unavailable(f"無法讀取叢集節點：{exc}")
    if name not in names:
        raise NotFound(f"叢集裡沒有節點 {name}")
    setting = session.get(NodeSetting, name)
    before = node_setting_out(setting, name)
    if setting is None:
        setting = NodeSetting(node_name=name)
        session.add(setting)
    setting.purpose, setting.pool, setting.note, setting.updated_by = purpose, pool, note, actor
    setting.updated_at = utcnow()
    changes = {k: v for k, v in {"purpose": purpose, "pool": pool, "note": note}.items() if before[k] != v}
    record(session, actor=actor, category=AuditCategory.PROJECT, action="cluster.node_setting.update",
           target=f"node:{name}", source_ip=source_ip,
           detail={"changes": changes, "before": {k: before[k] for k in changes}})
    session.commit()
    return setting


def node_out(n) -> dict:
    return {"name": n.name, "pool": n.pool, "ready": n.ready, "gpu_capacity": n.gpu_capacity,
            "gpu_allocatable": n.gpu_allocatable, "gpu_physical": n.gpu_physical, "gpu_reserved": n.gpu_reserved,
            "gpu_product": getattr(n, "gpu_product", None),
            "gpus": [{"index": g.index, "pool": g.pool, "slots": g.slots, "reserved": g.reserved} for g in n.gpus],
            "cpu_capacity": getattr(n, "cpu_capacity", 0.0), "cpu_allocatable": getattr(n, "cpu_allocatable", 0.0),
            "memory_capacity": getattr(n, "memory_capacity", 0), "memory_allocatable": getattr(n, "memory_allocatable", 0),
            "cpu_usage": getattr(n, "cpu_usage", None), "memory_usage": getattr(n, "memory_usage", None)}


ROUTING_CATEGORIES = (("web", "網頁功能"), ("platform", "平台基礎服務"), ("data", "資料清洗"),
                      ("gpu", "GPU 訓練／推論"))
ROUTING_JOB_LIMIT = 30   # 每類最多列出最近幾件工作
# 「網頁功能」只算使用者經由瀏覽器／API 直接用到的服務；其餘常駐服務（資料庫、物件儲存、身分驗證、
# 病毒掃描、MLflow、影像庫、FHIR 伺服器與介接、LLM、自動影像標注）歸「平台基礎服務」（B9）
WEB_WORKLOADS = frozenset({"api", "web", "apisix", "ohif", "wiki", "inference"})


def _routing_category(p) -> str | None:
    if p.kind != "Job":
        return "web" if p.workload in WEB_WORKLOADS else "platform"
    if (p.declared_pool or "").startswith("cpu-"):
        return "data"
    if (p.declared_pool or "").startswith("gpu-"):
        return "gpu"
    return None


def _job_number(p) -> int:
    m = re.match(r"job-(\d+)-", p.workload or "")
    return int(m.group(1)) if m else 0


def routing_check(backend: JobBackend) -> dict:
    """招標九-4 路由檢查（只讀）：各類工作負載宣告的池（多節點時應去的池）、Pod 實際的 nodeSelector 與所在節點。
    「符合」＝Pod 落在標籤與它的 nodeSelector 相同的節點上；宣告的池與 Pod 的池不同，代表被單節點導向政策
    （MutatingAdmissionPolicy single-node-platform-pool／platform-pool-redirect）導到主機所在的池。"""
    nodes = {n.name: n for n in backend.nodes()}
    placements = backend.placements()
    out = []
    for key, label in ROUTING_CATEGORIES:
        rows = [p for p in placements if _routing_category(p) == key]
        if key not in ("web", "platform"):
            rows = sorted(rows, key=_job_number, reverse=True)[:ROUTING_JOB_LIMIT]
        else:
            rows = sorted(rows, key=lambda p: (p.workload, p.pod))
        items = []
        for p in rows:
            node = nodes.get(p.node) if p.node else None
            node_pool = node.pool if node else None
            if p.node is None:
                ok, note = None, "尚未排到節點"
            elif node_pool == p.pod_pool:
                ok = True
                note = ("依宣告的池排到節點" if p.declared_pool == p.pod_pool else
                        f"單節點導向：宣告 {p.declared_pool or '—'}，導到 {p.pod_pool or '—'}")
            else:
                ok, note = False, f"節點的池（{node_pool or '無標籤'}）與 Pod 要求的池（{p.pod_pool or '—'}）不同"
            items.append({"namespace": p.namespace, "kind": p.kind, "workload": p.workload, "pod": p.pod,
                          "phase": p.phase, "expected_pool": p.declared_pool, "pod_pool": p.pod_pool,
                          "node": p.node, "node_pool": node_pool, "ok": ok, "note": note})
        out.append({"category": key, "label": label, "items": items,
                    "ok": sum(1 for i in items if i["ok"]), "total": len(items)})
    return {"categories": out,
            "nodes": [{"name": n.name, "pool": n.pool} for n in sorted(nodes.values(), key=lambda n: n.name)]}


def _int_label(labels: dict, key: str) -> int | None:
    value = labels.get(key)
    return int(value) if value and value.isdigit() else None


def gpu_dashboard(backend: JobBackend, session: Session | None = None) -> list[dict]:
    """GPU Dashboard 只讀 Job 標籤（Mac 上沒有 DCGM），甲方環境同一張表再加上 DCGM 使用率。
    有資料庫時依 Job ID 補上 GPU 群組與佇列（排程工作表，只給 Admin 看）。"""
    allocations = backend.allocations()
    rows = [
        {"node": a.node, "gpu_index": a.gpu_index, "slot": a.slot, "k8s_name": a.job_name,
         "project_id": _int_label(a.labels, "platform/project-id"),
         "job_id": _int_label(a.labels, "platform/job-id"),
         "training_id": _int_label(a.labels, "platform/training-id"),
         "user": a.labels.get("platform/user"), "gpu_group": None, "queue": None}
        for a in allocations
    ]
    ids = {r["job_id"] for r in rows if r["job_id"] is not None}
    if session is not None and ids:
        jobs = {j.id: j for j in session.scalars(select(Job).where(Job.id.in_(ids)))}
        for r in rows:
            job = jobs.get(r["job_id"])
            if job is not None:
                r["gpu_group"], r["queue"] = job.gpu_group, job.queue
    return sorted(rows, key=lambda r: (r["node"], r["gpu_index"], r["slot"]))


def settings_out(s: SharedSchedulingSettings) -> dict:
    return {"time_slice_replicas": s.time_slice_replicas, "job_timeout_minutes": s.job_timeout_minutes}


def update_shared_settings(session: Session, backend: JobBackend, *, actor: str, time_slice_replicas: int,
                           job_timeout_minutes: int, source_ip: str | None) -> SharedSchedulingSettings:
    """舊的共享排程設定（相容）：寫入 GPU 容量設定的 max_concurrent_shared、job_timeout_minutes，舊表同步。"""
    settings = ensure_defaults(session)
    settings.time_slice_replicas = time_slice_replicas
    settings.job_timeout_minutes = job_timeout_minutes
    cap = capacity_settings.ensure_settings(session)
    cap.max_concurrent_shared, cap.job_timeout_minutes = time_slice_replicas, job_timeout_minutes
    cap.updated_by, cap.updated_at = actor, utcnow()
    record(session, actor=actor, category=AuditCategory.PROJECT, action="shared_scheduling.update",
           target="shared_scheduling", source_ip=source_ip, detail=settings_out(settings))
    session.flush()
    try:
        layout = capacity_settings.current_layout(session, backend)
        if layout is not None and hasattr(backend, "configure_capacity"):
            capacity_settings.apply(backend, layout)
        else:   # 沒有卡片資訊或舊版後端：沿用舊的時間片設定
            backend.configure_shared(time_slice_replicas)
    except Exception as exc:
        session.rollback()
        raise Unavailable(f"無法套用共享排程設定到叢集：{exc}")
    session.commit()
    return settings


# ---------- GPU 容量設定（docs/specs/gpu-ticket-vram.md 9.7） ----------

NO_CARDS = "目前沒有 GPU 卡片資訊（環境變數 GPU_CARDS 未設定，排程後端也沒有回報）；送出時不檢查 VRAM 上限"


def capacity_overview(session: Session, backend: JobBackend | None) -> dict:
    row = capacity_settings.ensure_settings(session)
    s = capacity_settings.to_settings(row)
    cards = capacity_settings.cards_of(backend)
    layout, errors = capacity_settings.layout_for(cards, s)
    if not cards:
        errors = [NO_CARDS]
    return {"settings": capacity_settings.row_out(row, cards), "cards": capacity_settings.cards_out(cards),
            "layout": layout.to_dict() if layout else None, "error": errors}


def _waiting_gpu_jobs(session: Session, backend: JobBackend | None) -> list[Job]:
    """排隊中、還沒被放行的 GPU 工作（已放行、容器啟動中的不算）。讀不到佇列順序時全部算。"""
    out = []
    for pool in tickets.GPU_POOLS:
        jobs = tickets.queued_jobs(session, pool)
        if not jobs:
            continue
        try:
            order = set(backend.order(pool)) if backend is not None else None
        except Exception:  # noqa: BLE001
            order = None
        out += [j for j in jobs if order is None or j.k8s_name in order]
    return sorted(out, key=lambda j: j.id)


def affected_jobs(session: Session, backend: JobBackend | None, layout: Layout | None) -> list[tuple[Job, tickets.Problem]]:
    if layout is None:
        return []
    out = []
    for job in _waiting_gpu_jobs(session, backend):
        problem = tickets.limit_problem(layout, job.queue, job.gpu_count or (1 if job.vram_mib else 0),
                                        job.vram_mib or 0)
        if problem is not None:
            out.append((job, problem))
    return out


def affected_out(items: list[tuple[Job, tickets.Problem]]) -> list[dict]:
    return [{"job_id": j.id, "ticket_no": j.ticket_no, "pool": j.queue, "vram_mib": j.vram_mib,
             "gpu_count": j.gpu_count, "project_id": j.project_id, "user": j.user, "reason": p.reason,
             "code": p.code} for j, p in items]


def preview_capacity(session: Session, backend: JobBackend | None, changes: dict) -> dict:
    row = capacity_settings.ensure_settings(session)
    try:
        s = capacity_settings.merged(row, changes)
    except (KeyError, TypeError, ValueError) as exc:
        return {"layout": None, "error": [f"區塊設定格式不正確：{exc}"], "affected": []}
    cards = capacity_settings.cards_of(backend)
    layout, errors = capacity_settings.layout_for(cards, s)
    if errors:
        return {"layout": None, "error": errors, "affected": []}
    return {"layout": layout.to_dict() if layout else None, "error": None if cards else [NO_CARDS],
            "affected": affected_out(affected_jobs(session, backend, layout))}


def fail_job(session: Session, backend: JobBackend | None, job: Job, *, message: str, actor: str,
             action: str = "job.fail", source_ip: str | None = None, detail: dict | None = None,
             code: str = "") -> bool:
    """平台主動讓排隊中或執行中的工作失敗：從叢集刪除、狀態改 failed、寫原因與稽核。不 commit、不通知。"""
    if JobStatus(job.status) not in (JobStatus.QUEUED, JobStatus.RUNNING):
        return False
    if backend is not None and job.k8s_name:
        try:
            backend.cancel(job.k8s_name)
        except Exception:  # noqa: BLE001  刪不掉：狀態仍記失敗；叢集的 Job 之後由同步或人工清掉
            log.warning("讓工作 %s 失敗時刪除叢集 Job %s 失敗", job.id, job.k8s_name, exc_info=True)
    _apply(job, JobStatus.FAILED)
    job.message = message[:512]
    code = code or (detail or {}).get("code") or ""
    if code in failures.CATEGORIES:
        job.failure_code = code
    record(session, actor=actor, category=_category(job.kind), action=action, target=f"job:{job.id}",
           result="failure", source_ip=source_ip,
           detail={"project_id": job.project_id, "k8s_name": job.k8s_name, "message": job.message, **(detail or {})})
    return True


def notify_failed(job: Job, title: str, message: str, code: str = "") -> None:
    notify.job_failed(user=job.user, title=title, message=message, job_name=job.k8s_name, job_id=job.id,
                      project_id=job.project_id, code=code)


def update_capacity(session: Session, backend: JobBackend | None, *, actor: str, changes: dict, confirm: bool,
                    source_ip: str | None) -> dict:
    row = capacity_settings.ensure_settings(session)
    try:
        s = capacity_settings.merged(row, changes)
    except (KeyError, TypeError, ValueError) as exc:
        raise CapacityInvalid([f"區塊設定格式不正確：{exc}"])
    cards = capacity_settings.cards_of(backend)
    layout, errors = capacity_settings.layout_for(cards, s)
    if errors:
        raise CapacityInvalid(errors)
    hit = affected_jobs(session, backend, layout)
    if hit and not confirm:
        session.rollback()
        raise ConfirmRequired(affected_out(hit))
    before = capacity_settings.row_out(row)
    capacity_settings.store(row, s, actor)
    after = capacity_settings.row_out(row)
    changed = {k: after[k] for k in after if k not in ("updated_by", "updated_at") and before.get(k) != after[k]}
    record(session, actor=actor, category=AuditCategory.PROJECT, action="gpu_capacity.update",
           target="gpu_capacity", source_ip=source_ip,
           detail={"changes": changed, "before": {k: before.get(k) for k in changed},
                   "failed_jobs": [j.id for j, _ in hit]})
    session.flush()
    try:
        capacity_settings.apply(backend, layout)
    except Exception as exc:
        session.rollback()
        raise Unavailable(f"無法套用 GPU 容量設定到叢集：{exc}")
    failed = []
    for job, problem in hit:      # 叢集已套用新設定之後才讓受影響的工作失敗
        message = (f"GPU 容量設定已由 {actor} 修改，這個排隊中的工作超過新的上限，已標為失敗：{problem.reason}；"
                   f"{problem.action}（{problem.technical}）")
        if fail_job(session, backend, job, message=message, actor=actor, action="job.fail", source_ip=source_ip,
                    detail={"reason": "gpu_capacity.update", "code": problem.code}):
            failed.append((job, problem, message))
    session.commit()
    for job, problem, message in failed:
        notify_failed(job, "工作已失敗：GPU 容量設定改變後超過上限", message, problem.code)
    return capacity_overview(session, backend)


# ---------- 工作 ----------

# 工作種類 → 是否用 GPU；GPU 工作走專案綁定群組的池，CPU 工作走固定的池
# inference／inference-cpu 是平台送出的批次推論（影像模型用 GPU、結構式模型只用 CPU），使用者不能直接送
JOB_KINDS = {"training": True, "data-cleaning": False, "inference": True, "inference-cpu": False}
CPU_POOLS = {"data-cleaning": "cpu-data", "inference-cpu": "cpu-data"}
TRAINING_KINDS = {"training"}
# 測試工作（假工作）套用的工作資源設定
RESOURCE_PROFILE_OF_TEST_KIND = {"data-cleaning": "data-cleaning"}
INFERENCE_KINDS = {"inference", "inference-cpu"}


def _category(kind: str) -> AuditCategory:
    return AuditCategory.INFERENCE if kind in INFERENCE_KINDS else AuditCategory.TRAINING

_LABEL_BAD = re.compile(r"[^A-Za-z0-9_.-]+")


def label_value(value: str) -> str:
    """轉成合法的 Kubernetes 標籤值（英數字開頭結尾、最多 63 字）。"""
    return _LABEL_BAD.sub("-", value)[:63].strip("-_.")


# 舊版本寫進資料庫的內部訊息（排程狀態判斷），不顯示給使用者
_INTERNAL_MESSAGE_PREFIXES = ("忽略後端回報的狀態",)


def user_message(message: str | None) -> str:
    message = message or ""
    return "" if message.startswith(_INTERNAL_MESSAGE_PREFIXES) else message


OOM_MARKERS = ("VRAM_OOM", "vram_overuse")


def suggested_vram(job: Job, message: str | None = None) -> int | None:
    """記憶體不足（runner 回報 VRAM_OOM）或共享池超用被停止時的建議值；其他情況 None。"""
    text = message if message is not None else (job.message or "")
    if job.status != JobStatus.FAILED.value or not any(m in text for m in OOM_MARKERS):
        return None
    return vram.suggested_mib(job.peak_vram_mib, job.vram_mib)


def job_out(job: Job, wait: dict | None = None) -> dict:
    """wait：job_waits() 的結果（{job_id: {position, wait_reason}}）；沒給時 position、wait_reason 為 None。"""
    queued = job.status == JobStatus.QUEUED.value
    mine = (wait or {}).get(job.id) if queued else None
    return {
        "id": job.id, "project_id": job.project_id, "user": job.user, "kind": job.kind,
        "gpu_group": job.gpu_group, "queue": job.queue, "status": job.status, "k8s_name": job.k8s_name,
        "message": failures.plain_message(user_message(job.message)), "created_at": job.created_at,
        "started_at": job.started_at,
        "finished_at": job.finished_at,
        "ticket_no": job.ticket_no, "gpu_count": job.gpu_count or 0, "vram_mib": job.vram_mib or 0,
        "vram_source": job.vram_source or "", "peak_vram_mib": job.peak_vram_mib, "gpu_blocks": job.gpu_blocks or "",
        "position": mine["position"] if mine else None, "wait_reason": mine["wait_reason"] if mine else None,
        "suggested_vram_mib": suggested_vram(job),
        "failure": failures.info(job), "demo": failures.is_demo(job), "attempt": job.attempt or 1,
        "resubmit_of": job.resubmit_of,
    }


def job_waits(session: Session, backend: JobBackend | None, jobs: list[Job]) -> dict[int, dict]:
    """排隊中工作的順位與等待原因（順位以整個佇列計，不只這幾件）。讀不到佇列時回空的。"""
    queues = sorted({j.queue for j in jobs if j.status == JobStatus.QUEUED.value})
    if not queues or backend is None:
        return {}
    out: dict[int, dict] = {}
    layout, usage = None, None
    if any(q in tickets.GPU_POOLS for q in queues):
        try:
            layout = capacity_settings.current_layout(session, backend)
        except Exception:  # noqa: BLE001
            layout = None
        usage = tickets.block_usage(backend)
    for queue in queues:
        try:
            order = {name: i for i, name in enumerate(backend.order(queue))}
        except Exception:  # noqa: BLE001
            continue
        waiting = sorted((j for j in tickets.queued_jobs(session, queue) if j.k8s_name in order),
                         key=lambda j: order[j.k8s_name])
        out |= tickets.wait_info(session, backend, layout, queue, waiting,
                                 usage=usage if queue in tickets.GPU_POOLS else None)
        for j in tickets.queued_jobs(session, queue):
            if j.k8s_name not in order:
                out[j.id] = {"position": None, "wait_reason": "已放行，容器啟動中"}
    return out


def record_blocks(session: Session, usage: dict[str, list[tuple[str, int]]] | None) -> None:
    """把後端回報的「區塊 → 工作」寫回 jobs.gpu_blocks（放行後才知道）。不 commit。"""
    if not usage:
        return
    by_name: dict[str, list[str]] = {}
    for block_id, rows in usage.items():
        for name, _ in rows:
            by_name.setdefault(name, []).append(block_id)
    if not by_name:
        return
    for job in session.scalars(select(Job).where(Job.k8s_name.in_(list(by_name)))):
        value = ",".join(sorted(set(by_name[job.k8s_name])))[:64]
        if job.gpu_blocks != value:
            job.gpu_blocks = value


def job_labels(job: Job, training_id: int | None = None) -> dict[str, str]:
    labels = {"platform/project-id": str(job.project_id), "platform/job-id": str(job.id),
              "platform/user": label_value(job.user)}
    if job.kind in TRAINING_KINDS:
        labels["platform/training-id"] = str(training_id if training_id is not None else job.id)
    return labels


@dataclass(frozen=True)
class GpuRequest:
    """送出前決定好的 GPU 需求（docs/specs/gpu-ticket-vram.md 9.4、9.6）。"""
    pool: str
    gpu_count: int
    vram_mib: int
    source: str
    detail: str
    key: dict | None


def _gpu_group(session: Session, project: Project) -> GpuGroup:
    if not project.gpu_group:
        raise Conflict(f"專案「{project.name}」尚未綁定 GPU 群組，無法送出 GPU 工作")
    group = session.scalar(select(GpuGroup).where(GpuGroup.name == project.gpu_group))
    if group is None:
        raise Conflict(f"專案綁定的 GPU 群組「{project.gpu_group}」不存在")
    return group


def _clean_count(value) -> int | None:
    if value is None:
        return None
    if isinstance(value, bool) or not isinstance(value, int) or value < 1 or value > 64:
        raise Invalid("GPU 區塊數必須是 1 以上的整數")
    return value


def _clean_vram(value) -> int | None:
    if value is None:
        return None
    if isinstance(value, bool) or not isinstance(value, int) or not vram.MIN_VRAM_MIB <= value <= vram.MAX_VRAM_MIB:
        raise Invalid(f"VRAM 需求必須是 {vram.MIN_VRAM_MIB}～{vram.MAX_VRAM_MIB} MiB 的整數")
    return value


def gpu_request(session: Session, *, pool: str, kind: str, gpu_count: int | None = None,
                vram_mib: int | None = None, estimate: dict | None = None,
                vram_override_mib: int | None = None) -> GpuRequest:
    """區塊數：獨佔預設 1（使用者可指定）、共享一律 1。VRAM：管理員覆寫 → 使用者 → 歷史 → 對照表 → 範本預設。"""
    count = _clean_count(gpu_count)
    user_mib = _clean_vram(vram_mib)
    count = (count or 1) if pool == EXCLUSIVE else 1
    est = vram.resolve(session, kind=kind, key=estimate, user_mib=user_mib, override_mib=vram_override_mib)
    return GpuRequest(pool=pool, gpu_count=count, vram_mib=est.vram_mib, source=est.source, detail=est.detail,
                      key=estimate)


def reject(session: Session, *, project_id: int, actor: str, kind: str, req: GpuRequest,
           problem: tickets.Problem, source_ip: str | None) -> CapacityRejected:
    """拒絕送出：放棄呼叫端尚未 commit 的變更（不建立 Job、不取號），寫稽核 job.reject、通知送出者。
    回傳例外由呼叫端 raise。"""
    session.rollback()
    record(session, actor=actor, category=_category(kind), action="job.reject", target=f"project:{project_id}",
           result="failure", source_ip=source_ip,
           detail={"project_id": project_id, "kind": kind, "queue": req.pool, "gpu_count": req.gpu_count,
                   "vram_mib": req.vram_mib, "vram_source": req.source, **problem.detail()})
    session.commit()
    notify.job_failed(user=actor, title=problem.title, message=f"{problem.reason}；{problem.action}",
                      project_id=project_id, code=problem.code)
    return CapacityRejected.of(problem)


def check_submission(session: Session, backend: JobBackend | None, *, project: Project, actor: str, kind: str,
                     source_ip: str | None, gpu_count: int | None = None, vram_mib: int | None = None,
                     estimate: dict | None = None, vram_override_mib: int | None = None) -> GpuRequest | None:
    """送出前檢查（訓練在凍結資料之前先呼叫，讓 422 直接回給使用者）。CPU 工作回 None。
    超過上限時丟 CapacityRejected（已寫稽核、已通知）。"""
    if not JOB_KINDS[kind]:
        return None
    group = _gpu_group(session, project)
    req = gpu_request(session, pool=group.pool, kind=kind, gpu_count=gpu_count, vram_mib=vram_mib,
                      estimate=estimate, vram_override_mib=vram_override_mib)
    layout, errors, _, _ = capacity_settings.current(session, backend)
    if errors:
        raise Unavailable("GPU 容量設定不合法，暫時無法送出 GPU 工作，請管理員到「GPU 容量設定」修正："
                          + "；".join(errors))
    per_block = tickets.per_block_vram(layout, req.pool, req.gpu_count, req.vram_mib, req.source)
    if per_block != req.vram_mib:
        req = replace(req, vram_mib=per_block,
                      detail=f"{req.detail}（整個任務約 {tickets.gb(req.vram_mib)}，平分到 {req.gpu_count} 塊）")
    problem = tickets.limit_problem(layout, req.pool, req.gpu_count, req.vram_mib, source=req.source)
    if problem is not None:
        project_id = project.id
        raise reject(session, project_id=project_id, actor=actor, kind=kind, req=req, problem=problem,
                     source_ip=source_ip)
    return req


DEFAULT_MAX_RUNTIME_MINUTES = 24 * 60


def max_runtime_seconds(env=None) -> int | None:
    """獨佔池與 CPU 工作的最長執行時間（秒）；JOB_MAX_RUNTIME_MINUTES≤0 時不限（None）。"""
    env = os.environ if env is None else env
    try:
        minutes = int(env.get("JOB_MAX_RUNTIME_MINUTES", DEFAULT_MAX_RUNTIME_MINUTES))
    except (TypeError, ValueError):
        minutes = DEFAULT_MAX_RUNTIME_MINUTES
    return minutes * 60 if minutes > 0 else None


def submit_job(session: Session, backend: JobBackend, *, project: Project, actor: str, kind: str,
               duration_seconds: int = 30, fail: bool = False, memory_mb: int = 16, source_ip: str | None,
               workload: Workload | None = None, on_created: Callable[[Job], None] | None = None,
               gpu_count: int | None = None, vram_mib: int | None = None, estimate: dict | None = None,
               vram_override_mib: int | None = None, resubmit_of: int | None = None) -> Job:
    """workload 有值時送出真實工作（映像＋指令），否則是假工作。
    on_created 在 Job 取得 id 之後、送進排程系統之前呼叫，讓呼叫端在同一個交易內建立關聯。
    GPU 工作：gpu_count／vram_mib 選填（沒給依 9.6 的順序決定），estimate＝estimate_key（歷史與對照表用），
    vram_override_mib＝訓練設定的管理員覆寫值。超過池上限丟 CapacityRejected（422），不建立 Job、不取號。
    resubmit_of：手動「重新送出」時原來那件失敗工作的編號（同專案才算），記第幾次送出。"""
    settings = ensure_defaults(session)
    cap = capacity_settings.ensure_settings(session)
    uses_gpu = JOB_KINDS[kind]
    group = _gpu_group(session, project) if uses_gpu else None
    pool = group.pool if group else CPU_POOLS[kind]
    if uses_gpu and estimate is None and workload is None:
        estimate = vram.make_key(vram.TEST_TEMPLATE)     # 測試工作頁的「訓練（GPU）」
    req = check_submission(session, backend, project=project, actor=actor, kind=kind, source_ip=source_ip,
                           gpu_count=gpu_count, vram_mib=vram_mib, estimate=estimate,
                           vram_override_mib=vram_override_mib)
    job = Job(project_id=project.id, user=actor, kind=kind, gpu_group=group.name if group else None, queue=pool,
              demo=workload is None)
    previous = session.get(Job, resubmit_of) if resubmit_of else None
    if previous is not None and previous.project_id == project.id:
        job.resubmit_of, job.attempt = previous.id, (previous.attempt or 1) + 1
    if req is not None:
        job.gpu_count, job.vram_mib, job.vram_source, job.estimate_key = (req.gpu_count, req.vram_mib, req.source,
                                                                          req.key)
        if pool in tickets.GPU_POOLS:
            job.ticket_no = tickets.take(session, pool)     # 同一交易：送出失敗回滾時號碼一起回滾
    session.add(job)
    session.flush()
    job.k8s_name = f"job-{job.id}-{secrets.token_hex(3)}"
    # 最長執行時間（activeDeadlineSeconds；Kueue 暫停期間不計時）：共享池用「GPU 容量與區塊」的執行時限，
    # 獨佔池與 CPU 工作用 JOB_MAX_RUNTIME_MINUTES（預設 24 小時，0＝不限），避免卡住的工作永遠占著位置
    timeout = cap.job_timeout_minutes * 60 if group and group.mode == "shared" else max_runtime_seconds()
    gpu = {"gpu_count": job.gpu_count, "vram_mib": job.vram_mib} if req is not None else {}
    if workload is None:
        # 假工作（測試工作分頁）：資料清洗套用工作資源設定的 CPU 與記憶體上限，可在 Pod 上驗證設定生效
        extra = {}
        if kind in RESOURCE_PROFILE_OF_TEST_KIND:
            res = resources.resolve(session, RESOURCE_PROFILE_OF_TEST_KIND[kind])
            extra = {"cpu_request": res.cpu_request, "cpu_limit": res.cpu_limit, "memory_limit_mb": res.memory_mb}
        spec = JobSpec(name=job.k8s_name, queue=pool, pool=pool, gpus=job.gpu_count if uses_gpu else 0,
                       duration_seconds=duration_seconds, fail=fail, memory_mb=memory_mb,
                       labels=job_labels(job), timeout_seconds=timeout, **extra, **gpu)
    else:
        env, cpu_request, cpu_limit, mem = dict(workload.env), workload.cpu_request, None, workload.memory_mb
        if workload.profile:
            res = resources.resolve(session, workload.profile)
            cpu_request, cpu_limit, mem = res.cpu_request, res.cpu_limit, res.memory_mb
            if "TRAIN_THREADS" in env:
                env["TRAIN_THREADS"] = str(res.threads)
        spec = JobSpec(name=job.k8s_name, queue=pool, pool=pool, gpus=job.gpu_count if uses_gpu else 0,
                       duration_seconds=workload.expected_seconds, memory_mb=mem,
                       labels=job_labels(job, workload.training_id), timeout_seconds=timeout,
                       image=workload.image, command=tuple(workload.command),
                       env=tuple(sorted(env.items())), cpu_request=cpu_request, cpu_limit=cpu_limit, **gpu)
    if on_created is not None:
        on_created(job)
    record(session, actor=actor, category=_category(kind), action="job.submit", target=f"job:{job.id}",
           source_ip=source_ip, detail={"project_id": project.id, "kind": kind, "queue": pool,
                                        "gpu_group": job.gpu_group, "k8s_name": job.k8s_name,
                                        **({"ticket_no": job.ticket_no, "gpu_count": job.gpu_count,
                                            "vram_mib": job.vram_mib, "vram_source": job.vram_source}
                                           if req is not None else {})})
    capacity_settings.ensure_applied(session, backend)   # 第一次用到這個後端：先套用區塊設定
    try:
        backend.submit(spec)
    except Exception as exc:
        session.rollback()
        # 回應遺失（逾時、連線中斷）時叢集可能其實已建好 Job：補償刪除，免得留下資料庫不知道的孤兒 Job
        # （會被 Kueue 放行、占用區塊，平台卻看不到也不能取消）。刪除失敗只記錄，同步迴圈的孤兒清理會再補刪
        _compensate_cancel(backend, spec.name)
        raise Unavailable(f"無法送出工作到排程系統：{exc}")
    try:
        session.commit()
    except Exception:
        session.rollback()
        _compensate_cancel(backend, spec.name)    # 資料庫沒記下來：叢集那件也刪掉
        raise
    return job


def _compensate_cancel(backend: JobBackend, name: str) -> None:
    try:
        backend.cancel(name)
    except Exception:  # noqa: BLE001
        log.warning("送出失敗後補償刪除 Job %s 失敗，留給同步迴圈清理", name, exc_info=True)


def _apply(job: Job, status: JobStatus, observed: BackendJob | None = None) -> None:
    """observed：後端回報的實際開始／結束時間（叢集時間）；沒有才用現在（例如平台自己取消）。"""
    check_transition(JobStatus(job.status), status)
    job.status = status.value
    now = utcnow()
    if status == JobStatus.RUNNING and job.started_at is None:
        job.started_at = (observed.started_at if observed else None) or now
    if status in TERMINAL:
        job.finished_at = (observed.finished_at if observed else None) or now


def sync_job(backend: JobBackend, job: Job) -> None:
    """以後端的實際狀態更新資料庫，只接受合法轉換。"""
    current = JobStatus(job.status)
    if current in TERMINAL or current == JobStatus.HELD:   # 暫存中的工作不在叢集裡，沒有東西可同步
        return
    observed = backend.get(job.k8s_name)
    if observed is None and (session := object_session(job)) is not None:
        # 可能正在調整佇列或暫存：等它完成，重讀這筆（名稱或狀態可能已改）再判斷
        name = job.k8s_name
        session.flush()
        lock_cluster_changes(session)
        session.refresh(job)
        current = JobStatus(job.status)
        if current in TERMINAL or current == JobStatus.HELD:
            return
        if job.k8s_name != name:
            observed = backend.get(job.k8s_name)
    if observed is None:
        if _within_grace(job):   # 剛建立的工作：Job 可能還沒出現，下一次同步再判斷
            return
        log.warning("工作 %s（%s）在叢集中找不到 Job，標為失敗（原狀態 %s）", job.id, job.k8s_name, current.value)
        target, message = JobStatus.FAILED, MISSING_MESSAGE
    else:
        target, message = observed.state, observed.message
        if observed.problem_code and current in (JobStatus.QUEUED, JobStatus.RUNNING):
            _fail_stuck(backend, job, observed)
            return
    try:
        steps = path_to(current, target)
    except InvalidTransition:
        # 例如 Pod 重建時後端短暫回報 queued：屬內部判斷，只寫 log，不寫進使用者看得到的訊息
        log.info("工作 %s（%s）忽略後端回報的狀態 %s（目前 %s）", job.id, job.k8s_name, target.value, current.value)
        return
    for step in steps:
        _apply(job, step, observed)
    if message and not _has_oom_report(job):
        job.message = message


def _fail_stuck(backend: JobBackend, job: Job, observed: BackendJob) -> None:
    """卡住的工作（拉不到映像、需求永遠放不下、沒有節點可放）：刪除叢集 Job（kubelet 不再重拉）、標為失敗、
    寫原因代碼與稽核、通知送出者。不 commit（呼叫端 commit）。"""
    session = object_session(job)
    log.warning("工作 %s（%s）卡住（%s），標為失敗：%s", job.id, job.k8s_name, observed.problem_code, observed.problem)
    if session is None:
        _apply(job, JobStatus.FAILED)
        job.message, job.failure_code = observed.problem[:512], observed.problem_code
        return
    if fail_job(session, backend, job, message=observed.problem, actor="system", action="job.stuck",
                detail={"code": observed.problem_code}, code=observed.problem_code):
        title = failures.CATEGORIES.get(observed.problem_code, failures.CATEGORIES["other"]).title
        notify_failed(job, f"工作已失敗：{title}", job.message, observed.problem_code)


def _has_oom_report(job: Job) -> bool:
    """容器（runner）已回報 VRAM_OOM，或平台因共享池超用停止：叢集之後的「工作失敗：BackoffLimitExceeded」
    不能蓋掉，否則工作 API 拿不到建議值（suggested_vram）。"""
    return bool(job.message) and any(m in job.message for m in OOM_MARKERS)


def mark_reported(job: Job, status: JobStatus, message: str = "") -> None:
    """Job 容器自己回報結果、回報後隨即結束：不等下一次查詢同步，直接記為結束。容器回報 succeeded 時以 0 結束、
    failed 時以非 0 結束，與叢集之後的狀態一致。已結束或暫存中的工作不動。不 commit。"""
    current = JobStatus(job.status)
    if current in TERMINAL or current == JobStatus.HELD:
        return
    for step in path_to(current, JobStatus.RUNNING) + path_to(JobStatus.RUNNING, status):   # 有回報就一定執行過
        _apply(job, step)
    if message:
        job.message = message[:512]


def get_job(session: Session, project_id: int, job_id: int) -> Job:
    job = session.get(Job, job_id)
    if job is None or job.project_id != project_id:
        raise NotFound(f"找不到工作 {job_id}")
    return job


def list_jobs(session: Session, backend: JobBackend, project_id: int) -> list[Job]:
    jobs = session.scalars(select(Job).where(Job.project_id == project_id).order_by(Job.id)).all()
    for job in jobs:
        sync_job(backend, job)
    session.commit()
    return list(jobs)


def refresh_job(session: Session, backend: JobBackend, project_id: int, job_id: int) -> Job:
    job = get_job(session, project_id, job_id)
    sync_job(backend, job)
    session.commit()
    return job


def cancel_job(session: Session, backend: JobBackend, *, project_id: int, job_id: int, actor: str,
               source_ip: str | None) -> Job:
    job = get_job(session, project_id, job_id)
    sync_job(backend, job)
    if JobStatus(job.status) in TERMINAL:
        session.commit()
        raise Conflict(f"工作 {job_id} 已結束（{job.status}），無法取消")
    mark_cancelled(session, backend, job, actor=actor, source_ip=source_ip)
    session.commit()
    return job


def mark_cancelled(session: Session, backend: JobBackend, job: Job, *, actor: str, source_ip: str | None) -> None:
    """從排程系統刪除工作、狀態改為 cancelled、寫稽核，但不 commit：讓呼叫端把自己的狀態變更放進同一個交易。
    呼叫前工作必須尚未結束（先 sync_job）。暫存中的工作只要刪掉保存的定義。"""
    if job.status == JobStatus.HELD.value:
        hold = session.get(JobHold, job.id)
        if hold is not None:
            session.delete(hold)
    else:
        try:
            backend.cancel(job.k8s_name)
        except Exception as exc:
            raise Unavailable(f"無法取消排程系統中的工作：{exc}")
    _apply(job, JobStatus.CANCELLED)
    record(session, actor=actor, category=_category(job.kind), action="job.cancel", target=f"job:{job.id}",
           source_ip=source_ip, detail={"project_id": job.project_id, "k8s_name": job.k8s_name})


def fail_test_job_now(session: Session, backend: JobBackend, *, project_id: int, job_id: int, user: User,
                      source_ip: str | None) -> Job:
    """測試工作「立即失敗」（smoke G5-14）：讓排隊中或執行中的假工作現在就以失敗結束、釋放區塊，
    示範失敗後下一號接著執行，不必等它跑完。只限測試工作（不是訓練或批次推論），送出者或 Admin。"""
    job = get_job(session, project_id, job_id)
    check_owner(job, user)
    if _links(session, [job.id]):
        raise Conflict(f"工作 {job.id} 是訓練或批次推論，不能用「立即失敗」；要停止請取消")
    sync_job(backend, job)
    if JobStatus(job.status) not in (JobStatus.QUEUED, JobStatus.RUNNING):
        session.commit()
        raise Conflict(f"工作 {job.id} 目前是「{job.status}」，只有排隊中或執行中的工作可以立即失敗")
    fail_job(session, backend, job, message=f"測試工作：由 {user.username} 要求立即以失敗結束（區塊已釋放）",
             actor=user.username, action="job.fail_now", source_ip=source_ip)
    session.commit()
    return job


# ---------- 佇列順序與暫存 ----------

def _new_name(job: Job) -> str:
    return f"job-{job.id}-{secrets.token_hex(3)}"


def get_any_job(session: Session, job_id: int) -> Job:
    job = session.get(Job, job_id)
    if job is None:
        raise NotFound(f"找不到工作 {job_id}")
    return job


def check_owner(job: Job, user: User) -> None:
    """暫存與恢復排隊只限送出工作的人或 Admin。"""
    if job.user != user.username and user.account_type != AccountType.ADMIN:
        raise Forbidden(f"只有送出工作 {job.id} 的使用者（{job.user}）或 Admin 可以暫存或恢復排隊")


def mark_held(session: Session, backend: JobBackend, job: Job, *, actor: str, source_ip: str | None) -> None:
    """把排隊中的工作移出佇列：刪除叢集中的 Job、定義存進 job_holds、狀態改為 held、寫稽核。不 commit。"""
    lock_cluster_changes(session)
    sync_job(backend, job)
    status = JobStatus(job.status)
    if status == JobStatus.RUNNING:
        raise Conflict(f"工作 {job.id} 已在執行中，無法暫存（執行中的訓練無法中途保存進度，只能取消）")
    if status == JobStatus.HELD:
        raise Conflict(f"工作 {job.id} 已經暫存")
    if status in TERMINAL:
        raise Conflict(f"工作 {job.id} 已結束（{job.status}），無法暫存")
    try:
        manifest = backend.hold(job.k8s_name)
    except NotWaiting:
        raise Conflict(f"工作 {job.id} 已被排程放行、即將開始執行，無法暫存")
    except Exception as exc:
        raise Unavailable(f"無法從排程系統移出工作：{exc}")
    session.add(JobHold(job_id=job.id, manifest=manifest, held_by=actor))
    _apply(job, JobStatus.HELD)
    job.message = f"由 {actor} 暫存，恢復排隊後重新排到佇列最後"
    record(session, actor=actor, category=_category(job.kind), action="job.hold", target=f"job:{job.id}",
           source_ip=source_ip, detail={"project_id": job.project_id, "queue": job.queue, "k8s_name": job.k8s_name})


def mark_resumed(session: Session, backend: JobBackend, job: Job, *, actor: str, source_ip: str | None) -> None:
    """以保存的定義在叢集重建工作（新名稱、排到佇列最後），狀態改回 queued、寫稽核。不 commit。"""
    if job.status != JobStatus.HELD.value:
        raise Conflict(f"工作 {job.id} 不是暫存狀態（{job.status}），無法恢復排隊")
    hold = session.get(JobHold, job.id)
    if hold is None:
        raise Conflict(f"找不到工作 {job.id} 暫存的定義，請取消後重新送出")
    if job.queue in tickets.GPU_POOLS and (job.gpu_count or job.vram_mib):
        problem = tickets.limit_problem(capacity_settings.current_layout(session, backend), job.queue,
                                        job.gpu_count, job.vram_mib)
        if problem is not None:
            raise Conflict(f"無法恢復排隊：GPU 容量設定已改變，{problem.reason}；請取消後調整 VRAM 需求重新送出"
                           f"（{problem.technical}）")
    name = _new_name(job)
    try:
        backend.restore(hold.manifest, name)
    except Exception as exc:
        raise Unavailable(f"無法把工作送回排程系統：{exc}")
    previous, job.k8s_name = job.k8s_name, name
    session.delete(hold)
    _apply(job, JobStatus.QUEUED)
    job.message = ""
    record(session, actor=actor, category=_category(job.kind), action="job.resume", target=f"job:{job.id}",
           source_ip=source_ip, detail={"project_id": job.project_id, "queue": job.queue, "k8s_name": name,
                                        "previous_k8s_name": previous, "held_by": hold.held_by})


def hold_job(session: Session, backend: JobBackend, job: Job, *, actor: str, source_ip: str | None) -> Job:
    try:
        mark_held(session, backend, job, actor=actor, source_ip=source_ip)
    except SchedulingError:
        session.commit()   # 保留 sync_job 的狀態更新
        raise
    session.commit()
    return job


def resume_job(session: Session, backend: JobBackend, job: Job, *, actor: str, source_ip: str | None) -> Job:
    mark_resumed(session, backend, job, actor=actor, source_ip=source_ip)
    session.commit()
    return job


def queue_names(session: Session) -> list[str]:
    """所有佇列：GPU 群組用到的池，加上 CPU 池。"""
    pools = sorted({g.pool for g in session.scalars(select(GpuGroup))})
    return pools + sorted(set(CPU_POOLS.values()) - set(pools))


def _links(session: Session, ids: list[int]) -> dict[int, dict]:
    """工作對應的訓練或批次推論（排程模組不依賴訓練模組，這裡才載入）。"""
    from app.training.models import InferenceBatch, TrainingRun

    out: dict[int, dict] = {}
    if not ids:
        return out
    for run in session.scalars(select(TrainingRun).where(TrainingRun.job_id.in_(ids))):
        out[run.job_id] = {"training_run": {"id": run.id, "name": run.name}}
    for batch in session.scalars(select(InferenceBatch).where(InferenceBatch.job_id.in_(ids))):
        out[batch.job_id] = {"inference_id": batch.record_id}
    return out


def _queue_row(job: Job, *, projects: dict[int, str], links: dict[int, dict], position: int | None,
               admitted: bool = False, hold: JobHold | None = None, wait_reason: str | None = None) -> dict:
    link = links.get(job.id, {})
    return {"id": job.id, "project_id": job.project_id, "project_name": projects.get(job.project_id, ""),
            "user": job.user, "kind": job.kind, "status": job.status, "queue": job.queue, "k8s_name": job.k8s_name,
            "created_at": job.created_at, "started_at": job.started_at, "position": position,
            "admitted": admitted, "training_run": link.get("training_run"), "inference_id": link.get("inference_id"),
            "held_by": hold.held_by if hold else None, "held_at": hold.held_at if hold else None,
            "ticket_no": job.ticket_no, "gpu_count": job.gpu_count or 0, "vram_mib": job.vram_mib or 0,
            "vram_source": job.vram_source or "", "gpu_blocks": job.gpu_blocks or "",
            "peak_vram_mib": job.peak_vram_mib, "wait_reason": wait_reason}


def _waiting_order(backend: JobBackend, queue: str) -> list[str]:
    try:
        return backend.order(queue)
    except Exception as exc:
        raise Unavailable(f"無法讀取佇列 {queue}：{exc}")


def queue_overview(session: Session, backend: JobBackend) -> list[dict]:
    """每個佇列的進行中工作：執行中（含已放行、容器啟動中）在前，等待中依實際開始的先後，暫存的另列。"""
    active = session.scalars(select(Job).where(Job.status.in_(
        [JobStatus.QUEUED.value, JobStatus.RUNNING.value, JobStatus.HELD.value])).order_by(Job.id)).all()
    try:
        for job in active:
            sync_job(backend, job)
    except Exception as exc:
        session.rollback()
        raise Unavailable(f"無法讀取排程系統的工作狀態：{exc}")
    session.commit()
    projects = dict(session.execute(select(Project.id, Project.name)).all())
    links = _links(session, [j.id for j in active])
    holds = {h.job_id: h for h in session.scalars(select(JobHold))}
    names = queue_names(session)
    names += sorted({j.queue for j in active} - set(names))
    try:
        usage = backend.queue_usage()
    except Exception:      # noqa: BLE001 —— 配額只是顯示用，讀不到不影響佇列清單
        usage = {}
    try:
        layout = capacity_settings.current_layout(session, backend)
    except Exception:      # noqa: BLE001 —— 容量只是顯示用
        layout = None
    blocks = tickets.block_usage(backend)
    if blocks:
        record_blocks(session, blocks)
        session.commit()
    out = []
    for queue in names:
        jobs = [j for j in active if j.queue == queue]
        order = {name: i for i, name in enumerate(_waiting_order(backend, queue))}
        waiting = sorted((j for j in jobs if j.status == JobStatus.QUEUED.value and j.k8s_name in order),
                         key=lambda j: order[j.k8s_name])
        started = [j for j in jobs if j.status == JobStatus.RUNNING.value
                   or (j.status == JobStatus.QUEUED.value and j.k8s_name not in order)]
        held = sorted((j for j in jobs if j.status == JobStatus.HELD.value),
                      key=lambda j: (holds[j.id].held_at if j.id in holds else j.created_at, j.id))

        def row(j: Job, **kw) -> dict:
            return _queue_row(j, projects=projects, links=links, **kw)

        waits = tickets.wait_info(session, backend, layout, queue, waiting, usage=blocks)
        out.append({
            "queue": queue,
            "running": [row(j, position=None, admitted=j.status == JobStatus.QUEUED.value) for j in started],
            "waiting": [row(j, position=i + 1, wait_reason=waits.get(j.id, {}).get("wait_reason"))
                        for i, j in enumerate(waiting)],
            "held": [row(j, position=None, hold=holds.get(j.id)) for j in held],
            "usage": usage.get(queue),      # {"cpu": {"quota", "used"}, "memory": {...位元組}, "gpu": {...}}；讀不到為 None
            # GPU 池容量（docs/specs/gpu-ticket-vram.md 9.4）；CPU 池或沒有卡片資訊時為 None
            "capacity": tickets.pool_capacity(layout, blocks, queue),
        })
    return out


def reorder_queue(session: Session, backend: JobBackend, *, queue: str, job_ids: list[int], actor: str,
                  source_ip: str | None) -> list[int]:
    """調整佇列中等待工作的先後。job_ids 必須剛好是目前等待中的全部工作。
    已在正確位置的開頭幾件不動，其餘依新順序重建（排到佇列最後）。回傳套用後的順序。"""
    if queue not in queue_names(session):
        raise NotFound(f"找不到佇列 {queue}")
    if len(set(job_ids)) != len(job_ids):
        raise Invalid("工作清單有重複的編號")
    lock_cluster_changes(session)
    jobs = session.scalars(select(Job).where(Job.queue == queue, Job.status == JobStatus.QUEUED.value)).all()
    try:
        for job in jobs:
            sync_job(backend, job)
    except Exception as exc:
        session.rollback()
        raise Unavailable(f"無法讀取排程系統的工作狀態：{exc}")
    by_name = {j.k8s_name: j for j in jobs if j.status == JobStatus.QUEUED.value}
    current = [by_name[n].id for n in _waiting_order(backend, queue) if n in by_name]
    if set(job_ids) != set(current):
        session.commit()
        listed = "、".join(map(str, current)) or "（沒有）"
        raise Conflict(f"佇列 {queue} 目前等待中的工作是 {listed}，與送出的清單不同（可能有工作已開始或剛送出）；"
                       "請重新整理後再調整")
    keep = 0
    while keep < len(current) and current[keep] == job_ids[keep]:
        keep += 1
    by_id = {j.id: j for j in by_name.values()}
    moving = [by_id[i] for i in job_ids[keep:]]
    moves = [(j.k8s_name, _new_name(j)) for j in moving]
    by_old = {j.k8s_name: j for j in moving}

    def rename(moved: dict[str, str]) -> list[int]:
        for old, new in moved.items():
            by_old[old].k8s_name = new
        return [by_old[old].id for old in moved]

    detail = {"queue": queue, "before": current, "after": job_ids}
    try:
        if moves:
            backend.reorder(moves)
    except NotWaiting as exc:
        moved = rename(exc.moved)
        blocked = by_old.get(exc.name)
        record(session, actor=actor, category=AuditCategory.PROJECT, action="queue.reorder", target=f"queue:{queue}",
               result="conflict", source_ip=source_ip, detail=detail | {"moved": moved})
        session.commit()
        who = f"工作 {blocked.id} " if blocked else "有工作"
        done = f"已移到佇列最後的工作：{'、'.join(map(str, moved))}" if moved else "順序沒有變更"
        raise Conflict(f"{who}在調整途中被排程放行、開始執行，無法完成調整（{done}）；請重新整理後再調整")
    except PartialReorder as exc:
        moved = rename(exc.moved)
        for old, manifest in exc.unplaced.items():
            job = by_old[old]
            session.add(JobHold(job_id=job.id, manifest=manifest, held_by=actor))
            _apply(job, JobStatus.HELD)
            job.message = "調整順序時無法送回排程系統，已改為暫存；請恢復排隊"
        record(session, actor=actor, category=AuditCategory.PROJECT, action="queue.reorder", target=f"queue:{queue}",
               result="failure", source_ip=source_ip,
               detail=detail | {"moved": moved, "held": [by_old[o].id for o in exc.unplaced]})
        session.commit()
        raise Unavailable(f"調整順序途中無法送出工作到排程系統：{exc}；未送出的工作已改為暫存，可在佇列頁恢復排隊")
    except Exception as exc:
        session.rollback()
        raise Unavailable(f"無法調整排程系統的佇列：{exc}")
    rename(dict(moves))
    record(session, actor=actor, category=AuditCategory.PROJECT, action="queue.reorder", target=f"queue:{queue}",
           source_ip=source_ip, detail=detail | {"moved": [j.id for j in moving]})
    session.commit()
    return list(job_ids)


# ---------- 失敗工作：清單、分組摘要、標為已處理（2026-12-18） ----------

def failed_jobs(session: Session) -> list[Job]:
    return list(session.scalars(select(Job).where(Job.status == JobStatus.FAILED.value).order_by(Job.id.desc())))


def failure_summary(session: Session) -> dict:
    """Dashboard 用：未處理的真失敗（不含示範用）依原因分組；示範用失敗另計。by_status 仍是原始筆數（TC-A03-10）。"""
    jobs = failed_jobs(session)
    open_real = [j for j in jobs if j.acknowledged_at is None and not failures.is_demo(j)]
    groups: dict[str, int] = {}
    for j in open_real:
        code = failures.classify(j)
        groups[code] = groups.get(code, 0) + 1
    return {
        "total": len(jobs),
        "unacknowledged": len(open_real),
        "demo_unacknowledged": sum(1 for j in jobs if j.acknowledged_at is None and failures.is_demo(j)),
        "acknowledged": sum(1 for j in jobs if j.acknowledged_at is not None),
        "by_reason": [{"code": code, "title": failures.CATEGORIES[code].title, "count": n}
                      for code, n in sorted(groups.items(), key=lambda kv: (-kv[1], kv[0]))],
    }


def failure_list(session: Session) -> list[dict]:
    names = {p.id: p.name for p in session.scalars(select(Project))}
    return [job_out(j) | {"project_name": names.get(j.project_id, f"#{j.project_id}")} for j in failed_jobs(session)]


def acknowledge_failures(session: Session, *, job_ids: list[int], actor: str, source_ip: str | None) -> int:
    """把失敗工作標為已處理（只改處理狀態，不改失敗紀錄本身）。回傳這次新標記的筆數。"""
    ids = sorted(set(job_ids))
    rows = list(session.scalars(select(Job).where(Job.id.in_(ids), Job.status == JobStatus.FAILED.value,
                                                  Job.acknowledged_at.is_(None)))) if ids else []
    if not rows:
        return 0
    now = utcnow()
    for job in rows:
        job.acknowledged_at, job.acknowledged_by = now, actor
    record(session, actor=actor, category=AuditCategory.PROJECT, action="job.acknowledge",
           target=f"jobs:{len(rows)}", source_ip=source_ip,
           detail={"job_ids": [j.id for j in rows], "codes": sorted({failures.classify(j) for j in rows})})
    session.commit()
    return len(rows)
