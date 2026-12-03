"""發布為內部服務 API：TC-B07-07。"""
import pytest
from sqlalchemy import select

from app.llm.models import LlmCallRecord
from app.models import AuditLog

from docs_support import FILENAMES, FILES


@pytest.fixture
def kb(client, llm, coder, base):
    kb = client.post(f"{base}/knowledge-bases", headers=coder, json={"name": "規範"}).json()
    files = [("files", (name, data, "application/octet-stream")) for name, data in FILES.items()]
    client.post(f"{base}/knowledge-bases/{kb['id']}/documents", headers=coder, files=files)
    return kb


@pytest.fixture
def caller(add_user):
    """外部系統用的帳號：不屬於任何專案，只在服務的授權名單內。"""
    return add_user("his-gateway")[1]


@pytest.fixture
def service(client, llm, kb, coder, caller, base):
    client.put(f"{base}/generation-params", headers=coder, json={
        "temperature": 0.1, "max_new_tokens": 128, "repetition_penalty": 1.0, "length_penalty": 1.0, "top_k": 20,
        "top_p": 0.9, "system_prompt": "你是院內規範問答服務。"})
    response = client.post(f"{base}/services", headers=coder, json={
        "slug": "sop-qa", "name": "院內規範問答", "kb_id": kb["id"], "grants": ["his-gateway"]})
    assert response.status_code == 201, response.text
    return response.json()


def test_tc_b07_07_granted_caller_succeeds_three_times(client, llm, service, caller, session):
    assert service["endpoint"] == "/api/llm-services/sop-qa/invoke"
    assert service["params"]["temperature"] == 0.1 and service["grants"] == ["his-gateway"]
    questions = ["夜間門診是星期幾", "體內有心律調節器可以做磁振造影嗎", "資訊室分機幾號"]
    expected = [FILENAMES["pdf"], FILENAMES["docx"], FILENAMES["csv"]]
    for question, filename in zip(questions, expected):
        response = client.post(service["endpoint"], headers=caller, json={"question": question})
        assert response.status_code == 200, response.text
        body = response.json()
        assert body["answer"] and body["sources"][0]["filename"] == filename and body["service"] == "sop-qa"
    sent = llm.client.chat_calls[-1]
    assert sent["temperature"] == 0.1 and sent["max_tokens"] == 128
    assert sent["messages"][0]["content"].startswith("你是院內規範問答服務。")
    session.expire_all()
    audits = session.scalars(select(AuditLog).where(AuditLog.action == "llm.service.invoke")).all()
    assert [(a.category, a.actor, a.result) for a in audits] == [("inference", "his-gateway", "success")] * 3
    calls = session.scalars(select(LlmCallRecord).where(LlmCallRecord.origin == "service")).all()
    assert len(calls) == 3 and {c.origin_ref for c in calls} == {"sop-qa"} and {c.context_source for c in calls} == {"vector"}


def test_tc_b07_07_unauthorised_calls_never_succeed(client, llm, service, coder, viewer, add_user, session):
    stranger = add_user("user01")[1]
    before = len(llm.client.chat_calls)
    attempts = [
        ({}, 401),                                          # 沒有 token
        ({"Authorization": "Bearer not-a-token"}, 401),
        (stranger, 403),                                    # 已登入但不在授權名單
        (viewer, 403),                                      # 專案成員但不在授權名單
        (coder, 403),                                       # 發布者本人也要列入名單才可呼叫
    ]
    for headers, status in attempts:
        response = client.post(service["endpoint"], headers=headers, json={"question": "門診時間"})
        assert response.status_code == status, (headers, response.text)
    # 不存在的服務與未授權回一樣的結果
    assert client.post("/api/llm-services/no-such/invoke", headers=stranger, json={"question": "x"}).status_code == 403
    assert len(llm.client.chat_calls) == before
    session.expire_all()
    denied = session.scalars(select(AuditLog).where(AuditLog.action == "llm.service.invoke",
                                                    AuditLog.result == "denied")).all()
    assert sorted(a.actor for a in denied) == ["ca01", "user01", "user01", "vw01"]


def test_grant_changes_take_effect_immediately(client, llm, service, coder, caller, add_user, base):
    other = add_user("lis-gateway")[1]
    url = f"{base}/services/{service['id']}/grants"
    assert client.post(service["endpoint"], headers=other, json={"question": "x"}).status_code == 403
    assert client.put(url, headers=coder, json={"grants": ["lis-gateway"]}).json()["grants"] == ["lis-gateway"]
    assert client.post(service["endpoint"], headers=other, json={"question": "x"}).status_code == 200
    assert client.post(service["endpoint"], headers=caller, json={"question": "x"}).status_code == 403
    assert client.put(url, headers=coder, json={"grants": ["nobody"]}).status_code == 422


