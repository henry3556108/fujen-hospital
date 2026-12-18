from collections.abc import Iterator
from contextlib import contextmanager
from typing import Literal

from fastapi import APIRouter, Depends, HTTPException, Query, Request, Response
from pydantic import BaseModel, Field
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.deps import ProjectContext, client_ip, get_session, require_admin, require_project_permission
from app.models import User
from app.permissions import Permission
from app.audit import AuditCategory, record
from app.scheduling import alert_routing, alert_test, capacity_settings, health, estimate as vram, resources, service, tickets
from app.scheduling.backend import JobBackend, backend_from_env
from app.scheduling.models import GpuGroup

router = APIRouter()


@contextmanager
def _errors() -> Iterator[None]:
    try:
        yield
    except service.SchedulingError as exc:
        # 送出被拒（CapacityRejected）、容量設定不合法、需要確認：detail 是物件；其他是訊息字串
        raise HTTPException(exc.status_code, exc.payload or str(exc))


def sched_session(session: Session = Depends(get_session)) -> Session:
    with _errors():
        service.ensure_defaults(session)
    return session


def get_backend(request: Request) -> JobBackend:
    backend = getattr(request.app.state, "job_backend", None)
    if backend is None:
        backend = backend_from_env()
        if backend is None:
            raise HTTPException(503, "排程服務尚未設定（JOB_BACKEND）")
        request.app.state.job_backend = backend
    return backend


def optional_backend(request: Request) -> JobBackend | None:
    """GPU 型號偵測用：排程後端沒設定時回 None（群組清單照常顯示）。"""
    try:
        return get_backend(request)
    except HTTPException:
        return None


# ---------- 專案工作（需 training 權限） ----------

class JobIn(BaseModel):
    kind: Literal["training", "data-cleaning"] = "training"
    duration_seconds: int = Field(default=30, ge=1, le=3600)
    fail: bool = False
    memory_mb: int = Field(default=16, ge=1, le=256)
    # GPU 工作（選填）：區塊數（獨佔池）與每塊 VRAM（MiB）；沒給依預估（docs/specs/gpu-ticket-vram.md 9.6）
    gpu_count: int | None = Field(default=None, ge=1, le=64)
    vram_mib: int | None = Field(default=None, ge=vram.MIN_VRAM_MIB, le=vram.MAX_VRAM_MIB)
    # 手動「重新送出」：原來那件失敗工作的編號（記第幾次送出；平台不會自動重試）
    resubmit_of: int | None = Field(default=None, ge=1)


def _with_waits(session: Session, backend: JobBackend, jobs: list) -> list[dict]:
    waits = service.job_waits(session, backend, jobs)
    return [service.job_out(j, waits) for j in jobs]


@router.post("/api/projects/{project_id}/jobs", status_code=201)
def submit_job(body: JobIn, request: Request, ctx: ProjectContext = Depends(require_project_permission(Permission.TRAINING)),
               backend: JobBackend = Depends(get_backend)) -> dict:
    with _errors():
        job = service.submit_job(ctx.session, backend, project=ctx.project, actor=ctx.user.username,
                                 source_ip=client_ip(request), **body.model_dump())
    return _with_waits(ctx.session, backend, [job])[0]


@router.get("/api/projects/{project_id}/jobs")
def list_jobs(ctx: ProjectContext = Depends(require_project_permission(Permission.TRAINING)),
              backend: JobBackend = Depends(get_backend)) -> list[dict]:
    return _with_waits(ctx.session, backend, service.list_jobs(ctx.session, backend, ctx.project.id))


@router.get("/api/projects/{project_id}/jobs/{job_id}")
def get_job(job_id: int, ctx: ProjectContext = Depends(require_project_permission(Permission.TRAINING)),
            backend: JobBackend = Depends(get_backend)) -> dict:
    with _errors():
        return _with_waits(ctx.session, backend, [service.refresh_job(ctx.session, backend, ctx.project.id, job_id)])[0]


