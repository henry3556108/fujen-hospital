"""招標七-8：部署模型的 gRPC 推論介面。起 in-process gRPC 伺服器（與 REST 同一個 app.state），檢查身分、授權、
「開放給所有帳號」、帳號停用、掃毒、大小上限、推論紀錄與稽核都和 REST 相同。"""
import csv
import io
import subprocess
import sys

import grpc
import pytest
from google.protobuf import json_format

from app import api_tokens, grpc_inference
from app.grpc_inference import inference_pb2 as pb
from app.models import AuditLog, User
from app.permissions import Role
from app.scanning import FakeScanner, eicar
from app.training import service
from app.training.models import InferenceRecord
from conftest_training import ok, setting_body, start, finish



@pytest.fixture
def ROWS(synth):
    """兩位病人（去掉答案欄），與 REST 測試相同的資料。"""
    rows = list(csv.DictReader(io.StringIO((synth / "tabular" / "cohort_02.csv").read_text())))[:2]
    for row in rows:
        row.pop("diagnosis")
    return rows


@pytest.fixture
def grpc_call(app):
    server, port = grpc_inference.build_server(app.state, "127.0.0.1:0", max_workers=4)
    server.start()
    channel = grpc.insecure_channel(f"127.0.0.1:{port}")
    predict = channel.unary_unary(f"/{grpc_inference.SERVICE_NAME}/Predict",
                                  request_serializer=pb.PredictRequest.SerializeToString,
                                  response_deserializer=pb.PredictResponse.FromString)

    def call(deployment, *, headers=None, rows=None, files=None, forwarded=None):
        metadata = []
        if headers and "Authorization" in headers:
            metadata.append(("authorization", headers["Authorization"]))
        if forwarded:
            metadata.append(("x-forwarded-for", forwarded))
        request = pb.PredictRequest(deployment=deployment, files=[pb.File(name=n, data=d) for n, d in files or []])
        for row in rows or []:
            json_format.ParseDict(row, request.rows.add())
        return predict(request, metadata=metadata, timeout=30)

    yield call
    channel.close()
    server.stop(None)


def code_of(call, *args, **kwargs) -> grpc.StatusCode:
    with pytest.raises(grpc.RpcError) as caught:
        call(*args, **kwargs)
    return caught.value.code()


def result_of(response: pb.PredictResponse) -> dict:
    return json_format.MessageToDict(response.result)


@pytest.fixture
def tabular_model(client, pi, project, backend, inference, table, tmp_path):
    run = finish(client, backend, pi, start(client, pi, project.id,
                                            setting_body("tabular_classification", dataset_id=table)), tmp_path)
    return ok(client.get(f"/api/projects/{project.id}/models/{run['model_id']}", headers=pi))


@pytest.fixture
def image_model(client, pi, project, backend, inference, images, tmp_path):
    run = finish(client, backend, pi, start(client, pi, project.id,
                                            setting_body("image_classification", synth=images)), tmp_path)
    return ok(client.get(f"/api/projects/{project.id}/models/{run['model_id']}", headers=pi))


def deploy(client, pi, project, model, name, allowed, open_to_all=False):
    return ok(client.post(f"/api/projects/{project.id}/deployments", headers=pi,
                          json={"model_id": model["id"], "name": name, "allowed_users": allowed,
                                "open_to_all": open_to_all}), 201)


