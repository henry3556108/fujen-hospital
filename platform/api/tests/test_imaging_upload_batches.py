"""網頁上傳改版：預檢（只讀檔頭、不存資料）、分批上傳接在同一筆匯入工作、檔案數上限的中文錯誤。"""
import json

from sqlalchemy import func, select

from app.imaging.models import AccessionAllowlist, ImagingInstance, ImportJob
from app.models import AuditLog
from imaging_support import (SLICES, accession, make_dicom, make_makesense, make_mha, make_nifti, member,  # noqa: F401
                             orthanc, project, sop_uid, study_files, upload)

HEAD = 64 * 1024


def _preflight(client, headers, pid, files, sizes=None):
    data = {"sizes": json.dumps(sizes)} if sizes is not None else None
    return client.post(f"/api/projects/{pid}/imaging/import/preflight", headers=headers, data=data,
                       files=[("files", (name, content[:HEAD])) for name, content in files])


def _by_name(body):
    return {f["name"]: f for f in body["files"]}


def test_preflight_classifies_files_and_stores_nothing(client, session, orthanc, project, member):
    p1 = project()
    h = member("ra01", p1)
    files = study_files(1) + [
        ("study_0002/IM0001.dcm", make_dicom(2, 1)),
        ("nifti/case1_image.nii.gz", make_nifti()), ("nifti/case1_label.nii.gz", make_nifti()),
        ("itk/case2_label.mha", make_mha()),
        ("ms/boxes.json", make_makesense(1)),
        ("notes/說明.txt", b"hello"), ("Thumbs.db", b"x"), (".DS_Store", b"x"), (".git/config", b"x"),
        ("raw/IM_NOEXT", b"plain text, not dicom"), ("bad/broken.dcm", b"not a dicom"),
    ]
    r = _preflight(client, h, p1.id, files)
    assert r.status_code == 200, r.text
    body = r.json()
    assert body["accession_list"] is False
    f = _by_name(body)
    first = f["study_0001/series_001/IM0001.dcm"]
    assert first["kind"] == "dicom" and first["status"] == "new"
    assert first["accession_number"] == accession(1) and first["patient_id"] == "PAT0001"
    assert first["sop_instance_uid"] == sop_uid(1, 1) and first["modality"] == "CT"
    assert f["nifti/case1_label.nii.gz"]["kind"] == "nifti" and f["nifti/case1_label.nii.gz"]["role"] == "label"
    assert f["nifti/case1_label.nii.gz"]["case"] == "case1" and f["nifti/case1_label.nii.gz"]["image_in_project"] is False
    assert f["itk/case2_label.mha"]["kind"] == "itk"
    assert f["ms/boxes.json"]["kind"] == "makesense" and len(f["ms/boxes.json"]["file_names"]) == SLICES
    assert f["ms/boxes.json"]["matched_in_project"] == []
    for junk in ("notes/說明.txt", "Thumbs.db", ".DS_Store", ".git/config", "raw/IM_NOEXT"):
        assert f[junk]["status"] == "skip", junk
    assert f["bad/broken.dcm"]["status"] == "invalid" and "純文字" in f["bad/broken.dcm"]["reason"]
    # 只讀不存
    assert session.scalar(select(func.count()).select_from(ImagingInstance)) == 0
    assert session.scalar(select(func.count()).select_from(ImportJob)) == 0
    assert orthanc.instances == {} or len(orthanc.instances) == 0


def test_preflight_marks_duplicates_pending_and_blank_accession(client, session, orthanc, project, member):
    p1 = project()
    h = member("ra01", p1)
    upload(client, h, p1.id, study_files(1))
    session.add(AccessionAllowlist(project_id=p1.id, accession_number=accession(1)))
    session.commit()
    blank = make_dicom(3, 1)
    import io
    import pydicom
    ds = pydicom.dcmread(io.BytesIO(blank))
    ds.AccessionNumber = ""
    buf = io.BytesIO()
    ds.save_as(buf)
    f = _by_name(_preflight(client, h, p1.id, study_files(1)[:1] + [("s2/IM1.dcm", make_dicom(2, 1)),
                                                                     ("s3/IM1.dcm", buf.getvalue())]).json())
    assert f["study_0001/series_001/IM0001.dcm"]["status"] == "duplicate"
    assert f["s2/IM1.dcm"]["status"] == "pending_review" and accession(2) in f["s2/IM1.dcm"]["reason"]
    assert f["s3/IM1.dcm"]["status"] == "invalid_accession"


