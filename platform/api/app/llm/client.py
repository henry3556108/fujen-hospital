"""模型服務用戶端（OpenAI 相容）。正式環境接 vLLM，Mac 接 Ollama 或 fake-llm，由環境變數決定。

平台所有 LLM 呼叫都經過這個介面，逾時與中斷轉成固定的錯誤型別，讓上層回「可重試」的訊息。
"""
import hashlib
import math
import os
import re
from collections.abc import Mapping
from dataclasses import dataclass, field
from typing import Protocol

import httpx

DEFAULT_TIMEOUT_SECONDS = 25.0
# 向量模型冷啟動（第一次載入 GPU）加上一批 32 段切片，常超過對話用的 25 秒，所以嵌入另用較長的逾時
DEFAULT_EMBED_TIMEOUT_SECONDS = 120.0


class LlmError(Exception):
    status_code = 502
    code = "llm_error"
    retry = False

    def detail(self) -> dict:
        return {"code": self.code, "message": str(self), "retry": self.retry}


class LlmTimeout(LlmError):
    status_code, code, retry = 504, "llm_timeout", True

    def __init__(self, message: str = ("模型回應逾時，請重試。可能原因：模型剛載入到 GPU（第一次比較慢）、"
                                         "同時有其他人在使用，或問題與參考資料太長。可以稍等再試，或縮短問題、減少參考資料。")):
        super().__init__(message)


class LlmUnavailable(LlmError):
    status_code, code, retry = 503, "llm_unavailable", True

    def __init__(self, message: str = ("模型服務中斷，請稍後重試。可能原因：模型服務正在重新啟動，或 GPU 暫時被其他工作占滿。"
                                         "一直發生時請管理員到「LLM › 模型管理」確認模型已載入。")):
        super().__init__(message)


@dataclass(frozen=True)
class ChatResult:
    content: str
    finish_reason: str
    usage: dict
    request: dict      # 實際送給模型服務的內容（寫進呼叫紀錄）
    response: dict     # 模型服務回傳的內容


class LlmClient(Protocol):
    def chat(self, *, model: str, messages: list[dict], params: dict | None = None,
             timeout: float | None = None) -> ChatResult: ...
    def embed(self, *, model: str, texts: list[str]) -> list[list[float]]: ...
    def models(self) -> list[str]: ...


class OpenAICompatClient:
    def __init__(self, base_url: str, *, api_key: str | None = None, timeout: float = DEFAULT_TIMEOUT_SECONDS,
                 embed_timeout: float | None = None, http: httpx.Client | None = None):
        self.base_url = base_url.rstrip("/")
        self.timeout = timeout
        self.embed_timeout = max(timeout, embed_timeout if embed_timeout is not None else DEFAULT_EMBED_TIMEOUT_SECONDS)
        self._headers = {"Authorization": f"Bearer {api_key}"} if api_key else {}
        self._http = http or httpx.Client()

    def _call(self, method: str, path: str, *, json: dict | None = None, timeout: float | None = None) -> dict:
        try:
            response = self._http.request(method, f"{self.base_url}{path}", json=json, headers=self._headers,
                                          timeout=timeout or self.timeout)
        except httpx.TimeoutException:
            raise LlmTimeout()
        except httpx.TransportError:
            raise LlmUnavailable()
        if response.status_code in (502, 503, 504):
            raise LlmUnavailable()
        if response.status_code >= 400:
            try:
                message = response.json()["error"]["message"]
            except Exception:
                message = response.text[:200]
            raise LlmError(f"模型服務回報錯誤（{response.status_code}）：{message}")
        try:
            return response.json()
        except ValueError:
            raise LlmError("模型服務回傳的內容不是 JSON")

    def chat(self, *, model, messages, params=None, timeout=None) -> ChatResult:
        request = {"model": model, "messages": messages, **(params or {})}
        body = self._call("POST", "/chat/completions", json=request, timeout=timeout)
        try:
            choice = body["choices"][0]
            content = choice["message"]["content"] or ""
        except (KeyError, IndexError, TypeError):
            raise LlmError("模型服務回傳的格式不符 OpenAI 相容介面")
        return ChatResult(content=content, finish_reason=choice.get("finish_reason") or "stop",
                          usage=body.get("usage") or {}, request=request, response=body)

    def embed(self, *, model, texts) -> list[list[float]]:
        body = self._call("POST", "/embeddings", json={"model": model, "input": texts}, timeout=self.embed_timeout)
        try:
            rows = sorted(body["data"], key=lambda r: r["index"])
            vectors = [r["embedding"] for r in rows]
        except (KeyError, TypeError):
            raise LlmError("模型服務回傳的格式不符 OpenAI 相容介面")
        if len(vectors) != len(texts):
            raise LlmError("模型服務回傳的向量數量與輸入不符")
        return vectors

    def models(self) -> list[str]:
        return [m["id"] for m in self._call("GET", "/models").get("data", [])]


