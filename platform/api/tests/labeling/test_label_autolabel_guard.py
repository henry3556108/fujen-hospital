"""自動影像標注送出前檢查（3D 模型不收單張／切面不足／非 CT 的序列）與服務失敗原因的說明、批次逾時重試。"""
import pytest
from sqlalchemy import select

from app.labeling import service
from app.labeling.autolabel import InMemoryAutolabel
from app.labeling.models import Annotation
from app.models import AuditLog
from imaging_support import SLICES, series_uid, sop_uid, study_uid


def _volume(min_slices=8, modalities=("CT",)):
    client = InMemoryAutolabel()
    client.MODELS = {k: {**v, "input": "volume", "min_slices": min_slices, "modalities": list(modalities)}
                     for k, v in InMemoryAutolabel.MODELS.items()}
    return client


@pytest.fixture
def vol(app):
    client = _volume()
    app.state.autolabel = client
    app.state.autolabel_batch_inline = True
    app.state.autolabel_retry_delay = 0
    return client


def _submit(client, lab, no=1, s=1, model="mem_segmentation"):
    return client.post(f"{lab.base}/autolabel", headers=lab.doctor,
                       json={"model": model, "study_instance_uid": study_uid(no), "sop_instance_uid": sop_uid(no, s)})


def test_requirements_from_model_fields_or_3d_description():
    assert service.model_requirements({"description": "x"}) == {"volume": False, "min_slices": 1, "modalities": []}
    assert service.model_requirements({"input": "volume", "min_slices": 20, "modalities": ["ct", "MR"]}) == \
        {"volume": True, "min_slices": 20, "modalities": ["CT", "MR"]}
    # 舊版轉接服務：沒有選用欄位，但服務說明寫「以整個序列做 3D 推論」
    assert service.model_requirements({}, "MONAI Label 分割模型；以整個序列做 3D 推論")["volume"] is True


def test_single_submit_blocked_before_calling_service(client, lab, vol, session):
    r = _submit(client, lab)                     # 研究 1 只有 3 張
    assert r.status_code == 422
    detail = r.json()["detail"]
    assert "切面太少" in detail and "8 張" in detail
    assert "建議做法：" in detail and "too_few_slices" in detail
    assert vol.calls == []
    assert session.scalars(select(Annotation)).all() == []
    log = session.scalars(select(AuditLog).where(AuditLog.action == "autolabel.submit")).one()
    assert log.result == "failure" and log.detail["reason"] == "ineligible" and log.detail["reject_code"] == "too_few_slices"


def test_eligibility_endpoint_lists_series_with_reasons(client, lab, vol):
    r = client.get(f"{lab.base}/autolabel/eligibility", headers=lab.viewer,
                   params={"model": "mem_segmentation", "study_instance_uid": study_uid(2)})
    assert r.status_code == 200, r.text
    body = r.json()
    assert body["requirements"] == {"volume": True, "min_slices": 8, "modalities": ["CT"]}
    [s] = body["series"]
    assert s["series_instance_uid"] == series_uid(2) and s["instances"] == SLICES
    assert s["eligible"] is False and s["code"] == "not_ct" and "不是 CT" in s["message"]


def test_2d_models_are_not_restricted(client, lab, app):
    app.state.autolabel = InMemoryAutolabel()
    assert _submit(client, lab).status_code == 201


def test_batch_skips_ineligible_series_and_runs_the_rest(client, lab, app):
    auto = _volume(min_slices=3)                 # 研究 1（CT 3 張）可以；研究 2（MR）不行
    app.state.autolabel = auto
    app.state.autolabel_batch_inline = True
    items = [{"study_instance_uid": study_uid(no), "sop_instance_uid": sop_uid(no, s)} for no in (1, 2)
             for s in range(1, SLICES + 1)]
    r = client.post(f"{lab.base}/autolabel/batches", headers=lab.doctor, json={"model": "mem_segmentation", "items": items})
    assert r.status_code == 201, r.text
    detail = client.get(f"{lab.base}/autolabel/batches/{r.json()['id']}", headers=lab.doctor).json()
    assert detail["status"] == "done" and (detail["succeeded"], detail["skipped"], detail["failed"]) == (SLICES, SLICES, 0)
    skipped = [i for i in detail["items"] if i["status"] == "skipped"]
    assert {i["study_instance_uid"] for i in skipped} == {study_uid(2)}
    assert all("not_ct" in i["reason"] for i in skipped)
    assert all(sop.startswith(sop_uid(1, 1)[:-1]) for _, sop in auto.calls)   # 不適用的沒有送給服務


