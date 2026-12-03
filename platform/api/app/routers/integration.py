"""院方介接（管理後台）：整合用權杖與 HL7 V2 MLLP 接收對應。只有 Admin，且只能在網頁登入後操作（不能用任何權杖）。"""
from fastapi import APIRouter, Depends, HTTPException, Query, Request
from pydantic import BaseModel, Field
from sqlalchemy import or_, select
from sqlalchemy.orm import Session

from app import integration_tokens
from app.deps import client_ip, get_session, require_admin
from app.fhir import mllp_routes
from app.models import AuditLog, Project, User

router = APIRouter(prefix="/api/admin")


def interactive_admin(request: Request, user: User = Depends(require_admin)) -> User:
    if getattr(request.state, "api_token", None) is not None:
        raise HTTPException(403, {"code": "api_token_rejected", "message": "院方介接設定不能用 API 權杖，請在網頁登入後操作"})
    return user


def _invalid(exc) -> HTTPException:
    return HTTPException(422, {"code": "invalid", "message": str(exc),
                               "errors": [{"field": exc.field, "message": str(exc)}]})


# ---------- 整合用權杖 ----------

class IntegrationTokenIn(BaseModel):
    name: str
    project_id: int
    channels: list[str]
    days: int | None = None          # None＝不過期
    allowed_sources: list[str] = Field(default_factory=list)
    note: str = ""


@router.get("/integration-tokens")
def list_integration_tokens(user: User = Depends(interactive_admin), session: Session = Depends(get_session)) -> dict:
    return {"tokens": integration_tokens.list_out(session),
            "channels": [{"key": k, "label": v[2], "method": v[0]} for k, v in integration_tokens.CHANNELS.items()],
            "day_choices": list(integration_tokens.DAY_CHOICES)}


@router.post("/integration-tokens", status_code=201)
def create_integration_token(body: IntegrationTokenIn, request: Request, user: User = Depends(interactive_admin),
                             session: Session = Depends(get_session)) -> dict:
    try:
        token, raw = integration_tokens.create(session, user, source_ip=client_ip(request), **body.model_dump())
    except integration_tokens.Invalid as exc:
        raise _invalid(exc)
    project = session.get(Project, token.project_id)
    return {"token": raw, "integration_token": integration_tokens.to_out(token, project.name if project else None)}


@router.post("/integration-tokens/{token_id}/revoke")
def revoke_integration_token(token_id: int, request: Request, user: User = Depends(interactive_admin),
                             session: Session = Depends(get_session)) -> dict:
    try:
        token = integration_tokens.revoke(session, user, token_id, source_ip=client_ip(request))
    except LookupError as exc:
        raise HTTPException(404, str(exc))
    return integration_tokens.to_out(token)


# ---------- HL7 V2 MLLP 接收對應 ----------

class MllpRouteIn(BaseModel):
    name: str
    project_id: int
    source_host: str
    sending_application: str
    sending_facility: str = ""
    note: str = ""


class MllpRoutePatch(BaseModel):
    enabled: bool


@router.get("/hl7-mllp/routes")
def list_mllp_routes(user: User = Depends(interactive_admin), session: Session = Depends(get_session)) -> list[dict]:
    return mllp_routes.list_out(session)


@router.post("/hl7-mllp/routes", status_code=201)
def create_mllp_route(body: MllpRouteIn, request: Request, user: User = Depends(interactive_admin),
                      session: Session = Depends(get_session)) -> dict:
    try:
        route = mllp_routes.create(session, actor=user.username, source_ip=client_ip(request), **body.model_dump())
    except mllp_routes.Invalid as exc:
        raise _invalid(exc)
    project = session.get(Project, route.project_id)
    return mllp_routes.to_out(route, project.name if project else None)


@router.patch("/hl7-mllp/routes/{route_id}")
def patch_mllp_route(route_id: int, body: MllpRoutePatch, request: Request, user: User = Depends(interactive_admin),
                     session: Session = Depends(get_session)) -> dict:
    try:
        route = mllp_routes.set_enabled(session, route_id, body.enabled, actor=user.username,
                                        source_ip=client_ip(request))
    except LookupError as exc:
        raise HTTPException(404, str(exc))
    project = session.get(Project, route.project_id)
    return mllp_routes.to_out(route, project.name if project else None)


@router.delete("/hl7-mllp/routes/{route_id}", status_code=204)
def delete_mllp_route(route_id: int, request: Request, user: User = Depends(interactive_admin),
                      session: Session = Depends(get_session)) -> None:
    try:
        mllp_routes.delete(session, route_id, actor=user.username, source_ip=client_ip(request))
    except LookupError as exc:
        raise HTTPException(404, str(exc))


@router.get("/hl7-mllp/events")
def mllp_events(limit: int = Query(50, ge=1, le=200), user: User = Depends(interactive_admin),
                session: Session = Depends(get_session)) -> list[dict]:
    """最近經 MLLP 收到的訊息（接收與拒收），取自稽核紀錄。"""
    rows = session.scalars(select(AuditLog).where(or_(
        AuditLog.action == "fhir.mllp.reject",
        (AuditLog.action == "fhir.hl7v2.receive") & AuditLog.actor.like("mllp:%"))).order_by(AuditLog.id.desc())
        .limit(limit))
    return [{"id": a.id, "at": a.at.isoformat() if a.at else None, "actor": a.actor, "source_ip": a.source_ip,
             "target": a.target, "result": a.result, "control_id": (a.detail or {}).get("control_id"),
             "message_type": (a.detail or {}).get("message_type"), "ack": (a.detail or {}).get("ack")
             or ("AA" if a.result == "success" else "AE"),
             "reason": (a.detail or {}).get("reason")} for a in rows]
