import os
import re
from enum import StrEnum

from sqlalchemy.orm import Session

from app.models import AuditLog


class AuditCategory(StrEnum):
    ACCOUNT = "account"
    ROLE = "role"
    PERMISSION = "permission"
    PROJECT = "project"
    DATASET = "dataset"
    TRAINING = "training"
    INFERENCE = "inference"
    LLM = "llm"
    DATA_EXCHANGE = "data_exchange"
    MONITORING = "monitoring"
    LOGIN = "login"


# 依動作名稱固定歸類的類別（動作開頭 → 類別）。LLM 的動作分散在知識庫、提示範本、對話、服務、工作流各處，
# 原本各自記成推論／專案／資料集，稽核頁要能一次查「LLM 做了什麼」；系統監控的測試告警原本記成專案。
# 在 record() 統一改寫，呼叫端不用各自改；舊紀錄由稽核查詢依同一規則歸類（routers/audit.py）。
ACTION_CATEGORY_PREFIXES: tuple[tuple[str, AuditCategory], ...] = (
    ("llm.", AuditCategory.LLM),
    ("monitoring.", AuditCategory.MONITORING),
)


def category_for(action: str, category: AuditCategory | str) -> str:
    """這個動作實際歸在哪一類（新寫入與舊紀錄的顯示都用這條規則）。"""
    for prefix, forced in ACTION_CATEGORY_PREFIXES:
        if action.startswith(prefix):
            return forced.value
    return category.value if isinstance(category, AuditCategory) else str(category)


# ---------- 被查詢的病人（G4-06：「誰查了誰」） ----------
# 院內病歷號格式由院方提供後以 AUDIT_PATIENT_ID_PATTERN（Python regex）設定；預設認得演示與合成資料的
# 「英文 2～5 碼-2 碼數字-4 碼數字」（例：SYN-42-1001）。只記病歷號，不記問句或文件內容。
DEFAULT_PATIENT_ID_PATTERN = r"\b[A-Z]{2,5}-\d{2}-\d{4}\b"
MAX_PATIENTS = 20


def _patient_pattern() -> re.Pattern | None:
    spec = os.environ.get("AUDIT_PATIENT_ID_PATTERN", DEFAULT_PATIENT_ID_PATTERN).strip()
    if not spec:
        return None
    try:
        return re.compile(spec)
    except re.error:
        return re.compile(DEFAULT_PATIENT_ID_PATTERN)


def patient_ids(*texts: object) -> list[str]:
    """從問句、知識庫命中的文件名稱與片段找出病歷號（依出現順序、不重複，最多 MAX_PATIENTS 個）。"""
    pattern = _patient_pattern()
    if pattern is None:
        return []
    found: dict[str, None] = {}
    for text in texts:
        if text is None:
            continue
        for match in pattern.finditer(str(text)):
            found.setdefault(match.group(0), None)
            if len(found) >= MAX_PATIENTS:
                return list(found)
    return list(found)


def patient_detail(question: object = None, sources: list[dict] | None = None) -> dict:
    """稽核 detail 用：{"patients": [...]}（問句或輸入裡的病歷號）與 {"source_patients": [...]}
    （知識庫命中的文件名稱與片段裡的病歷號）。都沒有時回空 dict，不加欄位。"""
    out: dict = {}
    asked = patient_ids(question)
    if asked:
        out["patients"] = asked
    if sources:
        hits = patient_ids(*[s.get("filename") for s in sources], *[s.get("content") for s in sources])
        if hits:
            out["source_patients"] = hits
    return out


def record(
    session: Session,
    *,
    actor: str,
    category: AuditCategory,
    action: str,
    target: str,
    result: str = "success",
    source_ip: str | None = None,
    detail: dict | None = None,
) -> AuditLog:
    """寫入一筆稽核。只 add，不 commit：與業務變更同一個交易，一起成功或一起失敗。"""
    from app.api_tokens import current_token_prefix
    prefix = current_token_prefix.get()
    if prefix:  # 這個請求用 API 權杖呼叫：在稽核裡標出是哪一張
        detail = {**(detail or {}), "api_token": prefix}
    entry = AuditLog(
        actor=actor, category=category_for(action, category), action=action, target=target,
        result=result, source_ip=source_ip, detail=detail or {},
    )
    session.add(entry)
    return entry
