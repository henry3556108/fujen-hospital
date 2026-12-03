"""招標四-4：DICOMweb 研究查詢（QIDO-RS，專案範圍、多種條件）與存入（STOW-RS，需上傳權限、登記到專案）。"""
import pytest

from app.models import AuditLog
from imaging_support import (SLICES, STUDIES, accession, make_dicom, member, orthanc, project,  # noqa: F401
                             study_files, study_uid, upload)

B = "zz-boundary"


def _multipart(parts: list[bytes], ctype: str = "application/dicom") -> bytes:
    body = b""
    for p in parts:
        body += f"--{B}\r\nContent-Type: {ctype}\r\n\r\n".encode() + p + b"\r\n"
    return body + f"--{B}--\r\n".encode()


STOW_CT = f'multipart/related; type="application/dicom"; boundary={B}'


@pytest.fixture
def loaded(client, orthanc, project, member):
    p1 = project()
    p2 = project("P2")
    h = member("ra01", p1)
    upload(client, h, p1.id, [f for no in (1, 2, 3) for f in study_files(no)])
    upload(client, member("ra02", p2), p2.id, study_files(4))
    return client, h, p1.id


def _qido(client, h, pid, **params):
    r = client.get(f"/api/projects/{pid}/imaging/dicomweb/studies", headers=h, params=params)
    return r


def _uids(r):
    assert r.status_code == 200, r.text
    assert r.headers["content-type"].startswith("application/dicom+json")
    return [x["0020000D"]["Value"][0] for x in r.json()]


def test_qido_returns_study_description_and_counts(loaded):
    client, h, pid = loaded
    r = _qido(client, h, pid, StudyInstanceUID=study_uid(2))
    [study] = r.json()
    assert study["00081030"] == {"vr": "LO", "Value": ["MR BRAIN WWO CONTRAST"]}
    assert study["00080050"]["Value"] == [accession(2)]
    assert study["00080061"]["Value"] == ["MR"]
    assert study["00201208"]["Value"] == [SLICES]
    assert study["00100010"]["Value"] == [{"Alphabetic": "SYNTH^2"}]       # 由平台節點補上的病人姓名
    assert study["00081190"]["Value"][0].endswith(f"/dicomweb/projects/{pid}/studies/{study_uid(2)}")


def test_qido_common_conditions(loaded):
    client, h, pid = loaded
    assert _uids(_qido(client, h, pid, PatientID="PAT0003")) == [study_uid(3)]
    assert _uids(_qido(client, h, pid, AccessionNumber=accession(1))) == [study_uid(1)]
    assert _uids(_qido(client, h, pid, AccessionNumber="ACC000*")) == [study_uid(n) for n in (1, 2, 3)]
    assert _uids(_qido(client, h, pid, StudyDate="20240201-20240331")) == [study_uid(2), study_uid(3)]
    assert _uids(_qido(client, h, pid, ModalitiesInStudy="CT")) == [study_uid(1), study_uid(3)]
    assert _uids(_qido(client, h, pid, **{"00100020": "PAT0001"})) == [study_uid(1)]      # 標籤碼
    assert _uids(_qido(client, h, pid, StudyInstanceUID=f"{study_uid(1)},{study_uid(3)}")) == [study_uid(1), study_uid(3)]
    assert _uids(_qido(client, h, pid, limit="1", offset="1")) == [study_uid(2)]
    # OHIF 常帶的參數
    assert _uids(_qido(client, h, pid, StudyInstanceUID=study_uid(1), includefield="00081030,00080060",
                       fuzzymatching="false")) == [study_uid(1)]


def test_qido_is_project_scoped(loaded):
    client, h, pid = loaded
    assert _uids(_qido(client, h, pid, PatientID="PAT0004")) == []          # 研究 4 在別的專案
    assert _uids(_qido(client, h, pid)) == [study_uid(n) for n in (1, 2, 3)]
    assert _qido(client, h, pid + 1).status_code == 403                     # 不是另一個專案的成員


