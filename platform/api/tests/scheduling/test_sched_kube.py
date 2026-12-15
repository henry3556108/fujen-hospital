from types import SimpleNamespace as NS

import pytest
from kubernetes.client import (V1Job, V1JobCondition, V1JobSpec, V1JobStatus, V1Node, V1NodeCondition,
                               V1NodeStatus, V1ObjectMeta, V1Pod, V1PodSpec, V1PodStatus, V1Container,
                               V1ResourceRequirements, V1PodTemplateSpec)
from kubernetes.client.exceptions import ApiException

from app.scheduling.backend import JobSpec, backend_from_env
from app.scheduling.kube import KubernetesJobBackend, PinnedShared, build_job_manifest, job_state, node_info
from app.scheduling.states import JobStatus

LABELS = {"platform/project-id": "1", "platform/job-id": "9", "platform/training-id": "9", "platform/user": "ra01"}


def gpu_spec(**kw):
    base = dict(name="job-9-abc", queue="gpu-exclusive", pool="gpu-exclusive", gpus=1, duration_seconds=5,
                labels=LABELS, memory_mb=16)
    return JobSpec(**(base | kw))


def test_manifest_is_kueue_managed_and_labelled():
    m = build_job_manifest(gpu_spec(), namespace="platform-jobs", image="busybox:1.36")
    assert m["metadata"]["labels"]["kueue.x-k8s.io/queue-name"] == "gpu-exclusive"
    for key, value in LABELS.items():
        assert m["metadata"]["labels"][key] == value
        assert m["spec"]["template"]["metadata"]["labels"][key] == value
    assert m["spec"]["suspend"] is True and m["spec"]["backoffLimit"] == 0
    pod = m["spec"]["template"]["spec"]
    # GPU 區塊（docs/specs/gpu-ticket-vram.md 9.2）：GPU 工作改導向有獨佔區塊的節點（節點標籤），
    # 請求自訂資源 platform/gpu-block（區塊數），不再請求 nvidia.com/gpu；Pod 仍帶 platform/pool 標籤
    assert pod["nodeSelector"] == {"platform/gpu-exclusive": "true"}
    assert m["spec"]["template"]["metadata"]["labels"]["platform/pool"] == "gpu-exclusive"
    assert m["spec"]["template"]["metadata"]["annotations"] == {"platform/gpu-count": "1", "platform/vram-mib": "0"}
    assert pod["restartPolicy"] == "Never"
    res = pod["containers"][0]["resources"]
    assert res["limits"]["platform/gpu-block"] == "1" and res["requests"]["platform/gpu-block"] == "1"
    assert "nvidia.com/gpu" not in res["limits"] and "nvidia.com/gpu" not in res["requests"]
    assert {"key": "nvidia.com/gpu", "operator": "Exists", "effect": "NoSchedule"} in pod["tolerations"]
    assert "activeDeadlineSeconds" not in m["spec"]


def test_manifest_fake_workload_allocates_memory_sleeps_and_can_fail():
    ok = build_job_manifest(gpu_spec(memory_mb=32, duration_seconds=7), namespace="n", image="busybox")
    script = ok["spec"]["template"]["spec"]["containers"][0]["command"][-1]
    assert "count=32" in script and "sleep 7" in script and script.endswith("exit 0")
    bad = build_job_manifest(gpu_spec(fail=True), namespace="n", image="busybox")
    assert bad["spec"]["template"]["spec"]["containers"][0]["command"][-1].endswith("exit 1")


def test_manifest_cpu_job_has_no_gpu_and_timeout_sets_deadline():
    m = build_job_manifest(gpu_spec(gpus=0, queue="cpu-data", pool="cpu-data", timeout_seconds=60),
                           namespace="n", image="busybox")
    pod = m["spec"]["template"]["spec"]
    assert "nvidia.com/gpu" not in pod["containers"][0]["resources"]["limits"]
    assert pod["nodeSelector"] == {"platform/pool": "cpu-data"}
    assert m["spec"]["activeDeadlineSeconds"] == 60


def job(*, suspend=False, active=0, ready=0, conditions=()):
    return V1Job(spec=V1JobSpec(template=V1PodTemplateSpec(), suspend=suspend),
                 status=V1JobStatus(active=active, ready=ready,
                                    conditions=[V1JobCondition(type=t, status="True", reason=r, message=m)
                                                for t, r, m in conditions]))


@pytest.mark.parametrize("obj,expected", [
    (job(suspend=True), JobStatus.QUEUED),
    (job(active=1, ready=0), JobStatus.QUEUED),
    (job(active=1, ready=1), JobStatus.RUNNING),
    (job(conditions=[("Complete", None, None)]), JobStatus.SUCCEEDED),
    (job(conditions=[("Failed", "BackoffLimitExceeded", "x")]), JobStatus.FAILED),
])
def test_job_state_mapping(obj, expected):
    assert job_state(obj)[0] == expected


