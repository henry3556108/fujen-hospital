import json
from collections.abc import Iterator
from contextlib import contextmanager
from datetime import datetime
from typing import Any

from fastapi import APIRouter, Body, Depends, HTTPException, Query, Request, Response
from fastapi.responses import JSONResponse
from pydantic import BaseModel, Field
from sqlalchemy import select
from sqlalchemy.orm import Session

from app import integration_tokens, scanning
from app.audit import AuditCategory, record
from app.deps import _is_trusted_proxy as _trusted_peer
from app.deps import ProjectContext, client_ip, current_user, get_session, require_admin, require_project_permission
from app.fhir import etl, gateway, graph, service, traffic
from app.fhir.client import FhirClient, FhirError, FhirUnavailable, fhir_from_env
from app.fhir.mapping import BUILTIN
from app.fhir.models import FhirTrafficAlert
from app.fhir.resources import SUPPORTED_TYPES
from app.models import User
from app.permissions import AccountType, Permission

router = APIRouter()
projects = APIRouter(prefix="/api/projects/{project_id}/fhir")

MAX_HL7_BYTES = 1024 * 1024

read_access = require_project_permission(Permission.PROJECT)


def admin_access(ctx: ProjectContext = Depends(read_access)) -> ProjectContext:
    """來源、對應規則、排程與寫入都屬於資料交換的管理動作，只有 Admin 能做。"""
    if ctx.user.account_type != AccountType.ADMIN:
        raise HTTPException(403, "需要 Admin 權限")
    return ctx


# 即時接收與執行資料接入：Admin 登入（或 Admin 的個人權杖），或 Admin 建立、勾選了該端點的整合用權杖
ingest_access = integration_tokens.ingest_access(Permission.PROJECT, admin_only=True)


def get_fhir(request: Request) -> FhirClient:
    client = getattr(request.app.state, "fhir", None)
    if client is None:
        client = fhir_from_env()
        if client is None:
            raise HTTPException(503, "FHIR 服務尚未設定（FHIR_URL）")
        request.app.state.fhir = client
    return client


@contextmanager
def _errors() -> Iterator[None]:
    try:
        yield
    except service.FhirServiceError as exc:
        detail = {"message": exc.message, **exc.detail} if exc.detail else exc.message
        raise HTTPException(exc.status_code, detail)
    except FhirUnavailable as exc:
        raise HTTPException(503, exc.message)
    except FhirError as exc:
        raise HTTPException(502, f"FHIR 服務回報錯誤：{exc.message}")


def _run_response(run) -> Response:
    """succeeded → 201；資料不合格 → 422；FHIR 伺服器拒絕 → 502；連不上或中斷 → 503。整批未寫入時都附上執行紀錄。"""
    body = service.run_out(run)
    if run.status == "succeeded":
        return JSONResponse(body, status_code=201)
    if run.status == "rejected":
        return JSONResponse({"detail": {"message": "資料不合格，整批未寫入", "run": body}}, status_code=422)
    unavailable = any(e.get("unavailable") for e in run.errors)
    return JSONResponse({"detail": {"message": "寫入 FHIR 服務失敗，整批未寫入", "run": body}},
                        status_code=503 if unavailable else 502)


def _audit_read(ctx: ProjectContext, request: Request, action: str, target: str, detail: dict) -> None:
    record(ctx.session, actor=ctx.user.username, category=AuditCategory.DATA_EXCHANGE, action=action,
           target=target, source_ip=client_ip(request), detail=detail)
    ctx.session.commit()


# ---------- 資源瀏覽 ----------

@projects.get("/summary")
def summary(ctx: ProjectContext = Depends(read_access), fhir: FhirClient = Depends(get_fhir)) -> dict:
    with _errors():
        fhir.ensure_tenant(ctx.project.id)
        return {"tenant": ctx.project.id,
                "counts": {kind: fhir.count(ctx.project.id, kind) for kind in SUPPORTED_TYPES}}


