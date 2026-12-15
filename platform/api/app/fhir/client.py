"""FHIR 伺服器介面。平台只經由這個介面讀寫 FHIR 資料。

- InMemoryFhir：記憶體版，語意與 HAPI 相同的部分——租戶隔離、條件式 upsert、條件式參照、
  Transaction 整批成功或整批不寫；可注入中斷（fail_after_entries、offline）供原子性測試。
- HttpFhir：HAPI FHIR JPA Server（URL 式多租戶：/fhir/{tenant}/...，tenant＝專案編號）。

delete_tenant：刪專案時清掉該租戶的所有資料（由 app.project_cleanup 在 commit 後呼叫，失敗會重試）。
"""
import copy
import logging
import os
import re
import time
from collections.abc import Callable, Mapping
from typing import Protocol

import httpx

from app.fhir.resources import SUPPORTED_TYPES, validate as validate_resource

log = logging.getLogger(__name__)

_CONDITION = re.compile(r"^(?P<type>[A-Za-z]+)\?identifier=(?P<system>[^|&]+)\|(?P<value>[^&]+)"
                        r"(?:&_tag=(?P<tag_system>[^|&]+)\|(?P<tag_code>[^&]+))?$")


class FhirError(Exception):
    """FHIR 伺服器拒絕請求（資料問題）。"""

    def __init__(self, message: str, status: int | None = None):
        super().__init__(message)
        self.message = message
        self.status = status


class FhirUnavailable(FhirError):
    """連不上、逾時或連線中斷。寫入結果未知時也用這個：呼叫端要以查詢確認。"""


class FhirClient(Protocol):
    def ensure_tenant(self, tenant: int) -> None: ...
    def transaction(self, tenant: int, bundle: dict) -> list[dict]: ...
    def search(self, tenant: int, resource_type: str, params: Mapping[str, str] | None = None, *,
               count: int = 50, offset: int = 0) -> tuple[int, list[dict]]: ...
    def count(self, tenant: int, resource_type: str) -> int: ...
    def validate(self, tenant: int, resource: dict) -> list[str]: ...
    def delete_tenant(self, tenant: int) -> int: ...
    def capability_statement(self, tenant: int) -> dict: ...


def parse_condition(url: str) -> tuple[str, str, str] | None:
    m = _CONDITION.match(url)
    return (m["type"], m["system"], m["value"]) if m else None


def _condition_tag(url: str) -> tuple[str, str] | None:
    m = _CONDITION.match(url)
    return (m["tag_system"], m["tag_code"]) if m and m["tag_system"] else None


def _has_tag(resource: dict, tag: tuple[str, str]) -> bool:
    return any((t.get("system"), t.get("code")) == tag for t in (resource.get("meta") or {}).get("tag") or [])


def _matches_identifier(resource: dict, system: str, value: str) -> bool:
    return any(i.get("system") == system and i.get("value") == value for i in resource.get("identifier") or [])


def _walk_references(node, visit) -> None:
    if isinstance(node, dict):
        for key, value in node.items():
            if key == "reference" and isinstance(value, str):
                node[key] = visit(value)
            else:
                _walk_references(value, visit)
    elif isinstance(node, list):
        for item in node:
            _walk_references(item, visit)


