"""FHIR REST 經 Gateway 的授權（forward-auth）與受管路由政策。

對外路徑 /fhir/projects/{pid}/{FHIR 路徑} → HAPI /fhir/{pid}/{FHIR 路徑}。pid 只能是數字，
所以到不了 HAPI 的 DEFAULT 分割區（分割區管理等系統層級操作都在那裡）。
只開放固定形式的 FHIR 互動與兩個操作（$validate、$everything）；其他一律拒絕。
"""
import logging
import os
import re
from dataclasses import dataclass
from datetime import timedelta
from pathlib import Path
from urllib.parse import unquote_plus

import yaml
from fastapi import HTTPException, Request, Response
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.audit import AuditCategory, record
from app.authz import _canonical, effective_permissions
from app.deps import client_ip
from app.fhir import outcome, traffic
from app.fhir.client import FhirError, fhir_from_env
from app.fhir.models import GatewayRoutePolicy
from app.fhir.resources import SUPPORTED_TYPES
from app.models import AuditLog, Project, User, utcnow
from app.permissions import AccountType, Permission

log = logging.getLogger(__name__)

FHIR_ROUTE = "fhir-rest"
ALL_METHODS = ("GET", "HEAD", "POST", "PUT", "PATCH", "DELETE")
DEFAULT_METHODS = ["GET", "HEAD", "POST", "PUT", "DELETE"]
_READ_METHODS = {"GET", "HEAD"}

_TYPE = "(?:" + "|".join(SUPPORTED_TYPES) + ")"
_ID = r"[A-Za-z0-9\-.]{1,64}"
_FHIR = re.compile(
    rf"^/fhir/projects/(?P<pid>\d+)(?:/(?P<rest>"
    rf"metadata"
    rf"|(?P<type>{_TYPE})(?:/(?P<op1>_search|\$validate)"
    rf"|/(?P<id>{_ID})(?:/(?P<op2>_history(?:/{_ID})?|\$everything|\$validate))?)?"
    rf"))?$")


@dataclass(frozen=True)
class FhirTarget:
    project_id: int
    path: str            # 專案之後的 FHIR 路徑；空字串＝租戶根（Transaction）
    interaction: str     # read | write

    @property
    def is_write(self) -> bool:
        return self.interaction == "write"


# HAPI 的分頁快取（?_getpages=<搜尋 id>）不分租戶：實測 HAPI 8.12 用 A 專案搜尋產生的 id，
# 換成 /fhir/{B 專案}?_getpages=… 也拿得到 A 專案的資料。所以 Gateway 一律不放行 _getpages，
# 翻頁改用 _offset：Gateway 替沒有指定 _offset 的搜尋補上 _offset=0（apisix.yaml 的 fhir-rest），
# HAPI 回應的 next／previous 連結就是 /fhir/projects/{pid}/{型別}?…&_offset=N，每一頁都在自己的專案路徑下
# 重新查詢，照常經 forward-auth 驗權限、路由政策並計入流量與稽核。
PAGING_DENIED = "不支援 _getpages 分頁（HAPI 的分頁快取不分專案）；請照回應中的 next 連結翻頁（_offset）"
_PROJECT_PREFIX = re.compile(r"^/fhir/projects/(\d+)(?:/|$)")


def requests_cached_page(uri: str) -> bool:
    """查詢字串任何位置帶 _getpages（不分大小寫、含百分比編碼）都算。"""
    query = uri.partition("?")[2]
    return "_getpages" in unquote_plus(unquote_plus(query)).lower()


def paging_target(uri: str) -> FhirTarget | None:
    """帶 _getpages 的請求：只要路徑能認出專案，就照一般請求驗權限與路由政策、記稽核，最後一律拒絕。"""
    normalized = _canonical(uri.partition("?")[0])
    m = _PROJECT_PREFIX.match(normalized or "")
    return FhirTarget(int(m[1]), "_getpages", "read") if m else None


