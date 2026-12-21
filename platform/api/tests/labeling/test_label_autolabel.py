"""自動影像標注：送出、回存、開啟編輯、離線、格式規格（TC-B03-01、03、04、05）。"""
import re
import sys
from pathlib import Path

import httpx
import pytest
from fastapi.testclient import TestClient
from sqlalchemy import func, select

from app.labeling import formats
from app.labeling.autolabel import (AutolabelRejected, AutolabelUnavailable, HttpAutolabel, InMemoryAutolabel,
                                    autolabel_from_env)
from app.labeling.models import Annotation, AutolabelRun
from app.models import AuditLog
from imaging_support import sop_uid, study_uid

REPO = Path(__file__).resolve().parents[4]
sys.path.insert(0, str(REPO / "platform" / "fakes"))
from fakes import faults  # noqa: E402
from fakes.autolabel import app as fake_app  # noqa: E402


@pytest.fixture
def auto(app):
    client = InMemoryAutolabel()
    app.state.autolabel = client
    return client


@pytest.fixture
def fake_service(app, monkeypatch):
    """HttpAutolabel 接 platform/fakes 的 fake-autolabel（ASGI 直接呼叫，不開連接埠）。"""
    monkeypatch.delenv("FAKE_AUTOLABEL_FAIL_RATE", raising=False)
    monkeypatch.delenv("FAKE_AUTOLABEL_DELAY_MS", raising=False)
    faults.reset_counter(fake_app)
    app.state.autolabel = HttpAutolabel("http://autolabel", client=TestClient(fake_app, base_url="http://autolabel"))
    return app.state.autolabel


def _submit(client, lab, model, no=1, s=1, headers=None):
    return client.post(f"{lab.base}/autolabel", headers=headers or lab.doctor,
                       json={"model": model, "study_instance_uid": study_uid(no), "sop_instance_uid": sop_uid(no, s)})


def _counts(session):
    session.expire_all()
    return (session.scalar(select(func.count()).select_from(Annotation)),
            session.scalar(select(func.count()).select_from(AutolabelRun)))


# ---------- 送出與回存 ----------

def test_tc_b03_01_five_submissions_all_succeed_and_are_stored(client, lab, fake_service, session):
    models = client.get(f"{lab.base}/autolabel/models", headers=lab.doctor).json()
    assert [(m["name"], m["type"]) for m in models] == [("fake_detection", "detection"),
                                                        ("fake_segmentation", "segmentation")]
    sent = [("fake_segmentation", 1, 1), ("fake_segmentation", 1, 2), ("fake_detection", 2, 1),
            ("fake_detection", 3, 1), ("fake_segmentation", 4, 3)]
    for model, no, s in sent:
        r = _submit(client, lab, model, no, s)
        assert r.status_code == 201, r.text
        body = r.json()
        a, run = body["annotation"], body["run"]
        assert a["source"] == "autolabel" and a["kind"] == run["model_type"] == model.removeprefix("fake_")
        assert a["sop_instance_uid"] == sop_uid(no, s) and a["autolabel_run_id"] == run["id"]
        assert run["annotation_id"] == a["id"] and run["model"] == model and run["duration_ms"] >= 0
        # 回存的內容與服務回應一致
        raw = fake_service.infer(model, sop_uid(no, s))
        assert a["payload"] == {k: raw[k] for k in formats.STORED_FIELDS[a["kind"]]}
        # 重新載入取得同一份
        assert client.get(f"{lab.base}/annotations/{a['id']}", headers=lab.viewer).json() == a
    assert _counts(session) == (5, 5)
    runs = client.get(f"{lab.base}/autolabel/runs", headers=lab.viewer).json()
    assert len(runs) == 5 and runs[0]["id"] > runs[-1]["id"]
    listed = client.get(f"{lab.base}/annotations", headers=lab.doctor, params={"source": "autolabel"}).json()
    assert len(listed) == 5