class InMemoryFhir:
    def __init__(self):
        self._tenants: dict[int, dict[str, dict[str, dict]]] = {}
        self._next_id = 1000
        self.offline = False
        self.fail_after_entries: int | None = None   # 處理到第 n 個 entry 後模擬連線中斷（只生效一次）
        self.transactions = 0

    # --- 測試用 ---
    def tenants(self) -> list[int]:
        return sorted(self._tenants)

    def all(self, tenant: int, resource_type: str) -> list[dict]:
        return list(self._tenants.get(tenant, {}).get(resource_type, {}).values())

    # --- FhirClient ---
    def _check_online(self) -> None:
        if self.offline:
            raise FhirUnavailable("FHIR 服務無法連線")

    def ensure_tenant(self, tenant: int) -> None:
        self._check_online()
        self._tenants.setdefault(tenant, {})

    def capability_statement(self, tenant: int) -> dict:
        """模擬 HAPI 8：網址是伺服器快取的內部位址，不分租戶。implementation.url 不含租戶；
        operation 的 definition 含第一個呼叫端的租戶（可能是別的專案），例如 …/fhir/3/OperationDefinition/…。"""
        self._check_online()
        cached = "http://hapi:8080/fhir/3"
        return {"resourceType": "CapabilityStatement", "status": "active", "fhirVersion": "4.0.1",
                "implementation": {"description": "HAPI FHIR R4 Server", "url": "http://hapi:8080/fhir"},
                "rest": [{"mode": "server",
                          "resource": [{"type": t, **({"operation": [{
                              "name": "everything",
                              "definition": f"{cached}/OperationDefinition/Patient-i-everything"}]}
                              if t == "Patient" else {})} for t in sorted(SUPPORTED_TYPES)],
                          "operation": [{"name": "everything",
                                         "definition": f"{cached}/OperationDefinition/Patient-i-everything"},
                                        {"name": "validate",
                                         "definition": "http://hapi:8080/fhir/OperationDefinition/Resource-t-validate"}],
                          "searchParam": [{"name": "_id", "type": "token",
                                           "definition": "http://hl7.org/fhir/SearchParameter/Resource-id"}]}]}

    def _store(self, tenant: int) -> dict[str, dict[str, dict]]:
        if tenant not in self._tenants:
            raise FhirError(f"租戶 {tenant} 不存在", 404)
        return self._tenants[tenant]

    def transaction(self, tenant: int, bundle: dict) -> list[dict]:
        self._check_online()
        if bundle.get("resourceType") != "Bundle" or bundle.get("type") != "transaction":
            raise FhirError("只接受 Bundle(type=transaction)", 400)
        work = copy.deepcopy(self._store(tenant))   # 全部成功才換回去
        next_id = self._next_id
        results: list[dict] = []
        touched: list[dict] = []
        seen: set[str] = set()
        for index, entry in enumerate(bundle.get("entry") or []):
            if self.fail_after_entries is not None and index >= self.fail_after_entries:
                self.fail_after_entries = None
                raise FhirUnavailable("連線在寫入中途中斷")
            resource = copy.deepcopy(entry.get("resource") or {})
            request = entry.get("request") or {}
            condition = parse_condition(request.get("url", ""))
            if request.get("method") != "PUT" or condition is None or condition[0] != resource.get("resourceType"):
                raise FhirError(f"entry[{index}] 只支援條件式 PUT {{type}}?identifier=system|value", 400)
            if request["url"] in seen:
                raise FhirError(f"entry[{index}] 與同一個 Transaction 內的其他 entry 條件相同", 400)
            seen.add(request["url"])
            tag = _condition_tag(request["url"])
            if tag is not None and not _has_tag(resource, tag):
                raise FhirError(f"entry[{index}] 資源沒有條件裡的標籤 {tag[0]}|{tag[1]}", 400)
            issues = validate_resource({k: v for k, v in resource.items() if k != "meta"})
            if issues:
                raise FhirError(f"entry[{index}] 驗證不通過：{'；'.join(issues)}", 422)
            kind, system, value = condition
            bucket = work.setdefault(kind, {})
            matches = [rid for rid, r in bucket.items() if _matches_identifier(r, system, value)]
            if len(matches) > 1:
                raise FhirError(f"entry[{index}] 條件符合多筆資源", 412)
            if matches:
                rid, status = matches[0], "200 OK"
                version = int(bucket[rid]["meta"]["versionId"]) + 1
            else:
                rid, status, version = str(next_id), "201 Created", 1
                next_id += 1
            resource["id"] = rid
            resource["meta"] = {**(resource.get("meta") or {}), "versionId": str(version)}
            bucket[rid] = resource
            touched.append(resource)
            results.append({"status": status, "location": f"{kind}/{rid}/_history/{version}"})

        def resolve(reference: str) -> str:
            condition = parse_condition(reference)
            if condition is None:
                return reference
            kind, system, value = condition
            tag = _condition_tag(reference)
            found = [rid for rid, r in work.get(kind, {}).items()
                     if _matches_identifier(r, system, value) and (tag is None or _has_tag(r, tag))]
            if len(found) != 1:
                raise FhirError(f"條件式參照 {reference} 找不到唯一的資源", 404)
            return f"{kind}/{found[0]}"

        for resource in touched:
            _walk_references(resource, resolve)
        self._tenants[tenant] = work
        self._next_id = next_id
        self.transactions += 1
        return results

    def search(self, tenant, resource_type, params=None, *, count=50, offset=0):
        self._check_online()
        rows = list(self._store(tenant).get(resource_type, {}).values())
        for key, value in (params or {}).items():
            if key == "identifier":
                system, _, ident = value.partition("|")
                rows = [r for r in rows if _matches_identifier(r, system, ident)]
            elif key in ("subject", "patient"):
                target = value if "/" in value else f"Patient/{value}"
                rows = [r for r in rows if (r.get("subject") or {}).get("reference") == target]
            elif key == "_id":
                rows = [r for r in rows if r["id"] == value]
            else:
                raise FhirError(f"不支援的查詢參數 {key}", 400)
        rows.sort(key=lambda r: int(r["id"]))
        return len(rows), copy.deepcopy(rows[offset:offset + count])

    def count(self, tenant, resource_type):
        self._check_online()
        return len(self._store(tenant).get(resource_type, {}))

    def validate(self, tenant, resource):
        self._check_online()
        self._store(tenant)
        return validate_resource(resource)

    def delete_tenant(self, tenant):
        """刪除租戶與它的所有資源，回傳刪除的資源數；租戶不存在視為已清空。"""
        self._check_online()
        removed = self._tenants.pop(tenant, {})
        return sum(len(rows) for rows in removed.values())