def test_disable_unpublish_and_outage(client, llm, service, coder, caller, admin, kb, base):
    url = f"{base}/services/{service['id']}"
    # 知識庫被服務使用時不能刪
    assert client.delete(f"{base}/knowledge-bases/{kb['id']}", headers=coder).status_code == 409
    llm.client.fail = "down"
    down = client.post(service["endpoint"], headers=caller, json={"question": "x"})
    assert down.status_code == 503 and down.json()["detail"]["retry"] is True
    llm.client.fail = None
    assert client.patch(url, headers=coder, json={"enabled": False}).json()["enabled"] is False
    assert client.post(service["endpoint"], headers=caller, json={"question": "x"}).status_code == 409
    client.patch(url, headers=coder, json={"enabled": True})
    assert client.post(service["endpoint"], headers=admin, json={"question": "x"}).status_code == 200
    assert client.delete(url, headers=coder).status_code == 204
    assert client.post(service["endpoint"], headers=caller, json={"question": "x"}).status_code == 403
    assert client.post(service["endpoint"], headers=admin, json={"question": "x"}).status_code == 404
    assert client.delete(f"{base}/knowledge-bases/{kb['id']}", headers=coder).status_code == 204


def test_service_without_knowledge_base_and_with_messages(client, llm, coder, caller, base):
    service = client.post(f"{base}/services", headers=coder,
                          json={"slug": "free-chat", "name": "一般問答", "grants": ["his-gateway"],
                                "params": {"temperature": 0.9, "system_prompt": ""}}).json()
    body = client.post(service["endpoint"], headers=caller, json={"messages": [
        {"role": "user", "content": "你好"}, {"role": "assistant", "content": "你好"},
        {"role": "user", "content": "今天星期幾"}]}).json()
    assert body["sources"] == [] and "echo: 今天星期幾" in body["answer"]
    assert [m["role"] for m in llm.client.chat_calls[-1]["messages"]] == ["user", "assistant", "user"]
    for bad in ({}, {"messages": [{"role": "assistant", "content": "x"}]},
                {"messages": [{"role": "system", "content": "越權"}, {"role": "user", "content": "x"}]}):
        assert client.post(service["endpoint"], headers=caller, json=bad).status_code == 422, bad


def test_publish_validation_and_permissions(client, llm, service, coder, viewer, session, member, base):
    ok = {"slug": "another", "name": "x"}
    for change in ({"slug": "sop-qa"}, ):
        assert client.post(f"{base}/services", headers=coder, json={**ok, **change}).status_code == 409
    for change in ({"slug": "Bad Slug"}, {"slug": "ab"}, {"kb_id": None, "model": "not-loaded"},
                   {"grants": ["ghost"]}, {"params": {"temperature": 9}}):
        assert client.post(f"{base}/services", headers=coder, json={**ok, **change}).status_code == 422, change
    assert client.post(f"{base}/services", headers=coder, json={**ok, "kb_id": 999}).status_code == 404
    assert client.post(f"{base}/services", headers=viewer, json=ok).status_code == 403
    from app.models import Project
    other = Project(name="P-other")
    session.add(other)
    session.commit()
    outsider = member(other, "ca09")
    assert client.get(f"/api/projects/{other.id}/llm/services/{service['id']}", headers=outsider).status_code == 404
    assert client.get(f"/api/projects/{other.id}/llm/services", headers=outsider).json() == []