@router.get("/api/projects/{project_id}/vram-estimate")
def vram_estimate(kind: Literal["training", "inference"] = "training", template: str | None = None,
                  backbone: str | None = None, image_size: int | None = Query(None, ge=0, le=100000),
                  batch_size: int | None = Query(None, ge=0, le=100000),
                  gpu_count: int | None = Query(None, ge=1, le=64), setting_id: int | None = None,
                  ctx: ProjectContext = Depends(require_project_permission(Permission.TRAINING)),
                  backend: JobBackend | None = Depends(optional_backend)) -> dict:
    """VRAM 需求預估與池上限（docs/specs/gpu-ticket-vram.md 9.6）。setting_id 有值時套用該訓練設定的管理員覆寫值，
    並以設定內容當 estimate_key（template 等參數沒給時）。"""
    with _errors():
        service.ensure_defaults(ctx.session)      # 含 VRAM 對照表初始資料
        override = None
        if setting_id is not None:
            from app.training import service as training

            try:
                setting = training.get_setting(ctx.session, ctx.project.id, setting_id)
            except training.TrainingError as exc:
                raise service.NotFound(str(exc))
            override = (setting.config or {}).get("vram_override_mib")
            if template is None:
                key = vram.key_from_config(setting.config)
                template, backbone = key["template"], key["backbone"]
                image_size, batch_size = key["image_size"], key["batch_size"]
        key = vram.make_key(template or (vram.TEST_TEMPLATE if kind == "training" else None), backbone, image_size,
                            batch_size)
        group = service._gpu_group(ctx.session, ctx.project)
        est = vram.resolve(ctx.session, kind=kind, key=key, override_mib=override)
        layout = capacity_settings.current_layout(ctx.session, backend)
        if group.pool == service.EXCLUSIVE:
            limits = {"pool": group.pool, "max_vram_mib": layout.exclusive_max_vram_mib if layout else None,
                      "max_gpu_count": layout.exclusive_count if layout else None}
        else:
            limits = {"pool": group.pool, "max_vram_mib": layout.shared_max_vram_mib if layout else None,
                      "max_gpu_count": 1}
        count = (gpu_count or 1) if group.pool == service.EXCLUSIVE else 1
        per_block = tickets.per_block_vram(layout, group.pool, count, est.vram_mib, est.source)
        problem = tickets.limit_problem(layout, group.pool, count, per_block, source=est.source)
        ctx.session.rollback()
        return {"vram_mib": per_block, "total_vram_mib": est.vram_mib, "source": est.source, "source_label": est.source_label,
                "detail": est.detail, "key": key, "limits": limits,
                "problem": problem.detail() if problem else None}


@router.post("/api/projects/{project_id}/jobs/{job_id}/cancel")
def cancel_job(job_id: int, request: Request,
               ctx: ProjectContext = Depends(require_project_permission(Permission.TRAINING)),
               backend: JobBackend = Depends(get_backend)) -> dict:
    with _errors():
        job = service.cancel_job(ctx.session, backend, project_id=ctx.project.id, job_id=job_id,
                                 actor=ctx.user.username, source_ip=client_ip(request))
    return service.job_out(job)


@router.post("/api/projects/{project_id}/jobs/{job_id}/fail-now")
def fail_job_now(job_id: int, request: Request,
                 ctx: ProjectContext = Depends(require_project_permission(Permission.TRAINING)),
                 backend: JobBackend = Depends(get_backend)) -> dict:
    """測試工作立即以失敗結束（示範失敗釋放，不必等執行秒數跑完）。"""
    with _errors():
        job = service.fail_test_job_now(ctx.session, backend, project_id=ctx.project.id, job_id=job_id,
                                        user=ctx.user, source_ip=client_ip(request))
    return service.job_out(job)


@router.post("/api/projects/{project_id}/jobs/{job_id}/hold")
def hold_job(job_id: int, request: Request,
             ctx: ProjectContext = Depends(require_project_permission(Permission.TRAINING)),
             backend: JobBackend = Depends(get_backend)) -> dict:
    with _errors():
        job = service.get_job(ctx.session, ctx.project.id, job_id)
        service.check_owner(job, ctx.user)
        service.hold_job(ctx.session, backend, job, actor=ctx.user.username, source_ip=client_ip(request))
    return service.job_out(job)


@router.post("/api/projects/{project_id}/jobs/{job_id}/resume")
def resume_job(job_id: int, request: Request,
               ctx: ProjectContext = Depends(require_project_permission(Permission.TRAINING)),
               backend: JobBackend = Depends(get_backend)) -> dict:
    with _errors():
        job = service.get_job(ctx.session, ctx.project.id, job_id)
        service.check_owner(job, ctx.user)
        service.resume_job(ctx.session, backend, job, actor=ctx.user.username, source_ip=client_ip(request))
    return service.job_out(job)


# ---------- 佇列順序（Admin） ----------

class QueueOrderIn(BaseModel):
    job_ids: list[int]


