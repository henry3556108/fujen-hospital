"""LLM 載入設定的運算資源（招標八-4）：GPU 類型＝平台「GPU 群組」管理的 GPU 種類（含型號），記憶體上限。

- GPU 類型的選項是 GPU 群組（名稱、池、模式、張數、GPU 型號）加上「只用 CPU」。型號取群組設定的，沒填就取
  池內節點的 nvidia.com/gpu.product 標籤。
- LLM_RUNTIME_POOL：模型服務（Ollama）所在的 GPU 池（正式環境 gpu-shared）。有設定時，只有這個池的群組能載入，
  其他群組在畫面上標示「模型服務不在這個群組」，選了會被拒絕；沒設定時不檢查（舊環境照舊）。
- GPU 張數不能超過群組的張數。
- 記憶體（GB）是模型佔用記憶體的上限：載入前比對模型檔大小，載入後比對模型服務回報的實際佔用，超過就卸載並回報。
"""
import os
from collections.abc import Mapping

from sqlalchemy import select
from sqlalchemy.orm import Session

from app.llm.errors import Invalid
from app.scheduling.models import GpuGroup

CPU = "cpu"
GIB = 1024 ** 3


def runtime_pool_from_env(env: Mapping[str, str] = os.environ) -> str | None:
    return env.get("LLM_RUNTIME_POOL", "").strip() or None


def _groups(session: Session) -> list[GpuGroup]:
    from app.scheduling.service import ensure_defaults
    ensure_defaults(session)        # 第一次使用時建立預設的兩個 GPU 群組（與 GPU 群組頁相同）
    return list(session.scalars(select(GpuGroup).order_by(GpuGroup.id)))


def gpu_options(session: Session, *, detected: dict[str, list[str]], runtime_pool: str | None) -> list[dict]:
    """載入設定「GPU 類型」的選項。"""
    options = []
    for g in _groups(session):
        found = detected.get(g.pool, [])
        model = g.gpu_model or "、".join(found)
        serves = runtime_pool is None or g.pool == runtime_pool
        options.append({"value": g.name, "kind": "gpu", "group": g.name, "pool": g.pool, "mode": g.mode,
                        "gpu_count": g.gpu_count, "gpu_model": model,
                        "model_source": "group" if g.gpu_model else "node_label" if found else "",
                        "available": serves,
                        "reason": "" if serves else f"模型服務在 GPU 池 {runtime_pool}，不在這個群組"})
    options.append({"value": CPU, "kind": "cpu", "group": None, "pool": None, "mode": None, "gpu_count": 0,
                    "gpu_model": "", "model_source": "", "available": True, "reason": ""})
    return options


def check_gpu(session: Session, gpu_type: str, gpu_count: int) -> GpuGroup | None:
    """儲存載入設定時檢查：GPU 類型必須是現有的 GPU 群組或 cpu，張數不超過群組的張數。"""
    if gpu_type == CPU:
        if gpu_count:
            raise Invalid("GPU 類型為只用 CPU 時 GPU 張數必須是 0")
        return None
    groups = {g.name: g for g in _groups(session)}
    group = groups.get(gpu_type)
    if group is None:
        names = "、".join([*groups, CPU])
        raise Invalid(f"GPU 類型必須是平台管理的 GPU 群組或 cpu（可選：{names}）")
    if gpu_count < 1:
        raise Invalid("使用 GPU 時至少需要 1 張")
    if gpu_count > group.gpu_count:
        raise Invalid(f"GPU 群組 {group.name} 只有 {group.gpu_count} 張 GPU")
    return group


def check_runtime_pool(session: Session, gpu_type: str, gpu_count: int, runtime_pool: str | None) -> None:
    """載入時再檢查一次（群組可能在儲存設定後被改或刪除），並確認模型服務在這個群組的 GPU 池。"""
    group = check_gpu(session, gpu_type, gpu_count)
    if group is not None and runtime_pool and group.pool != runtime_pool:
        raise Invalid(f"GPU 群組 {group.name}（GPU 池 {group.pool}）沒有模型服務；模型服務在 GPU 池 {runtime_pool}，"
                      f"請改選這個池的 GPU 群組")


def check_memory(actual_bytes: int | None, memory_gb: int) -> str | None:
    """實際佔用超過記憶體上限時回傳說明，否則 None。"""
    if actual_bytes and actual_bytes > memory_gb * GIB:
        return (f"模型實際佔用 {actual_bytes / GIB:.1f} GB，超過載入設定的記憶體上限 {memory_gb} GB，已卸載。"
                f"請調高記憶體或改用 4-bit 量化")
    return None