def match_fhir(uri: str, method: str) -> FhirTarget | None:
    """原始 URI 與方法 → 目標；不是允許的形式回 None（呼叫端預設拒絕）。"""
    path, _, query = uri.partition("?")
    normalized = _canonical(path)
    if normalized is None or any(c in query for c in ("\x00", "#", ";", "\\")):
        return None
    if requests_cached_page(uri):
        return None
    m = _FHIR.match(normalized)
    method = method.upper()
    if not m or method not in ALL_METHODS:
        return None
    rest, operation = m["rest"] or "", m["op1"] or m["op2"] or ""
    if rest == "metadata":
        return FhirTarget(int(m["pid"]), rest, "read") if method in _READ_METHODS else None
    if rest == "":   # 租戶根只接受 POST（Transaction／Batch）
        return FhirTarget(int(m["pid"]), rest, "write") if method == "POST" else None
    if operation == "$everything" and m["type"] != "Patient":
        return None
    if operation == "_search":   # POST 搜尋的 next 連結是 GET {型別}/_search?…&_offset=N
        return FhirTarget(int(m["pid"]), rest, "read") if method in {"POST", *_READ_METHODS} else None
    if operation == "$validate":
        return FhirTarget(int(m["pid"]), rest, "read") if method == "POST" else None
    if operation:    # _history、$everything 只能讀
        return FhirTarget(int(m["pid"]), rest, "read") if method in _READ_METHODS else None
    if method in _READ_METHODS:
        return FhirTarget(int(m["pid"]), rest, "read")
    if m["id"] is None and method != "POST":   # 型別層級只能搜尋或建立
        return None
    if m["id"] is not None and method == "POST":
        return None
    return FhirTarget(int(m["pid"]), rest, "write")


# ---------- 受管路由政策 ----------

def ensure_policy(session: Session) -> GatewayRoutePolicy:
    policy = session.scalar(select(GatewayRoutePolicy).where(GatewayRoutePolicy.route_id == FHIR_ROUTE))
    if policy is None:
        policy = GatewayRoutePolicy(
            route_id=FHIR_ROUTE, description="FHIR REST（外部系統存取各專案租戶的 FHIR 資料）",
            uri="/fhir/projects/*", upstream="hapi:8080", enabled=True, methods=list(DEFAULT_METHODS),
            alert_threshold_per_minute=int(os.environ.get("FHIR_ALERT_THRESHOLD", "120")))
        session.add(policy)
        session.commit()
    return policy


def policy_out(p: GatewayRoutePolicy) -> dict:
    return {"id": p.route_id, "managed": True, "description": p.description, "uri": p.uri,
            "upstream": [p.upstream], "enabled": p.enabled, "methods": list(p.methods),
            "alert_threshold_per_minute": p.alert_threshold_per_minute, "plugins": ["forward-auth"],
            "updated_by": p.updated_by, "updated_at": p.updated_at.isoformat() if p.updated_at else None}


def _static_route_ids(path: str | None = None) -> set[str]:
    return {r["_config_id"] for r in _read_static(path)}


def static_routes(path: str | None = None) -> list[dict]:
    """部署設定檔（APISIX standalone 的 apisix.yaml）裡的路由，唯讀。只回傳路由的形狀，
    不回傳外掛設定：裡面有 Gateway 連上游用的認證。

    靜態路由以路徑當識別（id＝uri），不回傳設定檔裡的路由名稱：名稱是自由文字，可能剛好等於某個帳號或金鑰
    （本機環境 MinIO 的存取帳號就叫 platform-api，與 /api/* 路由同名），TC-SS-04 的外洩掃描會把它當成外洩。"""
    return [{k: v for k, v in r.items() if k != "_config_id"} for r in _read_static(path)]