def test_batch_all_ineligible_finishes_immediately(client, lab, vol):
    items = [{"study_instance_uid": study_uid(1), "sop_instance_uid": sop_uid(1, s)} for s in range(1, SLICES + 1)]
    r = client.post(f"{lab.base}/autolabel/batches", headers=lab.doctor, json={"model": "mem_segmentation", "items": items})
    assert r.status_code == 201
    assert r.json()["status"] == "done" and r.json()["skipped"] == SLICES
    assert vol.calls == []


@pytest.mark.parametrize("kind,status,text", [
    ("gpu_oom", 503, "GPU 記憶體不足"),
    ("decode", 502, "無法解讀"),
    ("timeout", 504, "超過平台的等候時間"),
    ("in_progress", 504, "仍在進行中"),
    ("bad_output", 502, "不合規格"),
    ("upstream", 503, "連不到後端"),
])
def test_failure_reasons_are_specific(client, lab, app, kind, status, text):
    auto = InMemoryAutolabel()
    auto.fail_kind = kind
    app.state.autolabel = auto
    r = _submit(client, lab)
    assert r.status_code == status and text in r.json()["detail"]
    assert "無法連線" not in r.json()["detail"]


def test_batch_retries_timeout_once(client, lab, app):
    auto = InMemoryAutolabel()
    auto.fail_kind, auto.fail_times = "timeout", 1        # 第一次送逾時，第二次成功
    app.state.autolabel = auto
    app.state.autolabel_batch_inline = True
    app.state.autolabel_retry_delay = 0
    r = client.post(f"{lab.base}/autolabel/batches", headers=lab.doctor,
                    json={"model": "mem_segmentation", "items": [{"study_instance_uid": study_uid(1),
                                                                  "sop_instance_uid": sop_uid(1, 1)}]})
    detail = client.get(f"{lab.base}/autolabel/batches/{r.json()['id']}", headers=lab.doctor).json()
    [item] = detail["items"]
    assert item["status"] == "succeeded" and "自動重試成功" in item["reason"]
    assert len(auto.calls) == 2


def test_batch_timeout_twice_is_failed_with_reason(client, lab, app):
    auto = InMemoryAutolabel()
    auto.fail_kind = "timeout"
    app.state.autolabel = auto
    app.state.autolabel_batch_inline = True
    app.state.autolabel_retry_delay = 0
    r = client.post(f"{lab.base}/autolabel/batches", headers=lab.doctor,
                    json={"model": "mem_segmentation", "items": [{"study_instance_uid": study_uid(1),
                                                                  "sop_instance_uid": sop_uid(1, 1)}]})
    [item] = client.get(f"{lab.base}/autolabel/batches/{r.json()['id']}", headers=lab.doctor).json()["items"]
    assert item["status"] == "failed" and "已自動重試一次" in item["reason"] and "無法連線" not in item["reason"]


# ---------- 2026-12-22 審查修正 ----------

def test_explicit_empty_modalities_means_no_restriction():
    req = service.model_requirements({"input": "volume", "min_slices": 3, "modalities": []})
    assert req == {"volume": True, "min_slices": 3, "modalities": []}
    assert service.series_eligibility([("s", "MR", 5)], req) == {"s": None}
    # 沒宣告才預設 CT
    assert service.model_requirements({"input": "volume"})["modalities"] == ["CT"]