def test_publish_carries_the_playground_settings_including_the_prompt_template(client, llm, kb, coder, caller, base,
                                                                              session):
    """招標八-8「上述開發測試好的 LLM 應用」：Playground 測好的模型、System Prompt、參數、知識庫、Prompt Template
    發布後，服務送給模型的內容與 Playground 相同；之後改 Playground 或範本不影響已發布的服務。"""
    tuned = {"temperature": 0.15, "max_new_tokens": 200, "repetition_penalty": 1.2, "length_penalty": 0.9,
             "top_k": 25, "top_p": 0.75, "system_prompt": "你是門診服務台，請簡短回答。"}
    client.put(f"{base}/generation-params", headers=coder, json=tuned)
    template = client.post(f"{base}/prompts", headers=coder, json={
        "title": "服務台問答", "content": "民眾問：{input}\n請列出依據。", "visibility": "personal"}).json()
    # 1. 在 Playground 測試
    tried = client.post(f"{base}/chat", headers=coder, json={"mode": "kb", "kb_id": kb["id"], "message": "夜間門診是星期幾",
                                                             "prompt_id": template["id"]})
    assert tried.status_code == 200, tried.text
    playground = llm.client.chat_calls[-1]
    # 2. 發布（帶入同一個知識庫與 Prompt Template；System Prompt 與參數自動帶入）
    made = client.post(f"{base}/services", headers=coder, json={
        "slug": "desk-qa", "name": "服務台問答", "kb_id": kb["id"], "prompt_id": template["id"], "grants": ["his-gateway"]})
    assert made.status_code == 201, made.text
    out = made.json()
    assert out["params"] == tuned and out["prompt_id"] == template["id"]
    assert out["prompt_content"] == template["content"] and out["kb_id"] == kb["id"]
    # 3. 其他系統呼叫：送給模型的 messages 與參數和 Playground 完全相同
    answer = client.post(out["endpoint"], headers=caller, json={"question": "夜間門診是星期幾"})
    assert answer.status_code == 200, answer.text
    assert llm.client.chat_calls[-1] == playground
    call = session.get(LlmCallRecord, answer.json()["call_id"])
    assert call.prompt_id == template["id"] and call.context_source == "vector"
    # 4. 之後改 Playground 參數、改範本：已發布的服務不變
    client.put(f"{base}/generation-params", headers=coder, json={**tuned, "temperature": 1.5, "system_prompt": "改了"})
    client.patch(f"{base}/prompts/{template['id']}", headers=coder, json={"content": "改過的範本 {input}"})
    client.post(out["endpoint"], headers=caller, json={"question": "夜間門診是星期幾"})
    assert llm.client.chat_calls[-1] == playground
    # 5. 修改服務可換範本或不用範本；看不到的範本（別人的個人範本）不能用
    patched = client.patch(f"{base}/services/{out['id']}", headers=coder, json={"prompt_id": None})
    assert patched.status_code == 200 and patched.json()["prompt_content"] == ""
    client.post(out["endpoint"], headers=caller, json={"question": "夜間門診是星期幾"})
    assert llm.client.chat_calls[-1]["messages"][-1]["content"] == "夜間門診是星期幾"
    bad = client.post(f"{base}/services", headers=coder, json={"slug": "bad-qa", "name": "x", "prompt_id": 99999})
    assert bad.status_code == 404


def test_web_api_token_can_invoke_granted_service(client, llm, service, caller, add_user, coder, base, session):
    """八-8：網頁「API 存取權杖」申請的權杖可直接呼叫內部服務。不屬於任何專案的帳號申請「服務呼叫」權杖；
    授權照擁有人本人（服務的授權帳號），未授權仍 403。"""
    made = client.post("/api/me/api-tokens", headers=caller, json={"name": "HIS 問答", "days": 30, "scope": "invoke"})
    assert made.status_code == 201, made.text
    assert made.json()["api_token"]["project_id"] is None and made.json()["api_token"]["status"] == "active"
    token = {"Authorization": f"Bearer {made.json()['token']}"}
    for _ in range(3):
        response = client.post(service["endpoint"], headers=token, json={"question": "夜間門診是星期幾"})
        assert response.status_code == 200, response.text
    session.expire_all()
    audits = session.scalars(select(AuditLog).where(AuditLog.action == "llm.service.invoke")).all()
    assert [a.actor for a in audits] == ["his-gateway"] * 3
    assert all(a.detail.get("api_token") == made.json()["token"][:8] for a in audits)
    # 服務呼叫權杖不能讀專案 API，也不能用其他方法
    assert client.get(f"{base}/prompts", headers=token).status_code == 403
    # 不在授權名單的帳號：權杖有效也 403
    stranger = add_user("user01")[1]
    raw = client.post("/api/me/api-tokens", headers=stranger, json={"name": "x", "days": 7, "scope": "invoke"}).json()["token"]
    assert client.post(service["endpoint"], headers={"Authorization": f"Bearer {raw}"},
                       json={"question": "x"}).status_code == 403
    # 專案權杖（唯讀）也能呼叫，只要擁有人在授權名單內
    client.put(f"{base}/services/{service['id']}/grants", headers=coder, json={"grants": ["his-gateway", "ca01"]})
    pid = int(base.split("/")[3])
    project_token = client.post("/api/me/api-tokens", headers=coder,
                                json={"project_id": pid, "name": "ci", "days": 7, "scope": "read"}).json()["token"]
    assert client.post(service["endpoint"], headers={"Authorization": f"Bearer {project_token}"},
                       json={"question": "門診"}).status_code == 200