# 平台的生成參數 → Ollama 的 options。length_penalty 只在 beam search 有作用，Ollama（llama.cpp）沒有對應，
# 設定仍保存在平台、呼叫紀錄的 request 看得到實際送出的內容。
OLLAMA_OPTIONS = {"temperature": "temperature", "max_tokens": "num_predict", "repetition_penalty": "repeat_penalty",
                  "top_k": "top_k", "top_p": "top_p", "seed": "seed"}   # seed：工作流 llm 節點固定亂數種子


class OllamaClient(OpenAICompatClient):
    """Ollama 原生 API（/api/chat、/api/embed）。OpenAI 相容端點會忽略 top_k、repeat_penalty，所以改走原生 API。"""

    def chat(self, *, model, messages, params=None, timeout=None) -> ChatResult:
        options = {OLLAMA_OPTIONS[k]: v for k, v in (params or {}).items() if k in OLLAMA_OPTIONS}
        request = {"model": model, "messages": messages, "stream": False, "options": options, "keep_alive": -1}
        body = self._call("POST", "/api/chat", json=request, timeout=timeout)
        try:
            content = body["message"]["content"] or ""
        except (KeyError, TypeError):
            raise LlmError("模型服務回傳的格式不符 Ollama 介面")
        usage = {"prompt_tokens": body.get("prompt_eval_count", 0), "completion_tokens": body.get("eval_count", 0)}
        usage["total_tokens"] = usage["prompt_tokens"] + usage["completion_tokens"]
        return ChatResult(content=content, finish_reason=body.get("done_reason") or "stop", usage=usage,
                          request=request, response=body)

    def embed(self, *, model, texts) -> list[list[float]]:
        body = self._call("POST", "/api/embed", json={"model": model, "input": texts, "keep_alive": -1},
                          timeout=self.embed_timeout)
        vectors = body.get("embeddings")
        if not isinstance(vectors, list) or len(vectors) != len(texts):
            raise LlmError("模型服務回傳的向量數量與輸入不符")
        return vectors

    def models(self) -> list[str]:
        return [m["name"].removesuffix(":latest") for m in self._call("GET", "/api/tags").get("models", [])]

    def _call(self, method, path, *, json=None, timeout=None) -> dict:
        try:
            return super()._call(method, path, json=json, timeout=timeout)
        except LlmError as exc:
            if "404" in str(exc) and "not found" in str(exc).lower():
                raise LlmUnavailable("模型尚未載入，請先在模型管理載入") from None
            raise


_TOKEN = re.compile(r"\w+")


def hashed_embedding(text: str, dim: int = 384) -> list[float]:
    """字詞雜湊向量：共用字詞的文字相似度較高，同一文字結果相同。只供測試與記憶體版使用。
    中文沒有空白分詞，所以連續的 CJK 字另外拆成單字與雙字。"""
    tokens: list[str] = []
    for word in _TOKEN.findall(text.lower()):
        if any("一" <= ch <= "鿿" for ch in word):
            tokens += list(word) + [a + b for a, b in zip(word, word[1:])]
        else:
            tokens.append(word)
    vec = [0.0] * dim
    for token in tokens or ["<empty>"]:
        digest = hashlib.sha256(token.encode()).digest()
        vec[int.from_bytes(digest[:4], "big") % dim] += 1.0 if digest[4] & 1 else -1.0
    norm = math.sqrt(sum(x * x for x in vec)) or 1.0
    return [x / norm for x in vec]