def _outcome_errors(body) -> list[str]:
    if not isinstance(body, dict):
        return []
    return [i.get("diagnostics") or (i.get("details") or {}).get("text") or i.get("code", "")
            for i in body.get("issue") or [] if i.get("severity") in ("error", "fatal")]


# HAPI 常見錯誤碼 → 使用者看得懂的說明；原始訊息放在括號裡，給資訊人員查。
_MATCH_URL = re.compile(r'Invalid match URL "(?P<url>[^"]+)"')


def _match_target(diagnostic: str) -> tuple[str, str]:
    """從 HAPI 的 match URL 取出資源類型與識別碼值（例：Patient、SYN-ZZ-9999）。"""
    found = _MATCH_URL.search(diagnostic)
    if not found:
        return "", ""
    url = found.group("url")
    kind = url.split("?", 1)[0]
    value = ""
    ident = re.search(r"identifier=(?:[^|&]*\|)?(?P<value>[^&]+)", url)
    if ident:
        value = ident.group("value")
    return kind, value


def explain_error(diagnostic: str) -> str:
    text = (diagnostic or "").strip()
    code = re.match(r"HAPI-(\d+)", text)
    if not code:
        return text
    kind, value = _match_target(text)
    what = f"{kind or '資源'}" + (f"（識別碼 {value}）" if value else " ")
    if code.group(1) == "1091":
        return f"參照的 {what}在這個專案的 FHIR 資料中不存在，整批未寫入；請先轉入被參照的資料再重新執行（{text}）"
    if code.group(1) == "1092":
        return f"參照的 {what}對到多筆資料，無法判斷要參照哪一筆，整批未寫入（{text}）"
    from app.fhir.outcome import explain_issue    # 常見的格式錯誤（性別代碼、日期…）先給中文原因
    reason = explain_issue({"diagnostics": text})
    if reason.startswith("FHIR 伺服器拒絕"):
        return f"FHIR 伺服器拒絕這批資料（{text}）"
    return f"FHIR 伺服器拒絕這批資料：{reason}（{text}）"


