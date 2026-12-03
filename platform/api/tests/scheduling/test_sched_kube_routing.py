"""路由檢查（招標九-4）：Kubernetes 後端讀平台服務與工作 Pod 的宣告池、實際 nodeSelector 與節點。"""
from types import SimpleNamespace as NS

from kubernetes.client import (V1Deployment, V1DeploymentSpec, V1LabelSelector, V1ObjectMeta, V1Pod, V1PodSpec,
                               V1PodStatus, V1PodTemplateSpec, V1StatefulSet, V1StatefulSetSpec)

from tests.scheduling.test_sched_kube import FakeBatch, FakeCustom, node
from app.scheduling.kube import KubernetesJobBackend


def _pod(name, labels, selector_pool, node_name, phase="Running"):
    return V1Pod(metadata=V1ObjectMeta(name=name, labels=labels),
                 spec=V1PodSpec(containers=[], node_selector={"platform/pool": selector_pool}, node_name=node_name),
                 status=V1PodStatus(phase=phase))


def _template(pool):
    return V1PodTemplateSpec(spec=V1PodSpec(containers=[], node_selector={"platform/pool": pool}))


class Core:
    def __init__(self):
        self.calls = []

    def list_node(self, **kw):
        return NS(items=[node("maies", "gpu-shared")])

    def list_namespaced_pod(self, namespace, label_selector=None, **kw):
        self.calls.append((namespace, label_selector))
        if namespace == "ai-platform":
            return NS(items=[_pod("api-1", {"app": "api"}, "gpu-shared", "maies"),
                             _pod("postgres-0", {"app": "postgres"}, "gpu-shared", "maies")])
        return NS(items=[_pod("job-101-a-x", {"job-name": "job-101-a", "platform/job-id": "101",
                                              "platform/pool": "cpu-data"}, "gpu-shared", "maies", "Succeeded")])


class Apps:
    def list_namespaced_deployment(self, namespace):
        return NS(items=[V1Deployment(metadata=V1ObjectMeta(name="api"), spec=V1DeploymentSpec(
            selector=V1LabelSelector(match_labels={"app": "api"}), template=_template("cpu-web")))])

    def list_namespaced_stateful_set(self, namespace):
        return NS(items=[V1StatefulSet(metadata=V1ObjectMeta(name="postgres"), spec=V1StatefulSetSpec(
            service_name="postgres", selector=V1LabelSelector(match_labels={"app": "postgres"}),
            template=_template("cpu-web")))])


def test_placements_read_declared_and_actual_pool(monkeypatch):
    monkeypatch.setenv("PLATFORM_NAMESPACE", "ai-platform")
    core = Core()
    b = KubernetesJobBackend(core=core, batch=FakeBatch(), custom=FakeCustom(), apps=Apps(),
                             namespace="platform-jobs", image="busybox")
    rows = {p.workload: p for p in b.placements()}
    assert rows["api"].kind == "Deployment" and rows["api"].declared_pool == "cpu-web"
    assert rows["api"].pod_pool == "gpu-shared" and rows["api"].node == "maies"
    assert rows["postgres"].kind == "StatefulSet"
    job = rows["job-101-a"]
    assert job.kind == "Job" and job.declared_pool == "cpu-data" and job.phase == "Succeeded"
    assert ("platform-jobs", "platform/job-id") in core.calls
