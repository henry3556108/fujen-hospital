"""管理者指定的預設模型：Playground、Prompt 範本、發布服務、Wiki 問答、工作流程沒有指定模型時用它。

只能選目前可用的模型（allowed_models：已載入的本機模型或已啟用的外部模型）；沒設定、或設定的模型後來被卸載時，
沿用原本的邏輯（部署設定的 LLM_CHAT_MODEL 排第一）。
"""
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.audit import AuditCategory, record
from app.llm.errors import Invalid
from app.llm.models import LlmPlatformSetting
from app.llm.services import LlmServices
from app.llm.util import iso
from app.models import utcnow

KEY = "default_model"


def configured(session: Session) -> LlmPlatformSetting | None:
    return next(iter(session.scalars(select(LlmPlatformSetting).where(LlmPlatformSetting.key == KEY))), None)


def ordered(session: Session, models: list[str]) -> list[str]:
    """把管理者指定的預設模型移到第一個；不在可用清單裡就不動。"""
    row = configured(session)
    if row is None or row.value not in models:
        return models
    return [row.value, *(m for m in models if m != row.value)]


def describe(session: Session, services: LlmServices) -> dict:
    from app.llm.calls import allowed_models
    models = allowed_models(session, services)
    row = configured(session)
    return {"configured": row.value if row else None, "effective": models[0] if models else None,
            "available": row is None or row.value in models, "models": models,
            "updated_by": row.updated_by if row else None, "updated_at": iso(row.updated_at) if row else None}


def set_default(session: Session, services: LlmServices, *, actor: str, source_ip: str | None, model: str) -> dict:
    from app.llm.calls import allowed_models
    models = allowed_models(session, services)
    if model not in models:
        raise Invalid(f"模型 {model} 目前不能使用（可選：{'、'.join(models)}）；請先載入模型")
    row = configured(session)
    before = row.value if row else None
    if row is None:
        row = LlmPlatformSetting(key=KEY, value=model, updated_by=actor)
        session.add(row)
    row.value, row.updated_by, row.updated_at = model, actor, utcnow()
    record(session, actor=actor, category=AuditCategory.PROJECT, action="llm.default_model.update",
           target=f"model:{model}", source_ip=source_ip, detail={"before": before, "after": model})
    session.commit()
    return describe(session, services)


def clear_default(session: Session, services: LlmServices, *, actor: str, source_ip: str | None) -> dict:
    row = configured(session)
    if row is not None:
        record(session, actor=actor, category=AuditCategory.PROJECT, action="llm.default_model.reset",
               target=f"model:{row.value}", source_ip=source_ip, detail={"before": row.value})
        session.delete(row)
        session.commit()
    return describe(session, services)