def test_deadline_failure_message():
    state, message = job_state(job(conditions=[("Failed", "DeadlineExceeded", "x")]))
    assert state == JobStatus.FAILED and "時限" in message


def node(name, pool, *, gpus=None, physical=None, ready="True", real=False):
    labels = {"platform/pool": pool} if pool else {}
    if physical is not None:
        labels["platform/gpu-physical"] = str(physical)
    if real:
        labels["platform/gpu-source"] = "device-plugin"
    cap = {"cpu": "6"} | ({"nvidia.com/gpu": str(gpus)} if gpus is not None else {})
    return V1Node(metadata=V1ObjectMeta(name=name, labels=labels),
                  status=V1NodeStatus(capacity=cap, allocatable=cap,
                                      conditions=[V1NodeCondition(type="Ready", status=ready)]))


def test_node_info():
    info = node_info(node("w4", "gpu-shared", gpus=4, physical=1))
    assert (info.name, info.pool, info.ready, info.gpu_capacity, info.gpu_physical) == ("w4", "gpu-shared", True, 4, 1)
    plain = node_info(node("cp", None, ready="False"))
    assert (plain.pool, plain.ready, plain.gpu_capacity, plain.gpu_physical) == (None, False, 0, 0)
    assert not info.real_gpu and node_info(node("w4", "gpu-shared", gpus=4, physical=1, real=True)).real_gpu


def pod(name, node_name, started, *, gpus=1, labels=None):
    return V1Pod(metadata=V1ObjectMeta(name=f"{name}-pod", labels={"job-name": name} | (labels or {})),
                 spec=V1PodSpec(node_name=node_name, containers=[V1Container(
                     name="job", resources=V1ResourceRequirements(limits={"nvidia.com/gpu": str(gpus)} if gpus else {}))]),
                 status=V1PodStatus(phase="Running", start_time=started))


class FakeCore:
    def __init__(self, nodes=(), pods=()):
        self._nodes, self._pods, self.patched = list(nodes), list(pods), []

    def list_node(self, **kw):
        return NS(items=self._nodes)

    def list_namespaced_pod(self, namespace, label_selector=None, field_selector=None, **kw):
        items = self._pods
        if label_selector and label_selector.startswith("job-name="):
            items = [p for p in items if p.metadata.labels.get("job-name") == label_selector.split("=", 1)[1]]
        return NS(items=items)

    def patch_node_status(self, name, body):
        self.patched.append((name, body))

    def patch_node(self, name, body):
        self.patched.append((f"node/{name}", body))

    def patch_namespaced_config_map(self, name, namespace, body):
        self.patched.append((f"configmap/{namespace}/{name}", body))


class FakeApps:
    def __init__(self):
        self.patched = []

    def patch_namespaced_daemon_set(self, name, namespace, body):
        self.patched.append((f"{namespace}/{name}", body))


class FakeBatch:
    def __init__(self):
        self.created, self.deleted, self.jobs = [], [], {}

    def create_namespaced_job(self, namespace, body):
        self.created.append(body)

    def read_namespaced_job(self, name, namespace):
        if name not in self.jobs:
            raise ApiException(status=404)
        return self.jobs[name]

    def delete_namespaced_job(self, name, namespace, propagation_policy=None):
        if name not in self.jobs:
            raise ApiException(status=404)
        self.deleted.append(name)


class FakeCustom:
    def __init__(self):
        self.cq = {"spec": {"resourceGroups": [{"coveredResources": ["cpu", "memory", "nvidia.com/gpu"],
                                                "flavors": [{"name": "gpu-shared", "resources": [
                                                    {"name": "cpu", "nominalQuota": "2"},
                                                    {"name": "nvidia.com/gpu", "nominalQuota": "4"}]}]}]}}
        self.patches = []

    def get_cluster_custom_object(self, group, version, plural, name):
        return self.cq

    def patch_cluster_custom_object(self, group, version, plural, name, body):
        self.patches.append((name, body))


def make_backend(core=None, batch=None, custom=None, clock=None, sleeps=None, apps=None):
    t = clock or [0.0]
    return KubernetesJobBackend(core=core or FakeCore(), batch=batch or FakeBatch(), custom=custom or FakeCustom(),
                                apps=apps or FakeApps(),
                                namespace="platform-jobs", image="busybox:1.36",
                                clock=lambda: t[0], sleep=(sleeps.append if sleeps is not None else lambda s: None))


def test_allocations_assign_gpu_index_and_slots_from_labels():
    from datetime import datetime, timedelta
    t0 = datetime(2026, 9, 28)
    nodes = [node("w3", "gpu-exclusive", gpus=2, physical=2), node("w4", "gpu-shared", gpus=4, physical=1)]
    pods = [pod("b", "w3", t0 + timedelta(seconds=5), labels=LABELS | {"platform/job-id": "2"}),
            pod("a", "w3", t0, labels=LABELS | {"platform/job-id": "1"}),
            pod("c", "w4", t0, labels=LABELS | {"platform/job-id": "3"}),
            pod("d", "w4", t0 + timedelta(seconds=1), labels=LABELS | {"platform/job-id": "4"}),
            pod("cpu", "w1", t0, gpus=0, labels=LABELS)]
    rows = make_backend(core=FakeCore(nodes, pods)).allocations()
    got = sorted((r.node, r.gpu_index, r.slot, r.job_name, r.labels["platform/job-id"]) for r in rows)
    assert got == [("w3", 0, 0, "a", "1"), ("w3", 1, 0, "b", "2"), ("w4", 0, 0, "c", "3"), ("w4", 0, 1, "d", "4")]