def _read_static(path: str | None = None) -> list[dict]:
    path = path or os.environ.get("GATEWAY_ROUTES_FILE", "")
    if not path or not Path(path).is_file():
        return []
    try:
        text = Path(path).read_text(encoding="utf-8").replace("\n#END", "\n")
        routes = (yaml.safe_load(text) or {}).get("routes") or []
    except (OSError, yaml.YAMLError):
        return []
    out = []
    seen: set[str] = set()
    for route in routes:
        if not isinstance(route, dict):
            continue
        upstream = route.get("upstream") or {}
        nodes = upstream.get("nodes") or {}
        targets = sorted(nodes) if isinstance(nodes, dict) else []
        if upstream.get("service_name"):
            targets.append(str(upstream["service_name"]))
        uri = route.get("uri") or ", ".join(route.get("uris") or [])
        methods = route.get("methods") or list(ALL_METHODS)
        # 同一路徑有兩條路由（例如 DICOMweb 研究列表另由平台 API 處理）：後面那條的識別加上方法，避免重複
        shown = uri if uri not in seen else f"{uri}（{', '.join(methods)}）"
        seen.add(uri)
        out.append({"_config_id": str(route.get("id", "")), "id": shown, "managed": False, "description": "",
                    "uri": uri, "upstream": targets,
                    "enabled": True, "methods": methods,
                    "alert_threshold_per_minute": None, "plugins": sorted(route.get("plugins") or {}),
                    "updated_by": None, "updated_at": None})
    return out


def list_routes(session: Session) -> list[dict]:
    managed = policy_out(ensure_policy(session))
    static = [r for r in _read_static() if r["_config_id"] != FHIR_ROUTE]
    static = [{k: v for k, v in r.items() if k != "_config_id"} for r in static]
    return [managed] + static


class RouteError(Exception):
    def __init__(self, status_code: int, message: str):
        super().__init__(message)
        self.status_code, self.message = status_code, message


def update_route(session: Session, route_id: str, *, actor: str, source_ip: str | None,
                 enabled: bool | None = None, methods: list[str] | None = None,
                 alert_threshold_per_minute: int | None = None) -> dict:
    policy = ensure_policy(session)
    if route_id != FHIR_ROUTE:
        if route_id in _static_route_ids() or any(r["id"] == route_id for r in static_routes()):
            raise RouteError(409, f"路由 {route_id} 是部署設定檔內的靜態路由，請修改設定檔後重新部署")
        raise RouteError(404, f"找不到路由 {route_id}")
    changes: dict = {}
    before = {"enabled": policy.enabled, "methods": list(policy.methods),
              "alert_threshold_per_minute": policy.alert_threshold_per_minute}
    if enabled is not None and enabled != policy.enabled:
        policy.enabled = changes["enabled"] = enabled
    if methods is not None:
        cleaned = list(dict.fromkeys(m.upper() for m in methods))
        if not cleaned or any(m not in ALL_METHODS for m in cleaned):
            raise RouteError(422, f"methods 至少一個，且只能是 {'、'.join(ALL_METHODS)}")
        if cleaned != list(policy.methods):
            policy.methods = changes["methods"] = cleaned
    if alert_threshold_per_minute is not None:
        if not 1 <= alert_threshold_per_minute <= 100000:
            raise RouteError(422, "alert_threshold_per_minute 必須介於 1 與 100000")
        if alert_threshold_per_minute != policy.alert_threshold_per_minute:
            policy.alert_threshold_per_minute = changes["alert_threshold_per_minute"] = alert_threshold_per_minute
    if changes:
        policy.updated_by, policy.updated_at = actor, utcnow()
        record(session, actor=actor, category=AuditCategory.DATA_EXCHANGE, action="fhir.gateway.route.update",
               target=f"gateway-route:{route_id}", source_ip=source_ip,
               detail={"before": {k: before[k] for k in changes}, "after": changes})   # 變更前後都記
        session.commit()
    return policy_out(policy)


# ---------- forward-auth ----------

def check_fhir(request: Request, uri: str, user: User, session: Session) -> Response:
    """每次判斷都寫稽核（允許與拒絕都寫）。路徑形式不合法時不知道是哪個專案，只回 403 不寫稽核。"""
    method = request.headers.get("x-forwarded-method", "GET").upper()
    paging = requests_cached_page(uri)
    target = paging_target(uri) if paging else match_fhir(uri, method)
    if target is None:
        raise HTTPException(403, "此路徑未開放")
    policy = ensure_policy(session)
    # 依序：身分（current_user）→ 專案權限 → 路由政策 → 分頁快取一律拒絕
    reason = _deny_reason(session, user, target, method, policy) or (PAGING_DENIED if paging else None)
    mailer = _mailer(request)
    if session.get(Project, target.project_id) is not None:
        traffic.record_access(session, actor=user.username, project_id=target.project_id, method=method,
                              path=target.path, allowed=reason is None, reason=reason,
                              source_ip=client_ip(request), threshold=policy.alert_threshold_per_minute,
                              mailer=mailer)
        session.commit()
    if reason is not None:
        raise HTTPException(403, reason)
    _ensure_tenant(request, target.project_id)
    return Response(status_code=200, headers={"X-User": user.username, "X-Fhir-Tenant": str(target.project_id)})