def test_model_declaration_wins_over_service_description():
    svc = "MONAI Label 分割模型；以整個序列做 3D 推論"
    assert service.model_requirements({"input": "image"}, svc)["volume"] is False
    assert service.model_requirements({"description": "2D 胸部 X 光"}, svc)["volume"] is False
    assert service.model_requirements({"description": "3D 腹部器官"})["volume"] is True


def test_empty_modalities_lets_mr_through(client, lab, app):
    auto = _volume(min_slices=3, modalities=())
    app.state.autolabel = auto
    assert _submit(client, lab, no=2).status_code == 201       # 研究 2 是 MR


@pytest.mark.parametrize("status,detail,info,kind", [
    (502, "MONAI Label 回傳的標籤檔無法讀取：bad gzip", False, "bad_output"),
    (502, "標籤體積大小 (3, 8, 8) 與影像 (4, 8, 8) 不符", False, "bad_output"),
    (502, "模型的標籤值必須是 1–255 且不重複", False, "bad_config"),
    (502, "whatever", True, "bad_config"),                        # /info/ 的 502：模型設定問題
    (503, "MONAI Label 回應 HTTP 500：Internal Server Error", False, "engine_error"),
    (503, "MONAI Label 回應 HTTP 500：CUDA out of memory", False, "gpu_oom"),
    (503, "MONAI Label 無法連線：ConnectError", False, "upstream"),
    (503, "DICOM 節點無法連線：ConnectTimeout", False, "upstream"),
    (503, "DICOM 節點回應 HTTP 500", False, "server_error"),
    (503, "DICOM 節點無法把序列轉碼成未壓縮格式（HTTP 406）", False, "decode"),
    (503, "DICOM 節點回應 HTTP 406", False, "decode"),            # 舊版轉接服務的轉碼失敗
    (502, "影像的像素資料無法解碼（NotImplementedError）", False, "decode"),
    (503, "這個序列的推論還在進行中，請稍後再送一次", False, "in_progress"),
    (503, "", False, "upstream"),
])
def test_unavailable_kind_classification(status, detail, info, kind):
    from app.labeling.autolabel import unavailable_kind
    assert unavailable_kind(status, detail, info=info) == kind


@pytest.mark.parametrize("exc,kind", [("ConnectTimeout", "unreachable"), ("PoolTimeout", "unreachable"),
                                      ("ReadTimeout", "timeout"), ("WriteTimeout", "timeout"),
                                      ("ConnectError", "unreachable")])
def test_http_timeout_kinds(exc, kind):
    import httpx

    from app.labeling.autolabel import AutolabelUnavailable, HttpAutolabel

    def handler(request):
        raise getattr(httpx, exc)("x", request=request)
    client = HttpAutolabel("http://a", client=httpx.Client(base_url="http://a", transport=httpx.MockTransport(handler)))
    with pytest.raises(AutolabelUnavailable) as caught:
        client.infer("m", "1.2.3")
    assert caught.value.kind == kind


def test_engine_error_message_is_not_connection(client, lab, app):
    auto = InMemoryAutolabel()
    auto.fail_kind = "engine_error"
    app.state.autolabel = auto
    r = _submit(client, lab)
    assert r.status_code == 502 and "推論引擎" in r.json()["detail"] and "連不到" not in r.json()["detail"]


def test_result_not_written_back_when_image_deleted_during_inference(client, lab, app):
    from app.imaging import deletion
    from app.models import User

    class DeletingAutolabel(InMemoryAutolabel):
        def infer(self, model, image_id):
            body = super().infer(model, image_id)
            with app.state.sessionmaker() as s:      # 推論期間另一個請求刪掉這張影像
                user = s.scalar(select(User).where(User.username == "md01"))
                deletion.delete_imaging(s, app.state.orthanc, None, project_id=lab.pid, user=user,
                                        study_uid=study_uid(1), sop_uids=[image_id], acknowledge=True)
            return body

    app.state.autolabel = DeletingAutolabel()
    r = _submit(client, lab)
    assert r.status_code == 404 and "影像已刪除" in r.json()["detail"]
    with app.state.sessionmaker() as s:
        assert s.scalars(select(Annotation)).all() == []
        from app.labeling.models import AutolabelRun
        assert s.scalars(select(AutolabelRun)).all() == []
        log = s.scalars(select(AuditLog).where(AuditLog.action == "autolabel.submit")).one()
        assert log.result == "failure" and log.detail["reason"] == "image_deleted"


