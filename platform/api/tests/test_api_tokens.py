"""個人 API 存取權杖：申請、使用範圍、到期、停用、刪除、移出專案即失效、PI 與 Admin 管理。"""
from datetime import timedelta

import pytest
from sqlalchemy import select

from app.models import ApiToken, AuditLog, Project, utcnow
from app.permissions import AccountType


@pytest.fixture
def world(client, add_user, session):
    _, admin = add_user("admin01", AccountType.ADMIN)
    p1, p2 = Project(name="P1"), Project(name="P2")
    session.add_all([p1, p2])
    session.commit()
    users = {}
    for name, role, project in [("pi01", "principal_investigator", p1), ("ra01", "research_assistant", p1),
                                ("vw01", "viewer", p1), ("pi02", "principal_investigator", p2)]:
        user, headers = add_user(name)
        assert client.put(f"/api/admin/projects/{project.id}/members/{user.id}", headers=admin,
                          json={"role": role}).status_code == 200
        users[name] = (user, headers)
    return {"admin": admin, "p1": p1.id, "p2": p2.id, **users}


def _create(client, headers, project_id, *, name="分析腳本", days=30, scope="read"):
    response = client.post("/api/me/api-tokens", headers=headers,
                           json={"project_id": project_id, "name": name, "days": days, "scope": scope})
    assert response.status_code == 201, response.text
    body = response.json()
    return body["token"], body["api_token"]


def _bearer(raw):
    return {"Authorization": f"Bearer {raw}"}


def test_create_shows_raw_once_and_stores_only_hash(client, world, session):
    _, ra = world["ra01"]
    raw, info = _create(client, ra, world["p1"])
    assert raw.startswith("fjp_") and len(raw) > 40
    assert info["prefix"] == raw[:8] and info["status"] == "active" and info["username"] == "ra01"
    stored = session.scalars(select(ApiToken)).one()
    assert raw not in (stored.token_hash, stored.prefix) and len(stored.token_hash) == 64
    listed = client.get("/api/me/api-tokens", headers=ra).json()
    assert "token" not in listed["tokens"][0] and listed["max_days"] == 90
    assert listed["day_choices"] == [1, 7, 30, 90] and listed["can_manage"] is False
    audit = session.scalars(select(AuditLog).where(AuditLog.action == "api_token_create")).one()
    assert audit.actor == "ra01" and audit.detail["prefix"] == info["prefix"] and raw not in str(audit.detail)

    assert len(info["prefix"]) == 8 and stored.prefix == info["prefix"]


def test_legacy_12_char_codes_are_shown_as_prefix_plus_4(client, world, session):
    """舊資料：資料庫與稽核存的是前 12 碼；清單與稽核查詢一律只顯示前綴＋4 碼，撤銷用 id。"""
    from app import api_tokens
    _, ra = world["ra01"]
    raw, info = _create(client, ra, world["p1"])
    stored = session.scalars(select(ApiToken)).one()
    stored.prefix = raw[:12]
    session.add(AuditLog(actor="ra01", category="account", action="api_token_legacy", target="api_token:x",
                         result="success", detail={"prefix": raw[:12], "api_token": raw[:12], "other": "keep"}))
    session.commit()
    listed = client.get("/api/me/api-tokens", headers=ra).json()["tokens"][0]
    assert listed["prefix"] == raw[:8]
    audit = client.get("/api/admin/audit", headers=world["admin"], params={"action": "api_token_legacy"}).json()
    detail = audit["items"][0]["detail"]
    assert detail == {"prefix": raw[:8], "api_token": raw[:8], "other": "keep"}
    assert api_tokens.mask_detail({"prefix": raw[:12], "api_token": "fji_abcdefgh", "other": "keep"}) == {
        "prefix": raw[:8], "api_token": "fji_abcd", "other": "keep"}
    assert client.delete(f"/api/api-tokens/{info['id']}", headers=ra).status_code == 204
    deleted = session.scalars(select(AuditLog).where(AuditLog.action == "api_token_delete")).one()
    assert deleted.detail["prefix"] == raw[:8]


