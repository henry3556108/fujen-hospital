"""招標八-4：載入設定的 GPU 類型＝平台 GPU 群組（含型號），記憶體設定是模型佔用的上限。"""
import httpx
import pytest
from sqlalchemy import select

from app.llm.runtime import LoadRequest, OllamaModelRuntime, RecordingModelRuntime, RuntimeLoadError
from app.models import AuditLog
from app.scheduling.backend import FakeJobBackend

GIB = 1024 ** 3


@pytest.fixture
def backend(app):
    b = FakeJobBackend()
    b.set_product("gpu-shared-1", "NVIDIA-RTX-PRO-6000-Blackwell-Workstation-Edition")
    app.state.job_backend = b
    return b


def test_gpu_options_list_managed_groups_with_models_and_cpu(client, llm, backend, admin, coder, base):
    client.patch("/api/admin/gpu-groups/gpu-exclusive", headers=admin, json={"gpu_model": "NVIDIA H100 80GB"})
    options = client.get(f"{base}/models/gpu-options", headers=coder).json()
    assert [o["value"] for o in options] == ["gpu-exclusive", "gpu-shared", "cpu"]
    by = {o["value"]: o for o in options}
    assert by["gpu-exclusive"]["gpu_model"] == "NVIDIA H100 80GB" and by["gpu-exclusive"]["model_source"] == "group"
    assert by["gpu-shared"]["gpu_model"] == "NVIDIA-RTX-PRO-6000-Blackwell-Workstation-Edition"
    assert by["gpu-shared"]["model_source"] == "node_label" and by["gpu-shared"]["gpu_count"] == 1
    assert all(o["available"] for o in options)                  # 沒設定 LLM_RUNTIME_POOL：不檢查
    # 模型服務在 gpu-shared：其他池的群組標示不可用
    llm.runtime_pool = "gpu-shared"
    by = {o["value"]: o for o in client.get(f"{base}/models/gpu-options", headers=coder).json()}
    assert by["gpu-exclusive"]["available"] is False and "gpu-shared" in by["gpu-exclusive"]["reason"]
    assert by["gpu-shared"]["available"] is True and by["cpu"]["available"] is True
    # 權限：要有專案的 coding 權限
    assert client.get(f"{base}/models/gpu-options").status_code == 401


def test_gpu_options_work_without_a_job_backend(client, llm, coder, base, app):
    app.state.job_backend = None
    import os
    os.environ.pop("JOB_BACKEND", None)
    options = client.get(f"{base}/models/gpu-options", headers=coder).json()
    assert [o["value"] for o in options] == ["gpu-exclusive", "gpu-shared", "cpu"]
    assert options[0]["gpu_model"] == ""


def test_gpu_type_must_be_a_managed_group_and_count_within_it(client, llm, backend, admin, whitelist, install, coder, base):
    install("small")
    url = f"{base}/models/small/load-config"
    config = {"quantization": "none", "cpu": 2, "memory_gb": 4, "gpu_type": "gpu-shared", "gpu_count": 1}
    assert client.put(url, headers=coder, json={**config, "gpu_type": "no-such-group"}).status_code == 422
    assert client.put(url, headers=coder, json={**config, "gpu_count": 2}).status_code == 422   # gpu-shared 只有 1 張
    # 管理者新增的群組立刻可選
    client.post("/api/admin/gpu-groups", headers=admin, json={"name": "llm-a100", "pool": "gpu-shared", "gpu_count": 2,
                                                             "mode": "shared", "gpu_model": "NVIDIA A100"})
    saved = client.put(url, headers=coder, json={**config, "gpu_type": "llm-a100", "gpu_count": 2})
    assert saved.status_code == 200, saved.text
    loaded = client.post(f"{base}/models/small/load", headers=coder)
    assert loaded.status_code == 200, loaded.text
    assert llm.runtime.loaded()[0].gpu_type == "llm-a100"
    assert client.get(f"{base}/models/small/runtime", headers=coder).json()["runtime"]["processor"] == "gpu"