def test_authentication_authorisation_and_records(ROWS, client, pi, member, add_user, project, tabular_model, session,
                                                   grpc_call, make_token):
    allowed, other = member("md01", Role.MEDICAL_DOCTOR), member("vw01", Role.VIEWER)
    outsider = add_user("user01")[1]
    deploy(client, pi, project, tabular_model, "diagnosis-rf", ["md01"])

    # 身分：沒帶、格式錯、簽章錯、不存在的 API 權杖 → UNAUTHENTICATED，都不會進到推論
    assert code_of(grpc_call, "diagnosis-rf", rows=ROWS) == grpc.StatusCode.UNAUTHENTICATED
    assert code_of(grpc_call, "diagnosis-rf", headers={"Authorization": "Basic abc"}, rows=ROWS) \
        == grpc.StatusCode.UNAUTHENTICATED
    assert code_of(grpc_call, "diagnosis-rf", headers={"Authorization": "Bearer not-a-jwt"}, rows=ROWS) \
        == grpc.StatusCode.UNAUTHENTICATED
    expired = {"Authorization": f"Bearer {make_token('whoever', 'md01', expires_in=-60)}"}
    assert code_of(grpc_call, "diagnosis-rf", headers=expired, rows=ROWS) == grpc.StatusCode.UNAUTHENTICATED
    assert code_of(grpc_call, "diagnosis-rf", headers={"Authorization": "Bearer fjp_no-such-token"}, rows=ROWS) \
        == grpc.StatusCode.UNAUTHENTICATED
    assert session.query(InferenceRecord).count() == 0

    # 授權：不在授權清單、PI 本人、專案外帳號、不存在的部署 → PERMISSION_DENIED，且留「denied」稽核
    for headers in (other, outsider, pi):
        assert code_of(grpc_call, "diagnosis-rf", headers=headers, rows=ROWS) == grpc.StatusCode.PERMISSION_DENIED
    assert code_of(grpc_call, "no-such-thing", headers=allowed, rows=ROWS) == grpc.StatusCode.PERMISSION_DENIED
    denied = session.query(AuditLog).filter_by(action="inference.online", result="denied").all()
    assert len(denied) == 4

    # 正常推論：結果與 REST 相同；推論紀錄方式 grpc；來源 IP 取 X-Forwarded-For 最右邊（Traefik 附加的值）
    response = grpc_call("diagnosis-rf", headers=allowed, rows=ROWS, forwarded="1.2.3.4, 192.168.1.50")
    out = result_of(response)
    rest = ok(client.post("/api/inference/diagnosis-rf/predict", headers=allowed, json={"rows": ROWS}))
    assert out["predictions"] == rest["predictions"] and len(out["predictions"]) == 2
    assert out["deployment"] == "diagnosis-rf" and int(out["inference_id"]) == response.inference_id
    record = session.get(InferenceRecord, response.inference_id)
    assert (record.mode, record.status, record.user, record.count) == ("grpc", "succeeded", "md01", 2)
    assert record.deployment_id is not None
    audit = session.query(AuditLog).filter_by(action="inference.online", result="success",
                                              target=f"inference:{response.inference_id}").one()
    assert audit.actor == "md01" and audit.source_ip == "192.168.1.50" and audit.detail["mode"] == "grpc"
    history = ok(client.get(f"/api/projects/{project.id}/models/{tabular_model['id']}/inference", headers=pi))
    assert [h["mode"] for h in history] == ["online", "grpc"]

    # 輸入錯誤（沒有 rows）→ INVALID_ARGUMENT，與 REST 的 422 相同
    assert code_of(grpc_call, "diagnosis-rf", headers=allowed) == grpc.StatusCode.INVALID_ARGUMENT


def test_open_to_all_and_disabled_account(ROWS, client, pi, member, add_user, project, tabular_model, session, grpc_call):
    member("md01", Role.MEDICAL_DOCTOR)
    deploy(client, pi, project, tabular_model, "everyone", ["md01"], open_to_all=True)
    newcomer = add_user("user09")[1]          # 部署之後才新增、不是專案成員的帳號
    assert len(result_of(grpc_call("everyone", headers=newcomer, rows=ROWS))["predictions"]) == 2
    assert code_of(grpc_call, "everyone", rows=ROWS) == grpc.StatusCode.UNAUTHENTICATED, "開放給所有帳號仍需 Token"

    # 帳號停用：Token 還沒過期也擋下（UNAUTHENTICATED），與 REST 的 401 相同
    user = session.query(User).filter_by(username="user09").one()
    user.enabled = False
    session.commit()
    assert code_of(grpc_call, "everyone", headers=newcomer, rows=ROWS) == grpc.StatusCode.UNAUTHENTICATED
    assert client.post("/api/inference/everyone/predict", headers=newcomer, json={"rows": ROWS}).status_code == 401

    # 取消開放：回到授權清單
    deployment = ok(client.get(f"/api/projects/{project.id}/deployments", headers=pi))[0]
    ok(client.put(f"/api/projects/{project.id}/deployments/{deployment['id']}/access", headers=pi,
                  json={"allowed_users": ["md01"], "open_to_all": False}))
    other = add_user("user10")[1]
    assert code_of(grpc_call, "everyone", headers=other, rows=ROWS) == grpc.StatusCode.PERMISSION_DENIED


