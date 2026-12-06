"""Accession 待審核區：清單外的研究列為審核中，計畫主持人或 Admin 通過／駁回；上傳者只看自己的；權杖不能審核。"""
import io

import pydicom
import pytest
from sqlalchemy import select

from app.imaging import reviews
from app.imaging.models import AccessionAllowlist, AccessionReview, ImagingInstance, ImagingStudy
from app.models import AuditLog, Membership, User
from app.permissions import AccountType
from imaging_support import (SLICES, accession, make_dicom, orthanc, project, sop_uid, study_files,  # noqa: F401
                             study_uid, upload)

PI_PERMS = ["project", "training", "labeling", "coding", "prediction"]


@pytest.fixture
def world(client, orthanc, project, add_user, session):
    """專案 P1 清單＝ACC0001；ra01（研究助理）、md01（醫師）、pi01（計畫主持人）、admin01。"""
    p1 = project()
    people = {}
    for name, role, perms in (("ra01", "research_assistant", ["project", "labeling", "training", "prediction"]),
                              ("md01", "medical_doctor", ["project", "labeling", "prediction"]),
                              ("pi01", "principal_investigator", PI_PERMS)):
        user, h = add_user(name)
        session.add(Membership(user_id=user.id, project_id=p1.id, role=role, permissions=perms))
        people[name] = h
    _, people["admin01"] = add_user("admin01", AccountType.ADMIN)
    session.add(AccessionAllowlist(project_id=p1.id, accession_number=accession(1)))
    session.commit()
    return p1, people


def _reviews(client, h, pid, **params):
    r = client.get(f"/api/projects/{pid}/imaging/accession-reviews", headers=h, params=params)
    assert r.status_code == 200, r.text
    return r.json()


def _studies(client, h, pid):
    return sorted(s["accession_number"] for s in client.get(f"/api/projects/{pid}/imaging/studies", headers=h).json())


def _upload_outside(client, h, pid, no=3):
    job = upload(client, h, pid, study_files(no)).json()
    assert job["counts"] == {"imported": 0, "duplicate": 0, "failed": 0, "pending": SLICES}, job
    assert job["status"] == "succeeded"
    assert all(f["status"] == "pending" and accession(no) in f["reason"] for f in job["files"])
    return job


def test_outside_list_goes_pending_and_stays_hidden(client, world, session):
    p1, h = world
    upload(client, h["ra01"], p1.id, study_files(1))
    _upload_outside(client, h["ra01"], p1.id)
    for who in ("ra01", "pi01", "admin01"):
        assert _studies(client, h[who], p1.id) == [accession(1)]
    assert client.get(f"/api/projects/{p1.id}/imaging/studies/{study_uid(3)}", headers=h["pi01"]).status_code == 404
    qido = client.get(f"/api/projects/{p1.id}/imaging/dicomweb/studies", headers=h["pi01"])
    assert study_uid(3) not in qido.text
    items = _reviews(client, h["pi01"], p1.id)["items"]
    assert [(i["accession_number"], i["status"], i["requested_by"], i["instances"]) for i in items] == [
        (accession(3), "pending", "ra01", SLICES)]
    assert session.scalars(select(AuditLog).where(AuditLog.action == "imaging.review_request")).one()


def test_one_pending_per_accession(client, world, session):
    p1, h = world
    upload(client, h["ra01"], p1.id, study_files(3)[:1])
    upload(client, h["md01"], p1.id, study_files(3)[1:])
    rows = session.scalars(select(AccessionReview)).all()
    assert len(rows) == 1 and rows[0].requested_by == "ra01"