def test_submit_creates_job_and_spaces_same_queue_submissions():
    batch, sleeps, clock = FakeBatch(), [], [100.0]
    b = make_backend(batch=batch, clock=clock, sleeps=sleeps)
    b.submit(gpu_spec(name="j1"))
    clock[0] = 100.3
    b.submit(gpu_spec(name="j2"))
    b.submit(gpu_spec(name="s1", queue="gpu-shared", pool="gpu-shared"))
    assert [c["metadata"]["name"] for c in batch.created] == ["j1", "j2", "s1"]
    assert len(sleeps) == 1 and sleeps[0] == pytest.approx(0.75, abs=0.01)


def test_get_maps_state_and_node_and_missing_is_none():
    batch = FakeBatch()
    batch.jobs["j1"] = job(active=1, ready=1)
    core = FakeCore(pods=[pod("j1", "w3", None)])
    b = make_backend(core=core, batch=batch)
    got = b.get("j1")
    assert (got.state, got.node) == (JobStatus.RUNNING, "w3")
    assert b.get("nope") is None


def test_cancel_deletes_job_and_ignores_missing():
    batch = FakeBatch()
    batch.jobs["j1"] = job(suspend=True)
    b = make_backend(batch=batch)
    b.cancel("j1")
    b.cancel("gone")
    assert batch.deleted == ["j1"]


def test_configure_shared_patches_node_capacity_and_cluster_queue():
    core = FakeCore(nodes=[node("w4", "gpu-shared", gpus=4, physical=1), node("w3", "gpu-exclusive", gpus=2, physical=2)])
    custom = FakeCustom()
    make_backend(core=core, custom=custom).configure_shared(2)
    assert core.patched == [("w4", {"status": {"capacity": {"nvidia.com/gpu": "2"}}})]
    (name, body), = custom.patches
    gpu = body["spec"]["resourceGroups"][0]["flavors"][0]["resources"][1]
    assert name == "gpu-shared" and gpu == {"name": "nvidia.com/gpu", "nominalQuota": "2"}


def test_configure_shared_subtracts_resident_services():
    core = FakeCore(nodes=[node("w4", "gpu-shared", gpus=4, physical=1)])
    custom = FakeCustom()
    b = make_backend(core=core, custom=custom)
    b.shared_reserved = 2                    # 正式環境：Ollama 與 MONAI Label 各占一份
    b.configure_shared(4)
    assert core.patched == [("w4", {"status": {"capacity": {"nvidia.com/gpu": "4"}}})]
    quota = lambda: custom.patches[-1][1]["spec"]["resourceGroups"][0]["flavors"][0]["resources"][1]["nominalQuota"]
    assert quota() == "2"
    b.shared_reserved = 9
    b.configure_shared(4)
    assert quota() == "0"


def test_configure_shared_fake_gpu_nodes_do_not_touch_device_plugin():
    apps = FakeApps()
    core = FakeCore(nodes=[node("w4", "gpu-shared", gpus=4, physical=1)])
    make_backend(core=core, apps=apps).configure_shared(3)
    assert [name for name, _ in core.patched] == ["w4"] and apps.patched == []


def test_configure_shared_real_gpu_updates_device_plugin_config_and_restarts_it():
    import json
    apps, custom = FakeApps(), FakeCustom()
    core = FakeCore(nodes=[node("w4", "gpu-shared", gpus=4, physical=1, real=True),
                           node("w3", "gpu-exclusive", gpus=2, physical=2)])
    make_backend(core=core, custom=custom, apps=apps).configure_shared(2)
    (cm_name, cm_body), (node_name, node_body) = core.patched
    assert cm_name == "configmap/kube-system/nvdp-config"
    config = json.loads(cm_body["data"]["config.yaml"])
    assert config["sharing"]["timeSlicing"]["resources"] == [{"name": "nvidia.com/gpu", "replicas": 2}]
    # plugin 只在啟動時讀設定：改 Pod 範本註記讓 DaemonSet 重啟
    assert apps.patched == [("kube-system/nvidia-device-plugin-daemonset",
                             {"spec": {"template": {"metadata": {"annotations": {"platform/time-slice-replicas": "2"}}}}})]
    # 節點宣告與 Kueue 配額同步改成同一個數字（1 張 × 2 份）
    assert (node_name, node_body) == ("w4", {"status": {"capacity": {"nvidia.com/gpu": "2"}}})
    gpu = custom.patches[-1][1]["spec"]["resourceGroups"][0]["flavors"][0]["resources"][1]
    assert gpu["nominalQuota"] == "2"


