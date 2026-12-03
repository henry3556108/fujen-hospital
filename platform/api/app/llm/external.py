"""外部模型來源：OpenAI 相容 API（招標八-1「本系統未來能支援其他開源或閉源之 LLM 模型下載如 OpenAI」）。

模型來源有三種：Hugging Face（白名單＋下載）、離線預載目錄、外部服務（本模組）。外部服務不下載權重，
平台把對話以 OpenAI 相容格式（/chat/completions）送到管理者登錄的服務網址。

- 只有管理者能登錄、修改、刪除、測試連線；登錄後預設停用，啟用後 Playground、內部服務、工作流才能選用。
- API Key 以 LLM_SECRET_KEY 衍生的金鑰（Fernet）加密存進資料庫；任何 API 回應、稽核、呼叫紀錄、錯誤訊息都不含
  API Key（外部服務的錯誤訊息若帶回 Key，送出前遮掉）。沒有設定 LLM_SECRET_KEY 時只能登錄不需要 Key 的服務。
- 生成參數只送 OpenAI 標準欄位（temperature、max_tokens、top_p）；Repetition Penalty、Length Penalty、Top K
  是 vLLM／Ollama 的擴充欄位，OpenAI 會拒絕，所以不送。
- 資料會離開院內：畫面在選用外部模型的地方都註明。
"""
import base64
import hashlib
from urllib.parse import urlsplit

import httpx

from cryptography.fernet import Fernet, InvalidToken
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.audit import AuditCategory, record
from app.llm.client import LlmError, LlmTimeout, LlmUnavailable, OpenAICompatClient
from app.llm.errors import Conflict, Invalid, NotFound, Unavailable
from app.llm.models import ExternalModel, InstalledModel, ModelWhitelist, PublishedService
from app.llm.registry import MODEL_NAME_PATTERN
from app.llm.util import iso
from app.models import utcnow

STANDARD_PARAMS = ("temperature", "max_tokens", "top_p")
API_KEY_MAX = 1024
MASK = "****"
_HTTP = httpx.Client()          # 外部服務共用一個連線池（測試以 services.external_http 換成本機假服務）


def _http(services) -> httpx.Client:
    return getattr(services, "external_http", None) or _HTTP


# ---------------------------------------------------------------- API Key 加密


def _fernet(secret_key: str | None) -> Fernet:
    if not secret_key:
        raise Unavailable("平台沒有設定外部模型 API Key 的加密金鑰（LLM_SECRET_KEY），不能儲存 API Key",
                          code="secret_key_missing")
    return Fernet(base64.urlsafe_b64encode(hashlib.sha256(secret_key.encode()).digest()))


def encrypt_key(secret_key: str | None, api_key: str) -> str:
    return _fernet(secret_key).encrypt(api_key.encode()).decode()


def decrypt_key(secret_key: str | None, encrypted: str) -> str | None:
    if not encrypted:
        return None
    try:
        return _fernet(secret_key).decrypt(encrypted.encode()).decode()
    except InvalidToken:
        raise Unavailable("外部模型的 API Key 無法解密（LLM_SECRET_KEY 可能已更換），請管理者重新輸入 API Key",
                          code="secret_key_mismatch")


def scrub(message: str, api_key: str | None) -> str:
    return message.replace(api_key, MASK) if api_key else message


# ---------------------------------------------------------------- 登錄、查詢


def external_out(m: ExternalModel) -> dict:
    parts = urlsplit(m.base_url)
    return {"name": m.name, "base_url": m.base_url, "host": parts.hostname or "", "remote_model": m.remote_model,
            "has_api_key": bool(m.api_key_encrypted), "enabled": m.enabled, "note": m.note, "source": "external",
            "created_by": m.created_by, "created_at": iso(m.created_at), "updated_by": m.updated_by or None,
            "updated_at": iso(m.updated_at)}


