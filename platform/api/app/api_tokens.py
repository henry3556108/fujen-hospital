"""個人 API 存取權杖（Personal Access Token）。

- 由已登入的使用者自己申請，綁定一個專案；原文只在建立時顯示一次，資料庫只存 SHA-256 雜湊。
- 有效期限由使用者選（最長 API_TOKEN_MAX_DAYS，預設 90 天），不提供永不過期。
- 每次使用即時檢查：到期、停用、擁有人仍是專案成員；權限等於擁有人當下在專案裡的權限。
  scope=read 時只能讀（GET／HEAD）。
- 只能呼叫綁定專案的路徑（/api/projects/{pid}/…、經 Gateway 的 /fhir/projects/{pid}/…、/dicomweb/projects/{pid}/…）
  與 GET /api/me；不能呼叫管理區，也不能用權杖再申請權杖。
- 另外任何有效權杖都可以呼叫「服務呼叫」端點：模型推論（POST /api/inference/{名稱}/predict，REST 與 gRPC）
  與 LLM 內部服務（POST /api/llm-services/{代號}/invoke）。這兩個端點本身再檢查擁有人有沒有被授權
  （部署的授權帳號／開放給所有帳號、服務的授權帳號），權限一律等於擁有人本人。
- scope=invoke（服務呼叫）：不綁專案，沒有加入任何專案的帳號也能申請；只能呼叫上述服務呼叫端點與 GET /api/me。
- 專案的計畫主持人（PI）可以查看、停用、刪除該專案所有人的權杖；Admin 可以管理全部。
- 擁有人被移出專案時，他在該專案的權杖一律改為「已撤銷」，之後重新加入也不會恢復。
"""
from __future__ import annotations

import contextvars
import hashlib
import os
import re
import secrets
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone

from sqlalchemy import select
from sqlalchemy.orm import Session

from app.audit import AuditCategory, record
from app.models import ApiToken, Membership, Project, User, utcnow
from app.permissions import AccountType, Role

PREFIX = "fjp_"
# 畫面、API 回應與稽核只顯示「前綴＋4 碼」（例如 fjp_ab12…）；比對、停用、撤銷一律用 id。
CODE_LEN = len(PREFIX) + 4
SCOPES = ("read", "full", "invoke")
INVOKE = "invoke"
DAY_CHOICES = (1, 7, 30, 90, 180, 365)
READ_METHODS = {"GET", "HEAD"}
_LAST_USED_EVERY = timedelta(seconds=60)

# 這個請求是不是用權杖驗證的（稽核紀錄會標上權杖代號）。由 main 的中介層設定。
current_token_prefix: contextvars.ContextVar[str | None] = contextvars.ContextVar("api_token_prefix", default=None)


class TokenRejected(Exception):
    """權杖無效、過期、停用或不能用在這個路徑。status 401：身分不成立；403：身分成立但不允許。"""

    def __init__(self, message: str, status: int = 401):
        super().__init__(message)
        self.status = status


class Forbidden(Exception):
    pass


class Invalid(Exception):
    def __init__(self, field: str, message: str):
        super().__init__(message)
        self.field = field


def max_days() -> int:
    try:
        value = int(os.environ.get("API_TOKEN_MAX_DAYS", "90"))
    except ValueError:
        value = 90
    return max(1, min(value, 365))


def day_choices() -> list[int]:
    limit = max_days()
    choices = [d for d in DAY_CHOICES if d <= limit]
    return choices if limit in choices else [*choices, limit]


def looks_like_token(value: str) -> bool:
    return value.startswith(PREFIX)


def token_code(value: str | None) -> str | None:
    """權杖代號：前綴＋4 碼。舊資料存的是前 12 碼，顯示時一樣截成 8 碼。"""
    return value[:CODE_LEN] if value else value


def mask_detail(detail: dict | None) -> dict | None:
    """稽核紀錄輸出時把舊資料裡的權杖代號（prefix／api_token）截成前綴＋4 碼。"""
    if not detail:
        return detail
    out = dict(detail)
    for key in ("prefix", "api_token"):
        value = out.get(key)
        if isinstance(value, str) and value[:4] in ("fjp_", "fji_"):
            out[key] = token_code(value)
    return out