# 刪除租戶時最後才刪的型別（常被其他資源參照）；其他型別先刪
_REFERENCED_LAST = ("Encounter", "EpisodeOfCare", "Group", "Device", "Location", "PractitionerRole", "Practitioner",
                    "Organization", "Patient")


class _MissingPartition(Exception):
    pass


def _missing_partition(response: httpx.Response) -> bool:
    return response.status_code in (400, 404) and "is not valid" in " ".join(
        _outcome_errors(HttpFhir._json(response)))


# HAPI 驗證基本型別（dateTime、uri…）的 regex 有固定 500 毫秒上限（org.hl7.fhir.utilities.regex.RegexTimeout，
# 每次另開執行緒、不能設定）。HAPI 剛擴充的新份數還在暖機、或 CPU 被限流時，偶爾會超過而拒絕整批（資料本身沒問題）。
# Transaction 是全有全無，條件式 PUT 重送也不會重複建立，所以這類錯誤自動重送整批。
_TRANSIENT_MARKERS = ("Regex evaluation timed out",)


def _transient(response: httpx.Response) -> bool:
    if response.status_code < 400:
        return False
    text = " ".join(_outcome_errors(HttpFhir._json(response))) or response.text[:2000]
    return any(marker in text for marker in _TRANSIENT_MARKERS)


