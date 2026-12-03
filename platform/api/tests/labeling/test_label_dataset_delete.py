"""標註資料集刪除（walk A2）：建立者或計畫主持人／管理者才能刪；被訓練用過的不能刪；成功與拒絕都寫稽核。"""
from sqlalchemy import select

from app.labeling.models import LabelDatasetVersion
from app.models import AuditLog, Membership
from app.training.models import TrainingRun


def _create(client, lab, headers, name):
    r = client.post(f"{lab.base}/datasets", headers=headers, json={"name": name, "task": "classification"})
    assert r.status_code == 201, r.text
    return r.json()


def _audits(session, ds_id):
    session.expire_all()
    return list(session.scalars(select(AuditLog).where(AuditLog.action == "label_dataset.delete",
                                                      AuditLog.target.like(f"%label_dataset:{ds_id}"))
                                .order_by(AuditLog.id)))


def _listed(client, lab, headers, ds_id):
    return next(d for d in client.get(f"{lab.base}/datasets", headers=headers).json() if d["id"] == ds_id)


def test_only_creator_pi_or_admin_can_delete(client, lab, member, add_user, session):
    other = member("md02", lab.project, ("project", "labeling"))
    pi_user, pi = add_user("pi09")
    session.add(Membership(user_id=pi_user.id, project_id=lab.pid, role="principal_investigator",
                           permissions=["project", "labeling", "training", "coding", "prediction"]))
    session.commit()
    ds = _create(client, lab, lab.doctor, "ZZ驗操_診斷")

    assert _listed(client, lab, lab.doctor, ds["id"])["can_delete"] is True
    assert _listed(client, lab, other, ds["id"])["can_delete"] is False
    assert _listed(client, lab, lab.viewer, ds["id"])["can_delete"] is False      # 沒有標註權限
    assert _listed(client, lab, pi, ds["id"])["can_delete"] is True

    r = client.delete(f"{lab.base}/datasets/{ds['id']}", headers=other)
    assert r.status_code == 403 and "建立這個標註資料集的人" in r.json()["detail"]["message"]
    assert client.delete(f"{lab.base}/datasets/{ds['id']}", headers=lab.viewer).status_code == 403
    assert client.delete(f"{lab.base}/datasets/{ds['id']}", headers=pi).status_code == 204
    audits = _audits(session, ds["id"])
    assert [(a.actor, a.result) for a in audits] == [("md02", "denied"), ("pi09", "success")]
    assert audits[0].detail["reason"] == "not_owner"
    assert audits[1].detail["name"] == "ZZ驗操_診斷" and audits[1].detail["created_by"] == "md01"

    mine = _create(client, lab, lab.doctor, "自己的")
    assert client.delete(f"{lab.base}/datasets/{mine['id']}", headers=lab.doctor).status_code == 204
    assert client.get(f"{lab.base}/datasets/{mine['id']}", headers=lab.viewer).status_code == 404


def test_dataset_used_by_training_cannot_be_deleted(client, lab, session):
    ds = _create(client, lab, lab.doctor, "訓練用")
    session.add(LabelDatasetVersion(project_id=lab.pid, dataset_id=ds["id"], version=1, items=[[1, 1]],
                                    content_hash="h", annotations=1, by_class={"a": 1}, created_by="md01"))
    run = TrainingRun(project_id=lab.pid, dataset_version_id=1, kind="image_classification", executor="template",
                      config={}, seed=1, created_by="md01", label_dataset_id=ds["id"], label_dataset_version=1)
    session.add(run)
    session.commit()

    listed = _listed(client, lab, lab.doctor, ds["id"])
    assert listed["can_delete"] is True and listed["used_by_runs"] == [run.id]
    r = client.delete(f"{lab.base}/datasets/{ds['id']}", headers=lab.doctor)
    assert r.status_code == 409 and f"#{run.id}" in r.json()["detail"] and "先到建模管理刪除" in r.json()["detail"]
    session.expire_all()
    assert session.scalar(select(LabelDatasetVersion).where(LabelDatasetVersion.dataset_id == ds["id"])) is not None
    audits = _audits(session, ds["id"])
    assert [(a.result, a.detail["reason"], a.detail["training_runs"]) for a in audits] == [
        ("denied", "used_by_training", [run.id])]

    # 刪掉訓練紀錄後就可以刪
    session.delete(session.get(TrainingRun, run.id))
    session.commit()
    assert client.delete(f"{lab.base}/datasets/{ds['id']}", headers=lab.doctor).status_code == 204
    session.expire_all()
    assert session.scalar(select(LabelDatasetVersion).where(LabelDatasetVersion.dataset_id == ds["id"])) is None
    assert _audits(session, ds["id"])[-1].detail["versions"] == 1


def test_dataset_studies_sorted_by_accession_and_only_members(client, lab):
    """六-3「部分影像」：只列資料集內（已確認標註）的研究，依影像編號排序（walk A2 #3）。"""
    from imaging_support import STUDIES, accession, study_uid

    picked = sorted(STUDIES)[:3]
    for no in reversed(picked):
        r = client.post(f"{lab.base}/annotations", headers=lab.doctor,
                        json={**lab.target(no, None), "kind": "classification", "payload": {"label": "nodule"}})
        assert r.status_code == 201, r.text
    ds = client.post(f"{lab.base}/datasets", headers=lab.doctor,
                     json={"name": "結節", "task": "classification", "classes": ["nodule"]}).json()
    got = client.get(f"{lab.base}/datasets/{ds['id']}/studies", headers=lab.viewer)
    assert got.status_code == 200
    expected = sorted(({"study_instance_uid": study_uid(no), "accession_number": accession(no)} for no in picked),
                      key=lambda s: s["accession_number"])
    assert got.json() == expected
    assert all(s["study_instance_uid"] != study_uid(no) for s in got.json() for no in STUDIES if no not in picked)
    # 別的專案的人看不到
    other_pid = lab.pid + 999
    assert client.get(f"/api/projects/{other_pid}/labels/datasets/{ds['id']}/studies",
                      headers=lab.viewer).status_code == 403
