"""整合用權杖（服務帳號）：給院方介面引擎、監視器閘道器、影像設備閘道器長期送資料進平台用。

和個人 API 權杖（app.api_tokens，fjp_ 開頭）分開，原因是兩者的信任前提不同：
- 個人權杖綁「一個人＋一個專案」，權限等於本人當下的權限，最長 API_TOKEN_MAX_DAYS（預設 90 天），人離開專案就失效；
- 整合用權杖（fji_ 開頭）不屬於任何人，只有 Admin 能建立與撤銷；綁一個專案，只能呼叫建立時勾選的「寫入」端點
  （CHANNELS），不能讀任何資料、不能呼叫管理區、不能經 Gateway 讀 FHIR／DICOMweb。可設較長期限或不過期，
  也可限定來源 IP（介面引擎的位址）。

每個請求的檢查順序（身分 → 權限 → 邊界）：
1. 身分：權杖雜湊存在、未撤銷、未過期、綁定的專案還在；
2. 權限：方法與路徑屬於權杖勾選的端點；
3. 邊界：路徑的專案編號＝權杖綁定的專案；來源 IP 在權杖允許的 IP／網段內（有設定時）。
任一項不符回 401／403 並寫一筆稽核（result=denied）；通過的請求由各端點照常寫稽核，actor 為 integration:<名稱>，
detail 標上權杖代號。原文只在建立時顯示一次，資料庫只存 SHA-256 雜湊。
"""
from __future__ import annotations

import hashlib
import ipaddress
import re
import secrets
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone

from fastapi import Depends, HTTPException, Request
from sqlalchemy import JSON, DateTime, ForeignKey, String, select
from sqlalchemy.orm import Mapped, Session, mapped_column

from app.api_tokens import token_code
from app.audit import AuditCategory, record
from app.models import Base, Project, User, utcnow

PREFIX = "fji_"
ACTOR_PREFIX = "integration:"
# 可勾選的端點：代號 → (方法, 路徑樣式, 畫面文字)。只放「送資料進來」的寫入端點。
CHANNELS: dict[str, tuple[str, re.Pattern, str]] = {
    "hl7v2": ("POST", re.compile(r"^/api/projects/(\d+)/fhir/hl7v2$"), "HL7 V2 即時送入"),
    "vitals": ("POST", re.compile(r"^/api/projects/(\d+)/fhir/vitals$"), "生理監視器讀數"),
    "stow": ("POST", re.compile(r"^/api/projects/(\d+)/imaging/dicomweb/studies$"), "DICOMweb 存入影像（STOW-RS）"),
    "fhir_run": ("POST", re.compile(r"^/api/projects/(\d+)/fhir/runs$"), "執行資料接入（已設定的來源與對應規則）"),
}
DAY_CHOICES = (30, 90, 180, 365, 730)   # 另有「不過期」（days=None）
_LAST_USED_EVERY = timedelta(seconds=60)
MIN_PREFIX = {4: 16, 6: 64}             # 來源網段最寬 /16，與 DICOM 接收的設備來源相同


class IntegrationToken(Base):
    __tablename__ = "integration_tokens"
    id: Mapped[int] = mapped_column(primary_key=True)
    name: Mapped[str] = mapped_column(String(64), unique=True)
    project_id: Mapped[int] = mapped_column(ForeignKey("projects.id", ondelete="CASCADE"), index=True)
    token_hash: Mapped[str] = mapped_column(String(64), unique=True)
    prefix: Mapped[str] = mapped_column(String(16))
    channels: Mapped[list] = mapped_column(JSON)
    allowed_sources: Mapped[list] = mapped_column(JSON, default=list)   # IP 或網段；空＝不限
    note: Mapped[str] = mapped_column(String(256), default="")
    created_by: Mapped[str] = mapped_column(String(64))
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow)
    expires_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), default=None)   # None＝不過期
    last_used_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), default=None)
    last_used_ip: Mapped[str | None] = mapped_column(String(64), default=None)
    revoked_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), default=None)
    revoked_by: Mapped[str | None] = mapped_column(String(64), default=None)