@router.get("/api/admin/queues")
def list_queues(admin: User = Depends(require_admin), session: Session = Depends(sched_session),
                backend: JobBackend = Depends(get_backend)) -> list[dict]:
    with _errors():
        return service.queue_overview(session, backend)


@router.put("/api/admin/queues/{queue}/order")
def put_queue_order(queue: str, body: QueueOrderIn, request: Request, admin: User = Depends(require_admin),
                    session: Session = Depends(sched_session), backend: JobBackend = Depends(get_backend)) -> dict:
    with _errors():
        order = service.reorder_queue(session, backend, queue=queue, job_ids=body.job_ids, actor=admin.username,
                                      source_ip=client_ip(request))
    return {"queue": queue, "job_ids": order}


class AcknowledgeIn(BaseModel):
    job_ids: list[int] = Field(min_length=1, max_length=1000)


@router.get("/api/admin/jobs/failures")
def list_failures(admin: User = Depends(require_admin), session: Session = Depends(sched_session)) -> dict:
    """全平台的失敗工作：依原因分組的摘要與清單（含已處理）。只讀，不改失敗紀錄。"""
    return {"summary": service.failure_summary(session), "items": service.failure_list(session)}


@router.post("/api/admin/jobs/failures/acknowledge")
def acknowledge_failures(body: AcknowledgeIn, request: Request, admin: User = Depends(require_admin),
                         session: Session = Depends(sched_session)) -> dict:
    """把看過的失敗工作標為已處理（寫稽核 job.acknowledge）。只改處理狀態，失敗紀錄本身保留。"""
    n = service.acknowledge_failures(session, job_ids=body.job_ids, actor=admin.username, source_ip=client_ip(request))
    return {"acknowledged": n, "summary": service.failure_summary(session)}


@router.post("/api/admin/jobs/{job_id}/hold")
def admin_hold_job(job_id: int, request: Request, admin: User = Depends(require_admin),
                   session: Session = Depends(sched_session), backend: JobBackend = Depends(get_backend)) -> dict:
    with _errors():
        job = service.hold_job(session, backend, service.get_any_job(session, job_id), actor=admin.username,
                               source_ip=client_ip(request))
    return service.job_out(job)


@router.post("/api/admin/jobs/{job_id}/resume")
def admin_resume_job(job_id: int, request: Request, admin: User = Depends(require_admin),
                     session: Session = Depends(sched_session), backend: JobBackend = Depends(get_backend)) -> dict:
    with _errors():
        job = service.resume_job(session, backend, service.get_any_job(session, job_id), actor=admin.username,
                                 source_ip=client_ip(request))
    return service.job_out(job)


# ---------- GPU 群組（Admin） ----------

class GroupIn(BaseModel):
    name: str = Field(min_length=1, max_length=64)
    pool: str
    gpu_count: int
    mode: str
    gpu_model: str = Field(default="", max_length=128)
    gpu_tier: str = Field(default="", max_length=16)


class GroupPatch(BaseModel):
    pool: str = Field(default=None)
    gpu_count: int = Field(default=None)
    mode: str = Field(default=None)
    gpu_model: str = Field(default=None, max_length=128)
    gpu_tier: str = Field(default=None, max_length=16)


@router.get("/api/admin/gpu-groups")
def list_groups(admin: User = Depends(require_admin), session: Session = Depends(sched_session),
                backend: JobBackend | None = Depends(optional_backend)) -> list[dict]:
    detected = service.gpu_products(backend)
    return [service.group_out(g, detected) for g in session.scalars(select(GpuGroup).order_by(GpuGroup.id))]


@router.post("/api/admin/gpu-groups", status_code=201)
def create_group(body: GroupIn, request: Request, admin: User = Depends(require_admin),
                 session: Session = Depends(sched_session), backend: JobBackend | None = Depends(optional_backend)) -> dict:
    with _errors():
        g = service.create_group(session, actor=admin.username, source_ip=client_ip(request), **body.model_dump())
    return service.group_out(g, service.gpu_products(backend))


@router.patch("/api/admin/gpu-groups/{name}")
def update_group(name: str, body: GroupPatch, request: Request, admin: User = Depends(require_admin),
                 session: Session = Depends(sched_session), backend: JobBackend | None = Depends(optional_backend)) -> dict:
    with _errors():
        g = service.update_group(session, actor=admin.username, name=name,
                                 changes=body.model_dump(exclude_unset=True), source_ip=client_ip(request))
    return service.group_out(g, service.gpu_products(backend))