def _clean_url(url: str) -> str:
    url = (url or "").strip().rstrip("/")
    parts = urlsplit(url)
    if parts.scheme not in ("http", "https") or not parts.hostname:
        raise Invalid("服務網址要以 http:// 或 https:// 開頭，例：https://api.openai.com/v1")
    if parts.username or parts.password:
        raise Invalid("服務網址不能包含帳號密碼，API Key 請填在「API Key」欄位")
    if parts.query or parts.fragment:
        raise Invalid("服務網址不能包含 ? 或 # 之後的內容")
    if len(url) > 512:
        raise Invalid("服務網址最長 512 字")
    return url


def _clean_remote(remote_model: str) -> str:
    remote_model = (remote_model or "").strip()
    if not remote_model or len(remote_model) > 128 or any(c.isspace() for c in remote_model):
        raise Invalid("外部服務的模型名稱必填，最長 128 字、不能有空白，例：gpt-4o-mini")
    return remote_model


def _clean_key(api_key: str | None) -> str | None:
    if api_key is None:
        return None
    api_key = api_key.strip()
    if len(api_key) > API_KEY_MAX:
        raise Invalid(f"API Key 太長（上限 {API_KEY_MAX} 字元）")
    return api_key


def get_external(session: Session, name: str) -> ExternalModel:
    model = session.scalar(select(ExternalModel).where(ExternalModel.name == name))
    if model is None:
        raise NotFound(f"找不到外部模型 {name}")
    return model


def list_external(session: Session, *, enabled_only: bool = False) -> list[ExternalModel]:
    query = select(ExternalModel).order_by(ExternalModel.name)
    if enabled_only:
        query = query.where(ExternalModel.enabled.is_(True))
    return list(session.scalars(query))


def enabled_names(session: Session) -> list[str]:
    return list(session.scalars(select(ExternalModel.name).where(ExternalModel.enabled.is_(True))
                                .order_by(ExternalModel.name)))


def create_external(session: Session, services, *, actor: str, source_ip: str | None, name: str, base_url: str,
                    remote_model: str, api_key: str | None = None, enabled: bool = False,
                    note: str = "") -> ExternalModel:
    name = (name or "").strip()
    if not MODEL_NAME_PATTERN.match(name) or len(name) > 128:
        raise Invalid("名稱只能用英文、數字、. _ -，例：openai-gpt-4o-mini")
    reserved = {services.settings.chat_model, services.settings.embed_model}
    if (name in reserved or session.scalar(select(ModelWhitelist).where(ModelWhitelist.name == name))
            or session.scalar(select(InstalledModel).where(InstalledModel.name == name))):
        raise Conflict(f"平台上已有模型 {name}，外部模型請取不同的名稱")
    if session.scalar(select(ExternalModel).where(ExternalModel.name == name)):
        raise Conflict(f"已登錄外部模型 {name}")
    url, remote, key = _clean_url(base_url), _clean_remote(remote_model), _clean_key(api_key)
    model = ExternalModel(name=name, base_url=url, remote_model=remote,
                          api_key_encrypted=encrypt_key(services.secret_key, key) if key else "",
                          enabled=bool(enabled), note=(note or "")[:512], created_by=actor)
    session.add(model)
    session.flush()
    record(session, actor=actor, category=AuditCategory.INFERENCE, action="llm.external_model.create",
           target=f"model:{name}", source_ip=source_ip,
           detail={"base_url": url, "remote_model": remote, "api_key_set": bool(key), "enabled": model.enabled})
    session.commit()
    return model