@dataclass
class InMemoryLlmClient:
    """單元測試用：回覆格式與 platform/fakes 的 fake-llm 相同，可注入逾時與中斷。"""
    fail: str | None = None            # None | "timeout" | "down"
    finish: str = "stop"               # 測試可設成 "length" 模擬回答因長度上限被截斷
    chat_calls: list[dict] = field(default_factory=list)
    embed_calls: list[list[str]] = field(default_factory=list)
    chat_model: str = "fake-llm-small"
    embed_model: str = "fake-embed-small"

    def _check(self) -> None:
        if self.fail == "timeout":
            raise LlmTimeout()
        if self.fail == "down":
            raise LlmUnavailable()

    def chat(self, *, model, messages, params=None, timeout=None) -> ChatResult:
        self._check()
        request = {"model": model, "messages": messages, **(params or {})}
        self.chat_calls.append(request)
        parts = ["[fake-llm]", "params{" + ",".join(f"{k}={v}" for k, v in sorted((params or {}).items())) + "}"]
        for m in messages:
            if m["role"] in ("system", "user") and "Context:" in (m.get("content") or ""):
                context = " ".join(m["content"].split("Context:", 1)[1].split())
                parts.append(f"context: {context[:60]} |")
                break
        last_user = next((m["content"] for m in reversed(messages) if m["role"] == "user"), "")
        parts.append("echo: " + last_user)
        content = " ".join(parts)
        usage = {"prompt_tokens": sum(len((m.get("content") or "").split()) for m in messages),
                 "completion_tokens": len(content.split())}
        usage["total_tokens"] = usage["prompt_tokens"] + usage["completion_tokens"]
        response = {"model": model, "choices": [{"index": 0, "finish_reason": self.finish,
                                                   "message": {"role": "assistant", "content": content}}],
                    "usage": usage}
        return ChatResult(content=content, finish_reason=self.finish, usage=usage, request=request, response=response)

    def embed(self, *, model, texts) -> list[list[float]]:
        self._check()
        self.embed_calls.append(list(texts))
        return [hashed_embedding(t) for t in texts]

    def models(self) -> list[str]:
        self._check()
        return [self.chat_model, self.embed_model]


@dataclass(frozen=True)
class LlmSettings:
    chat_model: str
    embed_model: str


def settings_from_env(env: Mapping[str, str] = os.environ) -> LlmSettings:
    return LlmSettings(chat_model=env.get("LLM_CHAT_MODEL", "fake-llm-small"),
                       embed_model=env.get("LLM_EMBED_MODEL", "fake-embed-small"))


def client_from_env(env: Mapping[str, str] = os.environ) -> LlmClient | None:
    """LLM_BASE_URL（例：http://ollama:11434、http://fake-llm:8101/v1）未設定時回 None，端點回 503。
    LLM_API=ollama 時走 Ollama 原生 API，否則走 OpenAI 相容 API。
    LLM_TIMEOUT_SECONDS 是對話的逾時；LLM_EMBED_TIMEOUT_SECONDS 是向量化的逾時（預設 120 秒，不會短於對話逾時）。"""
    base_url = env.get("LLM_BASE_URL", "").strip()
    if not base_url:
        return None
    timeout = float(env.get("LLM_TIMEOUT_SECONDS", DEFAULT_TIMEOUT_SECONDS))
    embed_timeout = float(env.get("LLM_EMBED_TIMEOUT_SECONDS", DEFAULT_EMBED_TIMEOUT_SECONDS))
    if env.get("LLM_API", "").strip().lower() == "ollama":
        return OllamaClient(re.sub(r"/v1/?$", "", base_url), timeout=timeout, embed_timeout=embed_timeout)
    return OpenAICompatClient(base_url, api_key=env.get("LLM_API_KEY") or None, timeout=timeout,
                              embed_timeout=embed_timeout)
