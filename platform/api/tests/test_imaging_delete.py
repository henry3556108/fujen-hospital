"""刪除已匯入的影像（研究／序列／單張）與檔案：權限、引用確認、影像節點、重新上傳不算重複、稽核。"""
import json

import pytest
from sqlalchemy import select

from app.imaging.models import (AccessionAllowlist, AccessionReview, ImagingFile, ImagingInstance, ImagingSeries,
                                ImagingStudy)
from app.labeling.models import Annotation
from app.models import AuditLog, Membership
from app.permissions import AccountType
from app.project_cleanup import StorageCleanupTask
from app.training.models import DatasetVersion, TrainingRun
from imaging_support import (SLICES, accession, make_dicom, make_nifti, member, orthanc, project,  # noqa: F401
                             series_uid, sop_uid, study_files, study_uid, upload)


@pytest.fixture
def world(client, orthanc, project, member):
    p1 = project("P1")
    up = member("up01", p1, ("project", "labeling"))
    vw = member("vw01", p1, ("project",))
    assert upload(client, up, p1.id, study_files(1) + study_files(2)).status_code == 201
    return p1, up, vw


def _base(pid):
    return f"/api/projects/{pid}/imaging"


def _delete(client, h, pid, **body):
    return client.post(f"{_base(pid)}/delete", headers=h, json=body)


def _uids(session, pid):
    session.expire_all()
    return sorted(session.scalars(select(ImagingInstance.sop_instance_uid).where(ImagingInstance.project_id == pid)))


def test_delete_study_removes_index_node_and_audits(client, world, session, orthanc):
    p1, up, _ = world
    impact = client.post(f"{_base(p1.id)}/delete/impact", headers=up, json={"study_instance_uid": study_uid(1)}).json()
    assert impact["counts"] == {"studies": 1, "series": 1, "instances": SLICES}
    assert impact["requires_acknowledgement"] is False and impact["blocked"] is False
    r = _delete(client, up, p1.id, study_instance_uid=study_uid(1))
    assert r.status_code == 200, r.text
    assert r.json()["node"] == {"deleted": SLICES, "failed": 0, "deferred": 0, "kept_shared": 0}
    assert all(sop_uid(1, s) not in orthanc.instances for s in range(1, SLICES + 1))
    assert sop_uid(2, 1) in orthanc.instances
    assert _uids(session, p1.id) == sorted(sop_uid(2, s) for s in range(1, SLICES + 1))
    assert session.scalar(select(ImagingStudy).where(ImagingStudy.study_instance_uid == study_uid(1))) is None
    assert session.scalars(select(StorageCleanupTask)).all() == []
    log = session.scalars(select(AuditLog).where(AuditLog.action == "imaging.delete")).one()
    assert log.result == "success" and log.actor == "up01" and log.detail["counts"]["instances"] == SLICES
    studies = client.get(f"{_base(p1.id)}/studies", headers=up).json()
    assert [s["study_instance_uid"] for s in studies] == [study_uid(2)]


def test_viewer_cannot_delete(client, world, session):
    p1, _, vw = world
    assert _delete(client, vw, p1.id, study_instance_uid=study_uid(1)).status_code == 403
    assert client.post(f"{_base(p1.id)}/delete/impact", headers=vw,
                       json={"study_instance_uid": study_uid(1)}).status_code == 403
    assert len(_uids(session, p1.id)) == 2 * SLICES


def test_other_project_cannot_delete(client, world, project, member, session):
    p1, _, _ = world
    p2 = project("P2")
    h2 = member("other", p2, ("project", "labeling"))
    assert _delete(client, h2, p2.id, study_instance_uid=study_uid(1)).status_code == 404
    assert len(_uids(session, p1.id)) == 2 * SLICES


def test_delete_single_instances_and_series_prunes_parents(client, world, session):
    p1, up, _ = world
    r = _delete(client, up, p1.id, study_instance_uid=study_uid(1), series_instance_uid=series_uid(1),
                sop_instance_uids=[sop_uid(1, 1)])
    assert r.status_code == 200, r.text
    assert r.json()["counts"] == {"studies": 0, "series": 0, "instances": 1}
    listed = client.get(f"{_base(p1.id)}/studies/{study_uid(1)}/series/{series_uid(1)}/instances", headers=up).json()
    assert listed["total"] == SLICES - 1
    # 刪掉序列剩下的影像：序列與研究都刪空
    r = _delete(client, up, p1.id, study_instance_uid=study_uid(1), series_instance_uid=series_uid(1))
    assert r.json()["counts"] == {"studies": 1, "series": 1, "instances": SLICES - 1}
    session.expire_all()
    assert session.scalar(select(ImagingSeries).where(ImagingSeries.series_instance_uid == series_uid(1))) is None
    assert session.scalar(select(ImagingStudy).where(ImagingStudy.study_instance_uid == study_uid(1))) is None