def test_tc_b03_03_open_result_edit_and_save(client, lab, auto, member):
    created = _submit(client, lab, "mem_detection").json()["annotation"]
    opened = client.get(f"{lab.base}/annotations/{created['id']}", headers=lab.doctor).json()
    edited = dict(opened["payload"])
    edited["boxes"] = [*edited["boxes"], {"label": "lung", "box": [0, 0, 8, 8]}]
    ra = member("ra01", lab.project)
    r = client.put(f"{lab.base}/annotations/{created['id']}", headers=ra, json={"payload": edited})
    assert r.status_code == 200, r.text
    got = client.get(f"{lab.base}/annotations/{created['id']}", headers=lab.doctor).json()
    assert got["payload"]["boxes"] == edited["boxes"]
    assert (got["source"], got["version"], got["created_by"], got["updated_by"]) == ("autolabel", 2, "md01", "ra01")
    assert got["autolabel_run_id"] == created["autolabel_run_id"]

    seg = _submit(client, lab, "mem_segmentation", 2, 1).json()["annotation"]
    payload = dict(seg["payload"])
    payload["rle"] = [[0, 60], [2, 4]]
    assert client.put(f"{lab.base}/annotations/{seg['id']}", headers=lab.doctor, json={"payload": payload}).status_code == 200
    assert client.get(f"{lab.base}/annotations/{seg['id']}", headers=lab.doctor).json()["payload"]["rle"] == [[0, 60], [2, 4]]


def test_submission_is_audited_as_dataset(client, lab, auto, session):
    body = _submit(client, lab, "mem_segmentation").json()
    row = session.scalars(select(AuditLog).order_by(AuditLog.id.desc())).first()
    assert (row.category, row.action, row.result, row.actor) == ("dataset", "autolabel.submit", "success", "md01")
    assert row.target == f"project:{lab.pid}/image:{sop_uid(1, 1)}"
    assert row.detail["annotation_id"] == body["annotation"]["id"] and row.detail["model"] == "mem_segmentation"
    assert row.detail["spec_version"] == formats.SPEC_VERSION


def test_permission_and_target_checks(client, lab, auto, session):
    assert _submit(client, lab, "mem_detection", headers=lab.viewer).status_code == 403
    assert client.post(f"{lab.base}/autolabel", json={}).status_code == 401
    r = client.post(f"{lab.base}/autolabel", headers=lab.doctor,
                    json={"model": "mem_detection", "study_instance_uid": study_uid(1), "sop_instance_uid": sop_uid(2, 1)})
    assert r.status_code == 404
    assert _submit(client, lab, "no_such_model").status_code == 404
    assert client.post(f"{lab.base}/autolabel", headers=lab.doctor,
                       json={"model": "../x", "study_instance_uid": study_uid(1), "sop_instance_uid": sop_uid(1, 1)}
                       ).status_code == 422
    assert auto.calls == []             # 以上都沒有打到自動影像標注服務
    assert _counts(session) == (0, 0)


def test_not_configured_is_503(client, lab, monkeypatch):
    monkeypatch.delenv("AUTOLABEL_URL", raising=False)
    r = _submit(client, lab, "mem_detection")
    assert r.status_code == 503 and "尚未設定" in r.json()["detail"]
    assert autolabel_from_env({}) is None
    assert isinstance(autolabel_from_env({"AUTOLABEL_URL": "http://autolabel:8102/"}), HttpAutolabel)


# ---------- 離線與異常 ----------

def test_tc_b03_05_service_offline_clear_error_and_nothing_stored(client, lab, auto, session):
    ok = _submit(client, lab, "mem_segmentation")
    assert ok.status_code == 201
    before = _counts(session)
    auto.offline = True
    for _ in range(3):
        r = _submit(client, lab, "mem_segmentation", 2, 1)
        assert r.status_code == 503
        assert r.json()["detail"].startswith("自動影像標注服務目前無法連線（連不到服務）")
    assert client.get(f"{lab.base}/autolabel/models", headers=lab.doctor).status_code == 503
    assert _counts(session) == before
    failures = session.scalars(select(AuditLog).where(AuditLog.action == "autolabel.submit",
                                                      AuditLog.result == "failure")).all()
    assert len(failures) == 3 and all(f.detail["reason"] == "unavailable" for f in failures)
    # 服務恢復後可以再送
    auto.offline = False
    assert _submit(client, lab, "mem_segmentation", 2, 1).status_code == 201