def test_configure_shared_device_plugin_names_are_configurable():
    apps, core = FakeApps(), FakeCore(nodes=[node("g1", "gpu-shared", gpus=4, physical=1, real=True)])
    b = make_backend(core=core, apps=apps)
    b.gpu_plugin_config, b.gpu_plugin_daemonset = "gpu-operator/time-slicing", "gpu-operator/nvdp"
    b.configure_shared(4)
    assert core.patched[0][0] == "configmap/gpu-operator/time-slicing" and apps.patched[0][0] == "gpu-operator/nvdp"


def test_backend_from_env(monkeypatch):
    monkeypatch.setenv("JOB_BACKEND", "fake")
    assert type(backend_from_env()).__name__ == "FakeJobBackend"
    monkeypatch.delenv("JOB_BACKEND")
    assert backend_from_env() is None


# ---------- WP5b：真實工作（映像＋指令） ----------

def workload_spec(**kw):
    return gpu_spec(image="platform-trainer:dev", command=("python", "-m", "trainer.runner"), memory_mb=1024,
                    env=(("JOB_IO_TOKEN", "t"), ("JOB_IO_URL", "http://api:8000"), ("RUN_ID", "7")), **kw)


def test_tc_b05_05_workload_manifest_runs_image_and_command_without_credentials():
    m = build_job_manifest(workload_spec(), namespace="platform-jobs", image="busybox:1.36")
    pod = m["spec"]["template"]["spec"]
    container = pod["containers"][0]
    assert container["image"] == "platform-trainer:dev" and container["command"] == ["python", "-m", "trainer.runner"]
    assert container["imagePullPolicy"] == "IfNotPresent"
    # 容器拿到的環境變數只有提交者列舉的三個，加上平台的 GPU 變數（放行時選的卡、區塊、VRAM 上限）
    gpu_env = {"NVIDIA_VISIBLE_DEVICES", "PLATFORM_GPU_BLOCKS", "PLATFORM_VRAM_LIMIT_MIB", "NVIDIA_DRIVER_CAPABILITIES"}
    assert {e["name"] for e in container["env"]} == {"JOB_IO_TOKEN", "JOB_IO_URL", "RUN_ID"} | gpu_env
    assert "envFrom" not in container
    # GPU 變數只從自己 Pod 的 platform/* 註記取值（downward API）；沒有任何 Secret／ConfigMap 參照
    for e in container["env"]:
        if "valueFrom" in e:
            assert set(e["valueFrom"]) == {"fieldRef"}, e
            assert e["valueFrom"]["fieldRef"]["fieldPath"].startswith("metadata.annotations['platform/"), e
    assert {e["name"] for e in container["env"] if "valueFrom" in e} == gpu_env - {"NVIDIA_DRIVER_CAPABILITIES"}
    # 不掛 ServiceAccount token、不注入叢集服務位址、沒有 Secret／ConfigMap／hostPath 掛載
    assert pod["automountServiceAccountToken"] is False and pod["enableServiceLinks"] is False
    assert "serviceAccountName" not in pod
    assert pod["volumes"] == [{"name": "work", "emptyDir": {}}]
    assert pod["securityContext"]["runAsNonRoot"] is True
    assert container["securityContext"] == {"allowPrivilegeEscalation": False, "capabilities": {"drop": ["ALL"]}}


def test_workload_manifest_keeps_kueue_queue_labels_gpu_and_deadline():
    m = build_job_manifest(workload_spec(timeout_seconds=90), namespace="platform-jobs", image="busybox:1.36")
    pod = m["spec"]["template"]["spec"]
    assert m["metadata"]["labels"]["kueue.x-k8s.io/queue-name"] == "gpu-exclusive" and m["spec"]["suspend"] is True
    # Pod 也帶 platform/pool：路由檢查（招標九-4）以 Pod 標籤判斷宣告的池
    assert m["spec"]["template"]["metadata"]["labels"] == LABELS | {"platform/pool": "gpu-exclusive"}
    # GPU 區塊：導向有獨佔區塊的節點、請求區塊數
    assert pod["nodeSelector"] == {"platform/gpu-exclusive": "true"}
    assert pod["containers"][0]["resources"]["limits"] == {"memory": "1024Mi", "platform/gpu-block": "1"}
    assert {"key": "nvidia.com/gpu", "operator": "Exists", "effect": "NoSchedule"} in pod["tolerations"]
    assert m["spec"]["activeDeadlineSeconds"] == 90 and m["spec"]["backoffLimit"] == 0


def _container_pod(name, *, running_at=None, terminated=None, start_time=None):
    from kubernetes.client import (V1ContainerState, V1ContainerStateRunning, V1ContainerStateTerminated,
                                   V1ContainerStatus)
    state = V1ContainerState(
        running=V1ContainerStateRunning(started_at=running_at) if running_at else None,
        terminated=V1ContainerStateTerminated(exit_code=0, started_at=terminated[0], finished_at=terminated[1])
        if terminated else None)
    p = pod(name, "w3", start_time)
    p.status.container_statuses = [V1ContainerStatus(name="job", image="i", image_id="", ready=True, restart_count=0,
                                                     state=state)]
    return p