def test_web_api_token_can_call_inference_with_owner_grants(ROWS, client, pi, member, add_user, project, tabular_model,
                                                             session, grpc_call):
    """七-8：網頁申請的「API 存取權杖」（fjp_）可直接呼叫推論 REST 與 gRPC；授權照擁有人本人
    （部署的授權帳號／開放給所有帳號），不另開後門。"""
    deploy(client, pi, project, tabular_model, "diagnosis-rf", ["pi01"])
    owner = session.query(User).filter_by(username="pi01").one()
    _, raw = api_tokens.create(session, owner, project_id=project.id, name="ci", days=7, scope="read")
    headers = {"Authorization": f"Bearer {raw}"}
    rest = ok(client.post("/api/inference/diagnosis-rf/predict", headers=headers, json={"rows": ROWS}))
    assert len(rest["predictions"]) == 2
    response = grpc_call("diagnosis-rf", headers=headers, rows=ROWS)
    record = session.get(InferenceRecord, response.inference_id)
    assert (record.mode, record.user) == ("grpc", "pi01")
    audit = session.query(AuditLog).filter_by(action="inference.online", result="success",
                                              target=f"inference:{response.inference_id}").one()
    assert audit.detail["api_token"] == raw[:8]
    # 推論端點只接受 POST；權杖仍不能呼叫其他專案或管理區
    assert client.get("/api/inference/diagnosis-rf/predict", headers=headers).status_code in (403, 405)

    # 沒被授權的帳號：權杖有效也 403／PERMISSION_DENIED
    vw = member("vw01", Role.VIEWER)  # noqa: F841
    viewer = session.query(User).filter_by(username="vw01").one()
    _, other_raw = api_tokens.create(session, viewer, project_id=project.id, name="x", days=7, scope="full")
    other = {"Authorization": f"Bearer {other_raw}"}
    assert client.post("/api/inference/diagnosis-rf/predict", headers=other, json={"rows": ROWS}).status_code == 403
    assert code_of(grpc_call, "diagnosis-rf", headers=other, rows=ROWS) == grpc.StatusCode.PERMISSION_DENIED

    # 沒有加入任何專案的帳號：申請「服務呼叫」權杖（不綁專案），可呼叫開放給所有帳號的部署
    add_user("user01")
    outsider = session.query(User).filter_by(username="user01").one()
    _, invoke_raw = api_tokens.create(session, outsider, project_id=None, name="svc", days=7, scope="invoke")
    invoke = {"Authorization": f"Bearer {invoke_raw}"}
    assert client.post("/api/inference/diagnosis-rf/predict", headers=invoke, json={"rows": ROWS}).status_code == 403
    deploy(client, pi, project, tabular_model, "everyone", [], open_to_all=True)
    assert len(ok(client.post("/api/inference/everyone/predict", headers=invoke, json={"rows": ROWS}))["predictions"]) == 2
    assert len(result_of(grpc_call("everyone", headers=invoke, rows=ROWS))["predictions"]) == 2
    # 服務呼叫權杖不能讀專案資料
    assert client.get(f"/api/projects/{project.id}/models", headers=invoke).status_code == 403
    assert client.get("/api/me", headers=invoke).status_code == 200