def test_unknown_instance_is_404(client, world):
    p1, up, _ = world
    r = _delete(client, up, p1.id, study_instance_uid=study_uid(1), sop_instance_uids=[sop_uid(2, 1)])
    assert r.status_code == 404


def test_reimport_after_delete_is_not_duplicate(client, world, session):
    p1, up, _ = world
    assert _delete(client, up, p1.id, study_instance_uid=study_uid(1)).status_code == 200
    pre = client.post(f"{_base(p1.id)}/import/preflight", headers=up,
                      files=[("files", (n, d[:65536])) for n, d in study_files(1)]).json()
    assert {f["status"] for f in pre["files"]} == {"new"}
    job = upload(client, up, p1.id, study_files(1)).json()
    assert job["counts"]["imported"] == SLICES and job["counts"]["duplicate"] == 0, job


def test_shared_instance_stays_on_node(client, world, project, member, orthanc, session):
    p1, up, _ = world
    p2 = project("P2")
    h2 = member("up02", p2, ("project", "labeling"))
    assert upload(client, h2, p2.id, study_files(1)).json()["counts"]["imported"] == SLICES
    r = _delete(client, up, p1.id, study_instance_uid=study_uid(1)).json()
    assert r["node"] == {"deleted": 0, "failed": 0, "deferred": 0, "kept_shared": SLICES}
    assert sop_uid(1, 1) in orthanc.instances
    assert len(_uids(session, p2.id)) == SLICES


def test_node_failure_is_queued_for_retry(client, world, orthanc, session, monkeypatch):
    p1, up, _ = world

    def boom(_sop, **_kw):
        raise RuntimeError("node down")
    monkeypatch.setattr(orthanc, "delete", boom)
    r = _delete(client, up, p1.id, study_instance_uid=study_uid(1))
    # 遇到第一個失敗就停：1 張失敗，其餘沒試的記為稍後清理（不算失敗）
    assert r.status_code == 200 and r.json()["node"]["failed"] == 1 and r.json()["node"]["deferred"] == SLICES - 1
    tasks = session.scalars(select(StorageCleanupTask)).all()
    assert sorted(t.ref for t in tasks) == sorted(sop_uid(1, s) for s in range(1, SLICES + 1))
    # 遇到第一個失敗就停（節點連不上時不讓請求卡住），其餘原封不動留在清單
    assert sum(t.attempts for t in tasks) == 1 and sum("node down" in t.last_error for t in tasks) == 1
    # 索引已刪：重新上傳不算重複
    assert upload(client, up, p1.id, study_files(1)).json()["counts"]["imported"] == SLICES


def _annotate(session, pid, no, s=1, **kw):
    a = Annotation(project_id=pid, study_instance_uid=study_uid(no), series_instance_uid=series_uid(no),
                   sop_instance_uid=sop_uid(no, s), kind="classification", payload={"label": "nodule"},
                   created_by="up01", updated_by="up01", **kw)
    session.add(a)
    session.commit()
    return a


def test_referenced_by_annotations_requires_acknowledgement(client, world, session):
    p1, up, _ = world
    a_id = _annotate(session, p1.id, 1).id
    other_id = _annotate(session, p1.id, 2).id
    r = _delete(client, up, p1.id, study_instance_uid=study_uid(1))
    assert r.status_code == 409
    detail = r.json()["detail"]
    assert detail["impact"]["annotations"]["total"] == 1 and detail["impact"]["requires_acknowledgement"]
    assert len(_uids(session, p1.id)) == 2 * SLICES
    denied = session.scalars(select(AuditLog).where(AuditLog.action == "imaging.delete")).one()
    assert denied.result == "denied" and denied.detail["reason"] == "not_acknowledged"
    r = _delete(client, up, p1.id, study_instance_uid=study_uid(1), acknowledge=True)
    assert r.status_code == 200 and r.json()["annotations_deleted"] == 1
    session.expire_all()
    assert session.get(Annotation, a_id) is None and session.get(Annotation, other_id) is not None