def test_tc_c01_05_get_reports_container_start_and_job_completion_times():
    """畫面上的開始／結束時間要是叢集的實際時間，不是平台輪詢到的時間（TC-C01-05 比對佇列順序）。"""
    from datetime import datetime, timezone
    t = lambda s: datetime(2026, 10, 3, 18, 40, s, tzinfo=timezone.utc)  # noqa: E731
    batch = FakeBatch()
    running = job(active=1, ready=1)
    running.status.start_time = t(0)          # Job 物件建立（Kueue 放行前）不是開始時間
    batch.jobs["j1"] = running
    core = FakeCore(pods=[_container_pod("j1", running_at=t(4), start_time=t(1))])
    got = make_backend(core=core, batch=batch).get("j1")
    assert (got.state, got.started_at, got.finished_at) == (JobStatus.RUNNING, t(4), None)

    done = job(conditions=[("Complete", None, None)])
    done.status.completion_time = t(30)
    batch.jobs["j2"] = done
    core = FakeCore(pods=[_container_pod("j2", terminated=(t(5), t(29)), start_time=t(2))])
    got = make_backend(core=core, batch=batch).get("j2")
    assert (got.state, got.started_at, got.finished_at) == (JobStatus.SUCCEEDED, t(5), t(30))


def test_failed_job_finish_time_comes_from_the_failed_condition():
    from datetime import datetime, timezone
    when = datetime(2026, 10, 3, 18, 45, tzinfo=timezone.utc)
    failed = job(conditions=[("Failed", "DeadlineExceeded", "x")])
    failed.status.conditions[0].last_transition_time = when
    batch = FakeBatch()
    batch.jobs["j3"] = failed
    got = make_backend(core=FakeCore(pods=[]), batch=batch).get("j3")
    assert (got.state, got.started_at, got.finished_at) == (JobStatus.FAILED, None, when)


# ---------- 共享池固定在指定實體卡（正式機單節點 3 張卡：GPU 0 切份、GPU 1–2 整張獨占） ----------

PINNED = PinnedShared(resource="platform/gpu-shared", devices=("GPU-aaa",))


def test_pinned_shared_from_env():
    assert PinnedShared.from_env({}) is None and PinnedShared.from_env({"GPU_SHARED_DEVICES": " , "}) is None
    got = PinnedShared.from_env({"GPU_SHARED_DEVICES": "GPU-a, GPU-b"})
    assert got == PinnedShared(resource="platform/gpu-shared", devices=("GPU-a", "GPU-b"))
    assert PinnedShared.from_env({"GPU_SHARED_DEVICES": "GPU-a", "GPU_SHARED_RESOURCE": "x/y"}).resource == "x/y"


# 2026-12-15 起 GPU 改用區塊（docs/specs/gpu-ticket-vram.md 9.2），build_job_manifest 的 pinned 參數保留相容但不再使用：
# 下面三個測試由「共享卡固定」改寫成區塊模式的等價斷言（共享工作請求自訂資源、卡由放行時的註記指定、
# 獨佔／CPU 工作不受影響、送出不改節點）。

def test_block_shared_job_requests_shared_resources_and_card_comes_from_placement():
    spec = gpu_spec(queue="gpu-shared", pool="gpu-shared", image="platform-trainer:dev", command=("python",),
                    memory_mb=1024, env=(("RUN_ID", "7"), ("NVIDIA_VISIBLE_DEVICES", "all")), gpu_count=1,
                    vram_mib=4096)
    m = build_job_manifest(spec, namespace="n", image="x", pinned=PINNED)
    pod = m["spec"]["template"]["spec"]
    c = pod["containers"][0]
    assert c["resources"]["limits"] == {"memory": "1024Mi", "platform/gpu-shared": "1", "platform/vram-mib": "4096"}
    assert c["resources"]["requests"]["platform/vram-mib"] == "4096" and "nvidia.com/gpu" not in c["resources"]["requests"]
    assert pod["nodeSelector"] == {"platform/gpu-shared": "true"}
    assert m["spec"]["template"]["metadata"]["annotations"] == {"platform/gpu-count": "1", "platform/vram-mib": "4096"}
    env = {e["name"]: e for e in c["env"]}
    # 工作自己帶的 NVIDIA_VISIBLE_DEVICES 不能蓋過放行時選的卡（Pod 註記 platform/gpu-devices）
    assert [e["name"] for e in c["env"]].count("NVIDIA_VISIBLE_DEVICES") == 1
    assert env["NVIDIA_VISIBLE_DEVICES"]["valueFrom"]["fieldRef"]["fieldPath"] == \
        "metadata.annotations['platform/gpu-devices']"
    assert env["NVIDIA_DRIVER_CAPABILITIES"]["value"] == "compute,utility" and env["RUN_ID"]["value"] == "7"
    # 共享池一件工作只放一個區塊（給 2 也只請求 1）
    two = build_job_manifest(gpu_spec(queue="gpu-shared", pool="gpu-shared", gpu_count=2, vram_mib=1024),
                             namespace="n", image="b")
    assert two["spec"]["template"]["spec"]["containers"][0]["resources"]["limits"]["platform/gpu-shared"] == "1"


