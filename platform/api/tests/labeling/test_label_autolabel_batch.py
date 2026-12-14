"""批次自動影像標注：建立、權限、專案邊界、上限、背景逐張處理、略過與失敗計數、取消、取代規則、一次確認。"""
import pytest
from sqlalchemy import select

from app.labeling import batch as autolabel_batch
from app.labeling.autolabel import InMemoryAutolabel
from app.labeling.models import Annotation, AutolabelBatch, AutolabelBatchItem
from app.models import AuditLog
from imaging_support import sop_uid, study_uid


@pytest.fixture
def auto(app):
    client = InMemoryAutolabel()
    app.state.autolabel = client
    app.state.autolabel_batch_inline = True      # 測試：送出後直接在請求內處理完
    return client


def _items(*pairs):
    return [{"study_instance_uid": study_uid(no), "sop_instance_uid": sop_uid(no, s), "label": f"研究{no} 第 {s} 張"}
            for no, s in pairs]


def _create(client, lab, items, model="mem_segmentation", headers=None, **extra):
    return client.post(f"{lab.base}/autolabel/batches", headers=headers or lab.doctor,
                       json={"model": model, "items": items, **extra})


def test_batch_processes_every_image_and_records_results(client, lab, auto, session):
    r = _create(client, lab, _items((1, 1), (1, 2), (1, 3), (2, 1)), scope="研究 1 全部＋研究 2 第 1 張")
    assert r.status_code == 201, r.text
    bid = r.json()["id"]
    detail = client.get(f"{lab.base}/autolabel/batches/{bid}", headers=lab.viewer).json()
    assert detail["status"] == "done" and detail["total"] == 4
    assert (detail["succeeded"], detail["skipped"], detail["failed"], detail["processed"]) == (4, 0, 0, 4)
    assert [i["position"] for i in detail["items"]] == [1, 2, 3, 4]
    assert all(i["status"] == "succeeded" and i["annotation_id"] and i["annotation_status"] == "draft"
               for i in detail["items"])
    # 一次只送一張，順序照畫面
    assert auto.calls == [("mem_segmentation", sop_uid(1, 1)), ("mem_segmentation", sop_uid(1, 2)),
                          ("mem_segmentation", sop_uid(1, 3)), ("mem_segmentation", sop_uid(2, 1))]
    listed = client.get(f"{lab.base}/autolabel/batches", headers=lab.viewer).json()
    assert listed[0]["id"] == bid and listed[0]["scope"] == "研究 1 全部＋研究 2 第 1 張"
    actions = [a for a, in session.execute(select(AuditLog.action).where(AuditLog.action.like("autolabel.batch_%")))]
    assert actions == ["autolabel.batch_create", "autolabel.batch_complete"]
    # 每張也照單張留下執行紀錄
    assert len(client.get(f"{lab.base}/autolabel/runs", headers=lab.viewer).json()) == 4


def test_batch_requires_labeling_permission_and_login(client, lab, auto):
    assert _create(client, lab, _items((1, 1)), headers=lab.viewer).status_code == 403
    assert client.post(f"{lab.base}/autolabel/batches", json={"model": "mem_segmentation",
                                                              "items": _items((1, 1))}).status_code == 401


def test_batch_rejects_images_outside_the_project(client, lab, auto, project, member, session):
    other = project("P2")
    md2 = member("md02", other, ("project", "labeling"))
    # P2 的成員送 P1 的影像：404，不建立批次
    r = client.post(f"/api/projects/{other.id}/labels/autolabel/batches", headers=md2,
                    json={"model": "mem_segmentation", "items": _items((1, 1))})
    assert r.status_code == 404
    # 同一個研究但影像 UID 不屬於它
    bad = [{"study_instance_uid": study_uid(1), "sop_instance_uid": sop_uid(2, 1)}]
    assert _create(client, lab, bad).status_code == 404
    assert session.scalar(select(AutolabelBatch.id)) is None


def test_batch_limits_and_validation(client, lab, auto, monkeypatch):
    assert _create(client, lab, []).status_code == 422
    dup = _items((1, 1), (1, 1))
    r = _create(client, lab, dup)
    assert r.status_code == 422 and "重複" in r.json()["detail"]
    monkeypatch.setattr(autolabel_batch, "MAX_ITEMS", 2)
    r = _create(client, lab, _items((1, 1), (1, 2), (1, 3)))
    assert r.status_code == 422 and "最多 2 張" in r.json()["detail"]
    assert _create(client, lab, _items((1, 1)), model="no_such_model").status_code == 404


def test_skipped_and_failed_are_counted_separately(client, lab, auto, app):
    auto.empty_segmentation = True          # 全是背景：略過
    bid = _create(client, lab, _items((1, 1), (1, 2))).json()["id"]
    d = client.get(f"{lab.base}/autolabel/batches/{bid}", headers=lab.doctor).json()
    assert (d["succeeded"], d["skipped"], d["failed"], d["status"]) == (0, 2, 0, "done")
    assert all(i["status"] == "skipped" and "沒有偵測到任何類別" in i["reason"] for i in d["items"])
    # 建立後服務離線：失敗（先不處理，離線後再跑背景）
    auto.empty_segmentation = False
    app.state.autolabel_batch_inline = False
    app.state.autolabel_batch_event = type("E", (), {"set": lambda self: None})()   # 不啟動背景執行緒
    bid = _create(client, lab, _items((2, 1))).json()["id"]
    auto.offline = True
    autolabel_batch.run_pending(app.state)
    d = client.get(f"{lab.base}/autolabel/batches/{bid}", headers=lab.doctor).json()
    assert (d["succeeded"], d["skipped"], d["failed"]) == (0, 0, 1)
    assert "無法連線" in d["items"][0]["reason"]