def test_batch_item_skipped_when_image_deleted_during_inference(client, lab, app):
    from app.imaging import deletion
    from app.models import User

    class DeletingAutolabel(InMemoryAutolabel):
        def infer(self, model, image_id):
            body = super().infer(model, image_id)
            if image_id == sop_uid(1, 1):
                with app.state.sessionmaker() as s:
                    user = s.scalar(select(User).where(User.username == "md01"))
                    deletion.delete_imaging(s, app.state.orthanc, None, project_id=lab.pid, user=user,
                                            study_uid=study_uid(1), sop_uids=[image_id], acknowledge=True)
            return body

    app.state.autolabel = DeletingAutolabel()
    app.state.autolabel_batch_inline = True
    items = [{"study_instance_uid": study_uid(1), "sop_instance_uid": sop_uid(1, s)} for s in (1, 2)]
    r = client.post(f"{lab.base}/autolabel/batches", headers=lab.doctor, json={"model": "mem_segmentation", "items": items})
    detail = client.get(f"{lab.base}/autolabel/batches/{r.json()['id']}", headers=lab.doctor).json()
    by_sop = {i["sop_instance_uid"]: i for i in detail["items"]}
    assert by_sop[sop_uid(1, 1)]["status"] == "skipped" and by_sop[sop_uid(1, 1)]["reason"] == "影像已刪除"
    assert by_sop[sop_uid(1, 2)]["status"] == "succeeded"
    assert detail["status"] == "done" and (detail["succeeded"], detail["skipped"], detail["failed"]) == (1, 1, 0)


def test_batch_retry_is_scheduled_not_slept(client, lab, app):
    from app.labeling.models import AutolabelBatchItem
    auto = InMemoryAutolabel()
    auto.fail_kind, auto.fail_times = "timeout", 1        # 第一張第一次逾時
    app.state.autolabel = auto
    app.state.autolabel_batch_inline = True
    app.state.autolabel_retry_delay = 30                  # 若在鎖內 sleep，這個測試會卡 30 秒
    items = [{"study_instance_uid": study_uid(1), "sop_instance_uid": sop_uid(1, s)} for s in (1, 2)]
    r = client.post(f"{lab.base}/autolabel/batches", headers=lab.doctor, json={"model": "mem_segmentation", "items": items})
    batch_id = r.json()["id"]
    detail = client.get(f"{lab.base}/autolabel/batches/{batch_id}", headers=lab.doctor).json()
    by_sop = {i["sop_instance_uid"]: i for i in detail["items"]}
    assert by_sop[sop_uid(1, 1)]["status"] == "pending" and "自動重試" in by_sop[sop_uid(1, 1)]["reason"]
    assert by_sop[sop_uid(1, 2)]["status"] == "succeeded"          # 其他張照常處理
    assert detail["status"] == "running"
    with app.state.sessionmaker() as s:
        item = s.scalar(select(AutolabelBatchItem).where(AutolabelBatchItem.sop_instance_uid == sop_uid(1, 1)))
        assert item.attempts == 1 and item.not_before is not None
    # 取消照常生效：等待重試的那一張改為已取消
    assert client.post(f"{lab.base}/autolabel/batches/{batch_id}/cancel", headers=lab.doctor).status_code == 200
    detail = client.get(f"{lab.base}/autolabel/batches/{batch_id}", headers=lab.doctor).json()
    assert {i["sop_instance_uid"]: i["status"] for i in detail["items"]}[sop_uid(1, 1)] == "cancelled"