@router.delete("/api/admin/gpu-groups/{name}", status_code=204)
def delete_group(name: str, request: Request, admin: User = Depends(require_admin),
                 session: Session = Depends(sched_session)) -> Response:
    with _errors():
        service.delete_group(session, actor=admin.username, name=name, source_ip=client_ip(request))
    return Response(status_code=204)


# ---------- 叢集（Admin） ----------

class SharedSettingsIn(BaseModel):
    time_slice_replicas: int = Field(ge=1, le=16)
    job_timeout_minutes: int = Field(ge=1, le=1440)


@router.get("/api/admin/cluster/nodes")
def list_nodes(admin: User = Depends(require_admin), backend: JobBackend = Depends(get_backend)) -> list[dict]:
    try:
        nodes = backend.nodes()
    except Exception as exc:
        raise HTTPException(503, f"無法讀取叢集節點：{exc}")
    return [service.node_out(n) for n in sorted(nodes, key=lambda n: n.name)]


class NodeSettingIn(BaseModel):
    purpose: str = Field(default="", max_length=32)
    pool: str = Field(default="", max_length=64)
    note: str = Field(default="", max_length=500)


@router.get("/api/admin/cluster/node-settings")
def list_node_settings(admin: User = Depends(require_admin), session: Session = Depends(sched_session)) -> list[dict]:
    """節點納管設定（平台資料庫）；節點本身的清單仍由 /api/admin/cluster/nodes 直接讀叢集。"""
    return service.list_node_settings(session)


@router.put("/api/admin/cluster/node-settings/{name}")
def save_node_setting(name: str, body: NodeSettingIn, request: Request, admin: User = Depends(require_admin),
                      session: Session = Depends(sched_session),
                      backend: JobBackend | None = Depends(optional_backend)) -> dict:
    with _errors():
        s = service.save_node_setting(session, backend, actor=admin.username, name=name, source_ip=client_ip(request),
                                      **body.model_dump())
    return service.node_setting_out(s, name)


@router.get("/api/admin/cluster/routing")
def routing_check(admin: User = Depends(require_admin), backend: JobBackend = Depends(get_backend)) -> dict:
    """招標九-4 路由檢查（只讀）：網頁功能、平台基礎服務、資料清洗、GPU 工作各自應去的池與實際所在節點。"""
    try:
        return service.routing_check(backend)
    except Exception as exc:
        raise HTTPException(503, f"無法讀取工作負載的節點配置：{exc}")


@router.get("/api/admin/cluster/gpu-dashboard")
def gpu_dashboard(admin: User = Depends(require_admin), backend: JobBackend = Depends(get_backend),
                  session: Session = Depends(get_session)) -> list[dict]:
    try:
        return service.gpu_dashboard(backend, session)
    except Exception as exc:
        raise HTTPException(503, f"無法讀取 GPU 配置：{exc}")


@router.get("/api/admin/monitoring/alert-routing")
def get_alert_routing(request: Request, admin: User = Depends(require_admin)) -> dict:
    """每一類告警目前的發送規則與管道（唯讀，讀 Alertmanager 設定）。"""
    state = request.app.state
    if not hasattr(state, "alert_config_reader"):
        state.alert_config_reader = alert_routing.reader_from_env()
    if state.alert_config_reader is None:
        raise HTTPException(503, "尚未設定 Alertmanager 設定來源（ALERTMANAGER_CONFIG_FILE 或 JOB_BACKEND=kubernetes）")
    try:
        return alert_routing.read_routing(state.alert_config_reader)
    except alert_routing.RoutingUnavailable as exc:
        raise HTTPException(503, str(exc))


def get_alert_reader(request: Request) -> health.AlertReader | None:
    state = request.app.state
    if not hasattr(state, "alert_reader"):
        url = alert_test.url_from_env()
        state.alert_reader = health.http_alert_reader(url) if url else None
    return state.alert_reader