def test_tc_b03_05_http_service_down_timeout_and_5xx(client, lab, app, session, fake_service):
    def boom(request):
        raise httpx.ConnectError("connection refused", request=request)

    def slow(request):
        raise httpx.ReadTimeout("timed out", request=request)

    # 只有真的連不到服務才說「無法連線」；逾時、後端連不到各有說明（2026-12-21）
    for handler, status, text in (
            (boom, 503, "無法連線"),
            (slow, 503, "無法連線"),   # 模型清單（/info/）就逾時：服務沒有回應
            (lambda request: httpx.Response(503, json={"detail": "down"}), 503, "連不到後端")):
        app.state.autolabel = HttpAutolabel("http://autolabel", client=httpx.Client(
            base_url="http://autolabel", transport=httpx.MockTransport(handler)))
        r = _submit(client, lab, "fake_segmentation")
        assert r.status_code == status and text in r.json()["detail"], r.json()
    assert _counts(session) == (0, 0)


def test_tc_b03_05_fault_injected_mid_request_leaves_nothing(client, lab, fake_service, session, monkeypatch):
    """模型清單查得到、送出推論時服務才掛掉：仍然不留下半筆結果。"""
    monkeypatch.setenv("FAKE_AUTOLABEL_FAIL_RATE", "0.5")   # 第 2、4、6… 個請求回 503
    faults.reset_counter(fake_app)
    r = _submit(client, lab, "fake_detection")               # 第 1 個請求 /info/ 成功，第 2 個 /infer 失敗
    assert r.status_code == 503
    assert _counts(session) == (0, 0)


def test_malformed_result_is_502_and_nothing_stored(client, lab, auto, session):
    auto.corrupt = True
    for model in ("mem_segmentation", "mem_detection"):
        r = _submit(client, lab, model)
        assert r.status_code == 502 and "不合規格" in r.json()["detail"]
    assert _counts(session) == (0, 0)


def test_empty_detection_creates_no_annotation(client, lab, auto, session):
    auto.empty_detection = True
    r = _submit(client, lab, "mem_detection")
    assert r.status_code == 422 and "沒有偵測到" in r.json()["detail"]
    assert _counts(session) == (0, 0)


def test_empty_segmentation_creates_no_annotation(client, lab, auto, session):
    auto.empty_segmentation = True
    r = _submit(client, lab, "mem_segmentation")
    assert r.status_code == 422 and "沒有偵測到" in r.json()["detail"]
    assert _counts(session) == (0, 0)


def test_http_client_maps_4xx_to_rejected():
    c = HttpAutolabel("http://x", client=httpx.Client(base_url="http://x", transport=httpx.MockTransport(
        lambda request: httpx.Response(404, json={"detail": "Model not found"}))))
    with pytest.raises(AutolabelRejected):
        c.infer("m", "1.2.3")
    c = HttpAutolabel("http://x", client=httpx.Client(base_url="http://x", transport=httpx.MockTransport(
        lambda request: httpx.Response(200, text="<html>"))))
    with pytest.raises(formats.FormatError):
        c.info()
    with pytest.raises(AutolabelUnavailable):
        HttpAutolabel("http://127.0.0.1:1", timeout=0.5).info()


def test_http_client_keeps_service_reject_reason():
    reason = "序列只有 5 張切面，至少要 8 張才能做 3D 推論"
    for body, want in (({"detail": reason}, reason), ({"message": "  多餘\n 空白 "}, "多餘 空白"),
                       ({"detail": [{"msg": "x"}]}, ""), ("not json", ""), ({"detail": "長" * 500}, "長" * 300 + "…")):
        kwargs = {"json": body} if isinstance(body, dict) else {"text": body}
        c = HttpAutolabel("http://x", client=httpx.Client(base_url="http://x", transport=httpx.MockTransport(
            lambda request, kwargs=kwargs: httpx.Response(422, **kwargs))))
        with pytest.raises(AutolabelRejected) as info:
            c.infer("m", "1.2.3")
        assert info.value.status == "HTTP 422" and info.value.reason == want and info.value.code == ""
    for code, want in (("too_few_slices", "too_few_slices"), ("Bad Code!", ""), (7, "")):
        c = HttpAutolabel("http://x", client=httpx.Client(base_url="http://x", transport=httpx.MockTransport(
            lambda request, code=code: httpx.Response(422, json={"detail": reason, "code": code}))))
        with pytest.raises(AutolabelRejected) as info:
            c.infer("m", "1.2.3")
        assert info.value.code == want