@projects.get("/resources/{resource_type}")
def list_resources(resource_type: str, request: Request, count: int = Query(20, ge=1, le=200),
                   offset: int = Query(0, ge=0), identifier: str | None = Query(None, max_length=256),
                   ctx: ProjectContext = Depends(read_access), fhir: FhirClient = Depends(get_fhir)) -> dict:
    with _errors():
        service.check_resource_type(resource_type)
        fhir.ensure_tenant(ctx.project.id)
        params = {"identifier": identifier} if identifier else {}
        total, items = fhir.search(ctx.project.id, resource_type, params, count=count, offset=offset)
    _audit_read(ctx, request, "fhir.resource.list", f"project:{ctx.project.id}/{resource_type}",
                {"returned": len(items), "offset": offset, "identifier": identifier})
    return {"total": total, "count": count, "offset": offset, "items": items}


@projects.post("/validate")
def validate_resource(resource: dict = Body(...), ctx: ProjectContext = Depends(read_access),
                      fhir: FhirClient = Depends(get_fhir)) -> dict:
    with _errors():
        service.check_resource_type(str(resource.get("resourceType")))
        fhir.ensure_tenant(ctx.project.id)
        issues = fhir.validate(ctx.project.id, resource)
    from app.fhir.outcome import explain_issue
    return {"valid": not issues, "issues": issues,
            "reasons": list(dict.fromkeys(explain_issue({"diagnostics": i}) for i in issues))}


@projects.get("/graph")
def resource_graph(request: Request, patient: str = Query(..., min_length=1, max_length=64),
                   ctx: ProjectContext = Depends(read_access), fhir: FhirClient = Depends(get_fhir)) -> dict:
    with _errors():
        fhir.ensure_tenant(ctx.project.id)
        result = graph.patient_graph(fhir, ctx.project.id, patient)
        if result is None:
            raise service.NotFound(f"找不到病人 {patient}")
    _audit_read(ctx, request, "fhir.graph.read", f"project:{ctx.project.id}/Patient", {"patient": patient,
                "nodes": len(result["nodes"])})
    return result


# ---------- 來源 ----------

class SourceIn(BaseModel):
    name: str
    kind: str
    config: dict = Field(default_factory=dict)
    content: str | None = None


@projects.get("/sources")
def list_sources(ctx: ProjectContext = Depends(read_access)) -> list[dict]:
    return [service.source_out(s) for s in service.list_sources(ctx.session, ctx.project.id)]


@projects.post("/sources", status_code=201)
def create_source(body: SourceIn, request: Request, ctx: ProjectContext = Depends(admin_access)) -> dict:
    if body.content is not None:   # CSV、HL7 V2、JSON 的內容是上傳的檔案：存下來之前先掃毒（TC-D01-06）
        scanning.ensure_clean(request, f"fhir-source:{body.name}"[:128], body.content.encode("utf-8"))
    with _errors():
        source = service.create_source(ctx.session, project_id=ctx.project.id, actor=ctx.user.username,
                                       source_ip=client_ip(request), **body.model_dump())
    return service.source_out(source)


@projects.get("/sources/{source_id}")
def get_source(source_id: int, ctx: ProjectContext = Depends(read_access)) -> dict:
    with _errors():
        return service.source_out(service.get_source(ctx.session, ctx.project.id, source_id))


@projects.delete("/sources/{source_id}", status_code=204)
def delete_source(source_id: int, request: Request, ctx: ProjectContext = Depends(admin_access)) -> Response:
    with _errors():
        service.delete_source(ctx.session, project_id=ctx.project.id, source_id=source_id,
                              actor=ctx.user.username, source_ip=client_ip(request))
    return Response(status_code=204)


# ---------- 對應規則 ----------

class MappingIn(BaseModel):
    name: str | None = None
    source_kind: str | None = None
    rules: dict | None = None
    builtin: str | None = None    # 以內建規則建立（name 省略或同名＝內建規則的唯讀複本；換名稱＝可編輯的自訂規則）；與 rules 擇一
    copied_from: str | None = Field(default=None, max_length=128)   # 從哪一組規則複製（只記在稽核）


class MappingPatch(BaseModel):
    name: str | None = None
    rules: dict | None = None


