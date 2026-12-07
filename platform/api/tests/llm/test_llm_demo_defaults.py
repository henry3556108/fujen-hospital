"""LLM 演示實測發現的三個問題：知識庫分段預設、回答長度上限與截斷提示、管理者指定預設模型。"""
from sqlalchemy import select

from app.models import AuditLog


def test_new_knowledge_base_defaults_to_800_200_and_accepts_custom_values(client, llm, coder, base):
    default = client.post(f"{base}/knowledge-bases", headers=coder, json={"name": "指引"}).json()
    assert (default["chunk_size"], default["chunk_overlap"]) == (800, 200)
    custom = client.post(f"{base}/knowledge-bases", headers=coder,
                         json={"name": "短篇", "chunk_size": 600, "chunk_overlap": 100}).json()
    assert (custom["chunk_size"], custom["chunk_overlap"]) == (600, 100)
    listed = {k["name"]: (k["chunk_size"], k["chunk_overlap"]) for k in
              client.get(f"{base}/knowledge-bases", headers=coder).json()}
    assert listed == {"指引": (800, 200), "短篇": (600, 100)}
    bad = client.post(f"{base}/knowledge-bases", headers=coder,
                      json={"name": "錯", "chunk_size": 400, "chunk_overlap": 200})
    assert bad.status_code == 422 and "一半" in bad.text


def test_default_max_new_tokens_is_2048(client, llm, coder, base):
    assert client.get(f"{base}/generation-params", headers=coder).json()["max_new_tokens"] == 2048
    client.post(f"{base}/chat", headers=coder, json={"mode": "free", "message": "hi"})
    assert llm.client.chat_calls[-1]["max_tokens"] == 2048


def test_truncated_answer_is_flagged(client, llm, coder, base):
    ok = client.post(f"{base}/chat", headers=coder, json={"mode": "free", "message": "hi"}).json()
    assert ok["truncated"] is False and ok["finish_reason"] == "stop"
    llm.client.finish = "length"
    cut = client.post(f"{base}/chat", headers=coder, json={"mode": "free", "message": "寫一份衛教單"}).json()
    assert cut["truncated"] is True and cut["finish_reason"] == "length"


def test_published_service_reports_truncation(client, llm, admin, coder, base):
    created = client.post(f"{base}/services", headers=coder,
                          json={"slug": "patient-education", "name": "衛教單", "grants": ["ca01"]})
    assert created.status_code == 201, created.text
    slug = created.json()["slug"]
    llm.client.finish = "length"
    answer = client.post(f"/api/llm-services/{slug}/invoke", headers=coder, json={"question": "寫一份衛教單"})
    assert answer.status_code == 200, answer.text
    assert answer.json()["truncated"] is True and "長度上限" in answer.json()["warning"]


def test_admin_default_model(client, llm, whitelist, install, admin, coder, base, session):
    url = "/api/admin/llm/default-model"
    assert client.get(url).status_code == 401
    assert client.get(url, headers=coder).status_code == 403
    assert client.put(url, headers=coder, json={"model": "fake-llm-small"}).status_code == 403
    assert client.get(url, headers=admin).json()["configured"] is None

    # 只能選目前可用（已載入）的模型
    refused = client.put(url, headers=admin, json={"model": "small"})
    assert refused.status_code == 422 and "載入" in refused.text
    install("small")
    client.post(f"{base}/models/small/load", headers=coder)
    assert client.get(f"{base}/models/available", headers=coder).json()["default"] == "fake-llm-small"

    saved = client.put(url, headers=admin, json={"model": "small"})
    assert saved.status_code == 200, saved.text
    assert saved.json()["configured"] == "small" and saved.json()["effective"] == "small"
    available = client.get(f"{base}/models/available", headers=coder).json()
    assert available["default"] == "small" and available["models"] == ["small", "fake-llm-small"]
    client.post(f"{base}/chat", headers=coder, json={"mode": "free", "message": "hi"})
    assert llm.client.chat_calls[-1]["model"] == "small"

    reset = client.delete(url, headers=admin)
    assert reset.status_code == 200 and reset.json()["configured"] is None
    assert client.get(f"{base}/models/available", headers=coder).json()["default"] == "fake-llm-small"
    session.expire_all()
    actions = [a.action for a in session.scalars(select(AuditLog).where(AuditLog.action.like("llm.default_model%")))]
    assert actions == ["llm.default_model.update", "llm.default_model.reset"]


def test_join_chunks_restores_text_from_overlapping_chunks():
    from app.llm.documents import chunk_text
    from app.llm.knowledge import _join_chunks
    text = "".join(f"第{i}條：流感病人隔離 7 天，期間不得探病。" for i in range(80))
    assert _join_chunks(chunk_text(text, size=500, overlap=50)) == text


def test_changing_chunk_settings_reindexes_existing_documents(client, llm, coder, viewer, base, session):
    from docs_support import FILES
    kb = client.post(f"{base}/knowledge-bases", headers=coder,
                     json={"name": "舊設定", "chunk_size": 200, "chunk_overlap": 0}).json()
    files = [("files", (name, data, "application/octet-stream")) for name, data in FILES.items()]
    client.post(f"{base}/knowledge-bases/{kb['id']}/documents", headers=coder, files=files)
    before = client.get(f"{base}/knowledge-bases/{kb['id']}", headers=coder).json()
    # 沒有權限的成員不能改
    assert client.patch(f"{base}/knowledge-bases/{kb['id']}", headers=viewer,
                        json={"chunk_size": 800, "chunk_overlap": 200}).status_code == 403
    bad = client.patch(f"{base}/knowledge-bases/{kb['id']}", headers=coder, json={"chunk_size": 2500})
    assert bad.status_code == 422
    changed = client.patch(f"{base}/knowledge-bases/{kb['id']}", headers=coder,
                           json={"chunk_size": 800, "chunk_overlap": 200})
    assert changed.status_code == 200, changed.text
    body = changed.json()
    assert (body["chunk_size"], body["chunk_overlap"]) == (800, 200)
    assert body["reindexed"]["documents"] == before["documents"]
    assert body["chunks"] == body["reindexed"]["chunks"] <= before["chunks"]
    assert llm.vectors.count(session, kb["id"]) == body["chunks"]
    # 舊文件（沒有存全文）也能重建：清掉全文後再重建一次
    from app.llm.models import KbDocument
    session.expire_all()
    for doc in session.query(KbDocument).filter_by(kb_id=kb["id"]):
        doc.text = None
    session.commit()
    again = client.post(f"{base}/knowledge-bases/{kb['id']}/reindex", headers=coder)
    assert again.status_code == 200 and again.json()["reindexed"]["chunks"] == body["chunks"]
    session.expire_all()
    actions = [a.action for a in session.scalars(select(AuditLog).where(AuditLog.target == f"kb:{kb['id']}"))]
    assert "llm.kb.update" in actions and "llm.kb.reindex" in actions
    # 其他專案看不到這個知識庫
    assert client.post(f"/api/projects/99999/llm/knowledge-bases/{kb['id']}/reindex", headers=coder).status_code in (403, 404)