def test_group_without_the_model_service_cannot_load(client, llm, backend, whitelist, install, coder, base, session):
    install("small")
    llm.runtime_pool = "gpu-shared"
    url = f"{base}/models/small/load-config"
    # 沒設定過：預設模型服務所在池的群組
    assert client.get(url, headers=coder).json()["gpu_type"] == "gpu-shared"
    client.put(url, headers=coder, json={"quantization": "none", "cpu": 2, "memory_gb": 4, "gpu_type": "gpu-exclusive",
                                         "gpu_count": 1})
    refused = client.post(f"{base}/models/small/load", headers=coder)
    assert refused.status_code == 422 and "gpu-shared" in refused.json()["detail"]
    assert llm.runtime.loaded() == []
    assert session.scalars(select(AuditLog.result).where(AuditLog.action == "llm.model.load")).all() == ["failed"]
    client.put(url, headers=coder, json={"quantization": "none", "cpu": 2, "memory_gb": 4, "gpu_type": "cpu",
                                         "gpu_count": 0})
    assert client.post(f"{base}/models/small/load", headers=coder).status_code == 200


class _BigRuntime(RecordingModelRuntime):
    """模型服務回報實際佔用 6 GB。"""

    def describe(self, name):
        out = super().describe(name)
        return out and {**out, "memory_bytes": 6 * GIB}


def test_memory_setting_is_an_upper_bound_on_the_loaded_model(client, llm, backend, whitelist, install, coder, base,
                                                              session):
    install("small")
    llm.runtime = _BigRuntime()
    url = f"{base}/models/small/load-config"
    config = {"quantization": "none", "cpu": 2, "memory_gb": 4, "gpu_type": "gpu-shared", "gpu_count": 1}
    client.put(url, headers=coder, json=config)
    refused = client.post(f"{base}/models/small/load", headers=coder)
    assert refused.status_code == 422
    assert "6.0 GB" in refused.json()["detail"] and "4 GB" in refused.json()["detail"]
    assert llm.runtime.loaded() == []                                     # 已卸載，不佔著
    catalog = {m["name"]: m for m in client.get(f"{base}/models/catalog", headers=coder).json()}
    assert catalog["small"]["loaded"] is False
    failed = session.scalars(select(AuditLog).where(AuditLog.action == "llm.model.load")).all()[-1]
    assert failed.result == "failed" and failed.detail["memory_gb"] == 4
    # 調高上限後可以載入
    client.put(url, headers=coder, json={**config, "memory_gb": 8})
    assert client.post(f"{base}/models/small/load", headers=coder).status_code == 200
    assert client.get(f"{base}/models/small/runtime", headers=coder).json()["runtime"]["memory_bytes"] == 6 * GIB


def test_ollama_refuses_weights_larger_than_the_memory_limit_before_sending(tmp_path):
    folder = tmp_path / "big"
    folder.mkdir()
    with (folder / "model-Q4_K_M.gguf").open("wb") as f:     # 稀疏檔：3 GB，不佔磁碟
        f.truncate(3 * GIB)

    def refuse(request):
        raise AssertionError(f"不應呼叫模型服務：{request.url}")

    runtime = OllamaModelRuntime("http://ollama.test", http=httpx.Client(transport=httpx.MockTransport(refuse)))
    request = LoadRequest(name="big", location=str(folder), quantization="4bit", cpu=2, memory_gb=2,
                          gpu_type="gpu-shared", gpu_count=1, trust_remote_code=False)
    with pytest.raises(RuntimeLoadError) as caught:
        runtime.load(request)
    assert caught.value.invalid and "3.0 GB" in str(caught.value) and "2 GB" in str(caught.value)


def test_ollama_describe_reports_total_memory(tmp_path):
    def handler(request):
        if request.url.path == "/api/show":
            return httpx.Response(200, json={"parameters": "num_thread 2", "details": {"quantization_level": "Q4_K_M"}})
        return httpx.Response(200, json={"models": [{"name": "m:latest", "size": 3 * GIB, "size_vram": 3 * GIB}]})

    runtime = OllamaModelRuntime("http://ollama.test", http=httpx.Client(transport=httpx.MockTransport(handler)))
    described = runtime.describe("m")
    assert described["memory_bytes"] == 3 * GIB and described["processor"] == "gpu"