def test_block_exclusive_and_cpu_jobs_and_pinned_is_ignored():
    excl = build_job_manifest(workload_spec(gpu_count=2), namespace="n", image="x", pinned=PINNED)
    c = excl["spec"]["template"]["spec"]["containers"][0]
    assert c["resources"]["limits"]["platform/gpu-block"] == "2" and "nvidia.com/gpu" not in c["resources"]["limits"]
    assert excl["spec"]["template"]["spec"]["nodeSelector"] == {"platform/gpu-exclusive": "true"}
    assert build_job_manifest(workload_spec(), namespace="n", image="x") == build_job_manifest(
        workload_spec(), namespace="n", image="x", pinned=PINNED)
    cpu = build_job_manifest(workload_spec(gpus=0, queue="gpu-shared", pool="gpu-shared"), namespace="n", image="x",
                             pinned=PINNED)["spec"]["template"]["spec"]
    c = cpu["containers"][0]
    assert set(c["resources"]["limits"]) == {"memory"} and not any(e["name"].startswith(("NVIDIA", "PLATFORM_"))
                                                                   for e in c["env"])
    assert cpu["nodeSelector"] == {"platform/pool": "gpu-shared"} and cpu["tolerations"] == []


def single_node(shared=None, replicas=None, whole=2):
    n = node("maies", "gpu-shared", gpus=whole, physical=3, real=True)
    if shared is not None:
        n.status.capacity["platform/gpu-shared"] = n.status.allocatable["platform/gpu-shared"] = str(shared)
    if replicas is not None:
        n.metadata.annotations = {"platform/time-slice-replicas": str(replicas)}
    return n


def test_pinned_configure_shared_patches_custom_resource_not_device_plugin():
    apps, custom = FakeApps(), FakeCustom()
    custom.cq["spec"]["resourceGroups"][0]["flavors"][0]["resources"][1]["name"] = "platform/gpu-shared"
    core = FakeCore(nodes=[single_node()])
    b = make_backend(core=core, custom=custom, apps=apps)
    b.pinned, b.shared_reserved = PINNED, 2
    b.configure_shared(4)
    assert apps.patched == [] and not any(name.startswith("configmap/") for name, _ in core.patched)
    assert core.patched == [("node/maies", {"metadata": {"annotations": {"platform/time-slice-replicas": "4"}}}),
                            ("maies", {"status": {"capacity": {"platform/gpu-shared": "4"}}})]
    quota = custom.patches[-1][1]["spec"]["resourceGroups"][0]["flavors"][0]["resources"][1]
    assert quota == {"name": "platform/gpu-shared", "nominalQuota": "2"}


def test_pinned_ensure_shared_capacity_restores_after_kubelet_reset():
    core = FakeCore(nodes=[single_node(shared=None, replicas=4)])
    b = make_backend(core=core)
    b.pinned = PINNED
    b.ensure_shared_capacity()
    assert core.patched == [("maies", {"status": {"capacity": {"platform/gpu-shared": "4"}}})]
    ok = FakeCore(nodes=[single_node(shared=4, replicas=4), single_node(shared=None)])  # 一致的、沒註記的不動
    b2 = make_backend(core=ok)
    b2.pinned = PINNED
    b2.ensure_shared_capacity()
    assert ok.patched == []


def test_block_submit_does_not_touch_nodes_and_ensure_capacity_restores_from_annotation():
    """區塊模式：送出只建立 Job（不再像共享卡固定時先補節點份數）；kubelet 清掉的自訂資源由同步迴圈的
    ensure_capacity() 依節點註記 platform/gpu-capacity 補回。"""
    import json
    n = single_node(shared=0, replicas=4)
    values = {"platform/gpu-block": 2, "platform/gpu-shared": 4, "platform/vram-mib": 18778}
    n.metadata.annotations = {"platform/gpu-capacity": json.dumps(values)}
    core, batch = FakeCore(nodes=[n]), FakeBatch()
    b = make_backend(core=core, batch=batch)
    b.submit(gpu_spec(name="s1", queue="gpu-shared", pool="gpu-shared", vram_mib=4096))
    assert core.patched == []
    assert batch.created[-1]["spec"]["template"]["spec"]["containers"][0]["resources"]["limits"]["platform/gpu-shared"] == "1"
    b.ensure_capacity()
    status = [body for name, body in core.patched if name == "maies"]
    assert status == [{"status": {"capacity": {"platform/gpu-block": "2", "platform/vram-mib": "18778",
                                               "platform/gpu-shared": "4"}}}]


