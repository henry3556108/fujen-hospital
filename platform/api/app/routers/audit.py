"""唯讀稽核檢視（A-03 第 6 項、D-01 抽查）。只有 GET：稽核紀錄沒有修改或刪除的 API（TC-SS-07），
資料庫層另由 db-init 限制平台帳號對 audit_log 只有 INSERT 與 SELECT。

- /api/admin/audit：系統管理者，看全部紀錄；可依專案篩選。
- /api/projects/{pid}/audit：專案的計畫主持人（PI）或系統管理者，只看「屬於這個專案」的紀錄
  （對象為 project:{pid}…，或內容記了 project_id＝pid）。帳號、登入、其他專案的紀錄一律看不到。"""
import re
from datetime import datetime, timezone
from fastapi import APIRouter, Depends, HTTPException, Query
from sqlalchemy import and_, func, not_, or_, select
from sqlalchemy.orm import Session

from app.api_tokens import mask_detail
from app.audit import ACTION_CATEGORY_PREFIXES, AuditCategory, category_for
from app.deps import ProjectContext, get_session, require_admin
from app.models import AuditLog, Project, User
from app.routers.project_manage import require_project_manager

router = APIRouter(tags=["audit"])

_PROJECT_TARGET = re.compile(r"^project:(\d+)(?=/|$)")


def _utc(value: datetime | None) -> datetime | None:
    if value is None:
        return None
    return value.replace(tzinfo=timezone.utc) if value.tzinfo is None else value.astimezone(timezone.utc)


def _escape_like(value: str) -> str:
    return value.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")


def project_of(e: AuditLog) -> int | None:
    """這筆紀錄屬於哪個專案：對象 project:{id}… 優先，其次內容的 project_id。"""
    m = _PROJECT_TARGET.match(e.target or "")
    if m:
        return int(m[1])
    value = e.detail.get("project_id") if isinstance(e.detail, dict) else None
    if value is None or isinstance(value, bool):
        return None
    try:
        return int(value)
    except (TypeError, ValueError):
        return None


def entry_out(e: AuditLog, names: dict[int, str] | None = None) -> dict:
    out = {"id": e.id, "at": _utc(e.at), "actor": e.actor, "category": category_for(e.action, e.category),
           "action": e.action, "target": e.target, "result": e.result, "source_ip": e.source_ip,
           "detail": mask_detail(e.detail)}
    if names is not None:
        pid = project_of(e)
        out["project_id"] = pid
        out["project_name"] = names.get(pid) if pid is not None else None
    return out


def _project_names(session: Session, rows) -> dict[int, str]:
    ids = {pid for pid in (project_of(e) for e in rows) if pid is not None}
    if not ids:
        return {}
    return {pid: name for pid, name in session.execute(select(Project.id, Project.name).where(Project.id.in_(ids)))}


def _project_condition(session: Session, project_id: int):
    """對象 project:{id} 或 project:{id}/…，或內容 project_id＝id。JSON 取值依資料庫：
    PostgreSQL 的 ->> 是文字（數字或字串都比對文字），SQLite 的 JSON_EXTRACT 保留型別。"""
    by_target = or_(AuditLog.target == f"project:{project_id}",
                    AuditLog.target.like(f"project:{project_id}/%"))
    if session.get_bind().dialect.name == "postgresql":
        by_detail = AuditLog.detail["project_id"].as_string() == str(project_id)
    else:
        by_detail = or_(AuditLog.detail["project_id"].as_integer() == project_id,
                        AuditLog.detail["project_id"].as_string() == str(project_id))
    return or_(by_target, by_detail)


def _category_condition(category: AuditCategory):
    """類別：依動作名稱固定歸類的（LLM、系統監控）連同改版前的舊紀錄一起算；其他類別排除這些動作。"""
    for prefix, forced in ACTION_CATEGORY_PREFIXES:
        if forced == category:
            return or_(AuditLog.category == category.value,
                       AuditLog.action.like(_escape_like(prefix) + "%", escape="\\"))
    excluded = [AuditLog.action.like(_escape_like(p) + "%", escape="\\") for p, _ in ACTION_CATEGORY_PREFIXES]
    return and_(AuditLog.category == category.value, not_(or_(*excluded)))


def _conditions(session: Session, *, category, actor, action, result, since, until, project_id) -> list:
    since, until = _utc(since), _utc(until)
    if since and until and until <= since:
        raise HTTPException(422, "結束時間不可早於或等於開始時間")
    conditions = []
    if category is not None:
        conditions.append(_category_condition(category))
    if actor:
        conditions.append(AuditLog.actor == actor)
    if action:
        conditions.append(AuditLog.action.like(_escape_like(action) + "%", escape="\\"))
    if result:
        conditions.append(AuditLog.result == result)
    if since is not None:
        conditions.append(AuditLog.at >= since)
    if until is not None:
        conditions.append(AuditLog.at < until)
    if project_id is not None:
        conditions.append(_project_condition(session, project_id))
    return conditions


def _page(session: Session, conditions: list, page: int, page_size: int) -> dict:
    total = session.scalar(select(func.count()).select_from(AuditLog).where(*conditions)) or 0
    rows = session.scalars(select(AuditLog).where(*conditions).order_by(AuditLog.id.desc())
                           .offset((page - 1) * page_size).limit(page_size)).all()
    names = _project_names(session, rows)
    return {"total": total, "page": page, "page_size": page_size, "items": [entry_out(e, names) for e in rows]}


@router.get("/api/admin/audit")
def list_audit(
    category: AuditCategory | None = None,
    actor: str | None = Query(default=None, max_length=64, description="操作者帳號（完全相同）"),
    action: str | None = Query(default=None, max_length=64, description="動作開頭，例如 labeling_group."),
    result: str | None = Query(default=None, max_length=16, description="結果（完全相同），例如 success、failed"),
    since: datetime | None = Query(default=None, description="起（含），ISO 8601；未帶時區視為 UTC"),
    until: datetime | None = Query(default=None, description="迄（不含），ISO 8601"),
    project_id: int | None = Query(default=None, ge=1, description="只看這個專案的紀錄（對象或內容的專案編號）"),
    page: int = Query(default=1, ge=1),
    page_size: int = Query(default=50, ge=1, le=200),
    admin: User = Depends(require_admin),
    session: Session = Depends(get_session),
) -> dict:
    conditions = _conditions(session, category=category, actor=actor, action=action, result=result,
                             since=since, until=until, project_id=project_id)
    return _page(session, conditions, page, page_size)


@router.get("/api/projects/{project_id}/audit")
def list_project_audit(
    category: AuditCategory | None = None,
    actor: str | None = Query(default=None, max_length=64),
    action: str | None = Query(default=None, max_length=64),
    result: str | None = Query(default=None, max_length=16),
    since: datetime | None = Query(default=None),
    until: datetime | None = Query(default=None),
    page: int = Query(default=1, ge=1),
    page_size: int = Query(default=50, ge=1, le=200),
    ctx: ProjectContext = Depends(require_project_manager),
) -> dict:
    """本專案的稽核紀錄（PI 或 Admin）。專案條件由路徑決定、一定套用，不能用參數拿掉。"""
    conditions = _conditions(ctx.session, category=category, actor=actor, action=action, result=result,
                             since=since, until=until, project_id=ctx.project.id)
    return _page(ctx.session, conditions, page, page_size)