def _rejecting_service(app, status, body):
    def handler(request):
        if request.url.path.rstrip("/").endswith("info"):
            return httpx.Response(200, json={"name": "m", "version": "1", "labels": ["lung"], "models": {
                "seg3d": {"type": "segmentation", "labels": ["lung"], "dimension": 3, "description": ""}}})
        return httpx.Response(status, json=body)

    app.state.autolabel = HttpAutolabel("http://x", client=httpx.Client(
        base_url="http://x", transport=httpx.MockTransport(handler)))


def test_rejection_reason_reaches_api_error(client, lab, app, session):
    """服務回 422（無法組成 3D 體積）時，API 的錯誤訊息說明不允許什麼、為什麼、怎麼辦，最後是技術代碼與服務原話。"""
    reason = "序列只有 5 張切面，至少要 8 張才能做 3D 推論"
    _rejecting_service(app, 422, {"detail": reason, "code": "too_few_slices"})
    r = _submit(client, lab, "seg3d")
    assert r.status_code == 422
    lines = r.json()["detail"].split("\n")
    assert lines[0].startswith("這份資料格式不允許：序列的切面太少")
    assert lines[1].startswith("原因：目前的自動影像標注模型是 3D CT 模型")
    assert lines[2].startswith("建議做法：請改選切面數 ≥ 8 張的 CT 序列") and "X 光、超音波、彩色影像、單張影像不支援" in lines[2]
    assert lines[3] == f"技術代碼：too_few_slices（HTTP 422）；服務訊息：{reason}"
    assert _counts(session) == (0, 0)
    entry = session.scalars(select(AuditLog).where(AuditLog.action == "autolabel.submit")
                            .order_by(AuditLog.id.desc())).first()
    assert entry.result == "failure" and entry.detail["reject_code"] == "too_few_slices"


def test_rejection_without_code_is_classified_from_the_message(client, lab, app):
    """舊版服務沒有 code：依訊息推回原因；推不出來用一般說明。404 等其他拒絕照舊。"""
    _rejecting_service(app, 422, {"detail": "序列只有 3 張切面，至少要 12 張才能做 3D 推論"})
    detail = _submit(client, lab, "seg3d").json()["detail"]
    assert "切面數 ≥ 12 張" in detail and "技術代碼：too_few_slices（HTTP 422）" in detail
    _rejecting_service(app, 422, {"detail": "something else"})
    detail = _submit(client, lab, "seg3d").json()["detail"]
    assert detail.startswith("這份資料格式不允許：") and "技術代碼：unsupported（HTTP 422）；服務訊息：something else" in detail
    _rejecting_service(app, 404, {"detail": "影像 1.2 不存在"})
    r = _submit(client, lab, "seg3d")
    assert r.status_code == 422 and r.json()["detail"] == "自動影像標注服務拒絕這次請求（HTTP 404）：影像 1.2 不存在"


@pytest.mark.parametrize("code", ["too_few_slices", "too_many_slices", "not_ct", "no_usable_images",
                                  "missing_geometry", "duplicate_slices", "uneven_spacing", "not_grayscale",
                                  "not_in_volume"])
def test_every_fake_service_rejection_has_an_explanation(client, lab, fake_service, monkeypatch, code):
    """fake-autolabel 的每個拒絕代碼（與轉接服務相同）都有白話說明，且不超過批次 reason 欄位的 500 字。"""
    monkeypatch.setenv("FAKE_AUTOLABEL_REJECT", code)
    r = _submit(client, lab, "fake_segmentation")
    assert r.status_code == 422
    detail = r.json()["detail"]
    lines = detail.split("\n")
    assert [line.split("：")[0] for line in lines] == ["這份資料格式不允許", "原因", "建議做法", "技術代碼"]
    assert lines[3].startswith(f"技術代碼：{code}（HTTP 422）；服務訊息：")
    assert len(detail) <= 500