def test_format_rejection_is_skipped_with_an_explanation(client, lab, auto):
    """轉接服務拒絕（例如切面不足無法組成 3D 體積）：記為略過，原因是白話說明＋技術代碼。"""
    auto.reject = ("not_grayscale", "只支援單色（灰階）影像，這個序列是 RGB")
    bid = _create(client, lab, _items((1, 1), (1, 2))).json()["id"]
    d = client.get(f"{lab.base}/autolabel/batches/{bid}", headers=lab.doctor).json()
    assert (d["succeeded"], d["skipped"], d["failed"]) == (0, 2, 0)
    for i in d["items"]:
        assert i["status"] == "skipped"
        assert i["reason"].startswith("這份資料格式不允許：影像不是單色（灰階）影像")
        assert "\n原因：" in i["reason"] and "\n建議做法：" in i["reason"]
        assert i["reason"].endswith("技術代碼：not_grayscale（HTTP 422）；服務訊息：只支援單色（灰階）影像，這個序列是 RGB")


def test_cancel_stops_pending_images(client, lab, auto, app, session):
    app.state.autolabel_batch_inline = False
    app.state.autolabel_batch_event = type("E", (), {"set": lambda self: None})()   # 不啟動背景執行緒
    bid = _create(client, lab, _items((1, 1), (1, 2), (1, 3))).json()["id"]
    assert autolabel_batch.run_pending(app.state, max_items=1) == 1
    # 只有 Labeling 權限的檢視者不能取消
    assert client.post(f"{lab.base}/autolabel/batches/{bid}/cancel", headers=lab.viewer).status_code == 403
    r = client.post(f"{lab.base}/autolabel/batches/{bid}/cancel", headers=lab.doctor)
    assert r.status_code == 200 and r.json()["status"] == "cancelled"
    assert autolabel_batch.run_pending(app.state) == 0
    d = client.get(f"{lab.base}/autolabel/batches/{bid}", headers=lab.doctor).json()
    assert [i["status"] for i in d["items"]] == ["succeeded", "cancelled", "cancelled"]
    assert len(auto.calls) == 1
    # 已結束的批次不能再取消
    assert client.post(f"{lab.base}/autolabel/batches/{bid}/cancel", headers=lab.doctor).status_code == 409


def test_interrupted_item_is_resumed(client, lab, auto, app, session):
    app.state.autolabel_batch_inline = False
    app.state.autolabel_batch_event = type("E", (), {"set": lambda self: None})()
    bid = _create(client, lab, _items((1, 1), (1, 2))).json()["id"]
    # 模擬上一個程序處理到一半中斷：第一張停在「處理中」
    with app.state.sessionmaker() as s:
        item = s.scalars(select(AutolabelBatchItem).where(AutolabelBatchItem.batch_id == bid)
                         .order_by(AutolabelBatchItem.position)).first()
        item.status = "running"
        s.commit()
    assert autolabel_batch.run_pending(app.state) == 2
    d = client.get(f"{lab.base}/autolabel/batches/{bid}", headers=lab.doctor).json()
    assert d["status"] == "done" and d["succeeded"] == 2


def test_batch_follows_supersede_rule(client, lab, auto, session):
    first = _create(client, lab, _items((1, 1))).json()["id"]
    old = client.get(f"{lab.base}/autolabel/batches/{first}", headers=lab.doctor).json()["items"][0]["annotation_id"]
    second = _create(client, lab, _items((1, 1))).json()["id"]
    d = client.get(f"{lab.base}/autolabel/batches/{second}", headers=lab.doctor).json()
    assert d["items"][0]["reason"] == f"取代舊草稿 #{old}"
    session.expire_all()
    assert session.get(Annotation, old).status == "superseded"
    # replace=False：保留舊草稿
    third = _create(client, lab, _items((1, 1)), replace=False).json()["id"]
    d = client.get(f"{lab.base}/autolabel/batches/{third}", headers=lab.doctor).json()
    assert d["items"][0]["reason"] == ""
    session.expire_all()
    assert session.get(Annotation, d["items"][0]["annotation_id"]).status == "draft"


def test_confirm_whole_batch(client, lab, auto, session):
    bid = _create(client, lab, _items((1, 1), (1, 2))).json()["id"]
    assert client.post(f"{lab.base}/autolabel/batches/{bid}/confirm", headers=lab.viewer).status_code == 403
    r = client.post(f"{lab.base}/autolabel/batches/{bid}/confirm", headers=lab.doctor)
    assert r.status_code == 200 and len(r.json()["confirmed"]) == 2
    d = client.get(f"{lab.base}/autolabel/batches/{bid}", headers=lab.doctor).json()
    assert all(i["annotation_status"] == "confirmed" for i in d["items"])
    # 再按一次：沒有待確認的
    assert client.post(f"{lab.base}/autolabel/batches/{bid}/confirm", headers=lab.doctor).json() == {"confirmed": []}


def test_other_project_cannot_read_batch(client, lab, auto, project, member):
    bid = _create(client, lab, _items((1, 1))).json()["id"]
    other = project("P2")
    md2 = member("md02", other, ("project", "labeling"))
    assert client.get(f"/api/projects/{other.id}/labels/autolabel/batches/{bid}", headers=md2).status_code == 404
    assert client.post(f"/api/projects/{other.id}/labels/autolabel/batches/{bid}/cancel",
                       headers=md2).status_code == 404
