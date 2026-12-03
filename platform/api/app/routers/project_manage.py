"""研究區「專案設定」（招標三-4「User：可管理專案(Project)」）：專案的計畫主持人（PI）管理自己主持的專案。

PI 可以：查看專案資訊、編修專案說明、加入／移除成員、調整成員角色與功能權限。
為了不讓 PI 擴權或把自己鎖在門外，下列仍只有 Admin 能做（在管理後台）：
- 新增、刪除、改名專案，設定 GPU 群組；
- 指派或撤除「計畫主持人」角色、調整其他 PI 的設定；
- 調整自己的成員資格；把 Admin 帳號加入專案。
寫入沿用 admin_service，稽核與管理後台完全相同（操作者記為 PI 的帳號）。Admin 一律可用本頁的 API。"""
from fastapi import APIRouter, Depends, HTTPException, Query, Request, Response
from pydantic import BaseModel, Field
from sqlalchemy import select
from sqlalchemy.orm import Session

from app import admin_service
from app.deps import ProjectContext, client_ip, current_user, get_session
from app.models import Membership, Project, User
from app.permissions import AccountType, Permission, Role, split_permissions
from app.routers import user_lookup

router = APIRouter(prefix="/api/projects/{project_id}/manage", tags=["project-manage"])

PI = Role.PRINCIPAL_INVESTIGATOR.value


def require_project_manager(project_id: int, user: User = Depends(current_user),
                            session: Session = Depends(get_session)) -> ProjectContext:
    """Admin，或此專案角色為計畫主持人的成員。非 Admin 查不存在的專案一律 403（不透露專案是否存在）。"""
    project = session.get(Project, project_id)
    if user.account_type == AccountType.ADMIN:
        if project is None:
            raise HTTPException(404, f"找不到專案 {project_id}")
        return ProjectContext(user=user, project=project, session=session)
    role = session.scalar(select(Membership.role).where(
        Membership.project_id == project_id, Membership.user_id == user.id)) if project else None
    if role != PI:
        raise HTTPException(403, {"code": "forbidden", "message": "只有本專案的計畫主持人（PI）或系統管理者可以管理專案"})
    return ProjectContext(user=user, project=project, session=session)


def _is_admin(ctx: ProjectContext) -> bool:
    return ctx.user.account_type == AccountType.ADMIN


def _members(ctx: ProjectContext) -> list[dict]:
    out = []
    for u, m in admin_service.list_members(ctx.session, project_id=ctx.project.id):
        known, _ = split_permissions(m.permissions)
        editable = _is_admin(ctx) or (u.id != ctx.user.id and m.role != PI)
        out.append({"user_id": u.id, "username": u.username, "role": m.role, "enabled": u.enabled,
                    "permissions": sorted(p.value for p in known), "editable": editable})
    return out


@router.get("")
def overview(ctx: ProjectContext = Depends(require_project_manager)) -> dict:
    p = ctx.project
    return {"project": {"id": p.id, "name": p.name, "description": p.description, "gpu_group": p.gpu_group},
            "as_admin": _is_admin(ctx), "members": _members(ctx)}


class DescriptionIn(BaseModel):
    description: str = Field(max_length=1024)


@router.put("/description")
def set_description(body: DescriptionIn, request: Request,
                    ctx: ProjectContext = Depends(require_project_manager)) -> dict:
    p = admin_service.update_project(ctx.session, actor=ctx.user.username, project_id=ctx.project.id,
                                     changes={"description": body.description}, source_ip=client_ip(request))
    return {"id": p.id, "description": p.description}


class MemberIn(BaseModel):
    role: Role
    permissions: list[Permission] | None = None   # 省略＝套用角色預設權限


def _target_user(ctx: ProjectContext, username: str) -> User:
    target = ctx.session.scalar(select(User).where(User.username == username))
    if target is None:
        raise HTTPException(404, f"找不到帳號「{username}」")
    return target


def _check_pi_may_change(ctx: ProjectContext, target: User, new_role: Role | None) -> None:
    """PI 的限制（Admin 不受限）：不能動自己、不能動其他 PI、不能指派 PI、不能加入 Admin 帳號。"""
    if _is_admin(ctx):
        return
    if target.id == ctx.user.id:
        raise HTTPException(403, {"code": "forbidden", "message": "不能調整自己的成員資格，請洽系統管理者"})
    if target.account_type == AccountType.ADMIN:
        raise HTTPException(403, {"code": "forbidden", "message": "系統管理者帳號不需要加入專案"})
    current = ctx.session.scalar(select(Membership.role).where(
        Membership.project_id == ctx.project.id, Membership.user_id == target.id))
    if current == PI or new_role == Role.PRINCIPAL_INVESTIGATOR:
        raise HTTPException(403, {"code": "forbidden", "message": "計畫主持人（PI）角色只能由系統管理者指派或調整"})


@router.put("/members/{username}")
def set_member(username: str, body: MemberIn, request: Request,
               ctx: ProjectContext = Depends(require_project_manager)) -> dict:
    """加入成員，或調整既有成員的角色與功能權限。"""
    target = _target_user(ctx, username)
    _check_pi_may_change(ctx, target, body.role)
    m = admin_service.set_membership(
        ctx.session, actor=ctx.user.username, project_id=ctx.project.id, user_id=target.id, role=body.role,
        permissions=set(body.permissions) if body.permissions is not None else None, source_ip=client_ip(request))
    return {"user_id": target.id, "username": target.username, "role": m.role, "permissions": m.permissions}


@router.delete("/members/{username}", status_code=204)
def remove_member(username: str, request: Request,
                  ctx: ProjectContext = Depends(require_project_manager)) -> Response:
    target = _target_user(ctx, username)
    _check_pi_may_change(ctx, target, None)
    admin_service.remove_membership(ctx.session, actor=ctx.user.username, project_id=ctx.project.id,
                                    user_id=target.id, source_ip=client_ip(request))
    return Response(status_code=204)


@router.get("/user-lookup")
def lookup(q: str = Query(..., min_length=1, max_length=64), limit: int = Query(10, ge=1, le=user_lookup.MAX_RESULTS),
           ctx: ProjectContext = Depends(require_project_manager)) -> list[dict]:
    """加入成員時依帳號開頭找人（與授權對象查詢相同：只回帳號名稱與是否已是成員）。"""
    return user_lookup.lookup(q=q, limit=limit, ctx=ctx)
