"""/api/admin/dicom-receive/*：DICOM 接收的對應設定、待指派、接收紀錄（只有 Admin）。"""
from fastapi import APIRouter, Depends, HTTPException, Query, Request, Response
from pydantic import BaseModel, Field
from sqlalchemy.orm import Session

from app.deps import client_ip, get_session, require_admin
from app.imaging import receive, service
from app.imaging.orthanc import OrthancError
from app.models import User

router = APIRouter(prefix="/api/admin/dicom-receive", tags=["dicom-receive"])


def _node(request: Request):
    node = getattr(request.app.state, "orthanc", None)
    if node is None:
        raise HTTPException(503, "影像節點未設定")
    return node


class RouteIn(BaseModel):
    calling_aet: str = Field(min_length=1, max_length=64)
    source_host: str = Field("", max_length=64)     # 設備 IP 或網段（必填，空白由 receive.clean_source_host 回 422）
    project_id: int
    note: str = ""


class StudiesIn(BaseModel):
    study_instance_uids: list[str]


class AssignIn(StudiesIn):
    project_id: int


@router.get("")
def overview(request: Request, admin: User = Depends(require_admin), session: Session = Depends(get_session)) -> dict:
    node = getattr(request.app.state, "orthanc", None)
    return {**receive.summary(session), "node_configured": node is not None,
            "routes": [receive.route_out(session, r) for r in receive.list_routes(session)]}


@router.post("/routes", status_code=201)
def create_route(body: RouteIn, request: Request, admin: User = Depends(require_admin),
                 session: Session = Depends(get_session)) -> dict:
    route = receive.create_route(session, calling_aet=body.calling_aet, source_host=body.source_host,
                                 project_id=body.project_id, note=body.note,
                                 actor=admin.username, source_ip=client_ip(request))
    receive.try_sync_modalities(session, getattr(request.app.state, "orthanc", None))
    return receive.route_out(session, route)


@router.delete("/routes/{route_id}", status_code=204)
def delete_route(route_id: int, request: Request, admin: User = Depends(require_admin),
                 session: Session = Depends(get_session)) -> Response:
    receive.delete_route(session, route_id=route_id, actor=admin.username, source_ip=client_ip(request))
    receive.try_sync_modalities(session, getattr(request.app.state, "orthanc", None))
    return Response(status_code=204)


@router.get("/pending")
def pending(admin: User = Depends(require_admin), session: Session = Depends(get_session)) -> list[dict]:
    return receive.list_pending(session)


@router.post("/pending/assign")
def assign(body: AssignIn, request: Request, admin: User = Depends(require_admin),
           session: Session = Depends(get_session)) -> dict:
    jobs = receive.assign(session, _node(request), study_uids=body.study_instance_uids, project_id=body.project_id,
                          actor=admin.username, source_ip=client_ip(request))
    return {"jobs": [service.job_to_dict(j) for j in jobs]}


@router.post("/pending/discard")
def discard(body: StudiesIn, request: Request, admin: User = Depends(require_admin),
            session: Session = Depends(get_session)) -> dict:
    return {"discarded": receive.discard(session, study_uids=body.study_instance_uids, actor=admin.username,
                                         source_ip=client_ip(request))}


@router.get("/received")
def received(limit: int = Query(100, ge=1, le=500), admin: User = Depends(require_admin),
             session: Session = Depends(get_session)) -> list[dict]:
    return receive.list_received(session, limit)


@router.post("/sync")
def sync(request: Request, admin: User = Depends(require_admin), session: Session = Depends(get_session)) -> dict:
    """立即檢查平台節點有沒有新收到的影像（平常由背景每隔幾秒檢查一次）。"""
    try:
        return receive.poll_once(session, _node(request))
    except OrthancError as exc:
        session.rollback()
        raise HTTPException(502, f"影像節點無法連線：{exc}")