def test_finished_training_kept_preparing_training_blocks(client, world, session, store):
    p1, up, _ = world
    manifest = {"items": [{"id": sop_uid(1, 1), "group": study_uid(1), "files": {}}]}
    store.put("projects/1/training/m.json", json.dumps(manifest).encode())
    v = DatasetVersion(project_id=p1.id, kind="image_classification", content_hash="h1",
                       manifest_key="projects/1/training/m.json", item_count=1,
                       source={"type": "dicom", "studies": "all"}, created_by="up01")
    session.add(v)
    session.flush()
    done = TrainingRun(project_id=p1.id, dataset_version_id=v.id, name="run1", kind="image_classification",
                       executor="fake", config={}, seed=1, status="succeeded", metrics={"acc": 0.9},
                       created_by="up01")
    session.add(done)
    session.commit()
    impact = client.post(f"{_base(p1.id)}/delete/impact", headers=up, json={"study_instance_uid": study_uid(1)}).json()
    assert [r["id"] for r in impact["training_runs"]] == [done.id] and impact["requires_acknowledgement"]
    # 準備資料中的訓練：擋下
    prep = TrainingRun(project_id=p1.id, name="run2", kind="image_classification", executor="fake", config={},
                       seed=1, status="preparing", created_by="up01")
    session.add(prep)
    session.commit()
    r = _delete(client, up, p1.id, study_instance_uid=study_uid(1), acknowledge=True)
    assert r.status_code == 409 and "準備資料" in r.json()["detail"]["message"]
    prep.status = "cancelled"
    session.commit()
    r = _delete(client, up, p1.id, study_instance_uid=study_uid(1), acknowledge=True)
    assert r.status_code == 200, r.text
    session.expire_all()
    kept = session.get(TrainingRun, done.id)
    assert kept.status == "succeeded" and kept.metrics == {"acc": 0.9} and kept.dataset_version_id == v.id
    assert store.get("projects/1/training/m.json")


def test_reviewer_deletes_pending_study_and_review_is_cleared(client, orthanc, project, add_user, session):
    p1 = project("P1")
    up_user, up = add_user("ra01")
    pi_user, pi = add_user("pi01")
    session.add(Membership(user_id=up_user.id, project_id=p1.id, role="research_assistant",
                           permissions=["project", "labeling"]))
    session.add(Membership(user_id=pi_user.id, project_id=p1.id, role="principal_investigator",
                           permissions=["project", "labeling"]))
    session.add(AccessionAllowlist(project_id=p1.id, accession_number=accession(1)))
    session.commit()
    upload(client, up, p1.id, study_files(3))      # 清單外：審核中
    assert session.scalars(select(AccessionReview)).one().status == "pending"
    assert _delete(client, up, p1.id, study_instance_uid=study_uid(3)).status_code == 404
    assert _delete(client, pi, p1.id, study_instance_uid=study_uid(3)).status_code == 200
    session.expire_all()
    assert session.scalars(select(AccessionReview)).all() == []
    assert _uids(session, p1.id) == []


def test_admin_can_delete(client, world, add_user, session):
    p1, _, _ = world
    _, admin = add_user("admin01", AccountType.ADMIN)
    assert _delete(client, admin, p1.id, study_instance_uid=study_uid(2)).status_code == 200


def test_delete_file_unpairs_label(client, world, session, store):
    p1, up, vw = world
    files = [("liver_001_image.nii.gz", make_nifti()), ("liver_001_label.nii.gz", make_nifti())]
    assert upload(client, up, p1.id, files, kind="files").status_code == 201
    image = session.scalar(select(ImagingFile).where(ImagingFile.role == "image"))
    key = image.object_key
    assert client.delete(f"{_base(p1.id)}/files/{image.id}", headers=vw).status_code == 403
    r = client.delete(f"{_base(p1.id)}/files/{image.id}", headers=up)
    assert r.status_code == 200 and r.json()["unpaired_labels"] == 1
    session.expire_all()
    label = session.scalar(select(ImagingFile).where(ImagingFile.role == "label"))
    assert label.pairing == "unpaired" and label.paired_file_id is None
    assert key not in store.list("projects/")
    assert session.scalars(select(AuditLog).where(AuditLog.action == "imaging.delete_file")).one()
    # 重新上傳同名影像不會被當成重複
    again = upload(client, up, p1.id, files[:1], kind="files").json()
    assert again["counts"]["imported"] == 1


# ---------- 2026-12-22 審查修正 ----------

