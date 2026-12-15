"""G1-17／G1-21：格式錯誤的 FHIR 資料被 HAPI 擋下（422）時，稽核要記「已拒絕」與中文原因。

Gateway 的 forward-auth 在送到 HAPI 之前就寫了「授權成功」；回應結果由 APISIX http-logger 回報到
POST /authz/fhir-result，對得到授權紀錄的 4xx／5xx 另記一筆 fhir.gateway.response。"""
import json

from sqlalchemy import select

from app.fhir import outcome, traffic
from app.models import AuditLog

HAPI_422 = {
    "resourceType": "OperationOutcome",
    "issue": [
        {"severity": "error", "code": "processing",
         "diagnostics": "Unknown code 'http://hl7.org/fhir/administrative-gender#woman' for in-memory expansion of "
                        "ValueSet 'http://hl7.org/fhir/ValueSet/administrative-gender'",
         "location": ["Patient.gender"], "expression": ["Patient.gender"]},
        {"severity": "error", "code": "processing", "diagnostics": "Not a valid date format: '1980-13-45'",
         "location": ["Patient.birthDate"]},
        {"severity": "warning", "code": "processing",
         "diagnostics": "Constraint failed: dom-6: 'A resource should have narrative for robust management'"},
    ],
}


def check(client, headers, uri, method):
    return client.get("/authz/check", headers={**headers, "X-Forwarded-Uri": uri, "X-Forwarded-Method": method,
                                               "X-Forwarded-For": "203.0.113.7"})


def log_entry(uri, method, status, *, user="admin01", body=None, upstream="10.42.0.18:8080"):
    """APISIX http-logger 的預設格式（節錄）。"""
    headers = {"host": "192.168.1.97", "content-type": "application/fhir+json"}
    if user:
        headers["x-user"] = user
    return {"route_id": "fhir-rest", "client_ip": "203.0.113.7", "upstream": upstream,
            "request": {"method": method, "uri": uri, "headers": headers},
            "response": {"status": status, **({"body": json.dumps(body)} if body is not None else {})}}


def responses(session):
    return list(session.scalars(select(AuditLog).where(AuditLog.action == "fhir.gateway.response")
                                .order_by(AuditLog.id)))


def test_outcome_summary_in_chinese_keeps_errors_only():
    s = outcome.summarize(422, json.dumps(HAPI_422))
    assert s["summary"] == ("資料內容不符合 FHIR 規格：性別「woman」不是標準代碼（只能是 male、female、other、unknown）；"
                            "生日「1980-13-45」不是存在的日期或格式錯誤（應為 YYYY-MM-DD）")
    assert [i["severity"] for i in s["issues"]] == ["error", "error"]          # dom-6 warning 不記
    assert "administrative-gender#woman" in s["issues"][0]["diagnostics"]      # 原文留給資訊人員
    assert outcome.summarize(500, "<html>oops</html>") == {"summary": "FHIR 伺服器內部錯誤", "issues": []}
    assert outcome.summarize(400, {"resourceType": "OperationOutcome", "issue": [
        {"severity": "error", "diagnostics": "HAPI-0450: Failed to parse request body as JSON resource."}]}
    )["summary"] == "請求格式錯誤：內容不是正確的 FHIR JSON（無法解析）"
    assert outcome.summarize(422, {"resourceType": "OperationOutcome", "issue": [
        {"severity": "error", "diagnostics": "Something new"}]})["summary"] == "資料內容不符合 FHIR 規格：FHIR 伺服器拒絕：Something new"


def test_rejected_write_is_audited_with_reason(client, session, admin, make_project):
    p1 = make_project("P1")
    ok_uri, bad_uri = f"/fhir/projects/{p1.id}/Patient", f"/fhir/projects/{p1.id}/Patient"
    assert check(client, admin, ok_uri, "POST").status_code == 200
    assert check(client, admin, bad_uri, "POST").status_code == 200
    batch = [log_entry(ok_uri, "POST", 201), log_entry(bad_uri, "POST", 422, body=HAPI_422)]
    assert client.post("/authz/fhir-result", json=batch).status_code == 204
    [row] = responses(session)
    assert (row.actor, row.result, row.target, row.category) == ("admin01", "rejected", f"project:{p1.id}/Patient",
                                                                 "data_exchange")
    assert row.detail["status"] == 422 and row.detail["project_id"] == p1.id
    assert row.detail["reason"].startswith("資料內容不符合 FHIR 規格：性別「woman」")
    assert row.source_ip == "203.0.113.7"
    # 單筆（batch_max_size=1 時 http-logger 送物件而不是陣列）、5xx 記 failed
    client.post("/authz/fhir-result", json=log_entry(bad_uri, "POST", 503))
    assert [r.result for r in responses(session)] == ["rejected", "failed"]


def test_unmatched_or_denied_results_are_ignored(client, session, admin, make_project, add_user):
    p1 = make_project("P1")
    uri = f"/fhir/projects/{p1.id}/Patient"
    # 沒有授權紀錄（不是 Gateway 剛放行的請求）→ 不採信
    client.post("/authz/fhir-result", json=log_entry(uri, "POST", 422, body=HAPI_422))
    # forward-auth 拒絕：沒有 X-User、沒有上游 → 拒絕已在授權時記過
    client.post("/authz/fhir-result", json=log_entry(uri, "POST", 403, user="", upstream=""))
    # 別的路由、不合法路徑、2xx
    client.post("/authz/fhir-result", json={**log_entry(uri, "POST", 422), "route_id": "api"})
    client.post("/authz/fhir-result", json=log_entry("/fhir/DEFAULT/Patient", "POST", 422))
    assert responses(session) == []
    assert session.scalars(select(AuditLog).where(AuditLog.action == traffic.ACCESS_ACTION)).all() == []


def test_result_endpoint_only_accepts_cluster_proxies(client, monkeypatch):
    monkeypatch.setenv("TRUSTED_PROXY_CIDRS", "10.42.0.0/16")
    from fastapi.testclient import TestClient
    outside = TestClient(client.app, client=("198.51.100.9", 5000))
    assert outside.post("/authz/fhir-result", json=[]).status_code == 403
    inside = TestClient(client.app, client=("10.42.0.68", 5000))
    assert inside.post("/authz/fhir-result", json=[]).status_code == 204