def hash_token(raw: str) -> str:
    return hashlib.sha256(raw.encode()).hexdigest()


def _aware(dt: datetime | None) -> datetime | None:
    # SQLite 讀回來沒有時區；一律當作 UTC
    if dt is not None and dt.tzinfo is None:
        return dt.replace(tzinfo=timezone.utc)
    return dt


def _is_member(session: Session, user: User, project_id: int) -> bool:
    if user.account_type == AccountType.ADMIN:
        return True
    return session.scalar(select(Membership.id).where(
        Membership.user_id == user.id, Membership.project_id == project_id)) is not None


def status_of(session: Session, token: ApiToken, user: User | None = None, now: datetime | None = None) -> str:
    """active、expired、disabled、revoked（移出專案；服務呼叫權杖不綁專案，帳號不存在才算）。"""
    now = now or utcnow()
    if token.disabled_reason == "membership_revoked":
        return "revoked"
    if token.disabled_at is not None:
        return "disabled"
    if _aware(token.expires_at) <= now:
        return "expired"
    user = user or session.get(User, token.user_id)
    if user is None:
        return "revoked"
    if token.project_id is None:   # 服務呼叫權杖：授權由各服務端點依擁有人檢查
        return "active"
    if not _is_member(session, user, token.project_id):
        return "revoked"
    return "active"


# ---------- 申請 ----------

def create(session: Session, user: User, *, project_id: int | None, name: str, days: int, scope: str,
           source_ip: str | None = None) -> tuple[ApiToken, str]:
    name = (name or "").strip()
    if not name:
        raise Invalid("name", "請輸入權杖名稱")
    if len(name) > 64:
        raise Invalid("name", "名稱最多 64 字")
    if scope not in SCOPES:
        raise Invalid("scope", "權限範圍只能是 read（唯讀）、full（同我的角色）或 invoke（只呼叫已授權的推論與 LLM 服務）")
    if not isinstance(days, int) or days < 1 or days > max_days():
        raise Invalid("days", f"有效期限必須是 1 到 {max_days()} 天")
    if scope == INVOKE:
        project_id = None   # 服務呼叫權杖不綁專案
    elif project_id is None:
        raise Invalid("project_id", "請選擇專案")
    elif session.get(Project, project_id) is None or not _is_member(session, user, project_id):
        raise Forbidden("你不是這個專案的成員，不能申請這個專案的權杖")
    raw = PREFIX + secrets.token_urlsafe(30)
    token = ApiToken(user_id=user.id, project_id=project_id, name=name, token_hash=hash_token(raw),
                     prefix=token_code(raw), scope=scope, created_at=utcnow(),
                     expires_at=utcnow() + timedelta(days=days))
    session.add(token)
    session.flush()
    record(session, actor=user.username, category=AuditCategory.ACCOUNT, action="api_token_create",
           target=f"api_token:{token.id}", source_ip=source_ip,
           detail={"project_id": project_id, "name": name, "prefix": token_code(token.prefix), "scope": scope, "days": days})
    session.commit()
    return token, raw


# ---------- 驗證（每個請求） ----------

@dataclass(frozen=True)
class TokenUse:
    token_id: int
    project_id: int | None
    scope: str
    prefix: str


_PROJECT_PATH = re.compile(r"^/(?:api|fhir|dicomweb)/projects/(?P<pid>\d+)(?:/|$)")
# 權杖是給程式存取資料用的：專案管理（成員與權限）與資料邊界設定（Accession 清單）一律要本人登入操作
# 服務呼叫端點：端點本身再依擁有人檢查授權（部署／服務的授權帳號），任何有效權杖都可呼叫
_SERVICE_PATH = re.compile(r"^/api/(?:inference/[^/]+/predict|llm-services/[^/]+/invoke)/?$")
_MANAGE_PATH = re.compile(r"^/api/projects/\d+/(?:manage(?:/|$)|imaging/accession-allowlist(?:/impact)?/?$"
                          r"|imaging/accession-reviews/\d+/(?:approve|reject)/?$)")


