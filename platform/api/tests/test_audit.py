from sqlalchemy import select

from app.audit import AuditCategory, record
from app.models import AuditLog


def test_audit_categories():
    assert {c.value for c in AuditCategory} == {
        "account", "role", "permission", "project", "dataset", "training", "inference", "llm", "data_exchange",
        "monitoring", "login",
    }


def test_tc_ss_06_audit_record_has_required_fields(session):
    record(session, actor="admin01", category=AuditCategory.PROJECT, action="create",
           target="project:1", source_ip="10.0.0.5", detail={"name": "P1"})
    session.commit()

    entry = session.scalars(select(AuditLog)).one()
    assert entry.actor == "admin01"
    assert entry.category == "project"
    assert entry.action == "create"
    assert entry.target == "project:1"
    assert entry.result == "success"
    assert entry.source_ip == "10.0.0.5"
    assert entry.detail == {"name": "P1"}
    assert entry.at is not None


def test_audit_is_part_of_caller_transaction(session):
    record(session, actor="admin01", category=AuditCategory.ACCOUNT, action="create", target="user:9")
    session.rollback()
    assert session.scalars(select(AuditLog)).all() == []


def test_patient_ids_from_question_and_sources(monkeypatch):
    from app.audit import patient_detail, patient_ids
    assert patient_ids("SYN-42-1001 和 SYN-42-1007 的 AFP？SYN-42-1001 再問一次") == ["SYN-42-1001", "SYN-42-1007"]
    assert patient_ids(None, "沒有病歷號") == []
    sources = [{"filename": "SYN-42-1021.md", "content": "病人 SYN-42-1021 TACE 後…"},
               {"filename": "guideline.pdf", "content": "BCLC 分期"}]
    assert patient_detail("這位病人的治療歷程", sources) == {"source_patients": ["SYN-42-1021"]}
    assert patient_detail("SYN-42-1002", None) == {"patients": ["SYN-42-1002"]}
    assert patient_detail("無", []) == {}
    monkeypatch.setenv("AUDIT_PATIENT_ID_PATTERN", r"\b\d{8}\b")     # 院方病歷號格式（例：8 碼數字）
    assert patient_ids("病歷號 01234567 與 SYN-42-1001") == ["01234567"]
    monkeypatch.setenv("AUDIT_PATIENT_ID_PATTERN", "")                 # 設成空字串＝不記
    assert patient_ids("SYN-42-1001") == []
