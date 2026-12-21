"""匯入防呆：混入非 DICOM／副檔名與內容不符／DICOMDIR 時列出原因、其他照常；同一研究的欄位不一致要列出。"""
import io

import pydicom
from pydicom.dataset import Dataset, FileMetaDataset
from pydicom.uid import ExplicitVRLittleEndian, generate_uid

from imaging_support import (SLICES, accession, make_dicom, make_nifti, member, orthanc, project,  # noqa: F401
                             study_files, study_uid, upload)

HEAD = 64 * 1024


def _preflight(client, headers, pid, files):
    return client.post(f"/api/projects/{pid}/imaging/import/preflight", headers=headers,
                       files=[("files", (name, content[:HEAD])) for name, content in files])


def _by_name(body):
    return {f["name"]: f for f in body["files"]}


def _dicomdir() -> bytes:
    fm = FileMetaDataset()
    fm.MediaStorageSOPClassUID = "1.2.840.10008.1.3.10"
    fm.MediaStorageSOPInstanceUID = generate_uid()
    fm.TransferSyntaxUID = ExplicitVRLittleEndian
    ds = Dataset()
    ds.file_meta = fm
    ds.FileSetID = "CD1"
    buf = io.BytesIO()
    ds.save_as(buf, enforce_file_format=True)
    return buf.getvalue()


def _variant(no: int, s: int, **tags) -> bytes:
    ds = pydicom.dcmread(io.BytesIO(make_dicom(no, s)))
    for k, v in tags.items():
        setattr(ds, k, v)
    buf = io.BytesIO()
    ds.save_as(buf)
    return buf.getvalue()


JPEG = b"\xff\xd8\xff\xe0\x00\x10JFIF\x00" + bytes(200)


def test_mixed_batch_lists_invalid_files_and_keeps_valid(client, orthanc, project, member):
    p1 = project()
    h = member("ra01", p1)
    files = study_files(1) + [
        ("notes/readme.txt", b"hello"), ("photo.jpg", JPEG), (".DS_Store", b"x"), ("Thumbs.db", b"x"),
        ("fake/IM0001.dcm", JPEG), ("cd/DICOMDIR", _dicomdir()), ("cd/IMG0001", _dicomdir()),
        ("nifti/case1_image.nii.gz", JPEG), ("nifti/case2_image.nii.gz", make_nifti()),
    ]
    f = _by_name(_preflight(client, h, p1.id, files).json())
    for name, _ in study_files(1):
        assert f[name]["status"] == "new"
    for junk in ("notes/readme.txt", "photo.jpg", ".DS_Store", "Thumbs.db"):
        assert f[junk]["status"] == "skip", junk
    assert f["fake/IM0001.dcm"]["status"] == "invalid" and "JPEG" in f["fake/IM0001.dcm"]["reason"]
    assert f["cd/DICOMDIR"]["status"] == "skip" and "DICOMDIR" in f["cd/DICOMDIR"]["reason"]
    assert f["cd/IMG0001"]["status"] == "skip" and "DICOMDIR" in f["cd/IMG0001"]["reason"]
    assert f["nifti/case1_image.nii.gz"]["status"] == "invalid" and "JPEG" in f["nifti/case1_image.nii.gz"]["reason"]
    assert f["nifti/case2_image.nii.gz"]["status"] == "new"
    # 就算送出去，壞檔只影響自己
    job = upload(client, h, p1.id, study_files(1) + [("fake/IM0001.dcm", JPEG), ("cd/IMG0001", _dicomdir())]).json()
    assert job["counts"] == {"imported": SLICES, "duplicate": 0, "failed": 2}
    reasons = {x["filename"]: x["reason"] for x in job["files"]}
    assert "DICOMDIR" in reasons["cd/IMG0001"]


def test_preflight_returns_sex_and_existing_study_values(client, orthanc, project, member):
    p1 = project()
    h = member("ra01", p1)
    upload(client, h, p1.id, study_files(1)[:1])
    body = _preflight(client, h, p1.id, study_files(1)[1:2] + [("s2/IM1.dcm", make_dicom(2, 1))]).json()
    f = _by_name(body)
    assert f["s2/IM1.dcm"]["patient_sex"] == "M"
    assert body["existing_studies"] == {study_uid(1): {"patient_id": "PAT0001", "patient_sex": "F",
                                                       "accession_number": accession(1), "study_date": "20240115"}}


def test_preflight_flags_patient_or_accession_mismatch_with_existing_study(client, orthanc, project, member):
    p1 = project()
    h = member("ra01", p1)
    upload(client, h, p1.id, study_files(1)[:1])
    other = _variant(1, 2, PatientID="OTHER01")
    f = _by_name(_preflight(client, h, p1.id, [("x/IM2.dcm", other)]).json())
    assert f["x/IM2.dcm"]["status"] == "conflict" and "拒收" in f["x/IM2.dcm"]["reason"]
    job = upload(client, h, p1.id, [("x/IM2.dcm", other)]).json()
    assert job["counts"]["failed"] == 1


def test_import_notes_sex_or_date_difference(client, orthanc, project, member):
    p1 = project()
    h = member("ra01", p1)
    upload(client, h, p1.id, study_files(1)[:1])
    job = upload(client, h, p1.id, [("x/IM2.dcm", _variant(1, 2, PatientSex="M", StudyDate="20240116"))]).json()
    [r] = job["files"]
    assert r["status"] == "imported"
    assert "Patient's Sex M" in r["reason"] and "Study Date 20240116" in r["reason"] and "沿用" in r["reason"]
    study = client.get(f"/api/projects/{p1.id}/imaging/studies/{study_uid(1)}", headers=h).json()
    assert study["patient_sex"] == "F" and study["study_date"] == "20240115"


def test_dicomdir_rejected_by_import(client, orthanc, project, member):
    p1 = project()
    h = member("ra01", p1)
    job = upload(client, h, p1.id, [("cd/DICOMDIR", _dicomdir())]).json()
    assert job["counts"]["failed"] == 1 and "DICOMDIR" in job["files"][0]["reason"]


def test_preflight_conflict_matches_import_including_node(client, orthanc, project, member):
    """預檢與匯入時的 _study_conflict 同一套規則：平台節點上同一個 Study UID 有不同病歷號（沒有任何專案的索引）也算衝突。"""
    p1 = project()
    h = member("ra01", p1)
    orthanc.receive(_variant(1, 9, PatientID="SOMEONE-ELSE", SOPInstanceUID=generate_uid()), "MODALITY")
    f = _by_name(_preflight(client, h, p1.id, study_files(1)).json())
    assert {x["status"] for x in f.values()} == {"conflict"}
    job = upload(client, h, p1.id, study_files(1)).json()
    assert job["counts"]["imported"] == 0          # 匯入也拒收：兩邊一致