def external_base(request: Request, project_id: int) -> str:
    """用戶端看到的 FHIR 位址（Gateway 帶 X-Forwarded-Proto／Host；Traefik 終止 TLS 時是 https）。"""
    proto = request.headers.get("x-forwarded-proto") or request.url.scheme
    host = request.headers.get("x-forwarded-host") or request.headers.get("host") or request.url.netloc
    return f"{proto}://{host}/fhir/projects/{project_id}"


_TENANT_SEGMENT = re.compile(r"^/(?:\d+|DEFAULT)(?=/|$)")


def _rebase(node, old: str, new: str):
    """把 CapabilityStatement 內以 HAPI 內部位址開頭的網址換成對外位址（例：operation 的 definition）。
    HAPI 8 的 metadata 不分租戶又會快取：implementation.url 是 …/fhir，operation 的 definition 卻是
    …/fhir/{第一個呼叫端的租戶}/OperationDefinition/…（可能是別的專案或 DEFAULT）。對外位址已含本專案編號，
    所以內部位址後面若緊接租戶段（數字或 DEFAULT）要一併去掉，否則變成 /fhir/projects/29/29/…。"""
    if isinstance(node, dict):
        return {k: _rebase(v, old, new) for k, v in node.items()}
    if isinstance(node, list):
        return [_rebase(v, old, new) for v in node]
    if isinstance(node, str) and old and (node == old or node.startswith(old + "/")):
        return new + _TENANT_SEGMENT.sub("", node[len(old):], count=1)
    return node


def capability_statement(request: Request, project_id: int, user: User, session: Session, client) -> dict:
    """GET /fhir/projects/{pid}/metadata（Gateway 轉到平台 API）。和 forward-auth 相同：先驗權限與路由政策、
    記流量與稽核，通過才向 HAPI 取 CapabilityStatement；HAPI 不分租戶又會快取第一個呼叫端的網址
    （常是內部的 http://hapi:8080/fhir），所以把 implementation.url 等網址改成這個專案的對外位址。"""
    method = request.method.upper() if request.method.upper() in _READ_METHODS else "GET"
    target = FhirTarget(project_id, "metadata", "read")
    policy = ensure_policy(session)
    reason = _deny_reason(session, user, target, method, policy)
    if session.get(Project, project_id) is not None:
        traffic.record_access(session, actor=user.username, project_id=project_id, method=method,
                              path=target.path, allowed=reason is None, reason=reason,
                              source_ip=client_ip(request), threshold=policy.alert_threshold_per_minute,
                              mailer=_mailer(request))
        session.commit()
    if reason is not None:
        raise HTTPException(403, reason)
    client.ensure_tenant(project_id)
    body = client.capability_statement(project_id)
    base = external_base(request, project_id)
    internal = str((body.get("implementation") or {}).get("url") or "").rstrip("/")
    internal = re.sub(r"/(?:\d+|DEFAULT)$", "", internal)   # 萬一快取的 implementation.url 本身帶租戶段
    body = _rebase(body, internal, base) if internal else body
    body["implementation"] = {**(body.get("implementation") or {}), "url": base}
    return body


def _ensure_tenant(request: Request, project_id: int) -> None:
    """允許後確保專案的 HAPI 分割區存在：分割區原本只在平台 FHIR 頁面或 ETL 第一次用到時建立，
    外部系統直接經 Gateway 讀寫新專案會被 HAPI 回 404「Partition name is not valid」。
    建立失敗不擋授權（HAPI 不通時上游請求本來就會失敗），只記錄。"""
    state = request.app.state
    client = getattr(state, "fhir", None)
    if client is None:
        client = fhir_from_env()
        if client is None:
            return
        state.fhir = client
    try:
        client.ensure_tenant(project_id)
    except FhirError as exc:
        log.warning("FHIR 分割區 %s 建立失敗：%s", project_id, exc)


