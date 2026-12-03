"""四-4：一般成員在「專案設定 → 專案資訊」與「API 存取權杖」查得到專案 ID、DICOMweb 與 FHIR 網址；先驗身分→權限→邊界。"""
from app.fhir.client import InMemoryFhir
from app.fhir.gateway import ensure_policy
from app.models import Project
from app.permissions import AccountType

FWD = {"x-forwarded-proto": "https", "x-forwarded-host": "192.168.1.97"}


def _setup(client, add_user, session):
    _, admin = add_user("admin01", AccountType.ADMIN)
    p1, p2 = Project(name="P1"), Project(name="P2")
    session.add_all([p1, p2])
    session.commit()
    pi, pi_h = add_user("pi01")
    vw, vw_h = add_user("vw01")
    lab, lab_h = add_user("lab01")
    client.put(f"/api/admin/projects/{p1.id}/members/{pi.id}", headers=admin, json={"role": "principal_investigator"})
    client.put(f"/api/admin/projects/{p1.id}/members/{vw.id}", headers=admin, json={"role": "viewer"})
    # 只有 Labeling 權限（沒有 Project）的成員
    r = client.put(f"/api/admin/projects/{p1.id}/members/{lab.id}", headers=admin,
                   json={"role": "medical_doctor", "permissions": ["labeling"]})
    assert r.status_code == 200, r.text
    return admin, pi_h, vw_h, lab_h, p1, p2


def test_member_sees_project_id_and_dicomweb_url(client, add_user, session):
    _, pi_h, vw_h, _, p1, _ = _setup(client, add_user, session)
    for headers in (pi_h, vw_h):
        out = client.get(f"/api/projects/{p1.id}/access-info", headers=headers | FWD).json()
        assert out == {"project_id": p1.id, "project_name": "P1",
                       "dicomweb_url": f"https://192.168.1.97/dicomweb/projects/{p1.id}/", "fhir_url": None}


def test_fhir_url_only_when_fhir_is_configured_and_route_enabled(app, client, add_user, session):
    _, pi_h, _, _, p1, _ = _setup(client, add_user, session)
    app.state.fhir = InMemoryFhir()
    url = lambda: client.get(f"/api/projects/{p1.id}/access-info", headers=pi_h | FWD).json()["fhir_url"]  # noqa: E731
    assert url() == f"https://192.168.1.97/fhir/projects/{p1.id}/"
    policy = ensure_policy(session)
    policy.enabled = False
    session.commit()
    assert url() is None


def test_identity_permission_and_boundary(client, add_user, session):
    admin, pi_h, _, lab_h, p1, p2 = _setup(client, add_user, session)
    _, outsider = add_user("user01")
    assert client.get(f"/api/projects/{p1.id}/access-info").status_code == 401
    assert client.get(f"/api/projects/{p1.id}/access-info", headers=outsider).status_code == 403
    assert client.get(f"/api/projects/{p2.id}/access-info", headers=pi_h).status_code == 403      # 不是 P2 成員
    assert client.get("/api/projects/999/access-info", headers=pi_h).status_code == 403           # 不透露是否存在
    assert client.get("/api/projects/999/access-info", headers=admin).status_code == 404
    # 沒有 Project 權限：看得到專案 ID，但不給網址（DICOMweb／FHIR 都需要 Project 權限）
    out = client.get(f"/api/projects/{p1.id}/access-info", headers=lab_h).json()
    assert out["project_id"] == p1.id and out["dicomweb_url"] is None and out["fhir_url"] is None
    assert client.get(f"/api/projects/{p2.id}/access-info", headers=admin).json()["project_id"] == p2.id
