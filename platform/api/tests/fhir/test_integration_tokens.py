"""整合用權杖（服務帳號）：Admin 建立、綁專案、只能用勾選的寫入端點、可不過期、可限來源 IP、可撤銷、全程稽核。"""
from datetime import timedelta

import pytest
from sqlalchemy import select

from app.integration_tokens import IntegrationToken
from app.models import AuditLog, utcnow
from app.permissions import Role

URL = "/api/admin/integration-tokens"


@pytest.fixture
def p1(make_project):
    return make_project("P1-hif")


@pytest.fixture
def p2(make_project):
    return make_project("P2-hif")


@pytest.fixture
def make(client, admin):
    def _make(project, channels=("hl7v2",), **extra):
        body = {"name": extra.pop("name", "介面引擎"), "project_id": project.id, "channels": list(channels), **extra}
        response = client.post(URL, headers=admin, json=body)
        assert response.status_code == 201, response.text
        return response.json()["token"], response.json()["integration_token"]
    return _make


def bearer(raw, ip=None):
    return {"Authorization": f"Bearer {raw}", **({"X-Forwarded-For": ip} if ip else {})}


def hl7(client, project, headers, message):
    return client.post(f"/api/projects/{project.id}/fhir/hl7v2", headers={**headers, "Content-Type": "text/plain"},
                       content=message)


def test_admin_creates_token_raw_shown_once_hash_stored(client, admin, make, p1, session):
    raw, out = make(p1, days=None, note="院方介面引擎")
    assert raw.startswith("fji_") and out["prefix"] == raw[:8] and out["expires_at"] is None
    assert out["status"] == "active" and out["project_name"] == "P1-hif" and out["channels"] == ["hl7v2"]
    stored = session.scalars(select(IntegrationToken)).one()
    assert raw not in (stored.token_hash, stored.prefix)
    listed = client.get(URL, headers=admin).json()
    assert "token" not in listed["tokens"][0] and {c["key"] for c in listed["channels"]} >= {"hl7v2", "vitals", "stow"}
    audit = session.scalars(select(AuditLog).where(AuditLog.action == "integration_token_create")).one()
    assert audit.detail["prefix"] == raw[:8] and raw not in str(audit.detail)


def test_only_interactive_admin_manages_tokens(client, admin, add_user, member, p1, make):
    pi = member(p1, "pi01", Role.PRINCIPAL_INVESTIGATOR)
    body = {"name": "x", "project_id": p1.id, "channels": ["hl7v2"]}
    assert client.post(URL, headers=pi, json=body).status_code == 403
    assert client.get(URL, headers=pi).status_code == 403
    raw, _ = make(p1)
    assert client.get(URL, headers=bearer(raw)).status_code == 403   # 整合用權杖不能管理權杖


@pytest.mark.parametrize("body, field", [
    ({"channels": []}, "channels"), ({"channels": ["admin"]}, "channels"), ({"days": 0}, "days"),
    ({"allowed_sources": ["his.hosp"]}, "allowed_sources"), ({"allowed_sources": ["10.0.0.0/8"]}, "allowed_sources"),
    ({"name": ""}, "name"), ({"project_id": 999}, "project_id"),
])
def test_create_validation(client, admin, p1, body, field):
    payload = {"name": "x", "project_id": p1.id, "channels": ["hl7v2"], **body}
    response = client.post(URL, headers=admin, json=payload)
    assert response.status_code == 422 and response.json()["detail"]["errors"][0]["field"] == field


def test_token_sends_hl7_to_its_project_and_is_audited(client, admin, make, p1, fhir, hl7_messages, session):
    raw, out = make(p1, days=None)
    response = hl7(client, p1, bearer(raw), hl7_messages[0])
    assert response.status_code == 201, response.text
    assert response.json()["actor"] == "integration:介面引擎"
    audit = session.scalars(select(AuditLog).where(AuditLog.action == "fhir.hl7v2.receive")).one()
    assert audit.actor == "integration:介面引擎" and audit.detail["api_token"] == raw[:8]
    used = client.get(URL, headers=admin).json()["tokens"][0]
    assert used["last_used_at"] is not None


def test_token_boundaries(client, make, p1, p2, fhir, hl7_messages, vitals, session):
    raw, _ = make(p1, channels=("hl7v2",))
    # 別的專案、沒勾的端點：403，並留下 denied 稽核
    assert hl7(client, p2, bearer(raw), hl7_messages[0]).status_code == 403
    assert client.post(f"/api/projects/{p1.id}/fhir/vitals", headers=bearer(raw), json=vitals[0]).status_code == 403
    denied = session.scalars(select(AuditLog).where(AuditLog.action == "integration_token_denied")).all()
    assert [a.result for a in denied] == ["denied", "denied"] and all(a.actor == "integration:介面引擎" for a in denied)
    # 讀取端點、管理區、個人資料：一律拒絕（403），訊息說明只能呼叫送入端點，並留下 denied 稽核
    for path in (f"/api/projects/{p1.id}/fhir/runs", f"/api/projects/{p1.id}/fhir/sources", "/api/me",
                 "/api/admin/users"):
        r = client.get(path, headers=bearer(raw))
        assert r.status_code == 403, path
        assert r.json()["detail"] == {"code": "integration_token_rejected",
                                      "message": "整合用權杖只能呼叫送入端點，不能讀取資料"}, path
    r = client.post(f"/api/projects/{p1.id}/fhir/sources", headers=bearer(raw),
                    json={"name": "x", "kind": "csv", "content": "a\n1\n"})
    assert r.status_code == 403 and "只能呼叫送入端點" in r.json()["detail"]["message"]
    assert fhir.tenants() == []
    denied = session.scalars(select(AuditLog).where(AuditLog.action == "integration_token_denied")).all()
    assert len(denied) == 7 and denied[-1].detail["reason"] == "整合用權杖只能呼叫送入端點，不能讀取資料"
    assert "登入已失效" not in r.text


