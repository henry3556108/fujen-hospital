"""招標四-6：新增專案時以 Accession Number 清單限制專案能存取的影像（建立時一併生效、同一交易、有稽核）。"""
import pytest
from sqlalchemy import select

from app.imaging.models import AccessionAllowlist
from app.models import AuditLog, Project
from app.permissions import AccountType
from imaging_support import STUDIES, accession, member, orthanc, study_files, study_uid, upload  # noqa: F401

PROJECTS = "/api/admin/projects"


@pytest.fixture
def admin(add_user):
    return add_user("admin01", AccountType.ADMIN)[1]


def test_create_project_with_accession_list_takes_effect_immediately(client, session, admin, orthanc, member):
    allowed = [accession(2), accession(1)]
    r = client.post(PROJECTS, headers=admin, json={"name": "P-acc", "accession_numbers": [*allowed, f" {accession(1)} ", ""]})
    assert r.status_code == 201 and r.json()["accession_count"] == 2
    pid = r.json()["id"]
    h = member("ra01", session.get(Project, pid))
    assert client.get(f"/api/projects/{pid}/imaging/accession-allowlist", headers=h).json() == {
        "accession_numbers": sorted(allowed)}
    upload(client, h, pid, [f for no in STUDIES for f in study_files(no)])
    listed = client.get(f"/api/projects/{pid}/imaging/studies", headers=h).json()
    assert sorted(s["accession_number"] for s in listed) == sorted(allowed)
    assert client.get(f"/api/projects/{pid}/imaging/studies/{study_uid(3)}", headers=h).status_code == 404
    assert client.get(f"/api/projects/{pid}/imaging/studies", headers=h,
                      params={"accession_number": accession(3)}).json() == []

    create = session.scalars(select(AuditLog).where(AuditLog.category == "project", AuditLog.action == "create")).one()
    assert create.detail["accession_count"] == 2 and create.target == f"project:{pid}"
    allow = session.scalars(select(AuditLog).where(AuditLog.action == "imaging.set_allowlist")).one()
    assert allow.category == "dataset" and allow.target == f"project:{pid}"
    assert allow.detail == {"count": 2, "via": "project.create"}


def test_without_list_project_is_unrestricted_and_no_allowlist_audit(client, session, admin):
    r = client.post(PROJECTS, headers=admin, json={"name": "P-open"})
    assert r.status_code == 201 and r.json()["accession_count"] == 0
    assert session.scalars(select(AccessionAllowlist)).all() == []
    assert session.scalars(select(AuditLog).where(AuditLog.action == "imaging.set_allowlist")).all() == []


@pytest.mark.parametrize("bad", [["ACC*"], ["A" * 17], ["ACC\\0001"], ["ok-1", "壞的"]])
def test_invalid_accession_rejects_whole_request_and_creates_nothing(client, session, admin, bad):
    r = client.post(PROJECTS, headers=admin, json={"name": "P-bad", "accession_numbers": bad})
    assert r.status_code == 422 and r.json()["detail"].startswith("檢查編號（Accession）格式錯誤：")
    assert session.scalar(select(Project).where(Project.name == "P-bad")) is None
    assert session.scalars(select(AccessionAllowlist)).all() == []
    assert session.scalars(select(AuditLog).where(AuditLog.category == "project")).all() == []


def test_non_admin_cannot_create_project_with_list(client, session, add_user):
    _, pi = add_user("pi01")
    r = client.post(PROJECTS, headers=pi, json={"name": "偷建", "accession_numbers": ["ACC1"]})
    assert r.status_code == 403
    assert session.scalars(select(AccessionAllowlist)).all() == []


def test_duplicate_name_does_not_write_a_list(client, session, admin):
    assert client.post(PROJECTS, headers=admin, json={"name": "P1"}).status_code == 201
    assert client.post(PROJECTS, headers=admin, json={"name": "P1", "accession_numbers": ["ACC1"]}).status_code == 409
    assert session.scalars(select(AccessionAllowlist)).all() == []