@pytest.mark.parametrize("who", ["pi01", "admin01"])
def test_pi_or_admin_approves(client, world, session, who):
    p1, h = world
    _upload_outside(client, h["ra01"], p1.id)
    rid = _reviews(client, h[who], p1.id)["items"][0]["id"]
    r = client.post(f"/api/projects/{p1.id}/imaging/accession-reviews/{rid}/approve", headers=h[who])
    assert r.status_code == 200, r.text
    assert r.json()["status"] == "approved" and r.json()["reviewed_by"] == who
    assert _studies(client, h["ra01"], p1.id) == [accession(3)]
    assert sorted(client.get(f"/api/projects/{p1.id}/imaging/accession-allowlist", headers=h["ra01"])
                  .json()["accession_numbers"]) == [accession(1), accession(3)]
    entry = session.scalars(select(AuditLog).where(AuditLog.action == "imaging.review_approve")).one()
    assert entry.actor == who and entry.detail["accession_number"] == accession(3)
    again = client.post(f"/api/projects/{p1.id}/imaging/accession-reviews/{rid}/approve", headers=h[who])
    assert again.status_code == 409


@pytest.mark.parametrize("who", ["ra01", "md01"])
def test_non_pi_members_cannot_review(client, world, who):
    p1, h = world
    _upload_outside(client, h["ra01"], p1.id)
    rid = _reviews(client, h["pi01"], p1.id)["items"][0]["id"]
    for action, body in (("approve", None), ("reject", {"note": "x"})):
        r = client.post(f"/api/projects/{p1.id}/imaging/accession-reviews/{rid}/{action}", headers=h[who], json=body)
        assert r.status_code == 403, r.text


def test_pi_of_another_project_cannot_review(client, world, project, add_user, session):
    p1, h = world
    p2 = project("P2")
    user, other = add_user("pi02")
    session.add(Membership(user_id=user.id, project_id=p2.id, role="principal_investigator", permissions=PI_PERMS))
    session.commit()
    _upload_outside(client, h["ra01"], p1.id)
    rid = _reviews(client, h["pi01"], p1.id)["items"][0]["id"]
    assert client.post(f"/api/projects/{p1.id}/imaging/accession-reviews/{rid}/approve",
                       headers=other).status_code == 403
    assert client.post(f"/api/projects/{p2.id}/imaging/accession-reviews/{rid}/approve",
                       headers=other).status_code == 404


def test_token_cannot_review(client, world):
    p1, h = world
    _upload_outside(client, h["ra01"], p1.id)
    rid = _reviews(client, h["pi01"], p1.id)["items"][0]["id"]
    made = client.post("/api/me/api-tokens", headers=h["pi01"],
                       json={"project_id": p1.id, "name": "審核", "days": 1, "scope": "full"})
    assert made.status_code == 201, made.text
    bearer = {"Authorization": f"Bearer {made.json()['token']}"}
    for action, body in (("approve", None), ("reject", {"note": "x"})):
        r = client.post(f"/api/projects/{p1.id}/imaging/accession-reviews/{rid}/{action}", headers=bearer, json=body)
        assert r.status_code == 403 and "API 權杖" in r.text, r.text
    assert client.get(f"/api/projects/{p1.id}/imaging/accession-reviews", headers=bearer).status_code == 200


def test_requester_sees_only_own(client, world):
    p1, h = world
    _upload_outside(client, h["ra01"], p1.id, 3)
    _upload_outside(client, h["md01"], p1.id, 4)
    mine = _reviews(client, h["ra01"], p1.id)
    assert mine["can_review"] is False and [i["accession_number"] for i in mine["items"]] == [accession(3)]
    assert [i["accession_number"] for i in _reviews(client, h["md01"], p1.id)["items"]] == [accession(4)]
    every = _reviews(client, h["pi01"], p1.id)
    assert every["can_review"] is True and len(every["items"]) == 2
    assert [i["accession_number"] for i in _reviews(client, h["pi01"], p1.id, status="pending")["items"]] == [
        accession(4), accession(3)]
    assert client.get(f"/api/projects/{p1.id}/imaging/accession-reviews", headers=h["pi01"],
                      params={"status": "bogus"}).status_code == 422