class Invalid(Exception):
    def __init__(self, field: str, message: str):
        super().__init__(message)
        self.field = field


def looks_like_token(value: str) -> bool:
    return value.startswith(PREFIX)


def _hash(raw: str) -> str:
    return hashlib.sha256(raw.encode()).hexdigest()


def _aware(dt: datetime | None) -> datetime | None:
    if dt is not None and dt.tzinfo is None:
        return dt.replace(tzinfo=timezone.utc)
    return dt


def actor_of(token: IntegrationToken) -> str:
    return f"{ACTOR_PREFIX}{token.name}"


def status_of(token: IntegrationToken, now: datetime | None = None) -> str:
    if token.revoked_at is not None:
        return "revoked"
    if token.expires_at is not None and _aware(token.expires_at) <= (now or utcnow()):
        return "expired"
    return "active"


def _clean_sources(values) -> list[str]:
    if values is None:
        return []
    if not isinstance(values, list):
        raise Invalid("allowed_sources", "來源 IP 需為清單")
    out = []
    for value in values:
        text = str(value or "").strip()
        if not text:
            continue
        try:
            net = ipaddress.ip_network(text, strict=False)
        except ValueError:
            raise Invalid("allowed_sources", f"來源 {text} 不是 IP 位址或網段（例如 10.1.2.3 或 10.1.2.0/24）")
        if net.prefixlen < MIN_PREFIX[net.version]:
            raise Invalid("allowed_sources", f"網段 {text} 太大：IPv{net.version} 最多 /{MIN_PREFIX[net.version]}")
        out.append(str(net.network_address) if net.num_addresses == 1 else str(net))
    if len(out) > 20:
        raise Invalid("allowed_sources", "來源 IP 最多 20 組")
    return list(dict.fromkeys(out))


def source_allowed(allowed: list[str], ip: str | None) -> bool:
    if not allowed:
        return True
    try:
        addr = ipaddress.ip_address((ip or "").strip())
    except ValueError:
        return False
    if isinstance(addr, ipaddress.IPv6Address) and addr.ipv4_mapped is not None:
        addr = addr.ipv4_mapped
    return any(addr in ipaddress.ip_network(net, strict=False) for net in allowed)


# ---------- 建立、列出、撤銷（只有 Admin；由 app.routers.integration 呼叫） ----------

def create(session: Session, actor: User, *, name: str, project_id: int, channels: list[str], days: int | None,
           allowed_sources: list[str] | None = None, note: str = "", source_ip: str | None = None
           ) -> tuple[IntegrationToken, str]:
    name = (name or "").strip()
    if not name or len(name) > 48 or not re.fullmatch(r"[\w.\-（）() ]+", name):
        raise Invalid("name", "名稱必填，最多 48 字（中英文、數字、空白、. - _ 與括號）")
    if session.scalar(select(IntegrationToken.id).where(IntegrationToken.name == name)) is not None:
        raise Invalid("name", f"名稱 {name} 已被使用")
    if session.get(Project, project_id) is None:
        raise Invalid("project_id", "找不到這個專案")
    channels = list(dict.fromkeys(channels or []))
    if not channels or any(c not in CHANNELS for c in channels):
        raise Invalid("channels", f"請至少勾選一個可用端點（{'、'.join(CHANNELS)}）")
    if days is not None and (not isinstance(days, int) or days < 1 or days > 3650):
        raise Invalid("days", "有效期限必須是 1 到 3650 天，或選「不過期」")
    sources = _clean_sources(allowed_sources)
    note = (note or "").strip()[:256]
    raw = PREFIX + secrets.token_urlsafe(32)
    now = utcnow()
    token = IntegrationToken(name=name, project_id=project_id, token_hash=_hash(raw), prefix=token_code(raw),
                             channels=channels, allowed_sources=sources, note=note, created_by=actor.username,
                             created_at=now, expires_at=None if days is None else now + timedelta(days=days))
    session.add(token)
    session.flush()
    record(session, actor=actor.username, category=AuditCategory.ACCOUNT, action="integration_token_create",
           target=f"integration_token:{token.id}", source_ip=source_ip,
           detail={"name": name, "project_id": project_id, "prefix": token_code(token.prefix), "channels": channels,
                   "days": days, "allowed_sources": sources})
    session.commit()
    return token, raw