def test_node_failure_is_retried_on_next_delete(client, world, orthanc, session, monkeypatch):
    p1, up, _ = world
    real = orthanc.delete

    def boom(_sop, **_kw):
        raise RuntimeError("node down")
    monkeypatch.setattr(orthanc, "delete", boom)
    assert _delete(client, up, p1.id, study_instance_uid=study_uid(1)).json()["node"]["failed"] == 1
    monkeypatch.setattr(orthanc, "delete", real)
    r = _delete(client, up, p1.id, study_instance_uid=study_uid(2))
    assert r.status_code == 200 and r.json()["node"]["failed"] == 0
    session.expire_all()
    assert session.scalars(select(StorageCleanupTask)).all() == []
    assert all(sop_uid(1, s) not in orthanc.instances for s in range(1, SLICES + 1))
    retry = session.scalars(select(AuditLog).where(AuditLog.action == "imaging.delete_node",
                                                   AuditLog.target == "imaging-node")).one()
    assert retry.result == "success" and retry.detail["deleted"] == SLICES
    assert retry.actor == "system" and retry.detail["triggered_by"] == "up01"
    assert session.scalars(select(AuditLog).where(AuditLog.action == "project.data_cleanup")).all() == []


def test_node_retry_keeps_reimported_instance(client, world, orthanc, session, monkeypatch):
    """刪除後、影像節點清理前又重新匯入同一張：清理時再確認，影像留在節點上，工作移除。"""
    p1, up, _ = world
    real = orthanc.delete

    def boom(_sop, **_kw):
        raise RuntimeError("node down")
    monkeypatch.setattr(orthanc, "delete", boom)
    _delete(client, up, p1.id, study_instance_uid=study_uid(1))
    monkeypatch.setattr(orthanc, "delete", real)
    assert upload(client, up, p1.id, study_files(1)).json()["counts"]["imported"] == SLICES
    _delete(client, up, p1.id, study_instance_uid=study_uid(2))
    session.expire_all()
    assert session.scalars(select(StorageCleanupTask)).all() == []
    assert all(sop_uid(1, s) in orthanc.instances for s in range(1, SLICES + 1))
    assert len(_uids(session, p1.id)) == SLICES


def test_pending_batch_items_counted_as_skipped(client, world, session):
    from app.labeling.models import AutolabelBatch, AutolabelBatchItem
    p1, up, _ = world
    b = AutolabelBatch(project_id=p1.id, model="m", total=1, created_by="up01", status="queued")
    session.add(b)
    session.flush()
    session.add(AutolabelBatchItem(batch_id=b.id, project_id=p1.id, position=1, study_instance_uid=study_uid(1),
                                   sop_instance_uid=sop_uid(1, 1)))
    session.commit()
    assert _delete(client, up, p1.id, study_instance_uid=study_uid(1)).json()["autolabel_cancelled"] == 1
    session.expire_all()
    item = session.scalars(select(AutolabelBatchItem)).one()
    batch = session.get(AutolabelBatch, b.id)
    assert item.status == "skipped" and item.reason == "影像已刪除"
    assert batch.skipped == 1 and batch.status == "done"


def test_training_check_reports_partial(client, world, session, store, monkeypatch):
    from app.imaging import deletion
    p1, up, _ = world
    store.put("projects/1/training/m2.json", json.dumps({"items": []}).encode())
    v = DatasetVersion(project_id=p1.id, kind="image_classification", content_hash="h2",
                       manifest_key="projects/1/training/m2.json", item_count=0,
                       source={"type": "dicom", "studies": "all"}, created_by="up01")
    session.add(v)
    session.flush()
    session.add(TrainingRun(project_id=p1.id, dataset_version_id=v.id, name="r", kind="image_classification",
                            executor="fake", config={}, seed=1, status="succeeded", created_by="up01"))
    session.commit()
    body = {"study_instance_uid": study_uid(1)}
    assert client.post(f"{_base(p1.id)}/delete/impact", headers=up, json=body).json()["training_check"] == \
        {"partial": False, "unchecked_versions": 0}
    monkeypatch.setattr(deletion, "MAX_MANIFESTS", 0)
    assert client.post(f"{_base(p1.id)}/delete/impact", headers=up, json=body).json()["training_check"] == \
        {"partial": True, "unchecked_versions": 1}