def test_reject_removes_study_keeps_record_and_reupload_is_new_pending(client, world, orthanc, session):
    p1, h = world
    _upload_outside(client, h["ra01"], p1.id)
    rid = _reviews(client, h["pi01"], p1.id)["items"][0]["id"]
    assert client.post(f"/api/projects/{p1.id}/imaging/accession-reviews/{rid}/reject", headers=h["pi01"],
                       json={"note": " "}).status_code == 422
    r = client.post(f"/api/projects/{p1.id}/imaging/accession-reviews/{rid}/reject", headers=h["pi01"],
                    json={"note": "不在 IRB 核准範圍"})
    assert r.status_code == 200, r.text
    out = r.json()
    assert out["status"] == "rejected" and out["note"] == "不在 IRB 核准範圍" and out["instances"] == SLICES
    assert session.scalar(select(ImagingStudy).where(ImagingStudy.accession_number == accession(3))) is None
    assert sop_uid(3, 1) not in orthanc.instances
    mine = _reviews(client, h["ra01"], p1.id)["items"]
    assert [(i["status"], i["note"]) for i in mine] == [("rejected", "不在 IRB 核准範圍")]
    entry = session.scalars(select(AuditLog).where(AuditLog.action == "imaging.review_reject")).one()
    assert entry.detail["removed_instances"] == SLICES
    _upload_outside(client, h["ra01"], p1.id)
    statuses = [i["status"] for i in _reviews(client, h["pi01"], p1.id)["items"]]
    assert statuses == ["pending", "rejected"]


def test_reject_keeps_node_image_used_by_other_project(client, world, project, orthanc, session):
    p1, h = world
    p2 = project("P2")
    ra = session.scalar(select(User).where(User.username == "ra01"))
    session.add(Membership(user_id=ra.id, project_id=p2.id, role="research_assistant",
                           permissions=["project", "labeling"]))
    session.commit()
    assert upload(client, h["ra01"], p2.id, study_files(3)).json()["counts"]["imported"] == SLICES
    _upload_outside(client, h["ra01"], p1.id)
    rid = _reviews(client, h["pi01"], p1.id)["items"][0]["id"]
    client.post(f"/api/projects/{p1.id}/imaging/accession-reviews/{rid}/reject", headers=h["admin01"],
                json={"note": "傳錯專案"})
    assert sop_uid(3, 1) in orthanc.instances
    assert session.scalar(select(ImagingInstance).where(ImagingInstance.project_id == p2.id,
                                                        ImagingInstance.sop_instance_uid == sop_uid(3, 1)))


def test_blank_accession_fails_in_restricted_project(client, world):
    p1, h = world
    ds = pydicom.dcmread(io.BytesIO(make_dicom(3)))
    ds.AccessionNumber = ""
    buf = io.BytesIO()
    ds.save_as(buf)
    job = upload(client, h["ra01"], p1.id, [("deid/IM1.dcm", buf.getvalue())]).json()
    assert job["counts"]["failed"] == 1 and "沒有 Accession Number" in job["files"][0]["reason"]
    assert _reviews(client, h["pi01"], p1.id)["items"] == []


def test_unrestricted_project_unaffected(client, project, orthanc, add_user, session):
    p = project("自由")
    user, h = add_user("ra09")
    session.add(Membership(user_id=user.id, project_id=p.id, role="research_assistant",
                           permissions=["project", "labeling"]))
    session.commit()
    job = upload(client, h, p.id, study_files(3)).json()
    assert job["counts"] == {"imported": SLICES, "duplicate": 0, "failed": 0}
    assert session.scalars(select(AccessionReview)).all() == []


def test_backfill_marks_existing_outside_studies(client, world, session):
    p1, h = world
    session.execute(AccessionAllowlist.__table__.delete())
    session.commit()
    upload(client, h["ra01"], p1.id, study_files(1) + study_files(3))      # 上線前：清單空，全部照常匯入
    session.add(AccessionAllowlist(project_id=p1.id, accession_number=accession(1)))
    session.commit()
    assert reviews.backfill(session) == 1
    assert reviews.backfill(session) == 0                                  # 可重複執行
    row = session.scalars(select(AccessionReview)).one()
    assert (row.accession_number, row.status, row.requested_by) == (accession(3), "pending", "ra01")
    assert _studies(client, h["pi01"], p1.id) == [accession(1)]


