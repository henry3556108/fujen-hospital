"""LLM 載入前檢查 GPU 常駐保留（docs/specs/gpu-ticket-vram.md 5.6）。

Ollama 不經 Kueue，常駐在共享區塊扣掉的「常駐保留」（gpu_capacity_settings.resident_reserve 的 ollama）裡。
送出載入設定、載入模型時檢查：已載入（平台登錄、放 GPU）的模型預估用量＋這個模型的預估 ≤ 常駐保留，
超過就 422（四段訊息：title、reason、action、technical），不讓 Ollama 吃到別人的區塊。

預估（保守）：
- GPU 類型 cpu：0（不占 VRAM）
- 找得到要載入的 GGUF 檔：權重大小（載入時才量化的 f16 檔按 q4／q8 比例縮小）× 1.15 ＋ 1 GB
  （context 8192 × 並行 2 的 KV cache 與執行緩衝；overlay 固定 OLLAMA_CONTEXT_LENGTH=8192、OLLAMA_NUM_PARALLEL=2）
  但不超過載入設定的記憶體上限（memory_gb：載入後實際佔用超過會被卸載，所以是上限）
- 找不到 GGUF 檔（還沒下載完、非 Ollama 格式）：無法預估，不計入（這種模型 Ollama 也載入不了）
  ※ 不拿 memory_gb 當預估：它是 CPU／記憶體資源設定（招標八-4），常設 32 GB 以上，會把能放的模型也擋掉
限制：部署時直接 ollama pull 的模型（LLM_CHAT_MODEL 等）不在平台模型清單，不計入。
"""
from __future__ import annotations

import math
from pathlib import Path

from sqlalchemy import select
from sqlalchemy.orm import Session

from app.llm.errors import Invalid
from app.llm.models import InstalledModel, ModelLoadConfig
from app.llm.runtime import RuntimeLoadError, pick_gguf

RESIDENT_KEY = "ollama"
CPU = "cpu"
WEIGHT_FACTOR = 1.15
CONTEXT_OVERHEAD_MIB = 1024
# 載入時才由 Ollama 量化（f16／bf16 → q4_K_M／q8_0）的大小比例
QUANTIZE_RATIO = {"q4_K_M": 0.30, "q8_0": 0.55}
DEFAULT_MEMORY_GB = 16


class ResidentReserveExceeded(Invalid):
    """HTTP 422，detail＝{code, title, reason, action, technical}（與 GPU 送出被拒相同的四段格式）。"""

    def __init__(self, title: str, reason: str, action: str, technical: str):
        self.payload = {"code": "llm_resident_reserve_exceeded", "title": title, "reason": reason, "action": action,
                        "technical": technical}
        super().__init__(f"{title}。{reason}；{action}（{technical}）", code="llm_resident_reserve_exceeded")

    def detail(self) -> dict:
        return dict(self.payload)


def _gb(mib: int | float) -> str:
    return f"{mib / 1024:.1f} GB"


def resident_reserve_mib(session: Session) -> int:
    from app.scheduling.capacity import DEFAULT_RESIDENT_RESERVE
    from app.scheduling.models import GpuCapacitySettings

    row = session.get(GpuCapacitySettings, 1)
    reserve = row.resident_reserve if row is not None and row.resident_reserve is not None else DEFAULT_RESIDENT_RESERVE
    return int(reserve.get(RESIDENT_KEY, 0) or 0)


def estimate_mib(location: str | None, *, quantization: str, memory_gb: int, gpu_type: str) -> int:
    if gpu_type == CPU:
        return 0
    if location:
        try:
            gguf, quantize = pick_gguf(Path(location), quantization)
            size_mib = gguf.stat().st_size / 1024 ** 2 * (QUANTIZE_RATIO.get(quantize, 1.0) if quantize else 1.0)
        except (RuntimeLoadError, OSError):
            return 0
        estimate = int(math.ceil(size_mib * WEIGHT_FACTOR + CONTEXT_OVERHEAD_MIB))
        return min(estimate, int(memory_gb) * 1024) if memory_gb else estimate
    return 0


def _model_estimate(session: Session, model: InstalledModel) -> int:
    config = session.scalar(select(ModelLoadConfig).where(ModelLoadConfig.name == model.name))
    if config is None:
        return estimate_mib(model.location, quantization="none", memory_gb=DEFAULT_MEMORY_GB, gpu_type="")
    return estimate_mib(model.location, quantization=config.quantization, memory_gb=config.memory_gb,
                        gpu_type=config.gpu_type)


def check(session: Session, name: str, *, quantization: str, memory_gb: int, gpu_type: str) -> int:
    """超過常駐保留就 raise ResidentReserveExceeded；回傳這個模型的預估（MiB）。"""
    model = session.scalar(select(InstalledModel).where(InstalledModel.name == name))
    mine = estimate_mib(model.location if model else None, quantization=quantization, memory_gb=memory_gb,
                        gpu_type=gpu_type)
    if mine == 0:
        return 0
    others = {m.name: _model_estimate(session, m) for m in session.scalars(
        select(InstalledModel).where(InstalledModel.loaded.is_(True), InstalledModel.name != name))}
    others = {k: v for k, v in others.items() if v > 0}
    used = sum(others.values())
    reserve = resident_reserve_mib(session)
    if used + mine <= reserve:
        return mine
    loaded = "、".join(f"{k} 約 {_gb(v)}" for k, v in sorted(others.items())) or "無"
    room = max(0, reserve - used)
    raise ResidentReserveExceeded(
        title="LLM 載入設定未送出：GPU 常駐保留不夠",
        reason=(f"模型 {name} 預估要用 {_gb(mine)} VRAM，加上已載入的模型（{loaded}）共 {_gb(used + mine)}，"
                f"超過 GPU 容量設定給 Ollama 的常駐保留 {_gb(reserve)}（目前還剩 {_gb(room)}）"),
        action=("請改用較小的模型或 4-bit 量化、先卸載其他模型、改用 CPU，"
                "或請管理者在「GPU 容量設定」調高 Ollama 的常駐保留（會縮小共享區塊）"),
        technical=(f"llm_resident_reserve_exceeded：model={name} estimate_mib={mine} loaded_mib={used} "
                   f"resident_reserve.ollama={reserve} quantization={quantization} gpu_type={gpu_type}"))
