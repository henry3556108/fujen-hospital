"""招標八-1「本系統未來能支援其他開源或閉源之 LLM 模型如 OpenAI」：外部模型來源（OpenAI 相容 API）。

以本機假的 OpenAI 相容服務（真的 HTTP，ThreadingHTTPServer）測試：登錄（限管理者）、API Key 加密不回顯、
預設停用、Playground（Free Chat／知識庫）、內部服務、測試連線、錯誤訊息遮掉 API Key、停用與刪除的保護。
"""
import json
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import pytest
from sqlalchemy import select

from app.llm.models import ExternalModel, LlmCallRecord
from app.models import AuditLog

from docs_support import FILES

KEY = "sk-test-external-0123456789"
SECRET = "unit-test-llm-secret-key"
STANDARD = {"model", "messages", "temperature", "max_tokens", "top_p"}


class FakeOpenAI(BaseHTTPRequestHandler):
    """OpenAI 的行為：Bearer Key 錯誤 401（訊息帶 Key）、不認得的欄位 400、未知模型 404。"""
    calls: list = []
    headers_seen: list = []

    def log_message(self, *args):
        pass

    def _send(self, status, body):
        data = json.dumps(body).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def _authorised(self):
        auth = self.headers.get("Authorization", "")
        FakeOpenAI.headers_seen.append(auth)
        if auth != f"Bearer {KEY}":
            self._send(401, {"error": {"message": f"Incorrect API key provided: {auth.removeprefix('Bearer ')}"}})
            return False
        return True

    def do_GET(self):
        if self.path == "/v1/models" and self._authorised():
            self._send(200, {"object": "list", "data": [{"id": "gpt-fake-mini"}, {"id": "gpt-fake-large"}]})

    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        if self.path != "/v1/chat/completions" or not self._authorised():
            return
        FakeOpenAI.calls.append(body)
        unknown = set(body) - STANDARD
        if unknown:
            self._send(400, {"error": {"message": f"Unrecognized request argument supplied: {sorted(unknown)[0]}"}})
            return
        if body["model"] not in ("gpt-fake-mini", "gpt-fake-large"):
            self._send(404, {"error": {"message": f"The model {body['model']} does not exist"}})
            return
        question = body["messages"][-1]["content"]
        self._send(200, {"id": "chatcmpl-1", "model": body["model"],
                         "choices": [{"index": 0, "finish_reason": "stop",
                                      "message": {"role": "assistant", "content": f"外部回答：{question}"}}],
                         "usage": {"prompt_tokens": 10, "completion_tokens": 5, "total_tokens": 15}})


@pytest.fixture
def openai_server():
    FakeOpenAI.calls, FakeOpenAI.headers_seen = [], []
    server = ThreadingHTTPServer(("127.0.0.1", 0), FakeOpenAI)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    yield f"http://127.0.0.1:{server.server_address[1]}/v1"
    server.shutdown()


@pytest.fixture
def kb(client, llm, coder, base):
    kb = client.post(f"{base}/knowledge-bases", headers=coder, json={"name": "規範"}).json()
    files = [("files", (name, data, "application/octet-stream")) for name, data in FILES.items()]
    client.post(f"{base}/knowledge-bases/{kb['id']}/documents", headers=coder, files=files)
    return kb


@pytest.fixture
def secret(llm):
    llm.secret_key = SECRET
    return llm


def register(client, admin, url, **extra):
    body = {"name": "openai-mini", "base_url": url, "remote_model": "gpt-fake-mini", "api_key": KEY, **extra}
    return client.post("/api/admin/llm/external-models", headers=admin, json=body)


def everything(client, admin, coder, base) -> str:
    """API 回應裡所有看得到外部模型的地方。"""
    return json.dumps([client.get("/api/admin/llm/external-models", headers=admin).json(),
                       client.get(f"{base}/models/external", headers=coder).json(),
                       client.get(f"{base}/models/available", headers=coder).json()], ensure_ascii=False)


def test_no_external_model_by_default(client, llm, coder, base):
    available = client.get(f"{base}/models/available", headers=coder).json()
    assert available["external"] == [] and available["models"] == ["fake-llm-small"]
    assert client.get(f"{base}/models/external", headers=coder).json() == []