class PreviewIn(BaseModel):
    rules: dict
    records: list[Any]


@projects.get("/mappings/builtin")
def builtin_mappings(ctx: ProjectContext = Depends(read_access)) -> list[dict]:
    return [{"name": name, "source_kind": spec["source_kind"], "rules": spec["mapping"],
             "resource_types": [r["resourceType"] for r in spec["mapping"]["resources"]]}
            for name, spec in BUILTIN.items()]


@projects.post("/mappings/preview")
def preview_mapping(body: PreviewIn, ctx: ProjectContext = Depends(admin_access)) -> dict:
    with _errors():
        return {"results": service.preview(body.rules, body.records)}


@projects.get("/mappings")
def list_mappings(ctx: ProjectContext = Depends(read_access)) -> list[dict]:
    return [service.mapping_out(m) for m in service.list_mappings(ctx.session, ctx.project.id)]


@projects.post("/mappings", status_code=201)
def create_mapping(body: MappingIn, request: Request, ctx: ProjectContext = Depends(admin_access)) -> dict:
    common = dict(project_id=ctx.project.id, actor=ctx.user.username, source_ip=client_ip(request))
    with _errors():
        if (body.builtin is None) == (body.rules is None):
            raise service.Invalid("請提供 rules 或 builtin 其中之一")
        if body.builtin is not None:
            m = service.create_builtin_mapping(ctx.session, builtin=body.builtin, name=body.name, **common)
        else:
            m = service.create_mapping(ctx.session, name=body.name or "", source_kind=body.source_kind or "",
                                       rules=body.rules, copied_from=body.copied_from, **common)
    return service.mapping_out(m)


@projects.get("/mappings/{mapping_id}")
def get_mapping(mapping_id: int, ctx: ProjectContext = Depends(read_access)) -> dict:
    with _errors():
        return service.mapping_out(service.get_mapping(ctx.session, ctx.project.id, mapping_id))


@projects.put("/mappings/{mapping_id}")
def update_mapping(mapping_id: int, body: MappingPatch, request: Request,
                   ctx: ProjectContext = Depends(admin_access)) -> dict:
    with _errors():
        m = service.update_mapping(ctx.session, project_id=ctx.project.id, mapping_id=mapping_id,
                                   actor=ctx.user.username, source_ip=client_ip(request), name=body.name,
                                   rules=body.rules)
    return service.mapping_out(m)


@projects.delete("/mappings/{mapping_id}", status_code=204)
def delete_mapping(mapping_id: int, request: Request, ctx: ProjectContext = Depends(admin_access)) -> Response:
    with _errors():
        service.delete_mapping(ctx.session, project_id=ctx.project.id, mapping_id=mapping_id,
                               actor=ctx.user.username, source_ip=client_ip(request))
    return Response(status_code=204)


# ---------- 執行 ----------

class RunIn(BaseModel):
    source_id: int
    mapping_id: int


@projects.post("/runs", status_code=201)
def create_run(body: RunIn, request: Request, ctx: ProjectContext = Depends(ingest_access),
               fhir: FhirClient = Depends(get_fhir)) -> Response:
    with _errors():
        source = service.get_source(ctx.session, ctx.project.id, body.source_id)
        mapping = service.get_mapping(ctx.session, ctx.project.id, body.mapping_id)
    run = etl.run_etl(ctx.session, fhir, project=ctx.project, source=source, mapping=mapping,
                      actor=ctx.user.username, source_ip=client_ip(request))
    return _run_response(run)


@projects.get("/runs")
def list_runs(schedule_id: int | None = None, source_id: int | None = None,
              limit: int = Query(100, ge=1, le=500), ctx: ProjectContext = Depends(read_access)) -> list[dict]:
    """執行紀錄（新到舊）。source_id：只看某個來源（執行轉換連線中斷後，畫面用來找回這次的結果）。"""
    return [service.run_out(r) for r in service.list_runs(ctx.session, ctx.project.id, schedule_id=schedule_id,
                                                          source_id=source_id, limit=limit)]