def test_preflight_pairs_with_project_files(client, orthanc, project, member):
    p1 = project()
    h = member("ra01", p1)
    upload(client, h, p1.id, study_files(1))
    upload(client, h, p1.id, [("nifti/case1_image.nii.gz", make_nifti())], kind="files")
    f = _by_name(_preflight(client, h, p1.id, [("nifti/case1_label.nii.gz", make_nifti()),
                                                ("ms/boxes.json", make_makesense(1)),
                                                ("nifti/case1_image.nii.gz", make_nifti())]).json())
    assert f["nifti/case1_label.nii.gz"]["image_in_project"] is True
    assert len(f["ms/boxes.json"]["matched_in_project"]) == SLICES
    assert f["nifti/case1_image.nii.gz"]["status"] == "duplicate"


def test_preflight_large_makesense_needs_upload_to_pair(client, orthanc, project, member):
    p1 = project()
    h = member("ra01", p1)
    big = make_makesense(1)[:100]          # 只有開頭（像大檔被截在 64 KB）
    f = _by_name(_preflight(client, h, p1.id, [("ms/big.json", big)], sizes=[10_000_000]).json())
    assert f["ms/big.json"]["status"] == "new" and f["ms/big.json"]["file_names"] is None


def test_preflight_requires_import_permission(client, orthanc, project, member):
    p1 = project()
    viewer = member("vw01", p1, permissions=("project",))
    assert _preflight(client, viewer, p1.id, study_files(1)).status_code == 403
    other = project("P2")
    h2 = member("ra02", other)
    assert _preflight(client, h2, p1.id, study_files(1)).status_code == 403


def test_batches_append_to_one_job(client, session, orthanc, project, member):
    p1 = project()
    h = member("ra01", p1)
    first = upload(client, h, p1.id, study_files(1)).json()
    r = client.post(f"/api/projects/{p1.id}/imaging/dicom?job_id={first['id']}", headers=h,
                    files=[("files", (n, d)) for n, d in study_files(2) + [("x/broken.dcm", b"nope")]])
    assert r.status_code == 201, r.text
    job = r.json()
    assert job["id"] == first["id"]
    assert job["counts"] == {"imported": 2 * SLICES, "duplicate": 0, "failed": 1}
    assert job["status"] == "partial" and len(job["files"]) == 2 * SLICES + 1
    assert session.scalar(select(func.count()).select_from(ImportJob)) == 1
    audits = session.scalars(select(AuditLog).where(AuditLog.action == "imaging.import_dicom")
                             .order_by(AuditLog.id)).all()
    assert len(audits) == 2 and audits[1].detail["appended"] is True
    assert audits[1].detail["batch"] == {"imported": SLICES, "duplicate": 0, "failed": 1}
    listed = client.get(f"/api/projects/{p1.id}/imaging/jobs", headers=h).json()
    assert len(listed) == 1


def test_files_batches_append_and_pair_across_batches(client, session, orthanc, project, member):
    p1 = project()
    h = member("ra01", p1)
    first = upload(client, h, p1.id, [("nifti/case1_image.nii.gz", make_nifti())], kind="files").json()
    job = client.post(f"/api/projects/{p1.id}/imaging/files?job_id={first['id']}", headers=h,
                      files=[("files", ("nifti/case1_label.nii.gz", make_nifti()))]).json()
    assert job["id"] == first["id"] and job["counts"]["imported"] == 2
    pairs = client.get(f"/api/projects/{p1.id}/imaging/files", headers=h).json()
    label = next(x for x in pairs if x["filename"].endswith("case1_label.nii.gz"))
    assert label["pairing"] == "paired"


