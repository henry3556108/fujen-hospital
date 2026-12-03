"""API 存取權杖：使用者申請與查看自己的權杖；專案 PI 與 Admin 管理權杖。說明見 app.api_tokens。"""
from fastapi import APIRouter, Depends, HTTPException, Request
from pydantic import BaseModel
from sqlalchemy.orm import Session

from app import api_tokens
from app.deps import client_ip, current_user, get_session
from app.models import User

router = APIRouter(prefix="/api")


def interactive_user(request: Request, user: User = Depends(current_user)) -> User:
    """權杖管理只能在網頁登入後操作：不能用 API 權杖再申請或管理權杖。"""
    if getattr(request.state, "api_token", None) is not None:
        raise HTTPException(403, {"code": "api_token_rejected", "message": "不能用 API 權杖管理權杖，請在網頁登入後操作"})
    return user


class TokenIn(BaseModel):
    project_id: int | None = None   # scope=invoke（服務呼叫）不綁專案，可不填
    name: str
    days: int
    scope: str = "read"


class TokenPatch(BaseModel):
    disabled: bool


def _errors(exc: Exception):
    if isinstance(exc, api_tokens.Invalid):
        return HTTPException(422, {"code": "invalid", "message": str(exc),
                                   "errors": [{"field": exc.field, "message": str(exc)}]})
    if isinstance(exc, api_tokens.Forbidden):
        return HTTPException(403, {"code": "forbidden", "message": str(exc)})
    if isinstance(exc, LookupError):
        return HTTPException(404, str(exc))
    raise exc


@router.get("/me/api-tokens")
def my_tokens(user: User = Depends(interactive_user), session: Session = Depends(get_session)) -> dict:
    managed = api_tokens.managed_project_ids(session, user)
    return {"tokens": api_tokens.list_tokens(session, user_id=user.id),
            "max_days": api_tokens.max_days(), "day_choices": api_tokens.day_choices(),
            "can_manage": managed is None or len(managed) > 0}


@router.post("/me/api-tokens", status_code=201)
def create_token(body: TokenIn, request: Request, user: User = Depends(interactive_user),
                 session: Session = Depends(get_session)) -> dict:
    try:
        token, raw = api_tokens.create(session, user, project_id=body.project_id, name=body.name, days=body.days,
                                       scope=body.scope, source_ip=client_ip(request))
    except (api_tokens.Invalid, api_tokens.Forbidden) as exc:
        raise _errors(exc)
    return {"token": raw, "api_token": api_tokens.to_out(session, token)}


@router.get("/api-tokens")
def managed_tokens(project_id: int | None = None, user: User = Depends(interactive_user),
                   session: Session = Depends(get_session)) -> dict:
    """專案 PI：自己擔任 PI 的專案；Admin：全部（可用 project_id 篩選）。"""
    ids = api_tokens.managed_project_ids(session, user)
    if ids is not None and not ids:
        raise HTTPException(403, {"code": "forbidden", "message": "只有專案的計畫主持人或 Admin 能管理權杖"})
    if project_id is not None:
        if ids is not None and project_id not in ids:
            raise HTTPException(403, {"code": "forbidden", "message": "你不是這個專案的計畫主持人"})
        ids = [project_id]
    return {"tokens": api_tokens.list_tokens(session, project_ids=ids)}


@router.patch("/api-tokens/{token_id}")
def patch_token(token_id: int, body: TokenPatch, request: Request, user: User = Depends(interactive_user),
                session: Session = Depends(get_session)) -> dict:
    try:
        token = api_tokens.set_disabled(session, user, token_id, body.disabled, source_ip=client_ip(request))
    except (api_tokens.Forbidden, LookupError) as exc:
        raise _errors(exc)
    return api_tokens.to_out(session, token)


@router.delete("/api-tokens/{token_id}", status_code=204)
def delete_token(token_id: int, request: Request, user: User = Depends(interactive_user),
                 session: Session = Depends(get_session)) -> None:
    try:
        api_tokens.delete(session, user, token_id, source_ip=client_ip(request))
    except LookupError as exc:
        raise _errors(exc)
