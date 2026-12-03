"""招標八-1：一般使用者自行輸入 Hugging Face 模型名稱與 Token 申請新增模型，管理者核准後下載。
Token 不存、不回顯、不寫入稽核與 log。"""
import json
import logging

from sqlalchemy import select

from app.llm.models import ModelDownload, ModelProposal
from app.models import AuditLog

TOKEN = "hf_test_valid_token"


def _all_text(session):
    session.expire_all()
    rows = [json.dumps(a.detail, ensure_ascii=False) + a.target for a in session.scalars(select(AuditLog))]
    rows += [json.dumps({c.name: str(getattr(p, c.name)) for c in ModelProposal.__table__.columns})
             for p in session.scalars(select(ModelProposal))]
    rows += [json.dumps(d.token_usage) for d in session.scalars(select(ModelDownload))]
    return "\n".join(rows)


def test_user_proposes_gated_model_with_token_admin_approves_user_downloads(client, llm, admin, coder, base, session,
                                                                         caplog):
    caplog.set_level(logging.DEBUG)
    r = client.post(f"{base}/models/proposals", headers=coder,
                    json={"repo": "org/gated", "token": TOKEN, "note": "要做門診問答"})
    assert r.status_code == 201, r.text
    p = r.json()
    assert (p["name"], p["repo"], p["status"], p["user"], p["gated"], p["revision"]) == (
        "gated", "org/gated", "pending", "ca01", True, "b" * 40)
    assert TOKEN not in r.text
    assert [x["id"] for x in client.get(f"{base}/models/proposals", headers=coder).json()] == [p["id"]]
    # 還沒核准：不在可用模型清單
    assert "gated" not in {m["name"] for m in client.get(f"{base}/models/catalog", headers=coder).json()}

    # 管理者審核
    pending = client.get("/api/admin/llm/proposals", headers=admin).json()
    assert [x["status"] for x in pending] == ["pending"]
    approved = client.post(f"/api/admin/llm/proposals/{p['id']}/approve", headers=admin).json()
    assert approved["status"] == "approved" and approved["reviewer"] == "admin01" and approved["download_id"]
    catalog = {m["name"]: m for m in client.get(f"{base}/models/catalog", headers=coder).json()}
    assert catalog["gated"]["requires_token"] is True and catalog["gated"]["revision"] == "b" * 40
    [download] = client.get(f"{base}/models/downloads", headers=coder).json()
    assert (download["status"], download["user"], download["reviewer"]) == ("approved", "ca01", "admin01")

    # 申請人自己下載（再填一次 Token）
    done = client.post(f"{base}/models/downloads/{download['id']}/execute", headers=coder, json={"token": TOKEN})
    assert done.status_code == 200 and done.json()["status"] == "completed", done.text
    assert (llm.model_dir / "gated" / "config.json").exists()

    # Token 沒有出現在稽核、資料表、log
    assert TOKEN not in _all_text(session)
    assert TOKEN not in caplog.text
    session.expire_all()
    actions = [a.action for a in session.scalars(select(AuditLog).where(AuditLog.action.like("llm.model.propose%")))]
    assert actions == ["llm.model.propose", "llm.model.propose.approve"]
    propose_audit = session.scalar(select(AuditLog).where(AuditLog.action == "llm.model.propose"))
    assert propose_audit.detail["token_provided"] is True and propose_audit.actor == "ca01"


def test_gated_model_without_or_with_wrong_token_is_refused_without_echo(client, llm, coder, base, session):
    assert client.post(f"{base}/models/proposals", headers=coder, json={"repo": "org/gated"}).status_code == 403
    wrong = client.post(f"{base}/models/proposals", headers=coder, json={"repo": "org/gated", "token": "hf_wrong_secret"})
    assert wrong.status_code == 403 and wrong.json()["detail"]["code"] == "token_rejected"
    assert "hf_wrong_secret" not in wrong.text
    long = "hf_" + "x" * 600
    too_long = client.post(f"{base}/models/proposals", headers=coder, json={"repo": "org/gated", "token": long})
    assert too_long.status_code == 422 and long not in too_long.text
    assert session.scalars(select(ModelProposal)).all() == []