def revoke(session: Session, actor: User, token_id: int, *, source_ip: str | None = None) -> IntegrationToken:
    token = session.get(IntegrationToken, token_id)
    if token is None:
        raise LookupError("找不到這張整合用權杖")
    if token.revoked_at is None:
        token.revoked_at, token.revoked_by = utcnow(), actor.username
        record(session, actor=actor.username, category=AuditCategory.ACCOUNT, action="integration_token_revoke",
               target=f"integration_token:{token.id}", source_ip=source_ip,
               detail={"name": token.name, "project_id": token.project_id, "prefix": token_code(token.prefix)})
        session.commit()
    return token


def to_out(token: IntegrationToken, project_name: str | None = None) -> dict:
    iso = lambda d: _aware(d).isoformat() if d else None  # noqa: E731
    return {"id": token.id, "name": token.name, "prefix": token_code(token.prefix), "project_id": token.project_id,
            "project_name": project_name, "channels": list(token.channels or []),
            "allowed_sources": list(token.allowed_sources or []), "note": token.note,
            "created_by": token.created_by, "created_at": iso(token.created_at), "expires_at": iso(token.expires_at),
            "last_used_at": iso(token.last_used_at), "last_used_ip": token.last_used_ip,
            "revoked_at": iso(token.revoked_at), "revoked_by": token.revoked_by, "status": status_of(token)}


def list_out(session: Session) -> list[dict]:
    tokens = session.scalars(select(IntegrationToken).order_by(IntegrationToken.id.desc())).all()
    names = {p.id: p.name for p in session.scalars(select(Project).where(
        Project.id.in_({t.project_id for t in tokens})))}
    return [to_out(t, names.get(t.project_id)) for t in tokens]


# ---------- 每個請求的驗證 ----------

@dataclass(frozen=True)
class IntegrationUse:
    token_id: int
    name: str
    project_id: int
    prefix: str


def _deny(session: Session, *, raw: str, actor: str, reason: str, path: str, ip: str | None, status: int,
          token_id: int | None = None) -> HTTPException:
    record(session, actor=actor, category=AuditCategory.DATA_EXCHANGE, action="integration_token_denied",
           target=(f"integration_token:{token_id}" if token_id else "integration_token")[:128], result="denied",
           source_ip=ip, detail={"path": path[:256], "reason": reason, "prefix": token_code(raw)})
    session.commit()
    return HTTPException(status, {"code": "integration_token_rejected", "message": reason})