def test_only_admins_register_and_the_api_key_is_encrypted_and_never_returned(client, secret, admin, coder, base,
                                                                              openai_server, session):
    assert register(client, coder, openai_server).status_code == 403
    assert client.get("/api/admin/llm/external-models", headers=coder).status_code == 403
    made = register(client, admin, openai_server, note="測試用")
    assert made.status_code == 201, made.text
    out = made.json()
    assert out["has_api_key"] is True and out["enabled"] is False and out["host"] == "127.0.0.1"
    assert KEY not in json.dumps(out) and KEY not in everything(client, admin, coder, base)
    stored = session.scalar(select(ExternalModel))
    assert stored.api_key_encrypted and KEY not in stored.api_key_encrypted
    audit = session.scalars(select(AuditLog).where(AuditLog.action == "llm.external_model.create")).all()
    assert audit[0].detail["api_key_set"] is True and KEY not in json.dumps(audit[0].detail)


def test_api_key_needs_the_platform_secret(client, llm, admin, openai_server):
    refused = register(client, admin, openai_server)
    assert refused.status_code == 503 and refused.json()["detail"]["code"] == "secret_key_missing"
    assert KEY not in refused.text
    # 不需要 API Key 的服務（例：院內另一台 vLLM）可以登錄
    assert register(client, admin, openai_server, api_key=None).status_code == 201


def test_validation_never_echoes_the_api_key(client, secret, admin, whitelist, openai_server):
    for change in ({"base_url": "ftp://x"}, {"base_url": f"http://user:pw@127.0.0.1/v1"}, {"remote_model": ""},
                   {"name": "../x"}, {"name": ""}, {"base_url": ""}, {"api_key": "k" * 1025}, {"extra": KEY[:3]}):
        response = register(client, admin, openai_server, **change)
        assert response.status_code == 422, (change, response.text)
        assert KEY not in response.text, change
    # 缺欄位也不會把輸入原樣帶回
    missing = client.post("/api/admin/llm/external-models", headers=admin, json={"api_key": KEY})
    assert missing.status_code == 422 and KEY not in missing.text
    # 不能和平台上的模型同名
    assert register(client, admin, openai_server, name="small").status_code == 409
    assert register(client, admin, openai_server, name="fake-llm-small").status_code == 409


def test_enabled_external_model_works_in_playground_and_records_no_key(client, secret, admin, coder, base, kb,
                                                                        openai_server, session):
    register(client, admin, openai_server)
    # 預設停用：不在可選清單，指定了也不能用
    refused = client.post(f"{base}/chat", headers=coder, json={"mode": "free", "message": "hi", "model": "openai-mini"})
    assert refused.status_code == 422
    assert FakeOpenAI.calls == []
    client.patch("/api/admin/llm/external-models/openai-mini", headers=admin, json={"enabled": True})
    available = client.get(f"{base}/models/available", headers=coder).json()
    assert available["models"][-1] == "openai-mini"
    assert available["external"] == [{"name": "openai-mini", "host": "127.0.0.1", "remote_model": "gpt-fake-mini"}]

    client.put(f"{base}/generation-params", headers=coder, json={
        "temperature": 0.2, "max_new_tokens": 64, "repetition_penalty": 1.1, "length_penalty": 1.0, "top_k": 20,
        "top_p": 0.8, "system_prompt": "你是服務台人員"})
    reply = client.post(f"{base}/chat", headers=coder, json={"mode": "free", "message": "門診幾點？", "model": "openai-mini"})
    assert reply.status_code == 200, reply.text
    assert reply.json()["message"]["content"] == "外部回答：門診幾點？" and reply.json()["model"] == "openai-mini"
    sent = FakeOpenAI.calls[-1]
    # 外部服務收到的是外部的模型名稱、只有標準參數（OpenAI 不認得 top_k 等）、System Prompt 在 messages
    assert sent["model"] == "gpt-fake-mini" and set(sent) <= STANDARD
    assert sent["temperature"] == 0.2 and sent["max_tokens"] == 64 and sent["top_p"] == 0.8
    assert sent["messages"][0] == {"role": "system", "content": "你是服務台人員"}
    # 同一段對話繼續
    again = client.post(f"{base}/chat", headers=coder, json={"mode": "free", "message": "週六呢？",
                                                             "session_id": reply.json()["session_id"]})
    assert again.status_code == 200 and len(FakeOpenAI.calls[-1]["messages"]) == 4
    # Chat with Knowledge Base：知識庫的段落一起送到外部服務
    with_kb = client.post(f"{base}/chat", headers=coder, json={"mode": "kb", "kb_id": kb["id"], "message": "心律調節器",
                                                               "model": "openai-mini"})
    assert with_kb.status_code == 200, with_kb.text
    assert "Context:" in FakeOpenAI.calls[-1]["messages"][0]["content"]
    # 呼叫紀錄：平台的模型名稱、外部服務網址；任何地方都沒有 API Key
    record = session.get(LlmCallRecord, reply.json()["call_id"])
    assert record.model == "openai-mini" and record.request["external_service"] == openai_server
    assert KEY not in json.dumps(record.request) + json.dumps(record.response)
    detail = client.get(f"{base}/calls/{record.id}", headers=coder).text
    assert KEY not in detail
    assert all(KEY not in json.dumps(a.detail) for a in session.scalars(select(AuditLog)))


