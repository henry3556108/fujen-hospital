"""自動影像標注服務的介面。平台只經由 AutolabelClient 呼叫第三方工具。

- HttpAutolabel：MONAI Label HTTP API 子集（開發機接 platform/fakes 的 fake-autolabel）。
- InMemoryAutolabel：單元測試用，可模擬離線與不合規格的回應。
"""
import hashlib
import re
from collections.abc import Mapping
from typing import Protocol

import httpx

from app.labeling import formats, rejections


class AutolabelUnavailable(Exception):
    """無法連線、逾時或服務回 5xx。kind 區分原因（畫面要講對原因，不能一律說「無法連線」）：
    unreachable（連不到服務）｜timeout（平台等候逾時，推論可能仍在進行）｜in_progress（服務說推論還在進行）｜
    gpu_oom（GPU 記憶體不足）｜decode（影像無法解讀／轉碼失敗）｜bad_output（模型輸出不合規格）｜
    bad_config（服務的模型設定不合規格，例如 /info/ 的標籤定義有誤）｜upstream（服務後端的推論引擎或影像節點連不到）｜
    engine_error（推論引擎有回應但回錯誤）｜server_error（服務或影像節點內部錯誤）。detail 是服務回的說明。"""

    def __init__(self, status: str = "", kind: str = "unreachable", detail: str = ""):
        super().__init__(status)
        self.status, self.kind, self.detail = status, kind, detail


_OOM = re.compile(r"out of memory|CUDA_?ERROR_?OUT_?OF_?MEMORY|\bOOM\b|記憶體不足", re.I)
_DECODE = re.compile(r"decode|decompress|transfer ?syntax|transcod|codec|解碼|轉碼|無法解讀|pixel ?data|像素資料", re.I)
# 舊版轉接服務：WADO-RS 要求轉成未壓縮格式、DICOM 節點轉不了時只回「DICOM 節點回應 HTTP 400／406／415」
_DECODE_LEGACY = re.compile(r"DICOM 節點回應 HTTP (400|406|415)\b")
_IN_PROGRESS = re.compile(r"進行中|in progress|still running", re.I)
# 轉接服務 502 的說明（platform/autolabel/adapter）：spec.label_map 的模型設定錯誤；
# volume.LabelError／spec.label_values 的標籤輸出錯誤（例如「MONAI Label 回傳的標籤檔無法讀取」不是影像解碼問題）
_CONFIG = re.compile(r"模型的標籤值必須")
_LABEL = re.compile(r"標籤")
# 轉接服務連不到後端（monai.py／dicomweb.py：「… 無法連線：ConnectError」）才是真的連不到
_UPSTREAM_DOWN = re.compile(r"無法連線|connect(ion)? ?(error|refused|timeout)", re.I)
# 推論引擎有回應但回錯誤（monai.py：「MONAI Label 回應 HTTP 500：…」）＝推論引擎內部錯誤，不是連不到
_ENGINE_ERROR = re.compile(r"MONAI Label 回應 HTTP \d{3}")
# 影像節點有回應但回錯誤（dicomweb.py：「DICOM 節點回應 HTTP 500」）：節點內部錯誤，也不是連不到
_NODE_ERROR = re.compile(r"DICOM 節點回應 HTTP \d{3}")


def unavailable_kind(status_code: int, detail: str, *, info: bool = False) -> str:
    """服務回 5xx 時，依狀態碼與說明判斷原因。info=True：查模型清單（/info/）時的錯誤。"""
    detail = detail or ""
    if status_code == 502 and (info or _CONFIG.search(detail)):
        return "bad_config"
    if status_code == 502 and _LABEL.search(detail):     # 先於解碼判斷：標籤檔讀不到是模型輸出問題
        return "bad_output"
    if _OOM.search(detail):
        return "gpu_oom"
    if _IN_PROGRESS.search(detail):
        return "in_progress"
    if _DECODE.search(detail) or _DECODE_LEGACY.search(detail):
        return "decode"
    if _UPSTREAM_DOWN.search(detail):
        return "upstream"
    if _ENGINE_ERROR.search(detail):
        return "engine_error"
    if _NODE_ERROR.search(detail):
        return "server_error"
    if status_code == 504:
        return "timeout"
    if status_code == 502:
        return "bad_output"
    if status_code == 503:      # 其他 503（服務自己說暫時無法使用、閘道說服務沒在跑）
        return "upstream"
    return "server_error"


class AutolabelRejected(Exception):
    """服務拒絕這次請求（4xx）。reason 是服務回的說明（例如切面不足無法做 3D 推論），可能是空字串；
    code 是服務回的原因代碼（規格 §1，例如 too_few_slices），沒有時是空字串。"""

    def __init__(self, status: str, reason: str = "", code: str = ""):
        super().__init__(status)
        self.status, self.reason, self.code = status, reason, code


_REASON_MAX = 300


def _reject_reason(response: httpx.Response) -> tuple[str, str]:
    """取出服務回的（拒絕原因, 原因代碼）：FastAPI／MONAI Label 的 {"detail": str}（或 {"message"|"error": str}），
    轉接服務另帶 {"code": str}（規格 §1）。沒有的部分是空字串。"""
    try:
        body = response.json()
    except ValueError:
        return "", ""
    if not isinstance(body, dict):
        return "", ""
    code = rejections.clean_code(body.get("code"))
    for key in ("detail", "message", "error"):
        value = body.get(key)
        if isinstance(value, str) and value.strip():
            text = " ".join(value.split())
            return (text if len(text) <= _REASON_MAX else text[:_REASON_MAX] + "…"), code
    return "", code