def test_pinned_node_info_and_allocations_split_shared_and_whole_cards():
    from datetime import datetime, timedelta
    t0 = datetime(2026, 11, 17)

    def shared_pod(name, started):
        return V1Pod(metadata=V1ObjectMeta(name=f"{name}-pod", labels={"job-name": name} | LABELS),
                     spec=V1PodSpec(node_name="maies", containers=[V1Container(
                         name="job", resources=V1ResourceRequirements(limits={"platform/gpu-shared": "1"}))]),
                     status=V1PodStatus(phase="Running", start_time=started))
    pods = [shared_pod("s1", t0), shared_pod("s2", t0 + timedelta(seconds=1)),
            pod("e1", "maies", t0, labels=LABELS), pod("e2", "maies", t0 + timedelta(seconds=2), labels=LABELS)]
    b = make_backend(core=FakeCore([single_node(shared=4, replicas=4)], pods))
    b.pinned = PINNED
    (info,) = b.nodes()
    assert (info.gpu_capacity, info.shared_capacity, info.gpu_physical) == (6, 4, 3)
    got = sorted((r.gpu_index, r.slot, r.job_name) for r in b.allocations())
    assert got == [(0, 0, "s1"), (0, 1, "s2"), (1, 0, "e1"), (2, 0, "e2")]


def test_pinned_layout_shows_shared_and_exclusive_cards_with_resident_slots_first():
    """GPU Dashboard 依每張卡的配置畫：GPU0 共享 4 份（前 2 份常駐），GPU1、GPU2 獨占各 1 份；共享工作排在常駐之後。"""
    from datetime import datetime
    from app.scheduling.backend import GpuCard
    shared = V1Pod(metadata=V1ObjectMeta(name="s1-pod", labels={"job-name": "s1"} | LABELS),
                   spec=V1PodSpec(node_name="maies", containers=[V1Container(
                       name="job", resources=V1ResourceRequirements(limits={"platform/gpu-shared": "1"}))]),
                   status=V1PodStatus(phase="Running", start_time=datetime(2026, 11, 19)))
    b = make_backend(core=FakeCore([single_node(shared=4, replicas=4)], [shared]))
    b.pinned, b.shared_reserved = PINNED, 2
    (info,) = b.nodes()
    assert info.gpus == (GpuCard(0, "gpu-shared", 4, 2), GpuCard(1, "gpu-exclusive", 1), GpuCard(2, "gpu-exclusive", 1))
    assert [(r.gpu_index, r.slot) for r in b.allocations()] == [(0, 2)]
    from app.scheduling import service
    assert service.node_out(info)["gpus"][0] == {"index": 0, "pool": "gpu-shared", "slots": 4, "reserved": 2}


def test_unpinned_nodes_have_no_layout():
    b = make_backend(core=FakeCore([single_node(shared=4, replicas=4)], []))
    assert all(n.gpus == () for n in b.nodes())


def test_nodes_report_resident_service_slots_as_reserved():
    """系統監控的「已配置」份數要含常駐服務：未固定共享卡時算在有真 GPU 的節點上，固定時是共享卡的常駐份數。"""
    nodes = [node("w4", "gpu-shared", gpus=4, physical=1, real=True), node("w1", "cpu-data")]
    b = make_backend(core=FakeCore(nodes, []))
    b.shared_reserved = 2
    by_name = {n.name: n for n in b.nodes()}
    assert (by_name["w4"].gpu_reserved, by_name["w1"].gpu_reserved) == (2, 0)
    assert [n.name for n in b.nodes()] == ["w4", "w1"]          # 順序與節點清單相同
    fake = make_backend(core=FakeCore([node("w4", "gpu-shared", gpus=4, physical=1)], []))
    fake.shared_reserved = 2
    assert fake.nodes()[0].gpu_reserved == 0                     # 假 GPU（kind）沒有常駐服務
    pinned = make_backend(core=FakeCore([single_node(shared=4, replicas=4)], []))
    pinned.pinned, pinned.shared_reserved = PINNED, 2
    from app.scheduling import service
    assert service.node_out(pinned.nodes()[0])["gpu_reserved"] == 2


def test_unpinned_allocations_start_after_resident_service_slots():
    """未固定共享卡（正式機 GPU_SHARED_RESERVED=2）：前 2 份是常駐服務（LLM、自動影像標注），排程工作從第 3 份開始，
    GPU Dashboard 才不會把常駐服務的格子畫成工作或「可用」。"""
    from datetime import datetime, timedelta
    t0 = datetime(2026, 12, 3)
    nodes = [node("maies", "gpu-shared", gpus=4, physical=1, real=True)]
    pods = [pod("a", "maies", t0, labels=LABELS), pod("b", "maies", t0 + timedelta(seconds=1), labels=LABELS)]
    b = make_backend(core=FakeCore(nodes, pods))
    b.shared_reserved = 2
    assert [(r.gpu_index, r.slot, r.job_name) for r in b.allocations()] == [(0, 2, "a"), (0, 3, "b")]