# ---------- 格式規格（TC-B03-04） ----------

SPEC_DOC = REPO / "docs" / "specs" / "autolabel-io-format.md"


def _doc_table(section: str) -> list[tuple[str, str, bool]]:
    text = SPEC_DOC.read_text(encoding="utf-8")
    block = re.search(rf"<!-- spec:{section} -->\n(.*?)<!-- /spec:{section} -->", text, re.S).group(1)
    rows = [[c.strip() for c in line.strip().strip("|").split("|")] for line in block.strip().splitlines()[2:]]
    return [(name, kind, {"是": True, "否": False}[required]) for name, kind, required, _ in rows]


@pytest.mark.parametrize("section,fields", [
    ("info", formats.INFO_FIELDS), ("model", formats.MODEL_FIELDS),
    ("segmentation", formats.SEGMENTATION_FIELDS), ("detection", formats.DETECTION_FIELDS)])
def test_tc_b03_04_document_and_code_agree(section, fields):
    assert _doc_table(section) == fields


def test_tc_b03_04_document_states_version_and_call_shape():
    text = SPEC_DOC.read_text(encoding="utf-8")
    assert f"版本：{formats.SPEC_VERSION}" in text
    assert f"`GET {formats.INFO_PATH}`" in text
    assert f"`POST {formats.INFER_PATH}?{formats.IMAGE_PARAM}={{image_id}}`" in text


def test_tc_b03_04_service_output_matches_spec_with_zero_differences(fake_service):
    """實際服務回應的欄位集合＝規格欄位集合（不多不少），型別全部符合。"""
    info = fake_service.info()
    models = formats.validate_info(info)
    assert set(info) == {name for name, _, _ in formats.INFO_FIELDS}
    differences = []
    for name, meta in models.items():
        extra = set(meta) - {f for f, _, _ in formats.MODEL_FIELDS}
        if extra:
            differences.append((name, "model", extra))
        for image in ("1.2.3.1", "1.2.3.2", "1.2.3.3"):
            body = fake_service.infer(name, image)
            spec = formats.RESULT_FIELDS[meta["type"]]
            required = {f for f, _, req in spec if req}
            allowed = {f for f, _, _ in spec}
            if not required <= set(body) or set(body) - allowed:
                differences.append((name, image, set(body) ^ allowed))
            payload = formats.to_payload(meta["type"], body, model=name, image=image)
            assert payload is not None and set(payload) == set(formats.STORED_FIELDS[meta["type"]])
    assert differences == []


def test_tc_b03_04_request_shape_sent_to_service():
    seen = []

    def handler(request: httpx.Request) -> httpx.Response:
        seen.append((request.method, request.url.path, dict(request.url.params), request.content))
        return httpx.Response(200, json={})

    c = HttpAutolabel("http://x", client=httpx.Client(base_url="http://x", transport=httpx.MockTransport(handler)))
    c.info()
    c.infer("fake_segmentation", "1.2.3")
    assert seen == [("GET", "/info/", {}, b""), ("POST", "/infer/fake_segmentation", {"image": "1.2.3"}, b"")]


@pytest.mark.parametrize("model_type,mutate", [
    ("segmentation", lambda b: b.pop("rle")),
    ("segmentation", lambda b: b.update(shape="64x64")),
    ("segmentation", lambda b: b.update(image="other")),
    ("detection", lambda b: b.pop("box_format")),
    ("detection", lambda b: b.update(boxes=[{"label": "a", "box": [1, 1, 1, 1]}])),
    ("detection", lambda b: b.update(model="other")),
])
def test_tc_b03_04_deviations_are_rejected(model_type, mutate):
    body = InMemoryAutolabel().infer(f"mem_{model_type}", "1.2.3")
    formats.to_payload(model_type, dict(body), model=f"mem_{model_type}", image="1.2.3")
    mutate(body)
    with pytest.raises(formats.FormatError):
        formats.to_payload(model_type, body, model=f"mem_{model_type}", image="1.2.3")