def test_qido_rejects_unknown_or_bad(loaded):
    client, h, pid = loaded
    assert _qido(client, h, pid, PatientName="X").status_code == 400
    assert _qido(client, h, pid, StudyInstanceUID="1.2.x").status_code == 400
    assert _qido(client, h, pid, StudyDate="2024").status_code == 400
    assert _qido(client, h, pid, limit="-1").status_code == 400


def test_stow_stores_and_registers(client, orthanc, project, member, session):
    p1 = project()
    h = member("ra01", p1)
    body = _multipart([make_dicom(2, s) for s in range(1, SLICES + 1)])
    r = client.post(f"/api/projects/{p1.id}/imaging/dicomweb/studies", headers={**h, "Content-Type": STOW_CT},
                    content=body)
    assert r.status_code == 200, r.text
    refs = r.json()["00081199"]["Value"]
    assert len(refs) == SLICES and "00081198" not in r.json()
    assert refs[0]["00081150"]["Value"] == ["1.2.840.10008.5.1.4.1.1.4"]
    # 登記到專案、留匯入紀錄（stow）與稽核
    studies = client.get(f"/api/projects/{p1.id}/imaging/studies", headers=h).json()
    assert [s["study_instance_uid"] for s in studies] == [study_uid(2)]
    job = client.get(f"/api/projects/{p1.id}/imaging/jobs", headers=h).json()[0]
    assert job["kind"] == "stow" and job["counts"]["imported"] == SLICES
    assert session.query(AuditLog).filter(AuditLog.action == "imaging.import_stow").count() == 1
    assert len(orthanc.instances) == SLICES
    # 重送：仍回成功（重複不再存）
    r = client.post(f"/api/projects/{p1.id}/imaging/dicomweb/studies", headers={**h, "Content-Type": STOW_CT},
                    content=body)
    assert r.status_code == 200 and len(r.json()["00081199"]["Value"]) == SLICES


def test_stow_partial_and_all_failed(client, orthanc, project, member):
    p1 = project()
    h = member("ra01", p1)
    r = client.post(f"/api/projects/{p1.id}/imaging/dicomweb/studies", headers={**h, "Content-Type": STOW_CT},
                    content=_multipart([make_dicom(1, 1), b"not a dicom"]))
    assert r.status_code == 202
    assert len(r.json()["00081199"]["Value"]) == 1
    assert r.json()["00081198"]["Value"][0]["00081197"]["Value"] == [0xC000]
    r = client.post(f"/api/projects/{p1.id}/imaging/dicomweb/studies", headers={**h, "Content-Type": STOW_CT},
                    content=_multipart([b"junk"]))
    assert r.status_code == 409


def test_stow_requires_upload_permission(client, orthanc, project, member):
    p1 = project()
    viewer = member("vw01", p1, permissions=("project",))
    r = client.post(f"/api/projects/{p1.id}/imaging/dicomweb/studies", headers={**viewer, "Content-Type": STOW_CT},
                    content=_multipart([make_dicom(1, 1)]))
    assert r.status_code == 403
    outsider = member("ra09", project("P9"))
    r = client.post(f"/api/projects/{p1.id}/imaging/dicomweb/studies", headers={**outsider, "Content-Type": STOW_CT},
                    content=_multipart([make_dicom(1, 1)]))
    assert r.status_code == 403
    assert orthanc.instances == {}


def test_stow_rejects_wrong_content_type(client, orthanc, project, member):
    p1 = project()
    h = member("ra01", p1)
    r = client.post(f"/api/projects/{p1.id}/imaging/dicomweb/studies",
                    headers={**h, "Content-Type": "application/dicom"}, content=make_dicom(1, 1))
    assert r.status_code == 415
    r = client.post(f"/api/projects/{p1.id}/imaging/dicomweb/studies",
                    headers={**h, "Content-Type": f'multipart/related; type="application/dicom+json"; boundary={B}'},
                    content=_multipart([b"{}"], "application/dicom+json"))
    assert r.status_code == 415