def _put_list(client, h, pid, accs):
    r = client.put(f"/api/projects/{pid}/imaging/accession-allowlist", headers=h, json={"accession_numbers": accs})
    assert r.status_code == 200, r.text


def _impact(client, h, pid, accs):
    return client.post(f"/api/projects/{pid}/imaging/accession-allowlist/impact", headers=h,
                       json={"accession_numbers": accs})


def test_narrowing_list_sends_existing_studies_to_review(client, world, session):
    """2026-12-06：專案已有影像後才縮小清單，清單外的研究要進待審核（之前直接被藏起來、哪裡都看不到）。"""
    p1, h = world
    _put_list(client, h["admin01"], p1.id, [accession(1), accession(2)])
    upload(client, h["ra01"], p1.id, study_files(1))
    upload(client, h["ra01"], p1.id, study_files(2))
    preview = _impact(client, h["admin01"], p1.id, [accession(1)])
    assert preview.status_code == 200, preview.text
    assert preview.json()["hidden"] == {"accessions": [accession(2)], "studies": 1, "instances": SLICES}
    assert session.scalars(select(AccessionReview)).all() == []          # 預覽不改資料
    _put_list(client, h["admin01"], p1.id, [accession(1)])
    assert _studies(client, h["ra01"], p1.id) == [accession(1)]
    items = _reviews(client, h["pi01"], p1.id)["items"]
    assert [(i["accession_number"], i["status"], i["requested_by"], i["instances"]) for i in items] == [
        (accession(2), "pending", "admin01", SLICES)]
    entry = session.scalars(select(AuditLog).where(AuditLog.action == "imaging.set_allowlist")
                            .order_by(AuditLog.id.desc())).first()
    assert entry.detail["review_requested"] == 1
    _put_list(client, h["admin01"], p1.id, [accession(1)])               # 再存一次不會重複送審
    assert len(session.scalars(select(AccessionReview)).all()) == 1


def test_setting_list_on_unrestricted_project_with_images(client, project, orthanc, add_user, session):
    p = project()
    user, hr = add_user("ra01")
    session.add(Membership(user_id=user.id, project_id=p.id, role="research_assistant",
                           permissions=["project", "labeling", "training", "prediction"]))
    _, ha = add_user("admin01", AccountType.ADMIN)
    session.commit()
    upload(client, hr, p.id, study_files(1))
    upload(client, hr, p.id, study_files(2))
    assert _impact(client, ha, p.id, [accession(1)]).json()["hidden"]["accessions"] == [accession(2)]
    _put_list(client, ha, p.id, [accession(1)])
    rows = session.scalars(select(AccessionReview)).all()
    assert [(r.accession_number, r.status) for r in rows] == [(accession(2), "pending")]


def test_adding_pending_accession_to_list_releases_it(client, world, session):
    p1, h = world
    _upload_outside(client, h["ra01"], p1.id)
    preview = _impact(client, h["admin01"], p1.id, [accession(1), accession(3)]).json()
    assert preview["released"]["accessions"] == [accession(3)] and preview["hidden"]["accessions"] == []
    _put_list(client, h["admin01"], p1.id, [accession(1), accession(3)])
    row = session.scalars(select(AccessionReview)).one()
    assert (row.status, row.reviewed_by) == ("approved", "admin01")
    assert _studies(client, h["ra01"], p1.id) == [accession(3)]


def test_clearing_list_releases_pending(client, world, session):
    p1, h = world
    _upload_outside(client, h["ra01"], p1.id)
    assert _impact(client, h["admin01"], p1.id, []).json()["released"]["accessions"] == [accession(3)]
    _put_list(client, h["admin01"], p1.id, [])
    assert session.scalars(select(AccessionReview)).one().status == "approved"
    assert _studies(client, h["ra01"], p1.id) == [accession(3)]


@pytest.mark.parametrize("who", ["pi01", "ra01"])
def test_only_admin_previews_list_change(client, world, who):
    p1, h = world
    assert _impact(client, h[who], p1.id, [accession(1)]).status_code == 403