@pytest.mark.parametrize("over, field", [
    ({"days": 0}, "days"), ({"days": 91}, "days"), ({"name": " "}, "name"), ({"scope": "admin"}, "scope"),
])
def test_create_validation(client, world, over, field):
    _, ra = world["ra01"]
    body = {"project_id": world["p1"], "name": "x", "days": 7, "scope": "read", **over}
    response = client.post("/api/me/api-tokens", headers=ra, json=body)
    assert response.status_code == 422 and response.json()["detail"]["errors"][0]["field"] == field


def test_max_days_is_configurable(client, world, monkeypatch):
    monkeypatch.setenv("API_TOKEN_MAX_DAYS", "180")
    _, ra = world["ra01"]
    assert client.get("/api/me/api-tokens", headers=ra).json()["day_choices"] == [1, 7, 30, 90, 180]
    _create(client, ra, world["p1"], days=180)


def test_cannot_create_for_project_you_are_not_in(client, world):
    _, ra = world["ra01"]
    response = client.post("/api/me/api-tokens", headers=ra,
                           json={"project_id": world["p2"], "name": "x", "days": 7, "scope": "read"})
    assert response.status_code == 403


def test_token_calls_project_api_with_owner_permissions(client, world):
    _, ra = world["ra01"]
    raw, _ = _create(client, ra, world["p1"])
    assert client.get(f"/api/projects/{world['p1']}/tabular/datasets", headers=_bearer(raw)).status_code == 200
    me = client.get("/api/me", headers=_bearer(raw)).json()
    assert me["username"] == "ra01"


@pytest.mark.parametrize("method, path, why", [
    ("get", "/api/projects/{p2}/tabular/datasets", "這張權杖不屬於這個專案"),
    ("get", "/api/admin/projects", "API 權杖只能呼叫所屬專案的 API"),
    ("get", "/api/me/api-tokens", "API 權杖只能呼叫所屬專案的 API"),
    ("post", "/api/projects/{p1}/tabular/window-aggregate/preview", "這張權杖是唯讀，只能用 GET 讀取"),
])
def test_read_token_scope_is_enforced(client, world, method, path, why):
    _, ra = world["ra01"]
    raw, _ = _create(client, ra, world["p1"])
    response = getattr(client, method)(path.format(p1=world["p1"], p2=world["p2"]), headers=_bearer(raw),
                                       **({"json": {}} if method == "post" else {}))
    assert response.status_code == 403 and response.json()["detail"]["message"] == why


def test_full_token_can_post_but_still_limited_by_role(client, world):
    _, vw = world["vw01"]
    raw, _ = _create(client, vw, world["p1"], scope="full")
    # 唯讀檢查過了，接著是角色權限：檢視者不能建立衍生資料集
    response = client.post(f"/api/projects/{world['p1']}/tabular/window-aggregate", headers=_bearer(raw),
                           json={"anchor_dataset_id": 1, "event_dataset_id": 2, "spec": {}, "name": "x"})
    assert response.status_code == 403 and "training" in str(response.json())


def test_token_cannot_create_tokens(client, world):
    _, ra = world["ra01"]
    raw, _ = _create(client, ra, world["p1"], scope="full")
    response = client.post("/api/me/api-tokens", headers=_bearer(raw),
                           json={"project_id": world["p1"], "name": "x", "days": 7})
    assert response.status_code == 403


def test_gateway_forward_auth_uses_original_request(client, world):
    _, pi = world["pi01"]
    raw, _ = _create(client, pi, world["p1"])
    ok = client.get("/authz/check", headers={**_bearer(raw), "X-Forwarded-Uri": f"/fhir/projects/{world['p1']}/Patient",
                                             "X-Forwarded-Method": "GET"})
    assert ok.status_code == 200
    write = client.get("/authz/check", headers={**_bearer(raw), "X-Forwarded-Uri": f"/fhir/projects/{world['p1']}/Patient",
                                                "X-Forwarded-Method": "POST"})
    assert write.status_code == 403
    other = client.get("/authz/check", headers={**_bearer(raw), "X-Forwarded-Uri": f"/fhir/projects/{world['p2']}/Patient",
                                                "X-Forwarded-Method": "GET"})
    assert other.status_code == 403