def test_reading_with_invalid_revoked_expired_or_wrong_ip_token(client, admin, make, p1, session):
    """讀取端點：身分不成立的照實說原因（401）；來源 IP 不符也不能讀（403，同樣是只能送入）。"""
    path = f"/api/projects/{p1.id}/fhir/sources"
    msg = lambda r: r.json()["detail"]["message"]  # noqa: E731
    r = client.get(path, headers=bearer("fji_not-a-token"))
    assert (r.status_code, msg(r)) == (401, "整合用權杖無效")
    raw, out = make(p1)
    client.post(f"{URL}/{out['id']}/revoke", headers=admin)
    r = client.get(path, headers=bearer(raw))
    assert (r.status_code, msg(r)) == (401, "整合用權杖已撤銷")
    raw2, out2 = make(p1, name="短期", days=30)
    token = session.get(IntegrationToken, out2["id"])
    token.expires_at = utcnow() - timedelta(seconds=1)
    session.commit()
    r = client.get(path, headers=bearer(raw2))
    assert (r.status_code, msg(r)) == (401, "整合用權杖已過期")
    raw3, _ = make(p1, name="限 IP", allowed_sources=["10.20.30.40"])
    r = client.get(path, headers=bearer(raw3, "10.99.0.1"))
    assert (r.status_code, msg(r)) == (403, "整合用權杖只能呼叫送入端點，不能讀取資料")


def test_unknown_revoked_expired(client, admin, make, p1, fhir, hl7_messages, session):
    assert hl7(client, p1, bearer("fji_not-a-token"), hl7_messages[0]).status_code == 401
    raw, out = make(p1)
    assert client.post(f"{URL}/{out['id']}/revoke", headers=admin).json()["status"] == "revoked"
    assert hl7(client, p1, bearer(raw), hl7_messages[0]).status_code == 401
    raw2, out2 = make(p1, name="短期", days=30)
    token = session.get(IntegrationToken, out2["id"])
    token.expires_at = utcnow() - timedelta(seconds=1)
    session.commit()
    response = hl7(client, p1, bearer(raw2), hl7_messages[0])
    assert response.status_code == 401 and "過期" in response.json()["detail"]["message"]
    actions = [a.action for a in session.scalars(select(AuditLog).where(AuditLog.action.like("integration_token%")))]
    assert actions.count("integration_token_denied") == 3 and "integration_token_revoke" in actions


def test_source_ip_allowlist(client, make, p1, fhir, hl7_messages):
    raw, _ = make(p1, allowed_sources=["10.20.30.40", "10.20.31.0/24"])
    r = hl7(client, p1, bearer(raw, "10.99.0.1"), hl7_messages[0])
    assert r.status_code == 403 and r.json()["detail"]["message"] == "來源 10.99.0.1 不在這張整合用權杖允許的位址內"
    assert hl7(client, p1, bearer(raw, "10.20.30.40"), hl7_messages[0]).status_code == 201
    assert hl7(client, p1, bearer(raw, "10.20.31.7"), hl7_messages[1]).status_code == 201


def test_vitals_and_run_channels(client, admin, make, p1, fhir, vitals, hl7_messages):
    raw, _ = make(p1, channels=("hl7v2", "vitals"))
    assert hl7(client, p1, bearer(raw), hl7_messages[0]).status_code == 201
    reading = {**vitals[0], "patient_id": "SYN-42-0001"}
    assert client.post(f"/api/projects/{p1.id}/fhir/vitals", headers=bearer(raw), json=reading).status_code == 201
    assert client.post(f"/api/projects/{p1.id}/fhir/runs", headers=bearer(raw),
                       json={"source_id": 1, "mapping_id": 1}).status_code == 403


def test_stow_channel(app, client, make, p1):
    app.state.orthanc = object()   # 不會用到：內容格式先被擋下
    raw, _ = make(p1, channels=("stow",))
    url = f"/api/projects/{p1.id}/imaging/dicomweb/studies"
    # 通過權杖檢查後才看內容：錯的 Content-Type 回 415（代表權杖被接受）
    assert client.post(url, headers={**bearer(raw), "Content-Type": "text/plain"}, content=b"x").status_code == 415
    raw2, _ = make(p1, name="只有 HL7", channels=("hl7v2",))
    assert client.post(url, headers={**bearer(raw2), "Content-Type": "text/plain"}, content=b"x").status_code == 403


def test_login_and_personal_token_still_follow_old_rules(client, admin, member, p1, fhir, hl7_messages):
    assert hl7(client, p1, admin, hl7_messages[0]).status_code == 201
    ra = member(p1, "ra01")
    assert hl7(client, p1, ra, hl7_messages[1]).status_code == 403     # 非 Admin 仍不能寫
