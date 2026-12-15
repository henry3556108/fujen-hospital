"""真 Kueue 實驗叢集（kind）上的驗收情境測試。設定 LAB_CONTEXT=kind-gpulab-N 才會執行，否則全部略過。

叢集準備：scratchpad 的 kindlab/up.sh（單節點、Kueue v0.19.6、區塊模式佇列與 AdmissionCheck）。
節點宣告 1 張假卡（97,887 MiB）＝驗收模式：獨佔 24 GB × 2＋共享其餘。工作用 busybox 假工作，不需要 GPU。
tick() 等同平台同步迴圈的一輪：補資源、放行前選區塊、同步工作狀態。
"""
import os
import time

import pytest

LAB = os.environ.get("LAB_CONTEXT", "")
pytestmark = pytest.mark.skipif(not LAB, reason="需要 LAB_CONTEXT（kind 實驗叢集）")
NS = "platform-jobs"


@pytest.fixture
def kube(app, monkeypatch):
    if not LAB:
        pytest.skip("需要 LAB_CONTEXT")
    from kubernetes import client, config
    from app.scheduling.kube import KubernetesJobBackend

    api = config.new_client_from_config(context=LAB)
    core = client.CoreV1Api(api)
    node = core.list_node().items[0].metadata.name
    monkeypatch.setenv("GPU_CARDS", f"0:GPU-lab-0000:97887@{node}")
    b = KubernetesJobBackend(core=core, batch=client.BatchV1Api(api), custom=client.CustomObjectsApi(api),
                             apps=client.AppsV1Api(api), namespace=NS, image="busybox:1.36")
    batch = client.BatchV1Api(api)
    batch.delete_collection_namespaced_job(NS, propagation_policy="Background")
    app.state.job_backend = b
    yield b
    batch.delete_collection_namespaced_job(NS, propagation_policy="Background")


@pytest.fixture
def tick(kube, session):
    """平台同步迴圈的一輪。"""
    from app.scheduling import capacity_settings, reconcile

    def _tick():
        capacity_settings.ensure_applied(session, kube)
        reconcile.sync_capacity(session, kube)
        reconcile.sync_active_jobs(session, kube)
        session.commit()
    return _tick


@pytest.fixture
def wait_until(tick):
    """反覆 tick 直到 cond() 為真；逾時失敗並附上最後狀態。"""
    def _wait(cond, timeout=90, every=1.0, what=""):
        end = time.monotonic() + timeout
        while True:
            tick()
            if cond():
                return
            if time.monotonic() > end:
                raise AssertionError(f"等待逾時：{what}")
            time.sleep(every)
    return _wait