def test_unknown_and_expired_tokens_are_401(client, world, session):
    _, ra = world["ra01"]
    assert client.get("/api/me", headers=_bearer("fjp_not-a-real-token")).status_code == 401
    raw, info = _create(client, ra, world["p1"], days=1)
    token = session.get(ApiToken, info["id"])
    token.expires_at = utcnow() - timedelta(seconds=1)
    session.commit()
    response = client.get("/api/me", headers=_bearer(raw))
    assert response.status_code == 401 and response.json()["detail"]["message"] == "API 權杖已過期"
    assert client.get("/api/me/api-tokens", headers=ra).json()["tokens"][0]["status"] == "expired"


def test_last_used_is_recorded(client, world):
    _, ra = world["ra01"]
    raw, _ = _create(client, ra, world["p1"])
    client.get(f"/api/projects/{world['p1']}/tabular/datasets", headers={**_bearer(raw), "X-Forwarded-For": "10.1.2.3"})
    row = client.get("/api/me/api-tokens", headers=ra).json()["tokens"][0]
    assert row["last_used_at"] is not None and row["last_used_ip"] == "10.1.2.3"


def test_owner_can_disable_and_delete_own_token(client, world):
    _, ra = world["ra01"]
    raw, info = _create(client, ra, world["p1"])
    assert client.patch(f"/api/api-tokens/{info['id']}", headers=ra, json={"disabled": True}).json()["status"] == "disabled"
    assert client.get("/api/me", headers=_bearer(raw)).json()["detail"]["message"] == "API 權杖已被停用"
    assert client.patch(f"/api/api-tokens/{info['id']}", headers=ra, json={"disabled": False}).json()["status"] == "active"
    assert client.delete(f"/api/api-tokens/{info['id']}", headers=ra).status_code == 204
    assert client.get("/api/me", headers=_bearer(raw)).status_code == 401
    assert client.get("/api/me/api-tokens", headers=ra).json()["tokens"] == []


def test_pi_manages_tokens_of_their_project_only(client, world, session):
    _, ra = world["ra01"]
    _, pi = world["pi01"]
    _, pi2 = world["pi02"]
    raw, info = _create(client, ra, world["p1"])
    _create(client, pi2, world["p2"], name="P2 的")

    assert client.get("/api/me/api-tokens", headers=pi).json()["can_manage"] is True
    listed = client.get("/api/api-tokens", headers=pi).json()["tokens"]
    assert [(t["username"], t["project_name"]) for t in listed] == [("ra01", "P1")]
    assert client.get(f"/api/api-tokens?project_id={world['p2']}", headers=pi).status_code == 403
    assert client.patch(f"/api/api-tokens/{info['id']}", headers=pi2, json={"disabled": True}).status_code == 404

    assert client.patch(f"/api/api-tokens/{info['id']}", headers=pi, json={"disabled": True}).json()["disabled_by"] == "pi01"
    assert client.get("/api/me", headers=_bearer(raw)).status_code == 401
    # 管理者停用的，擁有人不能自己重新啟用
    assert client.patch(f"/api/api-tokens/{info['id']}", headers=ra, json={"disabled": False}).status_code == 403
    assert client.delete(f"/api/api-tokens/{info['id']}", headers=pi).status_code == 204
    actions = [a.action for a in session.scalars(select(AuditLog).where(AuditLog.action.like("api_token_%")))]
    assert actions == ["api_token_create", "api_token_create", "api_token_disable", "api_token_delete"]


def test_non_owner_member_cannot_manage(client, world):
    _, vw = world["vw01"]
    assert client.get("/api/api-tokens", headers=vw).status_code == 403


def test_admin_sees_all_and_can_filter(client, world):
    _create(client, world["ra01"][1], world["p1"])
    _create(client, world["pi02"][1], world["p2"])
    rows = client.get("/api/api-tokens", headers=world["admin"]).json()["tokens"]
    assert sorted(t["username"] for t in rows) == ["pi02", "ra01"]
    only = client.get(f"/api/api-tokens?project_id={world['p2']}", headers=world["admin"]).json()["tokens"]
    assert [t["username"] for t in only] == ["pi02"]