def test_training_referenced_via_source_studies_without_manifest(client, world, session, store):
    """來源有研究清單、整個研究刪除：不必讀清單就算引用（清單不存在也一樣）。"""
    p1, up, _ = world
    v = DatasetVersion(project_id=p1.id, kind="image_classification", content_hash="h3",
                       manifest_key="projects/1/training/missing.json", item_count=1,
                       source={"type": "dicom", "studies": [study_uid(1)]}, created_by="up01")
    session.add(v)
    session.flush()
    run = TrainingRun(project_id=p1.id, dataset_version_id=v.id, name="r", kind="image_classification",
                      executor="fake", config={}, seed=1, status="succeeded", created_by="up01")
    session.add(run)
    session.commit()
    impact = client.post(f"{_base(p1.id)}/delete/impact", headers=up, json={"study_instance_uid": study_uid(1)}).json()
    assert [r["id"] for r in impact["training_runs"]] == [run.id]
    impact = client.post(f"{_base(p1.id)}/delete/impact", headers=up, json={"study_instance_uid": study_uid(2)}).json()
    assert impact["training_runs"] == []


def test_node_retry_is_small_and_stuck_tasks_do_not_starve_others(client, world, orthanc, session, monkeypatch):
    """重試在刪除自己的節點清理之後跑：最多 RETRY_LIMIT 筆、嘗試次數少的先、遇到失敗就停。"""
    from app.imaging import deletion
    p1, up, _ = world
    stuck = StorageCleanupTask(kind="orthanc_instance", ref="stuck-sop", project_id=99, attempts=7, last_error="x")
    fresh = [StorageCleanupTask(kind="orthanc_instance", ref=f"gone-{n}", project_id=99) for n in range(3)]
    session.add_all([stuck, *fresh])
    session.commit()
    calls = []
    real = orthanc.delete

    def tracking(sop, **_kw):
        calls.append(sop)
        if sop == "stuck-sop":
            raise RuntimeError("still broken")
        if sop.startswith("gone-"):
            return None
        return real(sop)
    monkeypatch.setattr(orthanc, "delete", tracking)
    monkeypatch.setattr(deletion, "RETRY_LIMIT", 2)
    assert _delete(client, up, p1.id, study_instance_uid=study_uid(1)).status_code == 200
    retried = [c for c in calls if not c.startswith(sop_uid(1, 1)[:-1])]
    assert retried == ["gone-0", "gone-1"]           # 新的先、只做 2 筆；一直失敗的排在後面
    session.expire_all()
    assert sorted(t.ref for t in session.scalars(select(StorageCleanupTask))) == ["gone-2", "stuck-sop"]


def test_delete_conflicts_when_instances_vanish_concurrently(client, world, session, monkeypatch):
    """選定範圍後、取鎖前影像被別人刪掉：回 409 請重新整理，不寫刪除稽核。"""
    from app.imaging import deletion
    p1, up, _ = world
    real_impact = deletion.impact

    def racing(sess, store, project_id, sel):
        out = real_impact(sess, store, project_id, sel)
        sess.execute(deletion.delete(ImagingInstance).where(ImagingInstance.sop_instance_uid == sop_uid(1, 1)))
        return out
    monkeypatch.setattr(deletion, "impact", racing)
    r = _delete(client, up, p1.id, study_instance_uid=study_uid(1))
    assert r.status_code == 409 and "重新整理" in r.json()["detail"]["message"]
    assert session.scalars(select(AuditLog).where(AuditLog.action == "imaging.delete")).all() == []


def test_node_budget_defers_untried_and_bounds_each_call(client, world, orthanc, session, monkeypatch):
    """時間用完沒試的影像記為「稍後清理」（不算失敗）；每個節點請求的逾時不超過 NODE_CALL_TIMEOUT。"""
    from app.imaging import deletion
    p1, up, _ = world
    timeouts = []
    real = orthanc.delete
    clock = {"t": 1000.0}
    monkeypatch.setattr(deletion.time, "monotonic", lambda: clock["t"])

    def slow(sop, *, timeout=None):
        timeouts.append(timeout)
        clock["t"] += 15            # 每張花 15 秒：第 2 張之後就超過 20 秒上限
        real(sop)
    monkeypatch.setattr(orthanc, "delete", slow)
    node = _delete(client, up, p1.id, study_instance_uid=study_uid(1)).json()["node"]
    assert node["deleted"] == 2 and node["failed"] == 0 and node["deferred"] == SLICES - 2
    assert timeouts[0] == deletion.NODE_CALL_TIMEOUT and all(0 < t <= deletion.NODE_CALL_TIMEOUT for t in timeouts)
    session.expire_all()
    left = session.scalars(select(StorageCleanupTask)).all()
    assert len(left) == SLICES - 2 and all(t.attempts == 0 for t in left)