def test_pending_review_counts_accumulate_across_batches(client, session, orthanc, project, member):
    p1 = project()
    h = member("ra01", p1)
    session.add(AccessionAllowlist(project_id=p1.id, accession_number=accession(1)))
    session.commit()
    first = upload(client, h, p1.id, study_files(1)).json()
    job = client.post(f"/api/projects/{p1.id}/imaging/dicom?job_id={first['id']}", headers=h,
                      files=[("files", (n, d)) for n, d in study_files(2)]).json()
    assert job["counts"] == {"imported": SLICES, "duplicate": 0, "failed": 0, "pending": SLICES}
    assert job["status"] == "succeeded"


def test_cannot_append_to_someone_elses_or_other_projects_job(client, session, orthanc, project, member):
    p1 = project()
    h1 = member("ra01", p1)
    h2 = member("ra02", p1)
    first = upload(client, h1, p1.id, study_files(1)).json()
    files = [("files", (n, d)) for n, d in study_files(2)]
    r = client.post(f"/api/projects/{p1.id}/imaging/dicom?job_id={first['id']}", headers=h2, files=files)
    assert r.status_code == 403
    p2 = project("P2")
    h3 = member("ra01b", p2)
    r = client.post(f"/api/projects/{p2.id}/imaging/dicom?job_id={first['id']}", headers=h3, files=files)
    assert r.status_code == 404
    r = client.post(f"/api/projects/{p1.id}/imaging/files?job_id={first['id']}", headers=h1,
                    files=[("files", ("nifti/a_image.nii.gz", make_nifti()))])
    assert r.status_code == 409
    r = client.post(f"/api/projects/{p1.id}/imaging/dicom?job_id=999999", headers=h1, files=files)
    assert r.status_code == 404
    assert session.scalar(select(func.count()).select_from(ImagingInstance)) == SLICES


def test_cannot_append_to_old_job(client, session, orthanc, project, member):
    from datetime import timedelta

    from app.models import utcnow
    p1 = project()
    h = member("ra01", p1)
    first = upload(client, h, p1.id, study_files(1)).json()
    job = session.get(ImportJob, first["id"])
    job.created_at = utcnow() - timedelta(hours=13)
    session.commit()
    r = client.post(f"/api/projects/{p1.id}/imaging/dicom?job_id={first['id']}", headers=h,
                    files=[("files", (n, d)) for n, d in study_files(2)])
    assert r.status_code == 409 and "12 小時" in r.json()["detail"]


def test_too_many_files_returns_chinese_error(client, orthanc, project, member, monkeypatch):
    from app.imaging import router as imaging_router
    p1 = project()
    h = member("ra01", p1)
    monkeypatch.setattr(imaging_router, "UPLOAD_MAX_FILES", 2)
    r = upload(client, h, p1.id, study_files(1))
    assert r.status_code == 413 and "最多 2 個檔案" in r.json()["detail"]


def test_preflight_large_dicom_header_asks_for_more(client, orthanc, project, member):
    """檔頭超過 64 KB（大型私有標籤）的 DICOM：先回 need_more，網頁再送最多 4 MB 就能讀到病人／檢查。"""
    import io

    import pydicom
    p1 = project()
    h = member("ra01", p1)
    ds = pydicom.dcmread(io.BytesIO(make_dicom(1, 1)))
    ds.add_new((0x0009, 0x0010), "LO", "ZZPAD")
    ds.add_new((0x0009, 0x1010), "OB", b"\0" * 300_000)
    buf = io.BytesIO()
    ds.save_as(buf)
    big = buf.getvalue()
    r = client.post(f"/api/projects/{p1.id}/imaging/import/preflight", headers=h, data={"sizes": json.dumps([len(big)])},
                    files=[("files", ("big/IM0001.dcm", big[:HEAD]))])
    assert r.json()["files"][0]["status"] == "need_more"
    r = client.post(f"/api/projects/{p1.id}/imaging/import/preflight", headers=h, data={"sizes": json.dumps([len(big)])},
                    files=[("files", ("big/IM0001.dcm", big))])
    f = r.json()["files"][0]
    assert f["status"] == "new" and f["accession_number"] == accession(1)