class AutolabelClient(Protocol):
    def info(self) -> dict: ...
    def infer(self, model: str, image_id: str) -> dict: ...


class HttpAutolabel:
    def __init__(self, base_url: str, *, timeout: float = 25.0, client: httpx.Client | None = None):
        self._client = client or httpx.Client(base_url=base_url.rstrip("/"), timeout=timeout)

    def _call(self, method: str, path: str, *, info: bool = False, **kwargs) -> dict:
        try:
            response = self._client.request(method, path, **kwargs)
        except (httpx.ConnectTimeout, httpx.PoolTimeout) as exc:   # 連不上（建立連線或等連線池逾時）＝無法連線
            raise AutolabelUnavailable(type(exc).__name__, "unreachable") from exc
        except (httpx.ReadTimeout, httpx.WriteTimeout) as exc:   # 已送出、等回應逾時：服務可能還在推論
            raise AutolabelUnavailable(type(exc).__name__, "timeout") from exc
        except httpx.HTTPError as exc:      # 連線失敗、DNS…
            raise AutolabelUnavailable(type(exc).__name__, "unreachable") from exc
        if response.status_code >= 500:
            detail, _ = _reject_reason(response)
            if not detail:
                detail = " ".join(response.text.split())[:_REASON_MAX] if response.text else ""
            raise AutolabelUnavailable(f"HTTP {response.status_code}",
                                       unavailable_kind(response.status_code, detail, info=info), detail)
        if response.status_code >= 400:
            raise AutolabelRejected(f"HTTP {response.status_code}", *_reject_reason(response))
        try:
            return response.json()
        except ValueError as exc:
            raise formats.FormatError("自動影像標注服務的回應不是 JSON") from exc

    def info(self) -> dict:
        return self._call("GET", formats.INFO_PATH, info=True)

    def infer(self, model: str, image_id: str) -> dict:
        return self._call("POST", formats.INFER_PATH.format(model=model), params={formats.IMAGE_PARAM: image_id})


class InMemoryAutolabel:
    """結果只由（模型, 影像 ID）決定，可重現。"""
    MODELS = {
        "mem_segmentation": {"type": "segmentation", "labels": ["lung", "nodule"], "dimension": 2,
                             "description": "記憶體版分割"},
        "mem_detection": {"type": "detection", "labels": ["lung", "nodule"], "dimension": 2,
                          "description": "記憶體版偵測"},
    }

    def __init__(self, *, size: int = 8):
        self.size = size
        self.offline = False
        self.corrupt = False        # 回傳不合規格的結果
        self.empty_detection = False
        self.empty_segmentation = False     # 分割結果全是背景
        self.reject: tuple[str, str] | None = None      # （原因代碼, 說明）：模擬轉接服務 422 拒絕
        self.fail_kind: str | None = None   # 模擬 5xx／逾時的原因（AutolabelUnavailable.kind）
        self.fail_times = 0                 # 搭配 fail_kind：前幾次送出失敗，之後成功（0＝一直失敗）
        self.calls: list[tuple[str, str]] = []

    def info(self) -> dict:
        if self.offline:
            raise AutolabelUnavailable("offline")
        return {"name": "in-memory-autolabel", "version": "0", "labels": ["lung", "nodule"],
                "models": {k: dict(v) for k, v in self.MODELS.items()}}

    def infer(self, model: str, image_id: str) -> dict:
        self.calls.append((model, image_id))
        if self.offline:
            raise AutolabelUnavailable("offline")
        if self.fail_kind:
            if self.fail_times <= 0 or len(self.calls) <= self.fail_times:
                raise AutolabelUnavailable("HTTP 503", self.fail_kind, f"模擬 {self.fail_kind}")
        if model not in self.MODELS:
            raise AutolabelRejected("HTTP 404")
        if self.reject:
            code, reason = self.reject
            raise AutolabelRejected("HTTP 422", reason, code)
        seed = hashlib.sha256(f"{model}\x00{image_id}".encode()).digest()
        n = self.size
        base = {"model": model, "image": image_id, "shape": [n, n]}
        if self.MODELS[model]["type"] == "segmentation":
            lung = 1 + seed[0] % (n * n - 2)
            rle = [[0, n * n - lung - 1], [1, lung], [2, 1]]
            if self.empty_segmentation:
                rle = [[0, n * n]]
            if self.corrupt:
                rle = rle[:-1]      # 長度總和不對
            return {**base, "encoding": "rle", "rle": rle, "label_names": {"background": 0, "lung": 1, "nodule": 2}}
        x = seed[1] % (n - 2)
        boxes = [] if self.empty_detection else [{"label": "nodule", "box": [x, 1, x + 2, 4], "score": 0.8}]
        if self.corrupt:
            boxes = [{"label": "nodule", "box": [x, 1, n + 5, 4]}]
        return {**base, "box_format": "xyxy", "boxes": boxes}


def autolabel_from_env(env: Mapping[str, str]) -> AutolabelClient | None:
    """AUTOLABEL_URL 未設定時回 None（自動影像標注端點回 503）。"""
    url = env.get("AUTOLABEL_URL", "").strip()
    if not url:
        return None
    return HttpAutolabel(url, timeout=float(env.get("AUTOLABEL_TIMEOUT_SECONDS") or 25))
