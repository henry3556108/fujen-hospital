import ipaddress
import os
from collections.abc import Callable, Iterator
from functools import lru_cache
from dataclasses import dataclass

from fastapi import Depends, HTTPException, Request
from sqlalchemy import select
from sqlalchemy.orm import Session

from app import api_tokens
from app.identity import Identity, TokenError
from app.authz import effective_permissions
from app.models import Project, User
from app.permissions import AccountType, Permission


def get_session(request: Request) -> Iterator[Session]:
    with request.app.state.sessionmaker() as session:
        yield session


# 叢集內的代理（Traefik、APISIX、ServiceLB）所在網段：k3s 預設 Pod 10.42.0.0/16、Service 10.43.0.0/16，kind 的 Pod 10.244.0.0/16、
# 本機。可用 TRUSTED_PROXY_CIDRS（逗號分隔）覆寫；設成空字串＝不信任任何代理（一律用直接連線位址）。
DEFAULT_TRUSTED_PROXY_CIDRS = "10.42.0.0/16,10.43.0.0/16,10.244.0.0/16,127.0.0.0/8,::1/128"


@lru_cache(maxsize=8)
def _trusted_networks(spec: str) -> tuple:
    nets = []
    for part in spec.split(","):
        part = part.strip()
        if part:
            try:
                nets.append(ipaddress.ip_network(part, strict=False))
            except ValueError:
                continue
    return tuple(nets)


def _is_trusted_proxy(value: str | None) -> bool:
    """直接連線位址不是 IP（測試用戶端、unix socket）時視為叢集內部。"""
    if not value:
        return True
    try:
        ip = ipaddress.ip_address(value.strip().strip("[]"))
    except ValueError:
        return True
    nets = _trusted_networks(os.environ.get("TRUSTED_PROXY_CIDRS", DEFAULT_TRUSTED_PROXY_CIDRS))
    return any(ip in net for net in nets if net.version == ip.version)


def forwarded_client_ip(forwarded: str | None, peer: str | None) -> str | None:
    """來源 IP 規則（REST 與 gRPC 共用，稽核的 source_ip）：
    - 只有直接連進來的是叢集內的代理（Traefik／APISIX）時才看 X-Forwarded-For；外部直接連入時用連線位址，
      不採用對方自己帶的標頭。
    - X-Forwarded-For 由右往左，跳過叢集內代理的位址，第一個不是代理的就是真實用戶端
      （左邊更遠的值是用戶端自己帶的，不可信）。全部都是代理時取最左邊。"""
    if not forwarded or not _is_trusted_proxy(peer):
        return peer
    hops = [h.strip() for h in forwarded.split(",") if h.strip()]
    if not hops:
        return peer
    for hop in reversed(hops):
        if not _is_trusted_proxy(hop):
            return hop
    return hops[0]


def client_ip(request: Request) -> str | None:
    return forwarded_client_ip(request.headers.get("x-forwarded-for"), request.client.host if request.client else None)


def authenticate_bearer(state, authorization: str, *, path: str, method: str, source_ip: str | None,
                        forwarded_uri: str | None = None, forwarded_method: str | None = None
                        ) -> tuple[Identity, api_tokens.TokenUse | None]:
    """驗證 Authorization: Bearer 的身分（API 權杖或 Keycloak 登入 Token）。REST 與 gRPC 共用同一份檢查；
    API 權杖另依 path／method 檢查能不能用在這個請求。失敗丟 HTTPException（401 身分不成立、403 不允許）。"""
    if not authorization.lower().startswith("bearer "):
        raise HTTPException(401, "未登入")
    raw = authorization[7:].strip()
    if api_tokens.looks_like_token(raw):
        try:
            subject, use = api_tokens.authenticate(
                state.sessionmaker, raw, path=path, method=method, forwarded_uri=forwarded_uri,
                forwarded_method=forwarded_method, source_ip=source_ip)
        except api_tokens.TokenRejected as exc:
            raise HTTPException(exc.status, {"code": "api_token_rejected", "message": str(exc)})
        return Identity(subject=subject, username=subject), use
    from app import integration_tokens
    if integration_tokens.looks_like_token(raw):
        # 送入端點由 integration_tokens.ingest_access 處理，走到這裡的都不是送入端點：說清楚原因，不要回「登入已失效」
        with state.sessionmaker() as session:
            raise integration_tokens.reject_outside_ingest(session, raw, path=path, source_ip=source_ip)
    try:
        return state.verifier.verify(raw), None
    except TokenError:
        raise HTTPException(401, "登入已失效，請重新登入")


def current_identity(request: Request) -> Identity:
    identity, use = authenticate_bearer(
        request.app.state, request.headers.get("authorization", ""), path=request.url.path, method=request.method,
        source_ip=client_ip(request), forwarded_uri=request.headers.get("x-forwarded-uri"),
        forwarded_method=request.headers.get("x-forwarded-method"))
    if use is not None:
        request.state.api_token = use
    return identity


def active_user(session: Session, identity: Identity) -> User:
    """身分對應的平台帳號；不存在或已停用丟 401。REST 與 gRPC 共用。"""
    user = session.scalar(select(User).where(User.idp_subject == identity.subject))
    if user is None:
        raise HTTPException(401, "帳號不存在或已停用")
    if not user.enabled:   # Keycloak 已停用，不能再登入；還沒過期的 token 也在這裡擋下
        raise HTTPException(401, "帳號已停用，請洽系統管理者")
    return user


def current_user(identity: Identity = Depends(current_identity), session: Session = Depends(get_session)) -> User:
    return active_user(session, identity)


def require_admin(user: User = Depends(current_user)) -> User:
    if user.account_type != AccountType.ADMIN:
        raise HTTPException(403, "需要 Admin 權限")
    return user


@dataclass(frozen=True)
class ProjectContext:
    user: User
    project: Project
    session: Session


def require_project_permission(permission: Permission, *others: Permission) -> Callable[..., ProjectContext]:
    """專案範圍 API 的共用檢查：路徑需含 {project_id}。給多個權限時，有其中任一個即可。
    非 Admin 查不存在的專案一律回 403（不透露專案是否存在）；Admin 回 404。"""
    wanted = (permission, *others)
    names = "或".join(p.value for p in wanted)

    def dependency(project_id: int, user: User = Depends(current_user),
                   session: Session = Depends(get_session)) -> ProjectContext:
        project = session.get(Project, project_id)
        if user.account_type == AccountType.ADMIN and project is None:
            raise HTTPException(404, f"找不到專案 {project_id}")
        if project is None or not set(wanted) & effective_permissions(session, user, project_id):
            raise HTTPException(403, {"code": "forbidden", "permission": permission.value,
                                      "message": f"你沒有 {names} 權限"})
        return ProjectContext(user=user, project=project, session=session)

    return dependency
