"""招標四-4：設備以 DIMSE C-STORE 送進平台節點的影像，依呼叫端 AE 登記到專案；沒有對應的放待指派。"""
import pytest
from sqlalchemy import select

from app.models import AuditLog
from app.imaging import receive
from app.imaging.models import DicomReceivedInstance, ImportJob
from app.permissions import AccountType
from imaging_support import SLICES, accession, make_dicom, member, orthanc, project, study_uid  # noqa: F401


@pytest.fixture
def admin(add_user):
    return add_user("admin01", AccountType.ADMIN)[1]


def _send(orthanc, no, aet="CT01"):
    return [orthanc.receive(make_dicom(no, s), aet) for s in range(1, SLICES + 1)]


def _sync(client, admin):
    r = client.post("/api/admin/dicom-receive/sync", headers=admin)
    assert r.status_code == 200, r.text
    return r.json()


def _studies(client, headers, pid):
    r = client.get(f"/api/projects/{pid}/imaging/studies", headers=headers)
    assert r.status_code == 200, r.text
    return [s["study_instance_uid"] for s in r.json()]


def test_routed_aet_registers_into_project_with_job_and_audit(client, orthanc, project, member, admin, session):
    p1 = project()
    h = member("ra01", p1)
    r = client.post("/api/admin/dicom-receive/routes", headers=admin, json={"calling_aet": "CT01", "project_id": p1.id})
    assert r.status_code == 201, r.text
    assert r.json()["project_name"] == "P1"
    # 對應的 AE 登錄成 Orthanc modality，可以 C-FIND
    assert orthanc.modalities == {"recv-ct01": "CT01"}

    _send(orthanc, 1)
    out = _sync(client, admin)
    assert out["assigned"] == SLICES and out["pending"] == 0
    assert _studies(client, h, p1.id) == [study_uid(1)]

    jobs = client.get(f"/api/projects/{p1.id}/imaging/jobs", headers=h).json()
    assert [(j["kind"], j["created_by"], j["counts"]["imported"]) for j in jobs] == [("dimse", "dicom:CT01", SLICES)]
    log = session.scalars(select(AuditLog).where(AuditLog.action == "imaging.import_dimse")).all()
    assert len(log) == 1 and log[0].detail["remote_aet"] == "CT01" and log[0].detail["source"] == "DICOM 接收"

    # 再檢查一次不會重複登記
    assert _sync(client, admin)["assigned"] == 0
    assert session.query(ImportJob).count() == 1


def test_unrouted_goes_to_pending_and_admin_assigns(client, orthanc, project, member, admin, session):
    p1 = project()
    h = member("ra01", p1)
    _send(orthanc, 2, aet="ZZSUCAI")
    assert _sync(client, admin)["pending"] == SLICES
    assert _studies(client, h, p1.id) == []

    pending = client.get("/api/admin/dicom-receive/pending", headers=admin).json()
    assert len(pending) == 1
    assert pending[0] | {"received_at": None} == {
        "study_instance_uid": study_uid(2), "accession_number": accession(2), "patient_id": "PAT0002",
        "study_date": "20240220", "study_description": "MR BRAIN WWO CONTRAST", "modalities": ["MR"],
        "remote_aets": ["ZZSUCAI"], "instances": SLICES, "received_at": None}

    r = client.post("/api/admin/dicom-receive/pending/assign", headers=admin,
                    json={"study_instance_uids": [study_uid(2)], "project_id": p1.id})
    assert r.status_code == 200, r.text
    assert r.json()["jobs"][0]["counts"]["imported"] == SLICES
    assert _studies(client, h, p1.id) == [study_uid(2)]
    assert client.get("/api/admin/dicom-receive/pending", headers=admin).json() == []
    job = client.get(f"/api/projects/{p1.id}/imaging/jobs", headers=h).json()[0]
    assert job["kind"] == "dimse" and job["created_by"] == "admin01"

    received = client.get("/api/admin/dicom-receive/received", headers=admin).json()
    assert {x["status"] for x in received} == {"assigned"}
    assert {x["project_name"] for x in received} == {"P1"}
    # 已指派的不能再指派
    r = client.post("/api/admin/dicom-receive/pending/assign", headers=admin,
                    json={"study_instance_uids": [study_uid(2)], "project_id": p1.id})
    assert r.status_code == 404