def _allowed_path(path: str, method: str, use: TokenUse) -> str | None:
    """回傳拒絕原因；None 表示可以。path 是平台 API 收到的路徑，或 forward-auth 帶來的原始路徑。"""
    if path == "/api/me":
        return None if method in READ_METHODS else "權杖只能讀取 /api/me"
    if _SERVICE_PATH.match(path):
        return None if method == "POST" else "服務呼叫端點只接受 POST"
    if use.scope == INVOKE or use.project_id is None:
        return "這張權杖只能呼叫已授權的模型推論與 LLM 內部服務"
    m = _PROJECT_PATH.match(path)
    if m is None:
        return "API 權杖只能呼叫所屬專案的 API"
    if int(m["pid"]) != use.project_id:
        return "這張權杖不屬於這個專案"
    if use.scope == "read" and method not in READ_METHODS:
        return "這張權杖是唯讀，只能用 GET 讀取"
    if _MANAGE_PATH.match(path) and (method not in READ_METHODS or "/manage" in path):
        return "專案成員管理、檢查編號（Accession）清單設定與審核不能用 API 權杖，請登入平台操作"
    return None


def authenticate(sessionmaker, raw: str, *, path: str, method: str, forwarded_uri: str | None,
                 forwarded_method: str | None, source_ip: str | None) -> tuple[str, TokenUse]:
    """驗證權杖並檢查這個請求能不能用它；回傳擁有人的 idp_subject。"""
    with sessionmaker() as session:
        token = session.scalar(select(ApiToken).where(ApiToken.token_hash == hash_token(raw)))
        if token is None:
            raise TokenRejected("API 權杖無效")
        user = session.get(User, token.user_id)
        status = status_of(session, token, user)
        if status != "active":
            raise TokenRejected({"expired": "API 權杖已過期", "disabled": "API 權杖已被停用",
                                 "revoked": "API 權杖已失效：擁有人已不是專案成員"}[status])
        use = TokenUse(token.id, token.project_id, token.scope, token_code(token.prefix))
        if path == "/authz/check":   # Gateway 的 forward-auth：看原始請求
            target, verb = (forwarded_uri or "").split("?", 1)[0], (forwarded_method or "GET").upper()
        else:
            target, verb = path, method.upper()
        reason = _allowed_path(target, verb, use)
        if reason:
            raise TokenRejected(reason, status=403)
        now = utcnow()
        last = _aware(token.last_used_at)
        if last is None or now - last >= _LAST_USED_EVERY or token.last_used_ip != source_ip:
            token.last_used_at = now
            token.last_used_ip = source_ip
            session.commit()
        return user.idp_subject, use


# ---------- 查看與管理 ----------

def managed_project_ids(session: Session, user: User) -> list[int] | None:
    """user 能管理哪些專案的權杖；None 表示全部（Admin）。"""
    if user.account_type == AccountType.ADMIN:
        return None
    return list(session.scalars(select(Membership.project_id).where(
        Membership.user_id == user.id, Membership.role == Role.PRINCIPAL_INVESTIGATOR.value)))


def can_manage(session: Session, user: User, token: ApiToken) -> bool:
    ids = managed_project_ids(session, user)
    return ids is None or token.project_id in ids


def to_out(session: Session, token: ApiToken, *, users: dict[int, User] | None = None,
           projects: dict[int, Project] | None = None) -> dict:
    user = (users or {}).get(token.user_id) or session.get(User, token.user_id)
    project = None if token.project_id is None else \
        (projects or {}).get(token.project_id) or session.get(Project, token.project_id)
    iso = lambda d: _aware(d).isoformat() if d else None  # noqa: E731
    return {
        "id": token.id, "name": token.name, "prefix": token_code(token.prefix), "scope": token.scope,
        "user_id": token.user_id, "username": user.username if user else None,
        "project_id": token.project_id, "project_name": project.name if project else None,
        "created_at": iso(token.created_at), "expires_at": iso(token.expires_at),
        "last_used_at": iso(token.last_used_at), "last_used_ip": token.last_used_ip,
        "disabled_at": iso(token.disabled_at), "disabled_by": token.disabled_by,
        "disabled_reason": token.disabled_reason,
        "status": status_of(session, token, user),
    }