def test_rerun_supersedes_untouched_draft_only(client, lab, auto, session):
    """同一張影像同一個模型重跑：還沒人動過的草稿標成「已取代」（不刪除）；改過的、別的模型的、別張影像的都保留。"""
    first = _submit(client, lab, "mem_detection").json()
    assert first["replaced_annotation_ids"] == []
    other_model = _submit(client, lab, "mem_segmentation").json()["annotation"]
    other_image = _submit(client, lab, "mem_detection", 1, 2).json()["annotation"]
    again = _submit(client, lab, "mem_detection").json()
    old_id, new_id = first["annotation"]["id"], again["annotation"]["id"]
    assert again["replaced_annotation_ids"] == [old_id]
    assert again["run"]["superseded_annotation_ids"] == [old_id]
    old = client.get(f"{lab.base}/annotations/{old_id}", headers=lab.doctor).json()     # 還在，可以點開看
    assert (old["status"], old["superseded_by"]) == ("superseded", new_id) and old["superseded_at"]
    assert old["payload"] == first["annotation"]["payload"]
    assert _counts(session) == (4, 4)                     # 標註與執行紀錄全留
    listed = {r["id"] for r in client.get(f"{lab.base}/annotations", headers=lab.doctor).json()}
    assert old_id not in listed                           # 預設清單（待處理、工作台）不含已取代
    assert old_id in {r["id"] for r in client.get(f"{lab.base}/annotations?include_superseded=true",
                                                  headers=lab.doctor).json()}
    runs = {r["annotation_id"]: r for r in client.get(f"{lab.base}/autolabel/runs", headers=lab.doctor).json()}
    assert runs[new_id]["superseded_annotation_ids"] == [old_id]
    assert runs[old_id]["annotation_status"] == "superseded"
    logs = session.scalars(select(AuditLog).where(AuditLog.action == "annotation.supersede")).all()
    assert [(l.target, l.detail["superseded_by"]) for l in logs] == [(f"project:{lab.pid}/annotation:{old_id}", new_id)]
    # 有人改過（version 2）就不取代
    edited = dict(again["annotation"]["payload"])
    assert client.put(f"{lab.base}/annotations/{new_id}", headers=lab.doctor, json={"payload": edited}).status_code == 200
    third = _submit(client, lab, "mem_detection").json()
    assert third["replaced_annotation_ids"] == []
    assert {new_id, other_model["id"], other_image["id"], third["annotation"]["id"]} <= {
        r["id"] for r in client.get(f"{lab.base}/annotations", headers=lab.doctor).json()}


def test_keep_old_draft_when_replace_is_false(client, lab, auto, session):
    first = _submit(client, lab, "mem_detection").json()["annotation"]
    r = client.post(f"{lab.base}/autolabel", headers=lab.doctor,
                    json={"model": "mem_detection", "study_instance_uid": study_uid(1), "sop_instance_uid": sop_uid(1, 1),
                          "replace": False})
    assert r.status_code == 201 and r.json()["replaced_annotation_ids"] == []
    rows = {a["id"]: a["status"] for a in client.get(f"{lab.base}/annotations", headers=lab.doctor).json()}
    assert rows == {first["id"]: "draft", r.json()["annotation"]["id"]: "draft"}


def test_existing_drafts_lookup_before_submit(client, lab, auto):
    url = f"{lab.base}/autolabel/drafts?sop_instance_uid={sop_uid(1, 1)}&model=mem_detection"
    assert client.get(url, headers=lab.doctor).json() == []
    a = _submit(client, lab, "mem_detection").json()["annotation"]
    _submit(client, lab, "mem_segmentation")                 # 別的模型不算
    assert [d["id"] for d in client.get(url, headers=lab.doctor).json()] == [a["id"]]
    # 權限與送出相同：沒有 Labeling 權限 403、沒登入 401、別的專案看不到
    assert client.get(url, headers=lab.viewer).status_code == 403
    assert client.get(url).status_code == 401
    assert client.get(f"{lab.base}/autolabel/drafts?sop_instance_uid=1.2.3&model=mem_detection",
                      headers=lab.doctor).json() == []
    assert client.get(f"{lab.base}/autolabel/drafts?sop_instance_uid=abc&model=mem_detection",
                      headers=lab.doctor).status_code == 422