def test_removed_from_project_revokes_token_for_good(client, world, session):
    ra_user, ra = world["ra01"]
    raw, info = _create(client, ra, world["p1"])
    assert client.delete(f"/api/admin/projects/{world['p1']}/members/{ra_user.id}",
                         headers=world["admin"]).status_code == 204
    response = client.get(f"/api/projects/{world['p1']}/tabular/datasets", headers=_bearer(raw))
    assert response.status_code == 401
    assert response.json()["detail"]["message"] == "API 權杖已失效：擁有人已不是專案成員"
    revoke = session.scalars(select(AuditLog).where(AuditLog.action == "revoke")).all()[-1]
    assert revoke.detail["api_tokens_revoked"] == 1
    # 重新加入專案也不會恢復，也不能再啟用
    client.put(f"/api/admin/projects/{world['p1']}/members/{ra_user.id}", headers=world["admin"],
               json={"role": "research_assistant"})
    assert client.get("/api/me", headers=_bearer(raw)).status_code == 401
    row = client.get("/api/api-tokens", headers=world["admin"]).json()["tokens"][0]
    assert row["status"] == "revoked"
    assert client.patch(f"/api/api-tokens/{info['id']}", headers=world["admin"], json={"disabled": False}).status_code == 403


def test_audit_written_through_token_is_marked(client, world, session):
    _, pi = world["pi01"]
    raw, info = _create(client, pi, world["p1"])
    client.get("/authz/check", headers={**_bearer(raw), "X-Forwarded-Uri": f"/fhir/projects/{world['p1']}/Patient",
                                        "X-Forwarded-Method": "GET"})
    marked = [a for a in session.scalars(select(AuditLog)) if a.detail.get("api_token") == info["prefix"]]
    assert marked and all(a.actor == "pi01" for a in marked)


def test_deleting_user_or_project_removes_tokens(client, world, session):
    ra_user, ra = world["ra01"]
    _create(client, ra, world["p1"])
    _create(client, world["pi02"][1], world["p2"])
    assert client.delete(f"/api/admin/users/{ra_user.id}", headers=world["admin"]).status_code == 204
    assert client.delete(f"/api/admin/projects/{world['p2']}", headers=world["admin"]).status_code == 204
    assert session.scalars(select(ApiToken)).all() == []


def test_disabled_account_cannot_use_its_tokens(client, world, session):
    """帳號停用後，手上的 API 權杖也不能用（API 與經 Gateway 的 forward-auth 都擋）；重新啟用後恢復。"""
    user, ra = world["ra01"]
    raw, _ = _create(client, ra, world["p1"])
    url = f"/api/projects/{world['p1']}/tabular/datasets"
    assert client.get(url, headers=_bearer(raw)).status_code == 200
    user.enabled = False
    session.commit()
    assert client.get(url, headers=_bearer(raw)).status_code == 401
    check = client.get("/authz/check", headers={**_bearer(raw), "X-Forwarded-Uri": url, "X-Forwarded-Method": "GET"})
    assert check.status_code == 401
    user.enabled = True
    session.commit()
    assert client.get(url, headers=_bearer(raw)).status_code == 200


def test_token_cannot_manage_members_or_change_accession_allowlist(client, world):
    """權杖只用來存取資料：PI 的完整權杖不能管理成員；Accession 清單（資料邊界）可讀不可改。"""
    _, pi = world["pi01"]
    raw, _ = _create(client, pi, world["p1"], scope="full")
    pid = world["p1"]
    assert client.get(f"/api/projects/{pid}/manage", headers=pi).status_code == 200      # 本人登入可以
    for method, path in (("GET", f"/api/projects/{pid}/manage"),
                         ("PUT", f"/api/projects/{pid}/manage/members/ra01"),
                         ("PUT", f"/api/projects/{pid}/imaging/accession-allowlist")):
        r = client.request(method, path, headers=_bearer(raw), json={})
        assert r.status_code == 403 and "API 權杖" in r.text, (method, path, r.text)
    assert client.get(f"/api/projects/{pid}/imaging/accession-allowlist", headers=_bearer(raw)).status_code == 200