class HttpFhir:
    def __init__(self, base_url: str, *, timeout: float = 30.0, transport: httpx.BaseTransport | None = None,
                 delete_batch: int = 500, transient_retries: int = 3, retry_delay: float = 2.0,
                 sleep: Callable[[float], None] = time.sleep):
        self._delete_batch = delete_batch
        self._transient_retries = max(0, transient_retries)
        self._retry_delay = max(0.0, retry_delay)
        self._sleep = sleep
        self.retried = 0          # 最近一次 transaction 重送的次數（給執行紀錄與測試）
        self._client_args = dict(base_url=base_url.rstrip("/"), timeout=timeout, transport=transport,
                                 headers={"Accept": "application/fhir+json",
                                          "Cache-Control": "no-cache"})   # 不用 HAPI 的搜尋結果快取
        self._http = httpx.Client(**self._client_args)
        self._tenants: set[int] = set()

    def _reconnect(self) -> None:
        """重送前換新連線：hapi 是 headless Service，新連線重新查 DNS（CoreDNS loadbalance 會輪替順序），
        通常會換到另一份已暖機的 HAPI，不會一直卡在剛擴充、還在暖機的那一份。"""
        old, self._http = self._http, httpx.Client(**self._client_args)
        old.close()

    def _send(self, method: str, url: str, **kwargs) -> httpx.Response:
        try:
            return self._http.request(method, url, **kwargs)
        except httpx.TimeoutException:
            raise FhirUnavailable("FHIR 服務回應逾時")
        except httpx.TransportError:
            raise FhirUnavailable("FHIR 服務無法連線")

    @staticmethod
    def _json(response: httpx.Response):
        try:
            return response.json()
        except ValueError:
            return None

    def _fail(self, response: httpx.Response) -> FhirError:
        if response.status_code >= 500:
            return FhirUnavailable(f"FHIR 服務錯誤（HTTP {response.status_code}）", response.status_code)
        errors = [explain_error(e) for e in _outcome_errors(self._json(response))]
        return FhirError("；".join(errors) or f"FHIR 服務拒絕請求（HTTP {response.status_code}）",
                         response.status_code)

    def ensure_tenant(self, tenant: int) -> None:
        if tenant in self._tenants:
            return
        body = {"resourceType": "Parameters", "parameter": [
            {"name": "id", "valueInteger": tenant}, {"name": "name", "valueCode": str(tenant)}]}
        response = self._send("POST", "/DEFAULT/$partition-management-create-partition", json=body,
                              headers={"Content-Type": "application/fhir+json"})
        if response.status_code >= 300:
            errors = " ".join(_outcome_errors(self._json(response)))
            if "already defined" not in errors and "already exists" not in errors and "HAPI-1309" not in errors:
                raise self._fail(response)
        self._tenants.add(tenant)

    def transaction(self, tenant: int, bundle: dict) -> list[dict]:
        self.retried = 0
        response = self._send("POST", f"/{tenant}", json=bundle, headers={"Content-Type": "application/fhir+json"})
        while _transient(response) and self.retried < self._transient_retries:
            self.retried += 1
            delay = self._retry_delay * (2 ** (self.retried - 1))     # 2、4、8 秒：讓新份數暖機
            log.warning("FHIR transaction 遇到暫時性錯誤（HTTP %s），%.0f 秒後重送整批（第 %d 次）",
                        response.status_code, delay, self.retried)
            self._sleep(delay)
            self._reconnect()
            response = self._send("POST", f"/{tenant}", json=bundle,
                                  headers={"Content-Type": "application/fhir+json"})
        if response.status_code >= 300:
            if _transient(response):
                raise FhirError(f"FHIR 服務忙碌，重試 {self.retried} 次仍未完成，整批未寫入；請稍後再執行一次"
                                f"（{'；'.join(_outcome_errors(self._json(response)))[:300]}）", response.status_code)
            raise self._fail(response)
        body = self._json(response) or {}
        return [{"status": e.get("response", {}).get("status", ""),
                 "location": e.get("response", {}).get("location", "")} for e in body.get("entry") or []]

    def capability_statement(self, tenant: int) -> dict:
        response = self._send("GET", f"/{tenant}/metadata")
        if response.status_code >= 300:
            raise self._fail(response)
        body = self._json(response)
        if not isinstance(body, dict) or body.get("resourceType") != "CapabilityStatement":
            raise FhirUnavailable("FHIR 服務回傳的 CapabilityStatement 格式不正確")
        return body

    def search(self, tenant, resource_type, params=None, *, count=50, offset=0):
        query = {**(params or {}), "_count": str(count), "_offset": str(offset), "_total": "accurate",
                 "_sort": "_id"}
        response = self._send("GET", f"/{tenant}/{resource_type}", params=query)
        if response.status_code >= 300:
            raise self._fail(response)
        body = self._json(response) or {}
        rows = [e["resource"] for e in body.get("entry") or []
                if e.get("resource", {}).get("resourceType") == resource_type]
        return int(body.get("total", len(rows))), rows

    def count(self, tenant, resource_type):
        response = self._send("GET", f"/{tenant}/{resource_type}", params={"_summary": "count"})
        if response.status_code >= 300:
            raise self._fail(response)
        return int((self._json(response) or {}).get("total", 0))

    def validate(self, tenant, resource):
        response = self._send("POST", f"/{tenant}/{resource.get('resourceType')}/$validate", json=resource,
                              headers={"Content-Type": "application/fhir+json"})
        if response.status_code >= 500:
            raise self._fail(response)
        errors = _outcome_errors(self._json(response))
        if response.status_code >= 400 and not errors:
            errors = [f"FHIR 服務拒絕請求（HTTP {response.status_code}）"]
        return errors


    def delete_tenant(self, tenant: int) -> int:
        """刪專案時清掉租戶：刪除所有資源 → $expunge（實體刪除歷史版本）→ 刪除分割區。回傳刪除的資源數。

        資源型別取自該租戶的 CapabilityStatement，逐型別計數（系統層 _history 的總數有快取，不可靠）。
        以 Transaction 的 DELETE 分批刪除；HAPI 在 Transaction 結束時才檢查參照，同一批互相參照沒問題，
        跨批被擋（409）的留到下一輪。分割區不存在視為已清空。任何一步失敗都拋例外，由呼叫端重試。
        """
        response = self._send("GET", f"/{tenant}/metadata")
        if _missing_partition(response):
            self._tenants.discard(tenant)
            return 0
        if response.status_code >= 300:
            raise self._fail(response)
        types = [r.get("type") for rest in (self._json(response) or {}).get("rest") or []
                 for r in rest.get("resource") or [] if r.get("type")]
        order = {name: index for index, name in enumerate(_REFERENCED_LAST, start=1)}
        types.sort(key=lambda t: order.get(t, 0))
        deleted = 0
        while True:
            try:
                keys = [f"{t}/{rid}" for t in types for rid in self._live_ids(tenant, t)]
            except _MissingPartition:      # HAPI 的 metadata 不檢查分割區，第一次查詢才知道
                self._tenants.discard(tenant)
                return deleted
            if not keys:
                break
            progress, last_error = 0, None
            for start in range(0, len(keys), self._delete_batch):
                chunk = keys[start:start + self._delete_batch]
                bundle = {"resourceType": "Bundle", "type": "transaction",
                          "entry": [{"request": {"method": "DELETE", "url": key}} for key in chunk]}
                result = self._send("POST", f"/{tenant}", json=bundle,
                                    headers={"Content-Type": "application/fhir+json"})
                if result.status_code in (409, 412):      # 還被其他批次的資源參照：下一輪再刪
                    last_error = self._fail(result)
                    continue
                if result.status_code >= 300:
                    raise self._fail(result)
                progress += len(chunk)
            if progress == 0:
                raise FhirError(f"租戶 {tenant} 的資源無法刪除：{last_error.message if last_error else '沒有進度'}",
                                last_error.status if last_error else None)
            deleted += progress
        expunge = {"resourceType": "Parameters", "parameter": [
            {"name": "expungeDeletedResources", "valueBoolean": True},
            {"name": "expungePreviousVersions", "valueBoolean": True}]}
        response = self._send("POST", f"/{tenant}/$expunge", json=expunge,
                              headers={"Content-Type": "application/fhir+json"})
        if response.status_code >= 300:
            raise self._fail(response)
        body = {"resourceType": "Parameters", "parameter": [{"name": "id", "valueInteger": tenant}]}
        response = self._send("POST", "/DEFAULT/$partition-management-delete-partition", json=body,
                              headers={"Content-Type": "application/fhir+json"})
        if response.status_code >= 300 and "does not exist" not in " ".join(_outcome_errors(self._json(response))):
            raise self._fail(response)
        self._tenants.discard(tenant)
        return deleted

    def _live_ids(self, tenant: int, resource_type: str) -> list[str]:
        response = self._send("GET", f"/{tenant}/{resource_type}", params={"_summary": "count"})
        if _missing_partition(response):
            raise _MissingPartition()
        if response.status_code >= 300:
            raise self._fail(response)
        total = int((self._json(response) or {}).get("total", 0))
        ids: list[str] = []
        while len(ids) < total:
            response = self._send("GET", f"/{tenant}/{resource_type}",
                                  params={"_elements": "id", "_count": str(self._delete_batch),
                                          "_offset": str(len(ids)), "_sort": "_id"})
            if response.status_code >= 300:
                raise self._fail(response)
            page = [e["resource"]["id"] for e in (self._json(response) or {}).get("entry") or []
                    if e.get("resource", {}).get("resourceType") == resource_type]
            if not page:
                break
            ids.extend(page)
        return ids


def fhir_from_env(env: Mapping[str, str] = os.environ) -> FhirClient | None:
    """FHIR_URL 未設定時回 None（FHIR 端點回 503）。"""
    url = env.get("FHIR_URL", "").strip()
    if not url:
        return None
    return HttpFhir(url, timeout=float(env.get("FHIR_TIMEOUT_SECONDS", "30")),
                    transient_retries=int(env.get("FHIR_TRANSIENT_RETRIES", "3")),
                    retry_delay=float(env.get("FHIR_RETRY_DELAY_SECONDS", "2")))
