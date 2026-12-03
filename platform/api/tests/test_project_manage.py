"""招標三-4：專案的計畫主持人（PI）在研究區管理自己主持的專案；Admin 仍可管理全部。"""
from sqlalchemy import select

from app.models import AuditLog, Membership, Project
from app.permissions import AccountType


def _setup(client, add_user, session):
    _, admin = add_user("admin01", AccountType.ADMIN)
    p1, p2 = Project(name="P1", description="舊說明"), Project(name="P2")
    session.add_all([p1, p2])
    session.commit()
    pi, pi_h = add_user("pi01")
    md, md_h = add_user("md01")
    other_pi, _ = add_user("pi02")
    for project in (p1, p2):
        client.put(f"/api/admin/projects/{project.id}/members/{pi.id}", headers=admin, json={"role": "principal_investigator"})
    client.put(f"/api/admin/projects/{p1.id}/members/{md.id}", headers=admin, json={"role": "medical_doctor"})
    client.put(f"/api/admin/projects/{p1.id}/members/{other_pi.id}", headers=admin, json={"role": "principal_investigator"})
    # P2 由 pi01 主持；pi01 在 P1 也是 PI。另建 P3，pi01 只是一般成員
    p3 = Project(name="P3")
    session.add(p3)
    session.commit()
    client.put(f"/api/admin/projects/{p3.id}/members/{pi.id}", headers=admin, json={"role": "research_assistant"})
    return admin, pi_h, md_h, p1, p3


def _audit(session, actor):
    session.expire_all()
    return [(a.category, a.action, a.target) for a in session.scalars(
        select(AuditLog).where(AuditLog.actor == actor).order_by(AuditLog.id))]


def test_pi_sees_project_and_members(client, add_user, session):
    _, pi_h, _, p1, _ = _setup(client, add_user, session)
    data = client.get(f"/api/projects/{p1.id}/manage", headers=pi_h).json()
    assert data["project"]["description"] == "舊說明" and data["as_admin"] is False
    rows = {m["username"]: (m["role"], m["editable"]) for m in data["members"]}
    # 自己與其他 PI 不能在這裡改
    assert rows == {"md01": ("medical_doctor", True), "pi01": ("principal_investigator", False),
                    "pi02": ("principal_investigator", False)}


def test_only_pi_or_admin(client, add_user, session):
    admin, pi_h, md_h, p1, p3 = _setup(client, add_user, session)
    assert client.get(f"/api/projects/{p1.id}/manage", headers=md_h).status_code == 403
    assert client.get(f"/api/projects/{p3.id}/manage", headers=pi_h).status_code == 403   # 只是一般成員
    assert client.get("/api/projects/999/manage", headers=pi_h).status_code == 403      # 不透露是否存在
    assert client.get("/api/projects/999/manage", headers=admin).status_code == 404
    assert client.get(f"/api/projects/{p3.id}/manage", headers=admin).json()["as_admin"] is True
    assert client.put(f"/api/projects/{p1.id}/manage/description", headers=md_h, json={"description": "x"}).status_code == 403
    assert client.put(f"/api/projects/{p1.id}/manage/members/md01", headers=md_h, json={"role": "viewer"}).status_code == 403


def test_pi_edits_description_with_audit(client, add_user, session):
    _, pi_h, _, p1, _ = _setup(client, add_user, session)
    r = client.put(f"/api/projects/{p1.id}/manage/description", headers=pi_h, json={"description": "肺部 CT 研究"})
    assert r.status_code == 200 and r.json()["description"] == "肺部 CT 研究"
    session.expire_all()
    assert session.get(Project, p1.id).description == "肺部 CT 研究"
    assert ("project", "update", f"project:{p1.id}") in _audit(session, "pi01")
    assert client.put(f"/api/projects/{p1.id}/manage/description", headers=pi_h,
                      json={"description": "x" * 1025}).status_code == 422


def test_pi_adds_changes_and_removes_member(client, add_user, session):
    _, pi_h, _, p1, _ = _setup(client, add_user, session)
    ra, ra_h = add_user("ra01")
    url = f"/api/projects/{p1.id}/manage/members/ra01"
    r = client.put(url, headers=pi_h, json={"role": "research_assistant"})
    assert r.status_code == 200 and sorted(r.json()["permissions"]) == ["labeling", "prediction", "project", "training"]
    assert client.get("/api/me", headers=ra_h).json()["projects"][0]["role"] == "research_assistant"
    r = client.put(url, headers=pi_h, json={"role": "viewer", "permissions": ["project"]})
    assert r.json()["role"] == "viewer" and r.json()["permissions"] == ["project"]
    assert client.delete(url, headers=pi_h).status_code == 204
    assert client.get("/api/me", headers=ra_h).json()["projects"] == []
    target = f"project:{p1.id}/user:{ra.id}"
    assert _audit(session, "pi01")[-5:] == [
        ("role", "assign", target), ("permission", "grant", target), ("role", "change", target),
        ("permission", "change", target), ("role", "revoke", target)]


def test_pi_limits(client, add_user, session):
    admin, pi_h, _, p1, _ = _setup(client, add_user, session)
    add_user("ra01")
    add_user("admin02", AccountType.ADMIN)
    base = f"/api/projects/{p1.id}/manage/members"
    cases = [
        ("put", "ra01", {"role": "principal_investigator"}),   # 不能指派 PI
        ("put", "pi02", {"role": "viewer"}),                   # 不能動其他 PI
        ("delete", "pi02", None),
        ("put", "pi01", {"role": "viewer"}),                   # 不能動自己
        ("delete", "pi01", None),
        ("put", "admin02", {"role": "viewer"}),                # 不加 Admin 帳號
    ]
    for method, name, body in cases:
        r = getattr(client, method)(f"{base}/{name}", headers=pi_h, **({"json": body} if body else {}))
        assert r.status_code == 403, (method, name, r.text)
    assert client.put(f"{base}/nobody", headers=pi_h, json={"role": "viewer"}).status_code == 404
    assert client.delete(f"{base}/ra01", headers=pi_h).status_code == 404   # 不是成員
    # PI 不能改名、改 GPU 群組：description 端點只收說明
    r = client.put(f"/api/projects/{p1.id}/manage/description", headers=pi_h, json={"description": "d", "name": "X"})
    session.expire_all()
    assert r.status_code == 200 and session.get(Project, p1.id).name == "P1"
    # Admin 不受限：可在這裡調整 PI
    assert client.put(f"{base}/pi02", headers=admin, json={"role": "viewer"}).status_code == 200
    roles = dict(session.execute(select(Membership.user_id, Membership.role).where(Membership.project_id == p1.id)).all())
    assert "viewer" in roles.values()


def test_user_lookup_for_adding(client, add_user, session):
    _, pi_h, md_h, p1, _ = _setup(client, add_user, session)
    add_user("ra01")
    r = client.get(f"/api/projects/{p1.id}/manage/user-lookup", headers=pi_h, params={"q": "r"})
    assert r.json() == [{"username": "ra01", "member": False}]
    assert client.get(f"/api/projects/{p1.id}/manage/user-lookup", headers=md_h, params={"q": "r"}).status_code == 403