def test_validation_and_duplicates(client, llm, whitelist, admin, coder, base):
    for repo in ("gated", "org/", "a/b/c", "org/name with space"):
        assert client.post(f"{base}/models/proposals", headers=coder, json={"repo": repo}).status_code == 422, repo
    assert client.post(f"{base}/models/proposals", headers=coder, json={"repo": "org/none"}).status_code == 404
    # 已在白名單
    r = client.post(f"{base}/models/proposals", headers=coder, json={"repo": "org/small"})
    assert r.status_code == 409 and "申請下載" in r.text
    # 同一模型已有待審核
    first = client.post(f"{base}/models/proposals", headers=coder, json={"repo": "org/not-listed"})
    assert first.status_code == 201
    again = client.post(f"{base}/models/proposals", headers=coder, json={"repo": "org/not-listed", "files": ["*.gguf"]})
    assert again.status_code == 409
    assert again.json()["detail"] == f"已有待審核的申請（#{first.json()['id']}），請等管理者審核"
    assert len(client.get("/api/admin/llm/proposals", headers=admin).json()) == 1


def test_pending_check_repeated_after_source_lookup(llm, session, monkeypatch):
    """查來源要數秒，期間同一模型已有人送出（例：連按兩次「送出申請」）：寫入前再查一次，不會出現兩筆待審。"""
    import pytest
    from app.llm import registry
    from app.llm.errors import Conflict

    real = registry.inspect_source

    def slow_inspect(*args, **kwargs):
        listing = real(*args, **kwargs)
        session.add(ModelProposal(name="not-listed", source="x", repo="org/not-listed", revision="r", sha256="s",
                                  status="pending", requested_by="other"))
        session.flush()
        return listing

    monkeypatch.setattr(registry, "inspect_source", slow_inspect)
    with pytest.raises(Conflict, match=r"已有待審核的申請（#\d+），請等管理者審核"):
        registry.propose_model(session, llm.sources, actor="ca01", source_ip=None, project_id=None,
                               repo="org/not-listed")
    assert len(session.scalars(select(ModelProposal).where(ModelProposal.status == "pending")).all()) == 1


def test_reject_and_permissions(client, llm, admin, coder, viewer, base, session):
    pid = client.post(f"{base}/models/proposals", headers=coder, json={"repo": "org/not-listed"}).json()["id"]
    # 非管理者不能審核；沒有 coding 權限不能申請
    assert client.post(f"/api/admin/llm/proposals/{pid}/approve", headers=coder).status_code == 403
    assert client.get("/api/admin/llm/proposals", headers=coder).status_code == 403
    assert client.post(f"{base}/models/proposals", headers=viewer, json={"repo": "org/small"}).status_code == 403
    rejected = client.post(f"/api/admin/llm/proposals/{pid}/reject", headers=admin, json={"reason": "授權不明"}).json()
    assert (rejected["status"], rejected["message"]) == ("rejected", "授權不明")
    assert client.post(f"/api/admin/llm/proposals/{pid}/approve", headers=admin).status_code == 409
    assert "not-listed" not in {m["name"] for m in client.get(f"{base}/models/catalog", headers=coder).json()}
    # 駁回後可以再申請
    again = client.post(f"{base}/models/proposals", headers=coder, json={"repo": "org/not-listed"})
    assert again.status_code == 201
    # 核准後不算待審核（改由「白名單已有」擋下，提示按「申請下載」）
    assert client.post(f"/api/admin/llm/proposals/{again.json()['id']}/approve", headers=admin).status_code == 200
    after = client.post(f"{base}/models/proposals", headers=coder, json={"repo": "org/not-listed"})
    assert after.status_code == 409 and "待審核" not in after.text and "申請下載" in after.text