def list_tokens(session: Session, *, user_id: int | None = None, project_ids: list[int] | None = None) -> list[dict]:
    q = select(ApiToken).order_by(ApiToken.created_at.desc(), ApiToken.id.desc())
    if user_id is not None:
        q = q.where(ApiToken.user_id == user_id)
    if project_ids is not None:
        q = q.where(ApiToken.project_id.in_(project_ids))
    tokens = session.scalars(q).all()
    users = {u.id: u for u in session.scalars(select(User).where(User.id.in_({t.user_id for t in tokens})))}
    projects = {p.id: p for p in session.scalars(select(Project).where(Project.id.in_({t.project_id for t in tokens})))}
    return [to_out(session, t, users=users, projects=projects) for t in tokens]


def _load_for(session: Session, actor: User, token_id: int) -> tuple[ApiToken, bool]:
    token = session.get(ApiToken, token_id)
    if token is None:
        raise LookupError("找不到這張權杖")
    owner = token.user_id == actor.id
    manager = can_manage(session, actor, token)
    if not (owner or manager):
        raise LookupError("找不到這張權杖")   # 不透露別人的權杖存不存在
    return token, manager


def set_disabled(session: Session, actor: User, token_id: int, disabled: bool, *, source_ip: str | None = None) -> ApiToken:
    token, manager = _load_for(session, actor, token_id)
    if disabled:
        if token.disabled_at is None:
            token.disabled_at, token.disabled_by, token.disabled_reason = utcnow(), actor.username, "manual"
    else:
        if token.disabled_reason == "membership_revoked":
            raise Forbidden("擁有人已被移出專案，這張權杖不能再啟用；請重新申請")
        if not manager and token.disabled_by != actor.username:
            raise Forbidden("這張權杖由專案管理者停用，只有管理者能重新啟用")
        token.disabled_at = token.disabled_by = token.disabled_reason = None
    record(session, actor=actor.username, category=AuditCategory.ACCOUNT,
           action="api_token_disable" if disabled else "api_token_enable", target=f"api_token:{token.id}",
           source_ip=source_ip, detail={"project_id": token.project_id, "owner_id": token.user_id, "prefix": token_code(token.prefix)})
    session.commit()
    return token


def delete(session: Session, actor: User, token_id: int, *, source_ip: str | None = None) -> None:
    token, _ = _load_for(session, actor, token_id)
    record(session, actor=actor.username, category=AuditCategory.ACCOUNT, action="api_token_delete",
           target=f"api_token:{token.id}", source_ip=source_ip,
           detail={"project_id": token.project_id, "owner_id": token.user_id, "prefix": token_code(token.prefix), "name": token.name})
    session.delete(token)
    session.commit()


def revoke_for_membership(session: Session, *, user_id: int, project_id: int | None, actor: str) -> int:
    """移出專案（或刪除帳號、刪除專案）時撤銷權杖；不 commit，跟呼叫端同一個交易。"""
    q = select(ApiToken).where(ApiToken.user_id == user_id, ApiToken.disabled_reason.is_distinct_from("membership_revoked"))
    if project_id is not None:
        q = q.where(ApiToken.project_id == project_id)
    n = 0
    for token in session.scalars(q):
        token.disabled_at, token.disabled_by, token.disabled_reason = utcnow(), actor, "membership_revoked"
        n += 1
    return n


def delete_for(session: Session, *, user_id: int | None = None, project_id: int | None = None) -> None:
    """刪除帳號或專案時連同權杖一起刪（SQLite 不執行 ON DELETE CASCADE）。"""
    q = select(ApiToken)
    if user_id is not None:
        q = q.where(ApiToken.user_id == user_id)
    if project_id is not None:
        q = q.where(ApiToken.project_id == project_id)
    for token in session.scalars(q):
        session.delete(token)
