"""HL7 V2 MLLP 接收的對應表：「來源 IP（或網段）＋傳送端 MSH-3（應用程式）／MSH-4（機構）」→ 專案。

MLLP 是 TCP 直連，沒有平台帳號可驗，所以用「從哪裡來（來源 IP）＋自稱是誰（MSH-3／4）」兩者都要符合才收：
- 只認 Admin 在網頁建立、啟用中的對應；對不上、或同時對到兩個以上不同專案 → 回 AR（拒收）並寫稽核；
- MSH-4 留空的對應表示「這個來源、這個應用程式的任何機構」；
- 來源網段最寬 /16（與 DICOM 接收相同），不接受主機名稱。
對應的建立與刪除只有 Admin（app.routers.integration），每次異動寫稽核。
"""
from __future__ import annotations

import ipaddress
from dataclasses import dataclass
from datetime import datetime

from sqlalchemy import Boolean, DateTime, ForeignKey, String, UniqueConstraint, select
from sqlalchemy.orm import Mapped, Session, mapped_column

from app.audit import AuditCategory, record
from app.models import Base, Project, utcnow

MIN_PREFIX = {4: 16, 6: 64}


class Hl7MllpRoute(Base):
    __tablename__ = "hl7_mllp_routes"
    __table_args__ = (UniqueConstraint("source_host", "sending_application", "sending_facility"),)
    id: Mapped[int] = mapped_column(primary_key=True)
    name: Mapped[str] = mapped_column(String(64), unique=True)
    project_id: Mapped[int] = mapped_column(ForeignKey("projects.id", ondelete="CASCADE"), index=True)
    source_host: Mapped[str] = mapped_column(String(64))
    sending_application: Mapped[str] = mapped_column(String(64))
    sending_facility: Mapped[str] = mapped_column(String(64), default="")   # 空＝不限機構
    enabled: Mapped[bool] = mapped_column(Boolean, default=True)
    note: Mapped[str] = mapped_column(String(256), default="")
    created_by: Mapped[str] = mapped_column(String(64))
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow)


class Invalid(Exception):
    def __init__(self, field: str, message: str):
        super().__init__(message)
        self.field = field


def clean_source_host(value: str) -> str:
    text = (value or "").strip()
    if not text:
        raise Invalid("source_host", "請填介面引擎的 IP 位址（或網段，例如 10.1.2.0/24）")
    try:
        net = ipaddress.ip_network(text, strict=False)
    except ValueError:
        raise Invalid("source_host", "來源需為 IP 位址（例如 10.1.2.3）或網段（例如 10.1.2.0/24），不接受主機名稱")
    if net.prefixlen < MIN_PREFIX[net.version]:
        raise Invalid("source_host", f"網段太大：IPv{net.version} 最多 /{MIN_PREFIX[net.version]}")
    return str(net.network_address) if net.num_addresses == 1 else str(net)


def host_matches(source_host: str, remote_ip: str | None) -> bool:
    try:
        net = ipaddress.ip_network(source_host, strict=False)
        ip = ipaddress.ip_address((remote_ip or "").strip())
    except ValueError:
        return False
    if isinstance(ip, ipaddress.IPv6Address) and ip.ipv4_mapped is not None:
        ip = ip.ipv4_mapped
    return ip.version == net.version and ip in net


def _hd(value: str) -> str:
    """HD 型別（MSH-3／4）只比第一個元件（namespace ID），不分大小寫。"""
    return (value or "").split("^")[0].strip().upper()


@dataclass(frozen=True)
class Match:
    route: Hl7MllpRoute | None
    reason: str | None   # 對不上時的原因（回 AR 與稽核用）


def match(session: Session, *, remote_ip: str | None, sending_application: str, sending_facility: str) -> Match:
    app, facility = _hd(sending_application), _hd(sending_facility)
    if not app:
        return Match(None, "MSH-3（傳送端應用程式）必填")
    candidates = [r for r in session.scalars(select(Hl7MllpRoute).order_by(Hl7MllpRoute.id))
                  if _hd(r.sending_application) == app
                  and (not r.sending_facility or _hd(r.sending_facility) == facility)
                  and host_matches(r.source_host, remote_ip)]
    hits = [r for r in candidates if r.enabled]
    if not hits:
        if candidates:   # 有登錄但全部停用：和「沒有登錄」分開寫，管理者才知道要去啟用
            return Match(None, f"對應已停用：來源 {remote_ip}、傳送端 {app}／{facility or '（空白）'} 的對應已停用，"
                               "請管理者到管理後台「院方介接」→「HL7 MLLP 接收」啟用")
        return Match(None, f"沒有對應：來源 {remote_ip}、傳送端 {app}／{facility or '（空白）'} 未在平台登錄")
    projects = {r.project_id for r in hits}
    if len(projects) > 1:
        return Match(None, "對應重複：這個來源與傳送端同時對到多個專案，請管理者調整對應表")
    exact = [r for r in hits if r.sending_facility]   # 有指定機構的比「不限機構」優先
    return Match((exact or hits)[0], None)


