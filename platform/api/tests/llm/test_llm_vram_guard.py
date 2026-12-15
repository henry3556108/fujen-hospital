"""規格 docs/specs/gpu-ticket-vram.md 5.6：LLM 載入設定送出時檢查「已載入模型預估用量 ≤ Ollama 常駐保留」。

驗收模式常駐保留 ollama＝16 GB（16,384 MiB）。預估＝GGUF 大小 × 1.15 ＋ 1 GB（context 8192 × 並行 2），
不超過載入設定的記憶體上限。數值手算寫死。
"""
from pathlib import Path

from sqlalchemy import select

from app.llm import vram_guard
from app.llm.models import InstalledModel

GiB = 1024 ** 3


def gguf(folder: Path, name: str, gib: float) -> Path:
    folder.mkdir(parents=True, exist_ok=True)
    path = folder / name
    with path.open("wb") as f:
        f.truncate(int(gib * GiB))      # 稀疏檔：只要大小
    return folder


def point_at(session, name: str, folder: Path, *, loaded: bool = False) -> None:
    model = session.scalar(select(InstalledModel).where(InstalledModel.name == name))
    model.location, model.loaded = str(folder), loaded
    session.commit()


def test_estimate_formula(tmp_path):
    folder = gguf(tmp_path / "m", "gemma-3-4b-Q4_K_M.gguf", 4)
    # 4 GiB = 4096 MiB × 1.15 = 4710.4 + 1024 → 5735（進位）
    assert vram_guard.estimate_mib(str(folder), quantization="4bit", memory_gb=32, gpu_type="gpu-shared") == 5735
    assert vram_guard.estimate_mib(str(folder), quantization="4bit", memory_gb=32, gpu_type="cpu") == 0
    assert vram_guard.estimate_mib(str(folder), quantization="4bit", memory_gb=4, gpu_type="gpu-shared") == 4096
    full = gguf(tmp_path / "f", "model-f16.gguf", 10)
    # 載入時量化成 q4：10 GiB × 0.30 = 3072 MiB × 1.15 = 3532.8 + 1024 → 4557
    assert vram_guard.estimate_mib(str(full), quantization="4bit", memory_gb=64, gpu_type="gpu-shared") == 4557
    assert vram_guard.estimate_mib(str(tmp_path / "none"), quantization="4bit", memory_gb=64, gpu_type="x") == 0


def test_27b_rejected_with_four_part_message_and_small_model_accepted(client, llm, session, whitelist, install, coder,
                                                                      base, tmp_path):
    install("small")
    url = f"{base}/models/small/load-config"
    body = {"quantization": "4bit", "cpu": 8, "memory_gb": 32, "gpu_type": "gpu-exclusive", "gpu_count": 1}
    # 27B qat q4 約 16.5 GB：16896 × 1.15 = 19430.4 + 1024 → 20455 MiB > 16384
    point_at(session, "small", gguf(tmp_path / "27b", "gemma-3-27b-it-qat-Q4_0.gguf", 16.5))
    r = client.put(url, headers=coder, json=body)
    assert r.status_code == 422, r.text
    detail = r.json()["detail"]
    assert detail["code"] == "llm_resident_reserve_exceeded"
    assert set(detail) >= {"title", "reason", "action", "technical"}
    assert "20.0 GB" in detail["reason"] and "16.0 GB" in detail["reason"]
    assert "estimate_mib=20455" in detail["technical"] and "resident_reserve.ollama=16384" in detail["technical"]
    # 4B（約 3.2 GB）放得下
    point_at(session, "small", gguf(tmp_path / "4b", "gemma-3-4b-it-Q4_K_M.gguf", 3.2))
    assert client.put(url, headers=coder, json=body).status_code == 200
    # 改用 CPU 不占 VRAM
    point_at(session, "small", gguf(tmp_path / "27b", "gemma-3-27b-it-qat-Q4_0.gguf", 16.5))
    assert client.put(url, headers=coder, json={**body, "gpu_type": "cpu", "gpu_count": 0}).status_code == 200


def test_already_loaded_models_count(client, llm, session, whitelist, install, coder, base, tmp_path):
    whitelist("other", "org/small")
    install("small")
    install("other")
    # other 已載入、10 GiB：11776 + 1024 = 12800 MiB；small 4 GiB：5735 MiB；合計 18535 > 16384
    point_at(session, "other", gguf(tmp_path / "o", "other-Q4_K_M.gguf", 10), loaded=True)
    point_at(session, "small", gguf(tmp_path / "s", "small-Q4_K_M.gguf", 4))
    body = {"quantization": "4bit", "cpu": 8, "memory_gb": 32, "gpu_type": "gpu-exclusive", "gpu_count": 1}
    r = client.put(f"{base}/models/small/load-config", headers=coder, json=body)
    assert r.status_code == 422, r.text
    assert "other 約 12.5 GB" in r.json()["detail"]["reason"]
    # other 卸載後就放得下
    point_at(session, "other", tmp_path / "o", loaded=False)
    assert client.put(f"{base}/models/small/load-config", headers=coder, json=body).status_code == 200