def test_image_upload_scanning_and_size_limit(app, client, pi, member, project, image_model, synth, session,
                                              grpc_call, monkeypatch):
    app.state.scanner = FakeScanner()
    allowed = member("md01", Role.MEDICAL_DOCTOR)
    deploy(client, pi, project, image_model, "modality", ["md01"])
    dicoms = sorted((synth / "dicom").rglob("*.dcm"))[:2]
    files = [(p.name, p.read_bytes()) for p in dicoms]

    out = result_of(grpc_call("modality", headers=allowed, files=files + [("bad.dcm", eicar())]))
    assert len(out["results"]) == 2 and out["blocked"][0]["name"] == "bad.dcm"
    assert {"bad.dcm", *(n for n, _ in files)} <= set(app.state.scanner.scanned)

    # 未授權：先擋授權，不掃毒
    app.state.scanner.scanned.clear()
    assert code_of(grpc_call, "modality", headers=pi, files=files) == grpc.StatusCode.PERMISSION_DENIED
    assert app.state.scanner.scanned == []
    # 全部被攔下 → INVALID_ARGUMENT；掃毒服務中斷時每個檔案都「未能掃毒，已拒絕」，同樣整批拒收（與 REST 的 422 相同）
    assert code_of(grpc_call, "modality", headers=allowed, files=[("bad.dcm", eicar())]) \
        == grpc.StatusCode.INVALID_ARGUMENT
    app.state.scanner = FakeScanner(offline=True)
    assert code_of(grpc_call, "modality", headers=allowed, files=files) == grpc.StatusCode.INVALID_ARGUMENT
    assert session.query(InferenceRecord).filter_by(mode="grpc").count() == 1

    # 大小上限與 REST 相同（INFERENCE_MAX_UPLOAD_MB）
    app.state.scanner = FakeScanner()
    monkeypatch.setattr(service, "MAX_INFERENCE_BYTES", 1000)
    assert code_of(grpc_call, "modality", headers=allowed, files=[("big.dcm", b"x" * 2000)]) \
        == grpc.StatusCode.RESOURCE_EXHAUSTED


def test_message_size_limit_matches_rest_upload_limit(app, monkeypatch):
    monkeypatch.setattr(service, "MAX_INFERENCE_BYTES", 50 * 1024 * 1024)
    assert grpc_inference.max_message_bytes() == 51 * 1024 * 1024
    monkeypatch.setattr(service, "MAX_INFERENCE_BYTES", 4096)
    server, port = grpc_inference.build_server(app.state, "127.0.0.1:0")
    server.start()
    try:
        with grpc.insecure_channel(f"127.0.0.1:{port}") as channel:
            predict = channel.unary_unary(f"/{grpc_inference.SERVICE_NAME}/Predict",
                                          request_serializer=pb.PredictRequest.SerializeToString,
                                          response_deserializer=pb.PredictResponse.FromString)
            request = pb.PredictRequest(deployment="x", files=[pb.File(name="a", data=b"x" * (2 * 1024 * 1024))])
            with pytest.raises(grpc.RpcError) as caught:
                predict(request, timeout=10)
            assert caught.value.code() == grpc.StatusCode.RESOURCE_EXHAUSTED
    finally:
        server.stop(None)


def test_server_is_off_unless_grpc_port_is_set(app):
    assert grpc_inference.start(app, {}) is None
    assert grpc_inference.start(app, {"GRPC_PORT": "0"}) is None
    assert grpc_inference.start(app, {"GRPC_PORT": "abc"}) is None


def test_peer_and_forwarded_ip():
    assert grpc_inference.peer_host("ipv4:10.42.0.5:51234") == "10.42.0.5"
    assert grpc_inference.peer_host("ipv6:[::1]:51234") == "::1"
    assert grpc_inference.peer_host("unix:/tmp/x") is None


def test_proto_download_needs_login(client, add_user):
    assert client.get("/api/inference/grpc/proto").status_code == 401
    _, headers = add_user("user01")
    response = client.get("/api/inference/grpc/proto", headers=headers)
    assert response.status_code == 200 and "inference.proto" in response.headers["content-disposition"]
    assert b"service Inference" in response.content and b"rpc Predict" in response.content


def test_generated_code_matches_proto(tmp_path):
    """改了 inference.proto 要重新產生：
    uv run python -m grpc_tools.protoc -Iapp/grpc_inference --python_out=app/grpc_inference app/grpc_inference/inference.proto"""
    pytest.importorskip("grpc_tools")
    proto = grpc_inference.PROTO_PATH
    subprocess.run([sys.executable, "-m", "grpc_tools.protoc", f"-I{proto.parent}", f"--python_out={tmp_path}",
                    str(proto)], check=True)
    assert (tmp_path / "inference_pb2.py").read_text() == proto.with_name("inference_pb2.py").read_text()