def create(session: Session, *, actor: str, source_ip: str | None, name: str, project_id: int, source_host: str,
           sending_application: str, sending_facility: str = "", note: str = "") -> Hl7MllpRoute:
    name = (name or "").strip()
    if not name or len(name) > 48:   # 稽核的 actor 是 mllp:<名稱>，欄位 64 字
        raise Invalid("name", "名稱必填，最多 48 字")
    if session.scalar(select(Hl7MllpRoute.id).where(Hl7MllpRoute.name == name)) is not None:
        raise Invalid("name", f"名稱 {name} 已被使用")
    if session.get(Project, project_id) is None:
        raise Invalid("project_id", "找不到這個專案")
    host = clean_source_host(source_host)
    app, facility = _hd(sending_application), _hd(sending_facility)
    if not app or len(app) > 64 or len(facility) > 64:
        raise Invalid("sending_application", "請填傳送端應用程式（MSH-3），最多 64 字")
    if session.scalar(select(Hl7MllpRoute.id).where(
            Hl7MllpRoute.source_host == host, Hl7MllpRoute.sending_application == app,
            Hl7MllpRoute.sending_facility == facility)) is not None:
        raise Invalid("source_host", "相同來源與傳送端的對應已存在")
    route = Hl7MllpRoute(name=name, project_id=project_id, source_host=host, sending_application=app,
                         sending_facility=facility, note=(note or "").strip()[:256], created_by=actor)
    session.add(route)
    session.flush()
    record(session, actor=actor, category=AuditCategory.DATA_EXCHANGE, action="fhir.mllp.route.create",
           target=f"hl7_mllp_route:{route.id}", source_ip=source_ip,
           detail={"name": name, "project_id": project_id, "source_host": host, "sending_application": app,
                   "sending_facility": facility})
    session.commit()
    return route


def set_enabled(session: Session, route_id: int, enabled: bool, *, actor: str, source_ip: str | None) -> Hl7MllpRoute:
    route = session.get(Hl7MllpRoute, route_id)
    if route is None:
        raise LookupError("找不到這個對應")
    route.enabled = enabled
    record(session, actor=actor, category=AuditCategory.DATA_EXCHANGE,
           action="fhir.mllp.route.enable" if enabled else "fhir.mllp.route.disable",
           target=f"hl7_mllp_route:{route.id}", source_ip=source_ip, detail={"name": route.name})
    session.commit()
    return route


def delete(session: Session, route_id: int, *, actor: str, source_ip: str | None) -> None:
    route = session.get(Hl7MllpRoute, route_id)
    if route is None:
        raise LookupError("找不到這個對應")
    record(session, actor=actor, category=AuditCategory.DATA_EXCHANGE, action="fhir.mllp.route.delete",
           target=f"hl7_mllp_route:{route.id}", source_ip=source_ip,
           detail={"name": route.name, "project_id": route.project_id, "source_host": route.source_host,
                   "sending_application": route.sending_application, "sending_facility": route.sending_facility})
    session.delete(route)
    session.commit()


def to_out(route: Hl7MllpRoute, project_name: str | None = None) -> dict:
    return {"id": route.id, "name": route.name, "project_id": route.project_id, "project_name": project_name,
            "source_host": route.source_host, "sending_application": route.sending_application,
            "sending_facility": route.sending_facility, "enabled": route.enabled, "note": route.note,
            "created_by": route.created_by, "created_at": route.created_at.isoformat() if route.created_at else None}


def list_out(session: Session) -> list[dict]:
    routes = session.scalars(select(Hl7MllpRoute).order_by(Hl7MllpRoute.id)).all()
    names = {p.id: p.name for p in session.scalars(select(Project).where(
        Project.id.in_({r.project_id for r in routes})))}
    return [to_out(r, names.get(r.project_id)) for r in routes]