def test_published_service_can_use_an_external_model(client, secret, admin, coder, base, openai_server, add_user):
    register(client, admin, openai_server, enabled=True)
    _, caller = add_user("his-bot")
    made = client.post(f"{base}/services", headers=coder, json={"slug": "ext-qa", "name": "外部問答",
                                                                "model": "openai-mini", "grants": ["his-bot"]})
    assert made.status_code == 201, made.text
    answer = client.post("/api/llm-services/ext-qa/invoke", headers=caller, json={"question": "停車費？"})
    assert answer.status_code == 200 and answer.json()["answer"] == "外部回答：停車費？"
    # 有內部服務在用：不能刪；停用後呼叫回 503（管理者可以隨時切斷對外傳送）
    assert client.delete("/api/admin/llm/external-models/openai-mini", headers=admin).status_code == 409
    client.patch("/api/admin/llm/external-models/openai-mini", headers=admin, json={"enabled": False})
    stopped = client.post("/api/llm-services/ext-qa/invoke", headers=caller, json={"question": "停車費？"})
    assert stopped.status_code == 503 and "已停用" in stopped.text
    client.delete(f"{base}/services/{made.json()['id']}", headers=coder)
    assert client.delete("/api/admin/llm/external-models/openai-mini", headers=admin).status_code == 204


def test_connection_test_and_errors_hide_the_api_key(client, secret, admin, coder, base, openai_server):
    register(client, admin, openai_server, enabled=True)
    ok = client.post("/api/admin/llm/external-models/openai-mini/test", headers=admin)
    assert ok.status_code == 200 and ok.json()["ok"] is True and ok.json()["listed"] is True
    assert client.post("/api/admin/llm/external-models/openai-mini/test", headers=coder).status_code == 403
    # 換成錯的 Key：外部服務的錯誤訊息帶著 Key，平台回應與紀錄都遮掉
    wrong = "sk-wrong-key-987654321"
    client.patch("/api/admin/llm/external-models/openai-mini", headers=admin, json={"api_key": wrong})
    failed = client.post("/api/admin/llm/external-models/openai-mini/test", headers=admin)
    assert failed.json()["ok"] is False and "401" in failed.json()["message"] and wrong not in failed.text
    chat = client.post(f"{base}/chat", headers=coder, json={"mode": "free", "message": "hi", "model": "openai-mini"})
    assert chat.status_code == 502 and wrong not in chat.text and "****" in chat.text
    calls = client.get(f"{base}/calls", headers=coder).json()
    assert calls[0]["status"] == "error" and wrong not in json.dumps(calls)
    # 外部服務上沒有的模型名稱：測試連線會指出來
    client.patch("/api/admin/llm/external-models/openai-mini", headers=admin,
                 json={"api_key": KEY, "remote_model": "gpt-none"})
    listed = client.post("/api/admin/llm/external-models/openai-mini/test", headers=admin).json()
    assert listed["ok"] is True and listed["listed"] is False and "gpt-none" in listed["message"]
    # 清除 API Key
    cleared = client.patch("/api/admin/llm/external-models/openai-mini", headers=admin, json={"clear_api_key": True})
    assert cleared.json()["has_api_key"] is False


def test_changed_platform_secret_asks_for_the_key_again(client, secret, admin, coder, base, openai_server):
    register(client, admin, openai_server, enabled=True)
    secret.secret_key = "rotated-secret"
    response = client.post(f"{base}/chat", headers=coder, json={"mode": "free", "message": "hi", "model": "openai-mini"})
    assert response.status_code == 503 and response.json()["detail"]["code"] == "secret_key_mismatch"