@projects.get("/runs/{run_id}")
def get_run(run_id: int, ctx: ProjectContext = Depends(read_access)) -> dict:
    with _errors():
        return service.run_out(service.get_run(ctx.session, ctx.project.id, run_id))


# ---------- 即時接收：HL7 V2、生理監視器 ----------

async def hl7_body(request: Request) -> bytes:
    """接受 text/plain（訊息本身）或 application/json（{"message": "..."}）。"""
    raw = await request.body()
    if len(raw) > MAX_HL7_BYTES:
        raise HTTPException(413, "HL7 V2 訊息不可超過 1 MB")
    if request.headers.get("content-type", "").split(";")[0].strip().lower() == "application/json":
        try:
            message = json.loads(raw).get("message")
        except (ValueError, AttributeError):
            message = None
        if not isinstance(message, str):
            raise HTTPException(422, "JSON 內容需要字串欄位 message")
        return message.encode("utf-8")
    return raw


@projects.post("/hl7v2", status_code=201)
def receive_hl7(request: Request, raw: bytes = Depends(hl7_body), ctx: ProjectContext = Depends(ingest_access),
                fhir: FhirClient = Depends(get_fhir)) -> Response:
    scanning.ensure_clean(request, "fhir-hl7v2-message", raw)
    run = etl.ingest_hl7(ctx.session, fhir, project=ctx.project, raw=raw, actor=ctx.user.username,
                         source_ip=client_ip(request))
    return _run_response(run)


@projects.post("/vitals", status_code=201)
def receive_vitals(request: Request, body: Any = Body(...), ctx: ProjectContext = Depends(ingest_access),
                   fhir: FhirClient = Depends(get_fhir)) -> Response:
    readings = body.get("readings") if isinstance(body, dict) and "readings" in body else body
    if isinstance(readings, dict):
        readings = [readings]
    if not isinstance(readings, list) or not readings:
        raise HTTPException(422, "請提供一筆讀數、讀數陣列，或 {\"readings\": [...]}")
    if len(readings) > etl.MAX_VITALS_BATCH:
        raise HTTPException(422, f"一次最多 {etl.MAX_VITALS_BATCH} 筆讀數")
    run = etl.ingest_vitals(ctx.session, fhir, project=ctx.project, readings=readings, actor=ctx.user.username,
                            source_ip=client_ip(request))
    return _run_response(run)


# ---------- 排程 ----------

class ScheduleIn(BaseModel):
    name: str
    source_id: int
    mapping_id: int
    interval_minutes: int
    enabled: bool = True
    start_at: datetime | None = None


class SchedulePatch(BaseModel):
    name: str | None = None
    interval_minutes: int | None = None
    enabled: bool | None = None


@projects.get("/schedules")
def list_schedules(ctx: ProjectContext = Depends(read_access)) -> list[dict]:
    return [service.schedule_out(ctx.session, s) for s in service.list_schedules(ctx.session, ctx.project.id)]


@projects.post("/schedules", status_code=201)
def create_schedule(body: ScheduleIn, request: Request, ctx: ProjectContext = Depends(admin_access)) -> dict:
    with _errors():
        s = service.create_schedule(ctx.session, project_id=ctx.project.id, actor=ctx.user.username,
                                    source_ip=client_ip(request), **body.model_dump())
    return service.schedule_out(ctx.session, s)


@projects.patch("/schedules/{schedule_id}")
def update_schedule(schedule_id: int, body: SchedulePatch, request: Request,
                    ctx: ProjectContext = Depends(admin_access)) -> dict:
    with _errors():
        s = service.update_schedule(ctx.session, project_id=ctx.project.id, schedule_id=schedule_id,
                                    actor=ctx.user.username, source_ip=client_ip(request), **body.model_dump())
    return service.schedule_out(ctx.session, s)


@projects.delete("/schedules/{schedule_id}", status_code=204)
def delete_schedule(schedule_id: int, request: Request, ctx: ProjectContext = Depends(admin_access)) -> Response:
    with _errors():
        service.delete_schedule(ctx.session, project_id=ctx.project.id, schedule_id=schedule_id,
                                actor=ctx.user.username, source_ip=client_ip(request))
    return Response(status_code=204)


