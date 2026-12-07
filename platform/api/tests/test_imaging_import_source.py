"""匯入工作的來源：批次匯入程式（X-Import-Client: importer/<版本>）或網頁；以及下載批次匯入程式。"""
import hashlib
import json

from sqlalchemy import select

from app.db_init import ADDED_COLUMNS
from app.imaging.service import source_of
from app.models import AuditLog
from app.permissions import AccountType
from imaging_support import make_nifti, member, orthanc, project, study_files  # noqa: F401

IMPORTER = {"X-Import-Client": "importer/0.1.0"}


def _post(client, headers, pid, files, kind="dicom"):
    return client.post(f"/api/projects/{pid}/imaging/{kind}", headers=headers,
                       files=[("files", (name, data)) for name, data in files])


def test_web_upload_is_source_web(client, orthanc, project, member):
    p1 = project()
    h = member("ra01", p1)
    job = _post(client, h, p1.id, study_files(1)).json()
    assert job["source"] == "web"
    jobs = client.get(f"/api/projects/{p1.id}/imaging/jobs", headers=h).json()
    assert jobs[0]["source"] == "web"


def test_importer_dicom_and_files_jobs_are_source_importer(client, session, orthanc, project, member):
    p1 = project()
    h = member("ra01", p1)
    dicom = _post(client, {**h, **IMPORTER}, p1.id, study_files(1)).json()
    files = _post(client, {**h, **IMPORTER}, p1.id, [("a_image.nii.gz", make_nifti())], kind="files").json()
    assert dicom["source"] == "importer" and files["source"] == "importer"
    jobs = {j["id"]: j for j in client.get(f"/api/projects/{p1.id}/imaging/jobs", headers=h).json()}
    assert jobs[dicom["id"]]["source"] == "importer" and jobs[files["id"]]["source"] == "importer"
    detail = client.get(f"/api/projects/{p1.id}/imaging/jobs/{dicom['id']}", headers=h).json()
    assert detail["source"] == "importer"
    audit = session.scalars(select(AuditLog).where(AuditLog.action == "imaging.import_dicom")).one()
    assert audit.detail["client"] == "importer/0.1.0"


def test_source_header_only_labels_never_grants(client, orthanc, project, member):
    p1 = project()
    h = member("viewer", p1, permissions=("project",))
    assert _post(client, {**h, **IMPORTER}, p1.id, study_files(1)).status_code == 403


def test_source_of_rejects_other_values():
    assert source_of("importer/0.1.0") == "importer"
    assert source_of(" importer/1.2.3rc1 ") == "importer"
    for value in (None, "", "importer", "importer/", "curl/8.0", "importer/0.1 x", "importer/" + "9" * 40):
        assert source_of(value) == "web"


def test_db_init_adds_source_column_with_web_default():
    ddl = {(t, c): d for t, c, d in ADDED_COLUMNS}
    assert "DEFAULT 'web'" in ddl[("imaging_import_jobs", "source")]


# ---------- 下載批次匯入程式 ----------

def _dist(tmp_path, monkeypatch, *, readme="# 批次匯入程式"):
    folder = tmp_path / "importer-dist"
    folder.mkdir()
    data = b"PK\x05\x06" + b"\0" * 18
    (folder / "importer-0.1.0.zip").write_bytes(data)
    (folder / "README.md").write_text(readme, encoding="utf-8")
    sha = hashlib.sha256(data).hexdigest()
    (folder / "importer.json").write_text(json.dumps({"version": "0.1.0", "filename": "importer-0.1.0.zip",
                                                      "size": len(data), "sha256": sha}))
    monkeypatch.setenv("IMPORTER_DIST_DIR", str(folder))
    return data, sha


def _coder(session, add_user, name="coder01", role="coder_assistant"):
    from app.models import Membership, Project
    user, h = add_user(name)
    project = Project(name=f"P-{name}", description="")
    session.add(project)
    session.flush()
    session.add(Membership(user_id=user.id, project_id=project.id, role=role, permissions=["project"]))
    session.commit()
    return h


def test_importer_info_and_download_for_it_staff(client, session, add_user, tmp_path, monkeypatch):
    data, sha = _dist(tmp_path, monkeypatch)
    _, admin = add_user("admin-it", AccountType.ADMIN)
    coder = _coder(session, add_user)
    for h in (admin, coder):
        info = client.get("/api/tools/importer", headers=h).json()
        assert info == {"available": True, "version": "0.1.0", "filename": "importer-0.1.0.zip", "size": len(data),
                        "sha256": sha, "readme": "# 批次匯入程式"}
        r = client.get("/api/tools/importer/download", headers=h)
        assert r.status_code == 200 and r.content == data
        assert r.headers["content-type"] == "application/zip"
        assert 'filename="importer-0.1.0.zip"' in r.headers["content-disposition"]
        assert r.headers["x-content-sha256"] == sha
    assert client.get("/api/me", headers=coder).json()["it_tools"] is True
    assert client.get("/api/me", headers=admin).json()["it_tools"] is True


def test_importer_forbidden_for_other_roles(client, session, add_user, tmp_path, monkeypatch):
    _dist(tmp_path, monkeypatch)
    _, nobody = add_user("someone")                                   # 不屬於任何專案
    ra = _coder(session, add_user, "ra-x", role="research_assistant")  # 研究助理不是資訊人員
    for h in (nobody, ra):
        assert client.get("/api/tools/importer", headers=h).status_code == 403
        r = client.get("/api/tools/importer/download", headers=h)
        assert r.status_code == 403 and "資訊人員" in r.json()["detail"]
        assert client.get("/api/me", headers=h).json()["it_tools"] is False


def test_importer_download_requires_login(client, tmp_path, monkeypatch):
    _dist(tmp_path, monkeypatch)
    assert client.get("/api/tools/importer").status_code == 401
    assert client.get("/api/tools/importer/download").status_code == 401


def test_importer_not_packaged_is_safe_default(client, add_user, tmp_path, monkeypatch):
    monkeypatch.setenv("IMPORTER_DIST_DIR", str(tmp_path / "missing"))
    _, h = add_user("someone", AccountType.ADMIN)
    assert client.get("/api/tools/importer", headers=h).json() == {"available": False}
    r = client.get("/api/tools/importer/download", headers=h)
    assert r.status_code == 404 and "沒有附批次匯入程式" in r.json()["detail"]


def test_importer_manifest_cannot_point_outside_folder(client, add_user, tmp_path, monkeypatch):
    _dist(tmp_path, monkeypatch)
    (tmp_path / "secret.zip").write_bytes(b"x")
    (tmp_path / "importer-dist" / "importer.json").write_text(json.dumps({"version": "x", "filename": "../secret.zip"}))
    _, h = add_user("someone", AccountType.ADMIN)
    assert client.get("/api/tools/importer", headers=h).json() == {"available": False}
    assert client.get("/api/tools/importer/download", headers=h).status_code == 404