def test_node_cpu_memory_capacity_and_metrics_usage():
    """招標一-2：節點頁顯示 CPU、記憶體總量（節點 status）與即時用量（metrics-server）。"""
    n = node("maies", "gpu-shared")
    n.status.capacity = n.status.allocatable = {"cpu": "28", "memory": "263680232Ki"}
    custom = FakeCustom()
    custom.list_cluster_custom_object = lambda group, version, plural: {"items": [
        {"metadata": {"name": "maies"}, "usage": {"cpu": "582067321n", "memory": "31678384Ki"}}]}
    info = make_backend(core=FakeCore([n]), custom=custom).nodes()[0]
    assert (info.cpu_capacity, info.memory_capacity) == (28.0, 263680232 * 1024)
    assert round(info.cpu_usage, 2) == 0.58 and info.memory_usage == 31678384 * 1024


def test_node_usage_is_none_without_metrics_server():
    def boom(*a):
        raise ApiException(status=404)
    custom = FakeCustom()
    custom.list_cluster_custom_object = boom
    info = make_backend(core=FakeCore([node("maies", "gpu-shared")]), custom=custom).nodes()[0]
    assert info.cpu_usage is None and info.memory_usage is None


def test_queue_usage_reads_quota_and_flavors_usage():
    custom = FakeCustom()
    custom.list_cluster_custom_object = lambda group, version, plural: {"items": [
        {"metadata": {"name": "cpu-data"},
         "spec": {"resourceGroups": [{"flavors": [{"name": "cpu-data", "resources": [
             {"name": "cpu", "nominalQuota": "16"}, {"name": "memory", "nominalQuota": "24Gi"}]}]}]},
         "status": {"flavorsUsage": [{"name": "cpu-data", "resources": [
             {"name": "cpu", "total": "1500m"}, {"name": "memory", "total": "2Gi"}]}]}}]}
    usage = make_backend(custom=custom).queue_usage()
    assert usage == {"cpu-data": {"cpu": {"quota": 16.0, "used": 1.5},
                                  "memory": {"quota": 24.0 * 1024 ** 3, "used": 2.0 * 1024 ** 3}}}


def test_oom_killed_job_reports_memory_message():
    """容器超過記憶體上限被系統結束（OOMKilled）：失敗原因寫明記憶體不足與怎麼辦，不只是 BackoffLimitExceeded。"""
    from kubernetes.client import V1ContainerState, V1ContainerStateTerminated, V1ContainerStatus

    from app.scheduling.kube import OOM_MESSAGE, oom_killed
    batch = FakeBatch()
    batch.jobs["j4"] = job(conditions=[("Failed", "BackoffLimitExceeded", "x")])
    p = pod("j4", "w3", None)
    p.status.container_statuses = [V1ContainerStatus(
        name="job", image="i", image_id="", ready=False, restart_count=0,
        state=V1ContainerState(terminated=V1ContainerStateTerminated(exit_code=137, reason="OOMKilled")))]
    got = make_backend(core=FakeCore(pods=[p]), batch=batch).get("j4")
    assert got.state == JobStatus.FAILED and got.message == OOM_MESSAGE
    assert "記憶體不足" in OOM_MESSAGE and "調低影像尺寸" in OOM_MESSAGE
    assert oom_killed([]) is False and oom_killed([pod("j5", "w3", None)]) is False

    batch.jobs["j6"] = job(conditions=[("Failed", "BackoffLimitExceeded", "x")])
    got = make_backend(core=FakeCore(pods=[pod("j6", "w3", None)]), batch=batch).get("j6")
    assert got.message == "工作執行失敗：容器以錯誤結束", "不是記憶體不足時用中文說明原因代碼"


def test_failed_job_message_has_exit_code_and_log_tail():
    """失敗訊息用中文，附容器結束碼與最後幾行紀錄（terminationMessagePolicy＝FallbackToLogsOnError）；smoke G5-10。"""
    from kubernetes.client import V1ContainerState, V1ContainerStateTerminated, V1ContainerStatus

    from app.scheduling.kube import failure_text
    batch = FakeBatch()
    batch.jobs["j7"] = job(conditions=[("Failed", "BackoffLimitExceeded", "x")])
    p = pod("j7", "w3", None)
    p.status.container_statuses = [V1ContainerStatus(
        name="job", image="i", image_id="", ready=False, restart_count=0,
        state=V1ContainerState(terminated=V1ContainerStateTerminated(
            exit_code=1, reason="Error", message="a\nb\nc\n測試工作：依設定以失敗結束\n")))]
    got = make_backend(core=FakeCore(pods=[p]), batch=batch).get("j7")
    assert got.message == "工作執行失敗：容器以錯誤結束（容器結束碼 1；最後的紀錄：b／c／測試工作：依設定以失敗結束）"
    assert "BackoffLimitExceeded" not in got.message
    assert failure_text("DeadlineExceeded") == "超過執行時限"
    assert failure_text("Weird") == "工作執行失敗（原因代碼 Weird）"