@router.get("/api/admin/monitoring/status")
def monitoring_status(admin: User = Depends(require_admin), backend: JobBackend | None = Depends(optional_backend),
                      reader: health.AlertReader | None = Depends(get_alert_reader)) -> dict:
    """系統監控「服務狀態」（各元件就緒數）與「目前的告警」（Alertmanager）；兩部分各自降級，讀不到回 error。"""
    services: dict = {"items": [], "error": None}
    try:
        if backend is None:
            raise RuntimeError("沒有連接叢集（JOB_BACKEND 未設定）")
        services["items"] = health.service_status(backend.service_workloads())
    except Exception as exc:  # noqa: BLE001
        services["error"] = f"無法讀取服務狀態：{str(exc)[:200]}"
    alerts: dict = {"items": [], "error": None}
    if reader is None:
        alerts["error"] = "尚未設定 Alertmanager 位址（ALERTMANAGER_URL 或 JOB_BACKEND=kubernetes）"
    else:
        try:
            alerts["items"] = health.alert_rows(reader())
        except health.AlertsUnavailable as exc:
            alerts["error"] = str(exc)
        except Exception as exc:  # noqa: BLE001
            alerts["error"] = f"無法讀取告警：{exc}"
    return {"services": services, "alerts": alerts}


class TestAlertIn(BaseModel):
    category: Literal["job-failure", "resource", "node"]
    # 沒給：新的一則測試告警；給上一次回傳的 test_id：同一則再送一次（示範重複告警抑制）
    test_id: str | None = Field(default=None, pattern=r"^[a-z0-9]{6,16}$")


def get_alert_sender(request: Request) -> alert_test.Sender:
    state = request.app.state
    if not hasattr(state, "alert_sender"):
        url = alert_test.url_from_env()
        state.alert_sender = alert_test.http_sender(url) if url else None
    if state.alert_sender is None:
        raise HTTPException(503, "尚未設定 Alertmanager 位址（ALERTMANAGER_URL 或 JOB_BACKEND=kubernetes）")
    return state.alert_sender


@router.post("/api/admin/monitoring/test-alert")
def send_test_alert(body: TestAlertIn, request: Request, admin: User = Depends(require_admin),
                    session: Session = Depends(get_session),
                    sender: alert_test.Sender = Depends(get_alert_sender)) -> dict:
    """發送測試告警到 Alertmanager（招標十-4／C-02-4）：走該類的發送規則與管道；同一 test_id 再送一次會被抑制。"""
    repeat = body.test_id is not None
    test_id = body.test_id or alert_test.new_test_id()
    alert = alert_test.build_alert(body.category, test_id, actor=admin.username)
    detail = {"category": body.category, "test_id": test_id, "repeat": repeat}
    try:
        sender([alert])
    except alert_test.AlertSendError as exc:
        record(session, actor=admin.username, category=AuditCategory.PROJECT, action="monitoring.test_alert",
               target=f"alert-category:{body.category}", result="failure", source_ip=client_ip(request),
               detail=detail | {"error": str(exc)})
        session.commit()
        raise HTTPException(502, f"測試告警沒有送出：{exc}")
    record(session, actor=admin.username, category=AuditCategory.PROJECT, action="monitoring.test_alert",
           target=f"alert-category:{body.category}", source_ip=client_ip(request), detail=detail)
    session.commit()
    return {"category": body.category, "label": alert_routing.CATEGORY_LABELS[body.category], "test_id": test_id,
            "repeat": repeat, "labels": alert["labels"], "starts_at": alert["startsAt"], "ends_at": alert["endsAt"]}


@router.get("/api/admin/cluster/shared-scheduling")
def get_shared_settings(admin: User = Depends(require_admin), session: Session = Depends(sched_session)) -> dict:
    return service.settings_out(service.ensure_defaults(session))


@router.put("/api/admin/cluster/shared-scheduling")
def put_shared_settings(body: SharedSettingsIn, request: Request, admin: User = Depends(require_admin),
                        session: Session = Depends(sched_session), backend: JobBackend = Depends(get_backend)) -> dict:
    with _errors():
        s = service.update_shared_settings(session, backend, actor=admin.username, source_ip=client_ip(request),
                                           **body.model_dump())
    return service.settings_out(s)


# ---------- GPU 容量設定（docs/specs/gpu-ticket-vram.md 9.7，取代共享排程設定） ----------

class BlockIn(BaseModel):
    id: str = Field(min_length=1, max_length=16, pattern=r"^[A-Za-z0-9_-]+$")
    card: int = Field(ge=0, le=63)
    pool: Literal["gpu-exclusive", "gpu-shared"]
    size_mib: int | None = Field(default=None, ge=1, le=10 * 1024 * 1024)