def _deny_reason(session: Session, user: User, target: FhirTarget, method: str, policy: GatewayRoutePolicy
                 ) -> str | None:
    if Permission.PROJECT not in effective_permissions(session, user, target.project_id) \
            or session.get(Project, target.project_id) is None:
        return f"你沒有 {Permission.PROJECT.value} 權限"      # 不存在的專案同樣回這句，不透露專案是否存在
    if not policy.enabled:
        return "此路由已由管理者停用"
    if method not in policy.methods:
        return f"此路由不允許 {method} 方法"
    if target.is_write and user.account_type != AccountType.ADMIN:
        return "寫入 FHIR 資料需要 Admin 權限"
    return None


def _mailer(request: Request):
    state = request.app.state
    if not hasattr(state, "mailer"):
        state.mailer = traffic.notifier_from_env()
    return state.mailer


# ---------- 上游回應結果（G1-17） ----------
# forward-auth 在請求送到 HAPI「之前」判斷權限並寫稽核（fhir.gateway.access），看不到 HAPI 的回應：
# 格式錯誤被 HAPI 擋下（422）時，稽核只有一筆「成功」。Gateway 的 fhir-rest 路由另以 http-logger 把每個請求的
# 結果（狀態碼；4xx／5xx 時附回應本文）送到 POST /authz/fhir-result，這裡對「已授權、但上游回 4xx／5xx」的請求
# 補一筆 fhir.gateway.response：結果 rejected（4xx，資料被拒）或 failed（5xx），內容記狀態碼、中文原因與
# OperationOutcome 的 error 原文。2xx 不另記（授權那一筆就是成功）；forward-auth 拒絕的（沒到上游）也不另記。
RESPONSE_ACTION = "fhir.gateway.response"
RESPONSE_MATCH_WINDOW = timedelta(minutes=10)   # 回應要對得到這段時間內、同一人同一路徑「已授權」的存取紀錄


def _header(headers: dict, name: str) -> str:
    for key, value in (headers or {}).items():
        if str(key).lower() == name:
            return str(value[0] if isinstance(value, list) and value else value)
    return ""


def record_response(session: Session, entry: dict) -> AuditLog | None:
    """一筆 http-logger 紀錄 → 需要時寫 fhir.gateway.response。回傳寫入的稽核（沒寫回 None）。呼叫端負責 commit。"""
    if not isinstance(entry, dict) or entry.get("route_id") not in (None, FHIR_ROUTE):
        return None
    request, response = entry.get("request") or {}, entry.get("response") or {}
    try:
        status = int(response.get("status") or 0)
    except (TypeError, ValueError):
        return None
    if status < 400:
        return None
    actor = _header(request.get("headers") or {}, "x-user")
    upstream = entry.get("upstream")
    if not actor or not upstream:        # forward-auth 已拒絕（沒有送到 HAPI）：拒絕那一筆已在授權時記過
        return None
    method, uri = str(request.get("method") or "GET").upper(), str(request.get("uri") or "")
    target = match_fhir(uri, method)
    if target is None:
        return None
    full = (f"project:{target.project_id}/" + target.path)[:128]
    authorized = session.scalar(select(AuditLog.id).where(
        AuditLog.action == traffic.ACCESS_ACTION, AuditLog.actor == actor, AuditLog.target == full,
        AuditLog.result == "success", AuditLog.at >= utcnow() - RESPONSE_MATCH_WINDOW).limit(1))
    if authorized is None:               # 對不到授權紀錄：不是 Gateway 剛放行的請求，不採信
        log.warning("FHIR 回應結果對不到授權紀錄，略過：%s %s %s", actor, method, full)
        return None
    explained = outcome.summarize(status, response.get("body"))
    return record(session, actor=actor, category=AuditCategory.DATA_EXCHANGE, action=RESPONSE_ACTION,
                  target=full, result="rejected" if status < 500 else "failed",
                  source_ip=str(entry.get("client_ip") or "") or None,
                  detail={"project_id": target.project_id, "method": method, "path": target.path[:512],
                          "status": status, "reason": explained["summary"], "issues": explained["issues"],
                          "access_id": authorized})