def update_external(session: Session, services, *, actor: str, source_ip: str | None, name: str,
                    changes: dict) -> ExternalModel:
    """changes：base_url、remote_model、api_key（非空＝換新）、clear_api_key、enabled、note。"""
    model = get_external(session, name)
    detail: dict = {}
    if changes.get("base_url") is not None:
        model.base_url = detail["base_url"] = _clean_url(changes["base_url"])
    if changes.get("remote_model") is not None:
        model.remote_model = detail["remote_model"] = _clean_remote(changes["remote_model"])
    key = _clean_key(changes.get("api_key"))
    if key:
        model.api_key_encrypted = encrypt_key(services.secret_key, key)
        detail["api_key"] = "replaced"
    elif changes.get("clear_api_key"):
        model.api_key_encrypted = ""
        detail["api_key"] = "cleared"
    if changes.get("enabled") is not None:
        model.enabled = detail["enabled"] = bool(changes["enabled"])
    if changes.get("note") is not None:
        model.note = (changes["note"] or "")[:512]
        detail["note"] = True
    model.updated_by, model.updated_at = actor, utcnow()
    record(session, actor=actor, category=AuditCategory.INFERENCE, action="llm.external_model.update",
           target=f"model:{name}", source_ip=source_ip, detail=detail)
    session.commit()
    return model


def delete_external(session: Session, *, actor: str, source_ip: str | None, name: str) -> None:
    model = get_external(session, name)
    used = list(session.scalars(select(PublishedService.slug).where(PublishedService.model == name)))
    if used:
        raise Conflict(f"內部服務 {'、'.join(used)} 正在使用外部模型 {name}，請先改用其他模型或取消發布")
    session.delete(model)
    record(session, actor=actor, category=AuditCategory.INFERENCE, action="llm.external_model.delete",
           target=f"model:{name}", source_ip=source_ip, detail={"base_url": model.base_url})
    session.commit()


# ---------------------------------------------------------------- 呼叫


class ExternalCall:
    """對外部服務的一次呼叫：用戶端、送出的模型名稱、只留標準欄位的參數；錯誤訊息遮掉 API Key。"""

    def __init__(self, services, model: ExternalModel):
        if not model.enabled:
            raise Unavailable(f"外部模型 {model.name} 已停用，請管理者在「LLM 模型管理 › 外部模型」啟用")
        self.api_key = decrypt_key(services.secret_key, model.api_key_encrypted)
        timeout = getattr(services.client, "timeout", None) or 25.0
        self.client = OpenAICompatClient(model.base_url, api_key=self.api_key, timeout=timeout,
                                         http=_http(services))
        self.remote_model = model.remote_model

    @staticmethod
    def params(params: dict | None) -> dict:
        return {k: v for k, v in (params or {}).items() if k in STANDARD_PARAMS}

    def chat(self, *, messages: list[dict], params: dict | None):
        try:
            return self.client.chat(model=self.remote_model, messages=messages, params=self.params(params))
        except (LlmTimeout, LlmUnavailable):
            raise
        except LlmError as exc:
            raise LlmError(scrub(str(exc), self.api_key)) from None


def find(session: Session, name: str) -> ExternalModel | None:
    """名稱是外部模型時回傳（不論是否啟用），否則 None。"""
    return session.scalar(select(ExternalModel).where(ExternalModel.name == name))


def test_connection(session: Session, services, *, actor: str, source_ip: str | None, name: str) -> dict:
    """GET {服務網址}/models：確認連得到、API Key 有效、模型名稱在清單上。不送任何對話內容。"""
    model = get_external(session, name)
    api_key = decrypt_key(services.secret_key, model.api_key_encrypted)
    client = OpenAICompatClient(model.base_url, api_key=api_key, http=_http(services))
    try:
        names = client.models()
        ok, listed = True, model.remote_model in names
        message = ("連線成功，服務上有這個模型" if listed
                   else f"連線成功，但服務的模型清單沒有 {model.remote_model}（共 {len(names)} 個模型）")
    except LlmError as exc:
        ok, listed, message = False, False, scrub(str(exc), api_key)
    record(session, actor=actor, category=AuditCategory.INFERENCE, action="llm.external_model.test",
           target=f"model:{name}", result="success" if ok else "failed", source_ip=source_ip,
           detail={"listed": listed, "message": message[:200]})
    session.commit()
    return {"name": name, "ok": ok, "listed": listed, "message": message}