def test_discard_pending(client, orthanc, admin, session):
    _send(orthanc, 3, aet="US9")
    _sync(client, admin)
    r = client.post("/api/admin/dicom-receive/pending/discard", headers=admin,
                    json={"study_instance_uids": [study_uid(3)]})
    assert r.json() == {"discarded": SLICES}
    assert client.get("/api/admin/dicom-receive/pending", headers=admin).json() == []
    assert session.scalars(select(AuditLog).where(AuditLog.action == "imaging.receive_discard")).one()


def test_uploads_and_pacs_retrieve_are_not_received(client, orthanc, project, member, admin):
    """網頁上傳（RestApi）與向 PACS 取回（C-MOVE，呼叫端是 PACS）由各自的流程登記，不進待指派。"""
    p1 = project()
    h = member("ra01", p1)
    client.post(f"/api/projects/{p1.id}/imaging/dicom", headers=h,
                files=[("files", ("a.dcm", make_dicom(1, 1)))])
    r = client.post(f"/api/projects/{p1.id}/imaging/pacs/retrieve", headers=h,
                    json={"study_instance_uid": study_uid(4)})
    assert r.status_code == 201, r.text
    out = _sync(client, admin)
    assert out["pending"] == 0 and out["assigned"] == 0 and out["ignored"] >= 1
    assert client.get("/api/admin/dicom-receive/pending", headers=admin).json() == []


def test_route_validation_and_admin_only(client, orthanc, project, member, admin):
    p1 = project()
    h = member("ra01", p1)
    assert client.get("/api/admin/dicom-receive", headers=h).status_code == 403
    assert client.post("/api/admin/dicom-receive/sync", headers=h).status_code == 403
    bad = client.post("/api/admin/dicom-receive/routes", headers=admin, json={"calling_aet": "A\\B", "project_id": p1.id})
    assert bad.status_code == 422
    long = client.post("/api/admin/dicom-receive/routes", headers=admin,
                       json={"calling_aet": "X" * 17, "project_id": p1.id})
    assert long.status_code == 422
    assert client.post("/api/admin/dicom-receive/routes", headers=admin,
                       json={"calling_aet": "CT01", "project_id": 9999}).status_code == 404
    ok = client.post("/api/admin/dicom-receive/routes", headers=admin, json={"calling_aet": " CT01 ", "project_id": p1.id})
    assert ok.json()["calling_aet"] == "CT01"
    dup = client.post("/api/admin/dicom-receive/routes", headers=admin, json={"calling_aet": "CT01", "project_id": p1.id})
    assert dup.status_code == 409
    overview = client.get("/api/admin/dicom-receive", headers=admin).json()
    assert [r["calling_aet"] for r in overview["routes"]] == ["CT01"]
    assert client.delete(f"/api/admin/dicom-receive/routes/{ok.json()['id']}", headers=admin).status_code == 204
    assert orthanc.modalities == {}


def test_poll_resumes_from_cursor(app, orthanc, session):
    _send(orthanc, 1, aet="A1")
    assert receive.poll_once(session, orthanc)["pending"] == SLICES
    _send(orthanc, 2, aet="A1")
    assert receive.poll_once(session, orthanc)["pending"] == SLICES
    assert session.query(DicomReceivedInstance).count() == 2 * SLICES


def test_poll_seconds_default_and_off():
    assert receive.poll_seconds({}) == 15
    assert receive.poll_seconds({"DICOM_RECEIVE_POLL_SECONDS": "0"}) == 0
    assert receive.poll_seconds({"DICOM_RECEIVE_POLL_SECONDS": "x"}) == 15