# ---------- FHIR → 結構式資料集（G1-14） ----------

class ExportIn(BaseModel):
    name: str = Field(min_length=1, max_length=128)


@projects.post("/export-dataset", status_code=201)
def export_dataset(body: ExportIn, request: Request,
                   ctx: ProjectContext = Depends(require_project_permission(Permission.TRAINING)),
                   fhir: FhirClient = Depends(get_fhir)) -> dict:
    """把本專案 FHIR 的 Patient／Observation（／Encounter）攤平成一位病人一列，建成結構式資料集。
    權限與「數據管理 → 上傳結構式資料」相同（Training）。"""
    from tabular.errors import TabularError
    from app.fhir import export
    name = body.name.strip()
    if not name:
        raise HTTPException(422, "請輸入資料集名稱")
    try:
        with _errors():
            ds, report, summary = export.export_dataset(ctx, fhir, request.app.state.store, name=name,
                                                        source_ip=client_ip(request))
    except export.ExportError as exc:
        raise HTTPException(exc.status_code, exc.message)
    except TabularError as exc:
        raise HTTPException(422, exc.to_dict())
    from app.tabular_api import service as tabular
    return {"dataset": tabular.dataset_out(ds), "report": report, **summary}


# ---------- 流量告警 ----------

@projects.get("/alerts")
def list_alerts(ctx: ProjectContext = Depends(admin_access)) -> list[dict]:
    rows = ctx.session.scalars(select(FhirTrafficAlert).where(FhirTrafficAlert.project_id == ctx.project.id)
                               .order_by(FhirTrafficAlert.id.desc()).limit(200))
    return [traffic.alert_out(a) for a in rows]


# ---------- Gateway 路由管理 ----------

class RoutePatch(BaseModel):
    enabled: bool | None = None
    methods: list[str] | None = None
    alert_threshold_per_minute: int | None = None


@router.get("/api/admin/gateway/routes")
def list_gateway_routes(user: User = Depends(require_admin), session: Session = Depends(get_session)) -> list[dict]:
    return gateway.list_routes(session)


@router.patch("/api/admin/gateway/routes/{route_id}")
def update_gateway_route(route_id: str, body: RoutePatch, request: Request, user: User = Depends(require_admin),
                         session: Session = Depends(get_session)) -> dict:
    try:
        return gateway.update_route(session, route_id, actor=user.username, source_ip=client_ip(request),
                                    **body.model_dump())
    except gateway.RouteError as exc:
        raise HTTPException(exc.status_code, exc.message)


@router.api_route("/api/projects/{project_id}/fhir/gateway-metadata", methods=["GET", "HEAD"])
def gateway_metadata(project_id: int, request: Request, user: User = Depends(current_user),
                     session: Session = Depends(get_session)) -> Response:
    """Gateway 的 /fhir/projects/{pid}/metadata 轉到這裡：CapabilityStatement 的網址改成對外位址。"""
    client = get_fhir(request)
    with _errors():
        body = gateway.capability_statement(request, project_id, user, session, client)
    content = b"" if request.method == "HEAD" else json.dumps(body, ensure_ascii=False).encode()
    return Response(content=content, media_type="application/fhir+json")


@router.post("/authz/fhir-result", status_code=204)
def gateway_result(request: Request, body: Any = Body(...), session: Session = Depends(get_session)) -> Response:
    """Gateway（APISIX http-logger）回報 FHIR 請求的結果，寫「上游拒絕」的稽核（gateway.record_response）。
    只收叢集內代理送來的（直接連線位址在 TRUSTED_PROXY_CIDRS 內）；路徑不在 Gateway 的任何路由上，外部連不到。
    每筆都要對得到剛才 forward-auth 放行的存取紀錄才採信，所以不能憑空造出稽核。"""
    if not _trusted_peer(request.client.host if request.client else None):
        raise HTTPException(403, "只接受 Gateway 回報")
    entries = body if isinstance(body, list) else [body]
    for entry in entries[:1000]:
        gateway.record_response(session, entry)
    session.commit()
    return Response(status_code=204)


router.include_router(projects)