def test_superseded_cannot_be_edited_confirmed_or_rated_and_is_not_counted(client, lab, auto):
    old = _submit(client, lab, "mem_detection").json()["annotation"]
    _submit(client, lab, "mem_detection")
    base = f"{lab.base}/annotations/{old['id']}"
    assert client.put(base, headers=lab.doctor, json={"payload": old["payload"]}).status_code == 409
    assert client.post(f"{base}/confirm", headers=lab.doctor).status_code == 409
    assert client.put(f"{base}/rating", headers=lab.doctor, json={"rating": 3}).status_code == 409
    summary = client.get(f"{lab.base}/summary", headers=lab.doctor).json()
    assert summary["total"] == 1 and summary["by_source"]["autolabel"] == 1
    assert client.delete(base, headers=lab.doctor).status_code == 204     # 刪除仍可以


def test_restore_superseded_draft(client, lab, auto, session, member, add_user):
    old = _submit(client, lab, "mem_detection").json()["annotation"]
    new = _submit(client, lab, "mem_detection").json()["annotation"]
    url = f"{lab.base}/annotations/{old['id']}/restore"
    # 沒有 Labeling：403；有 Labeling 但不是 PI、Admin 或當初執行的人：403
    assert client.post(url, headers=lab.viewer).status_code == 403
    other = member("ra09", lab.project, ("project", "labeling"))
    assert client.post(url, headers=other).status_code == 403
    r = client.post(url, headers=lab.doctor)
    assert r.status_code == 200
    body = r.json()
    assert (body["status"], body["superseded_by"], body["version"]) == ("draft", None, 1)
    assert body["other_draft_ids"] == [new["id"]]          # 新草稿不動：兩筆都在待處理，由使用者擇一
    assert {a["id"]: a["status"] for a in client.get(f"{lab.base}/annotations", headers=lab.doctor).json()} == {
        old["id"]: "draft", new["id"]: "draft"}
    assert client.post(url, headers=lab.doctor).status_code == 409        # 已經不是已取代
    log = session.scalars(select(AuditLog).where(AuditLog.action == "annotation.restore")).one()
    assert log.detail["superseded_by"] == new["id"] and log.detail["other_draft_ids"] == [new["id"]]
    runs = {r["annotation_id"]: r for r in client.get(f"{lab.base}/autolabel/runs", headers=lab.doctor).json()}
    assert runs[new["id"]]["superseded_annotation_ids"] == []             # 還原後不再列為被取代


def test_pi_can_restore_someone_elses_superseded_draft(client, lab, auto, session, add_user):
    from app.models import Membership
    old = _submit(client, lab, "mem_detection").json()["annotation"]
    _submit(client, lab, "mem_detection")
    user, pi = add_user("pi09")
    session.add(Membership(user_id=user.id, project_id=lab.pid, role="principal_investigator",
                           permissions=["project", "labeling"]))
    session.commit()
    assert client.post(f"{lab.base}/annotations/{old['id']}/restore", headers=pi).status_code == 200


def test_superseded_drafts_never_enter_dataset_versions_or_training(client, lab, auto, session):
    from app.labeling import datasets as label_datasets
    from app.labeling.models import LabelDataset
    old = _submit(client, lab, "mem_detection").json()["annotation"]
    new = _submit(client, lab, "mem_detection").json()["annotation"]
    ds = session.scalars(select(LabelDataset).where(LabelDataset.project_id == lab.pid,
                                                    LabelDataset.task == "detection")).first()
    rows, _ = label_datasets.members(session, ds)
    assert [a.id for a in rows] == [new["id"]]
    cur = label_datasets.current(session, ds)
    assert (cur["annotations"], cur["drafts_excluded"]) == (0, 1)
    assert old["id"] not in {a.id for a in rows}