class CapacityIn(BaseModel):
    """沒給的欄位維持目前的值；blocks 給空清單＝改回依卡數的預設區塊。"""
    driver_reserve_mib: int | None = Field(default=None, ge=0, le=1024 * 1024)
    safety_margin_pct: float | None = Field(default=None, ge=0, lt=50)
    resident_reserve: dict[str, int] | None = None
    blocks: list[BlockIn] | None = Field(default=None, max_length=64)
    max_concurrent_shared: int | None = Field(default=None, ge=1, le=64)
    job_timeout_minutes: int | None = Field(default=None, ge=1, le=1440)
    confirm: bool = False


# 不放成 CapacityIn 的方法：發行版以 Cython 編譯後，模型內的一般方法會變成 cyfunction，pydantic 會當成沒標型別的欄位而拒絕載入。
def _capacity_changes(body: CapacityIn) -> dict:
    data = body.model_dump(exclude={"confirm"})
    if body.resident_reserve is not None:
        for name, value in body.resident_reserve.items():
            if not name.strip() or len(name) > 64 or value < 0:
                raise HTTPException(422, {"code": "invalid_capacity", "message": "GPU 容量設定不合法",
                                          "errors": [f"常駐服務保留「{name}」不合法（名稱 1～64 字、MiB 不能是負數）"]})
    return data


@router.get("/api/admin/cluster/gpu-capacity")
def get_gpu_capacity(admin: User = Depends(require_admin), session: Session = Depends(sched_session),
                     backend: JobBackend | None = Depends(optional_backend)) -> dict:
    """{settings, cards, layout, error}：layout＝每張卡的任務空間、每個區塊的任務上限、兩個池的上限。"""
    with _errors():
        out = service.capacity_overview(session, backend)
        session.commit()
        return out


@router.post("/api/admin/cluster/gpu-capacity/preview")
def preview_gpu_capacity(body: CapacityIn, admin: User = Depends(require_admin),
                         session: Session = Depends(sched_session),
                         backend: JobBackend | None = Depends(optional_backend)) -> dict:
    """不儲存：回算好的 layout（或 error 清單）與會受影響的排隊中工作。"""
    with _errors():
        out = service.preview_capacity(session, backend, _capacity_changes(body))
        session.rollback()
        return out


@router.put("/api/admin/cluster/gpu-capacity")
def put_gpu_capacity(body: CapacityIn, request: Request, admin: User = Depends(require_admin),
                     session: Session = Depends(sched_session),
                     backend: JobBackend | None = Depends(optional_backend)) -> dict:
    """有排隊中的工作會超過新上限且 confirm 不是 true → 409 {code, message, affected}；確認後這些工作失敗並通知。"""
    with _errors():
        return service.update_capacity(session, backend, actor=admin.username, changes=_capacity_changes(body),
                                       confirm=body.confirm, source_ip=client_ip(request))


# ---------- 工作資源設定（每種工作的 CPU／記憶體，Admin） ----------

class JobResourceIn(BaseModel):
    cpu_request: float = Field(gt=0, le=1024)
    cpu_limit: float | None = Field(default=None, gt=0, le=1024)
    memory_mb: int = Field(ge=1, le=10 * 1024 * 1024)


@contextmanager
def _profile_errors() -> Iterator[None]:
    try:
        yield
    except resources.ProfileError as exc:
        raise HTTPException(exc.status_code, str(exc))


@router.get("/api/admin/cluster/job-resources")
def list_job_resources(admin: User = Depends(require_admin), session: Session = Depends(sched_session),
                       backend: JobBackend | None = Depends(optional_backend)) -> list[dict]:
    """各工作種類目前的 CPU 需求／上限、記憶體上限（含預設值與所屬佇列配額）。"""
    return resources.list_profiles(session, backend)


@router.put("/api/admin/cluster/job-resources/{key}")
def save_job_resources(key: str, body: JobResourceIn, request: Request, admin: User = Depends(require_admin),
                       session: Session = Depends(sched_session),
                       backend: JobBackend | None = Depends(optional_backend)) -> dict:
    """儲存後只影響之後新送出的工作；已在排隊或執行中的不變。"""
    with _profile_errors():
        return resources.save_profile(session, backend, key=key, actor=admin.username, source_ip=client_ip(request),
                                      **body.model_dump())


@router.delete("/api/admin/cluster/job-resources/{key}")
def reset_job_resources(key: str, request: Request, admin: User = Depends(require_admin),
                        session: Session = Depends(sched_session),
                        backend: JobBackend | None = Depends(optional_backend)) -> dict:
    """恢復預設值。"""
    with _profile_errors():
        return resources.reset_profile(session, backend, key=key, actor=admin.username, source_ip=client_ip(request))