def authenticate(session: Session, raw: str, *, project_id: int, path: str, method: str,
                 source_ip: str | None) -> IntegrationUse:
    """身分 → 權限 → 邊界；不通過丟 HTTPException（401 身分不成立、403 不允許）並寫稽核。"""
    token = session.scalar(select(IntegrationToken).where(IntegrationToken.token_hash == _hash(raw)))
    if token is None:
        raise _deny(session, raw=raw, actor="unknown", reason="整合用權杖無效", path=path, ip=source_ip, status=401)
    actor = actor_of(token)
    deny = lambda reason, status=403: _deny(session, raw=raw, actor=actor, reason=reason, path=path,  # noqa: E731
                                            ip=source_ip, status=status, token_id=token.id)
    status = status_of(token)
    if status != "active":
        raise deny({"revoked": "整合用權杖已撤銷", "expired": "整合用權杖已過期"}[status], 401)
    if session.get(Project, token.project_id) is None:
        raise deny("整合用權杖綁定的專案已不存在", 401)
    channel = next((name for name, (verb, pattern, _) in CHANNELS.items()
                    if verb == method.upper() and pattern.match(path)), None)
    if channel is None or channel not in (token.channels or []):
        raise deny("這張整合用權杖不能呼叫這個端點")
    if project_id != token.project_id:
        raise deny("這張整合用權杖不屬於這個專案")
    if not source_allowed(token.allowed_sources or [], source_ip):
        raise deny(f"來源 {source_ip} 不在這張整合用權杖允許的位址內")
    now = utcnow()
    last = _aware(token.last_used_at)
    if last is None or now - last >= _LAST_USED_EVERY or token.last_used_ip != source_ip:
        token.last_used_at, token.last_used_ip = now, source_ip
        session.commit()
    return IntegrationUse(token.id, token.name, token.project_id, token_code(token.prefix))


OUTSIDE_INGEST = "整合用權杖只能呼叫送入端點，不能讀取資料"


def reject_outside_ingest(session: Session, raw: str, *, path: str, source_ip: str | None) -> HTTPException:
    """整合用權杖呼叫送入端點以外的 API（讀取、管理區、Gateway 讀 FHIR／DICOMweb）：一律拒絕並寫稽核。
    仍先驗身分：無效、已撤銷、已過期、專案已不存在回 401 與各自的原因；身分成立但不是送入端點回 403。"""
    token = session.scalar(select(IntegrationToken).where(IntegrationToken.token_hash == _hash(raw)))
    if token is None:
        return _deny(session, raw=raw, actor="unknown", reason="整合用權杖無效", path=path, ip=source_ip, status=401)
    status = status_of(token)
    if status != "active":
        reason, code = {"revoked": "整合用權杖已撤銷", "expired": "整合用權杖已過期"}[status], 401
    elif session.get(Project, token.project_id) is None:
        reason, code = "整合用權杖綁定的專案已不存在", 401
    else:
        reason, code = OUTSIDE_INGEST, 403
    return _deny(session, raw=raw, actor=actor_of(token), reason=reason, path=path, ip=source_ip, status=code,
                 token_id=token.id)


def bearer(request: Request) -> str:
    auth = request.headers.get("authorization", "")
    return auth[7:].strip() if auth.lower().startswith("bearer ") else ""


def ingest_access(permission, *, admin_only: bool = False):
    """寫入端點的存取檢查：帶整合用權杖時走本模組的檢查（身分→權限→邊界）；否則照原本的規則
    （登入或個人 API 權杖 → 專案權限 permission → admin_only 時還要是 Admin），結果與原本的相依函式相同。

    回傳的 ProjectContext.user 是不存進資料庫的服務帳號物件（username＝integration:<名稱>），只供稽核與紀錄的 actor 用。"""
    from app.deps import ProjectContext, client_ip, current_identity, current_user, get_session, \
        require_project_permission
    from app.permissions import AccountType
    check_member = require_project_permission(permission)

    def dependency(project_id: int, request: Request, session: Session = Depends(get_session)):
        raw = bearer(request)
        if looks_like_token(raw):
            use = authenticate(session, raw, project_id=project_id, path=request.url.path,
                               method=request.method, source_ip=client_ip(request))
            request.state.integration_token = use
            service_user = User(username=f"{ACTOR_PREFIX}{use.name}", account_type="service",
                                idp_subject=f"{ACTOR_PREFIX}{use.token_id}", enabled=True)
            return ProjectContext(user=service_user, project=session.get(Project, project_id), session=session)
        ctx = check_member(project_id, current_user(current_identity(request), session), session)
        if admin_only and ctx.user.account_type != AccountType.ADMIN:
            raise HTTPException(403, "需要 Admin 權限")
        return ctx

    return dependency
