import re

from fastapi import APIRouter, Depends, Request
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.audit import AuditCategory, record
from app.deps import client_ip, current_identity, current_user, get_session
from app.identity import Identity
from app.models import AuditLog, Membership, Project, User
from app.permissions import AccountType, Permission, split_permissions

router = APIRouter(prefix="/api")

ALL_PERMISSIONS = sorted(p.value for p in Permission)


@router.get("/me")
def me(user: User = Depends(current_user), session: Session = Depends(get_session)) -> dict:
    if user.account_type == AccountType.ADMIN:
        projects = [
            {"id": p.id, "name": p.name, "role": None, "permissions": ALL_PERMISSIONS}
            for p in session.scalars(select(Project).order_by(Project.id))
        ]
    else:
        rows = session.execute(
            select(Project, Membership).join(Membership, Membership.project_id == Project.id)
            .where(Membership.user_id == user.id).order_by(Project.id)
        )
        projects = [
            {"id": p.id, "name": p.name, "role": m.role,
             "permissions": sorted(x.value for x in split_permissions(m.permissions)[0])}
            for p, m in rows
        ]
    from app.routers.tools import it_tools_allowed

    return {"username": user.username, "account_type": user.account_type, "projects": projects,
            "it_tools": it_tools_allowed(session, user)}


# ---------- 登入／登出稽核（招標二-3：多人同時上線時查得到誰在何時、從哪裡登入） ----------

_BROWSERS = (  # 順序重要：Edge、Opera 的字串也含 Chrome；Chrome 的字串也含 Safari
    ("Edge", r"Edg(?:e|A|iOS)?/([\d.]+)"),
    ("Opera", r"OPR/([\d.]+)"),
    ("Firefox", r"(?:Firefox|FxiOS)/([\d.]+)"),
    ("Chrome", r"(?:Chrome|CriOS)/([\d.]+)"),
    ("Safari", r"Version/([\d.]+).*Safari/"),
)
_SYSTEMS = (
    ("Windows", r"Windows NT"),
    ("Android", r"Android"),
    ("iOS", r"iPhone|iPad|iPod"),
    ("macOS", r"Mac OS X|Macintosh"),
    ("Linux", r"Linux|X11"),
)


def browser_label(user_agent: str) -> str:
    """把 User-Agent 整理成「Chrome 131 / Windows」這種好讀的字；認不出來時回「其他」。"""
    name = next(((n, m.group(1)) for n, pattern in _BROWSERS if (m := re.search(pattern, user_agent))), None)
    system = next((n for n, pattern in _SYSTEMS if re.search(pattern, user_agent)), None)
    browser = f"{name[0]} {name[1].split('.')[0]}" if name else "其他"
    return f"{browser} / {system}" if system else browser


def _session_event(action: str, request: Request, identity: Identity, user: User, session: Session) -> dict:
    """同一個登入工作階段（token 的 sid）只記一次，重新整理頁面、換發 token 都不會重複記。
    API 權杖不是登入，沒有工作階段，不記。"""
    if not identity.session_id:
        return {"recorded": False}
    target = f"session:{identity.session_id}"
    exists = session.scalar(select(AuditLog.id).where(
        AuditLog.category == AuditCategory.LOGIN.value, AuditLog.action == action,
        AuditLog.actor == user.username, AuditLog.target == target).limit(1))
    if exists is not None:
        return {"recorded": False}
    user_agent = request.headers.get("user-agent", "")[:300]
    record(session, actor=user.username, category=AuditCategory.LOGIN, action=action, target=target,
           source_ip=client_ip(request),
           detail={"browser": browser_label(user_agent) if user_agent else "（未提供）", "user_agent": user_agent})
    session.commit()
    return {"recorded": True}


@router.post("/me/login-event")
def login_event(request: Request, identity: Identity = Depends(current_identity),
                user: User = Depends(current_user), session: Session = Depends(get_session)) -> dict:
    """網頁完成 OIDC 登入後呼叫：記一筆「登入」稽核（帳號、時間、來源 IP、瀏覽器）。"""
    return _session_event("auth.login", request, identity, user, session)


@router.post("/me/logout-event")
def logout_event(request: Request, identity: Identity = Depends(current_identity),
                 user: User = Depends(current_user), session: Session = Depends(get_session)) -> dict:
    """網頁按「登出」時、導向 Keycloak 登出前呼叫：記一筆「登出」稽核。"""
    return _session_event("auth.logout", request, identity, user, session)
