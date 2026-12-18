"""Kubernetes 後端：平台送出的每個工作都是一個由 Kueue 管理的 batch/v1 Job。

- Job 以 suspend=true 建立並帶 `kueue.x-k8s.io/queue-name`，由 Kueue 依 ClusterQueue 配額放行。
- Job 與 Pod 都帶平台標籤（project-id、job-id、training-id、user），GPU Dashboard 只讀這些標籤。
- Mac（kind）上的 GPU 是假的：節點以 status patch 宣告 `nvidia.com/gpu`，GPU 編號依開始時間推算；
  甲方環境改由 NVIDIA device plugin／DCGM 提供實際對應。
- 共享池固定在指定實體卡（GPU_SHARED_DEVICES，正式機單節點 3 張卡：GPU 0 切份共享、GPU 1–2 整張獨占）：
  NVIDIA device plugin 不能只切部分卡、也不能改資源名稱，所以 plugin 只管獨占的卡（`nvidia.com/gpu` 整張），
  共享卡改以自訂資源 `platform/gpu-shared` 計份（節點 status patch），容器以 NVIDIA_VISIBLE_DEVICES 指到共享卡。
- 調整順序與暫存：ClusterQueue 是 StrictFIFO、沒有優先權，Kueue 依 Workload 建立時間放行。
  所以「移到後面」＝刪掉還在等待（suspend）的 Job，以新名稱照原定義重建（新的建立時間排在最後）。
  刪除時帶 resourceVersion 前置條件：Job 一旦被 Kueue 放行（解除 suspend）就刪不掉，不會誤刪即將執行的工作。
- GPU 區塊（docs/specs/gpu-ticket-vram.md 9.3，2026-12-15 起）：GPU 工作不再要求 nvidia.com/gpu。
  獨佔池要 platform/gpu-block × 塊數、共享池要 platform/vram-mib × VRAM＋platform/gpu-shared × 1（節點 status patch 宣告）；
  Kueue 保留配額後由放行前檢查（placement.py）選區塊，Pod 註記帶區塊與卡的 UUID，容器以 downward API 讀成
  NVIDIA_VISIBLE_DEVICES、PLATFORM_GPU_BLOCKS、PLATFORM_VRAM_LIMIT_MIB。節點以 platform/gpu-exclusive、
  platform/gpu-shared 標籤選（單節點兩者皆有），不再用 platform/pool。
"""
import copy
import json
import os
import threading
import logging
import time
from collections import defaultdict
from collections.abc import Callable
from dataclasses import dataclass, replace
from datetime import datetime, timezone

from app.scheduling.backend import (LABEL_GPU_PHYSICAL, LABEL_GPU_PRODUCT, LABEL_GPU_SOURCE, LABEL_POOL, Allocation, BackendJob, GpuCard, JobSpec, NodeInfo,
                                    NotWaiting, PartialReorder, Placement, slot_position)
from app.scheduling.capacity import EXCLUSIVE, SHARED, Card, Layout, cards_from_env
from app.scheduling.placement import (ANN_BLOCKS, ANN_DEVICES, ANN_GPU_COUNT, ANN_VRAM, ANN_VRAM_LIMIT,
                                      PLACEMENT_ANNOTATIONS, RES_BLOCK, RES_SHARED, RES_VRAM, PlacementController)
from app.scheduling.states import JobStatus

GPU = "nvidia.com/gpu"
QUEUE_LABEL = "kueue.x-k8s.io/queue-name"
KUEUE_GROUP, KUEUE_VERSION = "kueue.x-k8s.io", "v1beta2"
# Kueue 以 Workload 建立時間（秒級）排序；同一秒送出的工作可能被視為平手而亂序，
# 所以同一佇列的相鄰提交至少間隔這麼久，確保 FIFO 與提交順序一致。
SAME_QUEUE_GAP_SECONDS = 1.05
# Job controller 產生的標籤與 selector：重建時要拿掉，否則新 Job 會被拒絕（selector 對不上新的 uid）
GENERATED_LABELS = frozenset({"controller-uid", "job-name", "batch.kubernetes.io/controller-uid",
                              "batch.kubernetes.io/job-name"})
# 真 GPU 節點（platform/gpu-source=device-plugin）的時間片設定：platform/deploy/kind/gpu/ 的 ConfigMap 與 DaemonSet
DEVICE_PLUGIN_CONFIG = "kube-system/nvdp-config"
DEVICE_PLUGIN_DAEMONSET = "kube-system/nvidia-device-plugin-daemonset"
DEVICE_PLUGIN_CONFIG_KEY = "config.yaml"
REPLICAS_ANNOTATION = "platform/time-slice-replicas"
SHARED_RESOURCE_DEFAULT = "platform/gpu-shared"
# GPU 區塊：節點標籤（有獨佔／共享區塊的節點，ResourceFlavor 的 nodeLabels）與節點註記（自訂資源容量，kubelet 清掉時補回）
LABEL_NODE_EXCLUSIVE = "platform/gpu-exclusive"
LABEL_NODE_SHARED = "platform/gpu-shared"
NODE_SELECTOR_BY_POOL = {EXCLUSIVE: LABEL_NODE_EXCLUSIVE, SHARED: LABEL_NODE_SHARED}
CAPACITY_ANNOTATION = "platform/gpu-capacity"
BLOCK_RESOURCES = (RES_BLOCK, RES_VRAM, RES_SHARED)
# 沒有 GPU_CARDS 時（kind 假 GPU）每張卡的總量；與正式機 RTX PRO 6000 相同，畫面數字才一致
FAKE_GPU_MIB = 97887
# 用量代理（platform/gpu-usage-agent）：headless Service，每個 GPU 節點一個 Pod，各自回報本機的用量
GPU_USAGE_AGENT_URL = "http://gpu-usage-agent.monitoring.svc.cluster.local:9411"

log = logging.getLogger(__name__)


@dataclass(frozen=True)
class PinnedShared:
    """共享池固定在哪些實體卡（UUID）、以哪個自訂資源計份。"""
    resource: str
    devices: tuple[str, ...]

    @classmethod
    def from_env(cls, env=os.environ) -> "PinnedShared | None":
        devices = tuple(d.strip() for d in env.get("GPU_SHARED_DEVICES", "").split(",") if d.strip())
        if not devices:
            return None
        return cls(resource=env.get("GPU_SHARED_RESOURCE", "").strip() or SHARED_RESOURCE_DEFAULT, devices=devices)

    def uses(self, spec: JobSpec) -> bool:
        return bool(spec.gpus) and spec.pool == "gpu-shared"

_serializer = None


def _as_dict(obj) -> dict:
    global _serializer
    if isinstance(obj, dict):
        return copy.deepcopy(obj)
    if _serializer is None:
        from kubernetes.client import ApiClient
        _serializer = ApiClient()
    return _serializer.sanitize_for_serialization(obj)


def portable_manifest(job) -> dict:
    """把讀回來的 Job 變成可以重新建立的定義：去掉伺服器設定的中繼資料、狀態、自動產生的 selector 與標籤。
    平台標籤（platform/job-id 等）與 Kueue 佇列標籤保留，GPU Dashboard 與訓練同步不受影響。"""
    data = _as_dict(job)
    meta = data.get("metadata") or {}
    spec = copy.deepcopy(data["spec"])
    spec.pop("selector", None)
    spec.pop("manualSelector", None)
    spec["suspend"] = True
    template_meta = spec.setdefault("template", {}).setdefault("metadata", {})
    template_meta.pop("creationTimestamp", None)
    template_meta["labels"] = {k: v for k, v in (template_meta.get("labels") or {}).items()
                               if k not in GENERATED_LABELS}
    # 放行時 podSetUpdates 加的區塊註記：重建的工作還沒放行，要拿掉（Kueue 不接受 podSetUpdates 改既有的鍵）
    annotations = {k: v for k, v in (template_meta.get("annotations") or {}).items()
                   if k not in PLACEMENT_ANNOTATIONS}
    if annotations:
        template_meta["annotations"] = annotations
    else:
        template_meta.pop("annotations", None)
    out_meta = {"labels": {k: v for k, v in (meta.get("labels") or {}).items() if k not in GENERATED_LABELS}}
    if meta.get("annotations"):
        out_meta["annotations"] = dict(meta["annotations"])
    return {"apiVersion": "batch/v1", "kind": "Job", "metadata": out_meta, "spec": spec}


def _finished(job) -> bool:
    return any(c.status == "True" and c.type in ("Complete", "Failed")
               for c in ((job.status.conditions or []) if job.status else []))


def is_waiting(job) -> bool:
    """還在佇列裡等待：Job 仍是 suspend（Kueue 尚未放行）且沒有結束。"""
    return bool(job.spec.suspend) and not _finished(job)


def _workload_pod(spec: JobSpec, tolerations: list, gpu: dict, env: list[dict], node_selector: dict) -> dict:
    """真實工作的 Pod：不掛 ServiceAccount token、不注入叢集服務的環境變數、以非 root 執行。
    容器拿到的只有 spec.env（由提交者列舉）與平台的 GPU 變數，所以不會帶到任何平台憑證。"""
    limits = {"memory": f"{spec.memory_mb}Mi"} | ({"cpu": spec.cpu_limit} if spec.cpu_limit else {}) | gpu
    requests = {"cpu": spec.cpu_request, "memory": f"{max(spec.memory_mb // 2, 64)}Mi"} | gpu
    return {
        "restartPolicy": "Never",
        "automountServiceAccountToken": False,
        "enableServiceLinks": False,
        "nodeSelector": node_selector,
        "tolerations": tolerations,
        "terminationGracePeriodSeconds": 5,
        "securityContext": {"runAsNonRoot": True, "runAsUser": 10001, "runAsGroup": 10001, "fsGroup": 10001},
        "containers": [{
            "name": "job", "image": spec.image, "imagePullPolicy": "IfNotPresent",
            "command": list(spec.command),
            "terminationMessagePolicy": "FallbackToLogsOnError",   # 失敗時把最後幾行紀錄帶進工作訊息
            "env": env,
            "resources": {"requests": requests, "limits": limits},
            "securityContext": {"allowPrivilegeEscalation": False, "capabilities": {"drop": ["ALL"]}},
            "volumeMounts": [{"name": "work", "mountPath": "/work"}],
        }],
        "volumes": [{"name": "work", "emptyDir": {}}],
    }


def _env(env, extra) -> list[dict]:
    """extra（平台設定的變數，值或 valueFrom）覆蓋同名變數：GPU 卡與上限不能被工作自己的設定改掉。"""
    extra = [e if isinstance(e, dict) else {"name": e[0], "value": e[1]} for e in extra]
    names = {e["name"] for e in extra}
    return [{"name": k, "value": v} for k, v in env if k not in names] + extra


def _annotation_env(name: str, annotation: str) -> dict:
    return {"name": name, "valueFrom": {"fieldRef": {"fieldPath": f"metadata.annotations['{annotation}']"}}}


# 放行時才知道區塊與卡：Pod 註記（placement.py 的 podSetUpdates）經 downward API 給容器
GPU_ENV = (
    _annotation_env("NVIDIA_VISIBLE_DEVICES", ANN_DEVICES),
    _annotation_env("PLATFORM_GPU_BLOCKS", ANN_BLOCKS),
    _annotation_env("PLATFORM_VRAM_LIMIT_MIB", ANN_VRAM_LIMIT),
    {"name": "NVIDIA_DRIVER_CAPABILITIES", "value": "compute,utility"},
)


def gpu_count(spec: JobSpec) -> int:
    """JobSpec.gpu_count（區塊數）；舊的呼叫端只給 gpus。"""
    return int(getattr(spec, "gpu_count", 0) or spec.gpus or 0)


def _gpu_parts(spec: JobSpec) -> tuple[dict, list, dict, dict]:
    """GPU 工作的（資源請求、環境變數、nodeSelector、Pod 註記）。CPU 工作：資源與註記空、nodeSelector 用 platform/pool。"""
    count = gpu_count(spec)
    if not count or spec.pool not in NODE_SELECTOR_BY_POOL:
        return {}, [], {LABEL_POOL: spec.pool}, {}
    vram = int(getattr(spec, "vram_mib", 0) or 0)
    if spec.pool == EXCLUSIVE:
        resources = {RES_BLOCK: str(count)}
    else:
        count = 1   # 共享池一件工作只放在一個區塊
        resources = {RES_SHARED: "1"} | ({RES_VRAM: str(vram)} if vram > 0 else {})
    annotations = {ANN_GPU_COUNT: str(count), ANN_VRAM: str(vram)}
    return resources, list(GPU_ENV), {NODE_SELECTOR_BY_POOL[spec.pool]: "true"}, annotations


def build_job_manifest(spec: JobSpec, *, namespace: str, image: str, pinned: "PinnedShared | None" = None) -> dict:
    """pinned 保留參數相容（2026-12-15 起 GPU 改用區塊，不再使用）。"""
    gpu, gpu_env, node_selector, annotations = _gpu_parts(spec)
    tolerations = [{"key": GPU, "operator": "Exists", "effect": "NoSchedule"}] if gpu else []
    template_meta = {"labels": dict(spec.labels) | {LABEL_POOL: spec.pool}}
    if annotations:
        template_meta["annotations"] = annotations
    if spec.command:
        job_spec = {"suspend": True, "backoffLimit": 0, "ttlSecondsAfterFinished": 86400,
                    "template": {"metadata": template_meta,
                                 "spec": _workload_pod(spec, tolerations, gpu, _env(spec.env, gpu_env),
                                                       node_selector)}}
        if spec.timeout_seconds:
            job_spec["activeDeadlineSeconds"] = spec.timeout_seconds
        return {"apiVersion": "batch/v1", "kind": "Job",
                "metadata": {"name": spec.name, "namespace": namespace,
                             "labels": dict(spec.labels) | {QUEUE_LABEL: spec.queue, LABEL_POOL: spec.pool}},
                "spec": job_spec}
    # 假工作：在記憶體型 emptyDir 寫入 memory_mb 的資料（算進 Pod 記憶體），睡 duration 秒，再以 0 或 1 結束
    script = (f"dd if=/dev/zero of=/scratch/alloc bs=1M count={spec.memory_mb} 2>/dev/null; "
              f"sleep {spec.duration_seconds}; "
              + ("echo '測試工作：依設定以失敗結束' >&2; exit 1" if spec.fail else "exit 0"))
    requests = {"cpu": spec.cpu_request, "memory": f"{spec.memory_mb + 16}Mi"} | gpu
    limits = {"memory": f"{max(spec.memory_mb + 48, spec.memory_limit_mb or 0)}Mi"} | gpu
    if spec.cpu_limit:
        limits["cpu"] = spec.cpu_limit
    job_spec = {
        "suspend": True,
        "backoffLimit": 0,
        "ttlSecondsAfterFinished": 86400,
        "template": {
            "metadata": template_meta,
            "spec": {
                "restartPolicy": "Never",
                "nodeSelector": node_selector,
                "tolerations": tolerations,
                "terminationGracePeriodSeconds": 1,
                "containers": [{
                    "name": "job", "image": image, "command": ["sh", "-c", script],
                    "terminationMessagePolicy": "FallbackToLogsOnError",
                    "env": _env((), gpu_env),
                    "resources": {"requests": requests, "limits": limits},
                    "volumeMounts": [{"name": "scratch", "mountPath": "/scratch"}],
                }],
                "volumes": [{"name": "scratch",
                             "emptyDir": {"medium": "Memory", "sizeLimit": f"{spec.memory_mb + 8}Mi"}}],
            },
        },
    }
    if spec.timeout_seconds:
        job_spec["activeDeadlineSeconds"] = spec.timeout_seconds
    return {
        "apiVersion": "batch/v1", "kind": "Job",
        "metadata": {"name": spec.name, "namespace": namespace,
                     "labels": dict(spec.labels) | {QUEUE_LABEL: spec.queue, LABEL_POOL: spec.pool}},
        "spec": job_spec,
    }


def job_times(job, pods) -> tuple["datetime | None", "datetime | None"]:
    """叢集實際的開始與結束時間。開始＝最早的容器啟動時間（Kueue 放行、映像拉完之後，與「執行中」一致），
    沒有容器狀態時用 Pod 的 start_time；結束＝Job 的 completion_time 或 Failed 條件的時間，沒有就用容器結束時間。"""
    starts, ends = [], []
    for p in pods:
        statuses = (p.status.container_statuses or []) if p.status else []
        for c in statuses:
            state = c.state
            if state and state.running and state.running.started_at:
                starts.append(state.running.started_at)
            if state and state.terminated:
                if state.terminated.started_at:
                    starts.append(state.terminated.started_at)
                if state.terminated.finished_at:
                    ends.append(state.terminated.finished_at)
        if not statuses and p.status and p.status.start_time:
            starts.append(p.status.start_time)
    status = job.status
    finished = status.completion_time if status else None
    if finished is None and status:
        failed = [c.last_transition_time for c in (status.conditions or [])
                  if c.type == "Failed" and c.status == "True" and c.last_transition_time]
        finished = failed[0] if failed else None
    if finished is None and ends and job_state(job)[0] in (JobStatus.SUCCEEDED, JobStatus.FAILED):
        finished = max(ends)
    return (min(starts) if starts else None), finished


def job_state(job) -> tuple[JobStatus, str]:
    status = job.status
    for cond in (status.conditions or []) if status else []:
        if cond.status != "True":
            continue
        if cond.type == "Complete":
            return JobStatus.SUCCEEDED, ""
        if cond.type == "Failed":
            return JobStatus.FAILED, failure_text(cond.reason)
    if job.spec.suspend:
        return JobStatus.QUEUED, ""
    # Kueue 已放行但容器還沒起來（拉映像、排程中）仍算排隊；有 Pod ready 才算執行
    if status and (status.ready or 0) >= 1:
        return JobStatus.RUNNING, ""
    return JobStatus.QUEUED, ""


# Kubernetes Job 失敗原因代碼 → 中文說明（smoke G5-10：不要讓使用者看到 BackoffLimitExceeded）
FAILURE_REASONS = {
    "BackoffLimitExceeded": "工作執行失敗：容器以錯誤結束",
    "DeadlineExceeded": "超過執行時限",
    "PodFailurePolicy": "工作執行失敗：符合失敗規則，不再重試",
    "MaxFailedIndexesExceeded": "工作執行失敗：失敗的子工作超過上限",
    "FailedIndexes": "工作執行失敗：部分子工作失敗",
}


def failure_text(reason: str | None) -> str:
    if reason in FAILURE_REASONS:
        return FAILURE_REASONS[reason]
    return f"工作執行失敗（原因代碼 {reason}）" if reason else "工作執行失敗"


def failure_detail(pods, *, max_lines: int = 3, max_chars: int = 240) -> str:
    """失敗 Pod 的容器結束碼與最後幾行紀錄（容器 terminationMessagePolicy＝FallbackToLogsOnError 時，
    terminated.message 是紀錄的最後部分；不另外讀 log，不需要 pods/log 權限）。沒有資訊時回空字串。"""
    for pod in pods or []:
        statuses = (pod.status.container_statuses or []) if pod.status else []
        for cs in statuses:
            for st in (cs.state, cs.last_state):
                t = getattr(st, "terminated", None) if st is not None else None
                if t is None or (t.exit_code or 0) == 0:
                    continue
                parts = [f"容器結束碼 {t.exit_code}"]
                if t.reason and t.reason not in ("Error", "Completed"):
                    parts[0] += f"（{t.reason}）"
                lines = [ln.strip() for ln in (t.message or "").splitlines() if ln.strip()][-max_lines:]
                if lines:
                    tail = "／".join(lines)
                    if len(tail) > max_chars:
                        tail = "…" + tail[-max_chars:]
                    parts.append(f"最後的紀錄：{tail}")
                return "；".join(parts)
    return ""


OOM_MESSAGE = "記憶體不足（OOMKilled），請調低影像尺寸或批次大小"


def oom_killed(pods) -> bool:
    """任何一個 Pod 的容器因超過記憶體上限被系統結束（OOMKilled）。"""
    for pod in pods or []:
        statuses = (pod.status.container_statuses or []) if pod.status else []
        for cs in statuses:
            for st in (cs.state, cs.last_state):
                terminated = getattr(st, "terminated", None) if st is not None else None
                if terminated is not None and terminated.reason == "OOMKilled":
                    return True
    return False


# 卡住的工作（2026-12-18）：Kueue 已放行、容器卻一直起不來，或需求永遠放不進佇列。原本這些工作會一直顯示
# 「排隊中」、kubelet 不停重拉映像，看起來像無限重試。超過下列時間就由平台標為失敗、刪除 Job（service.sync_job）。
# 只看錯誤狀態；ContainerCreating（第一次拉大型 GPU 映像可能超過 5 分鐘）不算卡住。時間以 Pod 建立時間計，
# 不靠記憶體裡的計時，API 多副本或重新啟動都一樣。
STUCK_WAIT_SECONDS = {
    "ErrImageNeverPull": 60,          # 映像不在節點上、又設定不拉：不會自己好
    "InvalidImageName": 60,
    "ErrImagePull": 300,
    "ImagePullBackOff": 300,
    "CreateContainerConfigError": 300,
    "CreateContainerError": 300,
}
STUCK_CODES = {"ErrImageNeverPull": "image", "InvalidImageName": "image", "ErrImagePull": "image",
               "ImagePullBackOff": "image", "CreateContainerConfigError": "container_config",
               "CreateContainerError": "container_config"}
UNSCHEDULABLE_SECONDS = 600


def _age_seconds(pod, now: datetime) -> float:
    created = pod.metadata.creation_timestamp if pod.metadata else None
    if created is None:
        return 0.0
    if created.tzinfo is None:
        created = created.replace(tzinfo=timezone.utc)
    return (now - created).total_seconds()


def stuck_problem(pods, now: datetime | None = None) -> tuple[str, str] | None:
    """已放行的工作卡在無法啟動：回傳（原因代碼, 給使用者的訊息）；沒有卡住回 None。"""
    now = now or datetime.now(timezone.utc)
    for pod in pods or []:
        age = _age_seconds(pod, now)
        statuses = (pod.status.container_statuses or []) if pod.status else []
        for cs in statuses:
            waiting = getattr(cs.state, "waiting", None) if cs.state is not None else None
            reason = getattr(waiting, "reason", None) if waiting is not None else None
            if reason in STUCK_WAIT_SECONDS and age >= STUCK_WAIT_SECONDS[reason]:
                detail = (getattr(waiting, "message", None) or "").strip().replace("\n", " ")
                if len(detail) > 200:
                    detail = detail[:200] + "…"
                image = getattr(cs, "image", "") or ""
                what = "工作映像拉不到" if STUCK_CODES[reason] == "image" else "容器設定錯誤"
                text = (f"{what}，容器已 {int(age // 60)} 分鐘無法啟動，平台已停止重試（{reason}"
                        + (f"，映像 {image}" if image else "") + (f"：{detail}" if detail else "") + "）")
                return STUCK_CODES[reason], text
        for cond in (pod.status.conditions or []) if pod.status else []:
            if (cond.type == "PodScheduled" and cond.status == "False" and cond.reason == "Unschedulable"
                    and age >= UNSCHEDULABLE_SECONDS):
                detail = (cond.message or "").strip()[:200]
                return "unschedulable", (f"叢集沒有可以執行這件工作的節點，已等待 {int(age // 60)} 分鐘，平台已停止等待"
                                         + (f"（{detail}）" if detail else ""))
    return None


def never_fits(workloads: list[dict]) -> tuple[str, str] | None:
    """Kueue 判定需求超過佇列的最大容量（request > maximum capacity）：永遠排不進去。"""
    for wl in workloads or []:
        for cond in ((wl.get("status") or {}).get("conditions") or []):
            message = cond.get("message") or ""
            if cond.get("type") == "QuotaReserved" and cond.get("status") == "False" and "maximum capacity" in message:
                return "capacity", f"需求超過佇列上限，永遠排不進去，平台已停止排隊（{message[:240]}）"
    return None


def _qty(value) -> int:
    try:
        return int(str(value))
    except (TypeError, ValueError):
        return 0


def _quantity(value) -> float:
    """Kubernetes 數量字串（"64"、"500m"、"263842344Ki"、"24Gi"）→ 數值；讀不懂回 0。"""
    if value is None:
        return 0.0
    try:
        from kubernetes.utils import parse_quantity
        return float(parse_quantity(str(value)))
    except (ImportError, ValueError, TypeError):
        return 0.0


def node_info(node, shared_resource: str | None = None) -> NodeInfo:
    labels = node.metadata.labels or {}
    ready = any(c.type == "Ready" and c.status == "True" for c in (node.status.conditions or []))
    capacity = node.status.capacity or {}
    allocatable = node.status.allocatable or {}
    shared = _qty(capacity.get(shared_resource)) if shared_resource else 0
    shared_alloc = _qty(allocatable.get(shared_resource)) if shared_resource else 0
    return NodeInfo(name=node.metadata.name, pool=labels.get(LABEL_POOL), ready=ready,
                    gpu_capacity=_qty(capacity.get(GPU)) + shared,
                    gpu_allocatable=_qty(allocatable.get(GPU)) + shared_alloc,
                    gpu_physical=_qty(labels.get(LABEL_GPU_PHYSICAL)),
                    real_gpu=labels.get(LABEL_GPU_SOURCE) == "device-plugin", shared_capacity=shared,
                    gpu_product=labels.get(LABEL_GPU_PRODUCT) or None,
                    cpu_capacity=_quantity(capacity.get("cpu")), cpu_allocatable=_quantity(allocatable.get("cpu")),
                    memory_capacity=int(_quantity(capacity.get("memory"))),
                    memory_allocatable=int(_quantity(allocatable.get("memory"))))


def _pod_gpus(pod, resource: str = GPU) -> int:
    return sum(_qty((c.resources.limits or {}).get(resource)) for c in pod.spec.containers if c.resources)


def _selector_pool(selector: dict | None) -> str | None:
    """Pod 的 nodeSelector 指向哪個池：CPU 工作看 platform/pool；GPU 工作看區塊標籤（platform/gpu-exclusive 等）。"""
    selector = selector or {}
    for pool, label in NODE_SELECTOR_BY_POOL.items():
        if selector.get(label) == "true":
            return pool
    return selector.get(LABEL_POOL)


def _block_selector(selector: dict | None) -> str | None:
    """GPU 區塊工作的 nodeSelector 標籤（platform/gpu-exclusive 或 platform/gpu-shared）；不是區塊工作回 None。"""
    selector = selector or {}
    return next((label for label in NODE_SELECTOR_BY_POOL.values() if selector.get(label) == "true"), None)


def _own_namespace() -> str | None:
    try:
        with open("/var/run/secrets/kubernetes.io/serviceaccount/namespace", encoding="utf-8") as f:
            return f.read().strip() or None
    except OSError:
        return None


def _gpu_node(node) -> bool:
    """有 GPU 的節點：GPU 池（platform/pool）或 platform/gpu-physical／nvidia.com/gpu 有數量。"""
    labels = node.metadata.labels or {}
    capacity = (node.status.capacity or {}) if node.status else {}
    return (labels.get(LABEL_POOL) in (EXCLUSIVE, SHARED) or _qty(labels.get(LABEL_GPU_PHYSICAL)) > 0
            or _qty(capacity.get(GPU)) > 0)


def _has_block_labels(node) -> bool:
    labels = node.metadata.labels or {}
    return LABEL_NODE_EXCLUSIVE in labels or LABEL_NODE_SHARED in labels


def resident_count(layout: Layout) -> int:
    """常駐服務（Ollama、MONAI Label…）的個數：resident_reserve 裡保留量大於 0 的項目。畫面上各占常駐區塊的一份。"""
    if layout.resident_block is None:
        return 0
    return sum(1 for v in layout.settings.resident_reserve.values() if int(v) > 0)


def slots_of(layout: Layout, block) -> int:
    """區塊在 GPU Dashboard 上的份數：獨佔＝1；共享＝同時執行數上限（常駐區塊再加常駐服務的份數）。"""
    if block.pool == EXCLUSIVE:
        return 1
    extra = resident_count(layout) if layout.resident_block and block.id == layout.resident_block.id else 0
    return max(1, layout.settings.max_concurrent_shared) + extra


def block_slots(layout: Layout) -> tuple[dict[int, int], dict[int, int], dict[str, int]]:
    """（每張卡的份數、每張卡常駐服務占的份數、每個區塊的工作從第幾份開始）。
    同一張卡上常駐區塊排最前面（常駐服務占它的前幾份，與舊畫面「常駐在前」一致），其餘區塊依號碼。"""
    slots: dict[int, int] = defaultdict(int)
    reserved: dict[int, int] = defaultdict(int)
    offset: dict[str, int] = {}
    resident = layout.resident_block
    for space in layout.cards:
        index = space.card.index
        on_card = sorted((b for b in layout.blocks if b.card.index == index),
                         key=lambda b: (not (resident is not None and b.id == resident.id), b.number))
        for b in on_card:
            start = slots[index]
            if resident is not None and b.id == resident.id:
                reserved[index] = resident_count(layout)
                start += reserved[index]
            offset[b.id] = start
            slots[index] += slots_of(layout, b)
    return dict(slots), dict(reserved), offset


def _query_usage_agents(url: str, timeout: float = 2.0) -> list[dict]:
    """查每個用量代理（headless Service 解析出所有 Pod IP）的 GET /usage。讀不到的節點略過。"""
    import socket
    import urllib.request
    from urllib.parse import urlsplit

    parts = urlsplit(url)
    host, port = parts.hostname or "", parts.port or 80
    try:
        addrs = sorted({a[4][0] for a in socket.getaddrinfo(host, port, type=socket.SOCK_STREAM)})
    except OSError:
        return []
    rows: list[dict] = []
    for addr in addrs:
        target = f"{parts.scheme or 'http'}://{'[' + addr + ']' if ':' in addr else addr}:{port}/usage"
        try:
            with urllib.request.urlopen(target, timeout=timeout) as resp:    # noqa: S310 —— 叢集內固定網址
                data = json.loads(resp.read().decode("utf-8") or "[]")
        except (OSError, ValueError):
            log.debug("GPU 用量代理 %s 讀取失敗", target, exc_info=True)
            continue
        rows.extend(r for r in data if isinstance(r, dict))
    return rows


class KubernetesJobBackend:
    def __init__(self, *, core, batch, custom, namespace: str, image: str, shared_reserved: int = 0,
                 clock: Callable[[], float] = time.monotonic, sleep: Callable[[float], None] = time.sleep,
                 apps=None, gpu_plugin_config: str = DEVICE_PLUGIN_CONFIG,
                 gpu_plugin_daemonset: str = DEVICE_PLUGIN_DAEMONSET, pinned: PinnedShared | None = None):
        self.core, self.batch, self.custom, self.apps = core, batch, custom, apps
        # 共享池固定在指定實體卡（GPU_SHARED_DEVICES）；None＝原本的做法（device plugin time-slicing 全部的卡）
        self.pinned = pinned
        # 真 GPU 節點的時間片份數：NVIDIA device plugin 的設定 ConfigMap 與 DaemonSet（<namespace>/<名稱>）
        self.gpu_plugin_config, self.gpu_plugin_daemonset = gpu_plugin_config, gpu_plugin_daemonset
        self.namespace, self.image = namespace, image
        # 共享池裡不經 Kueue 的常駐服務（正式環境的 Ollama、MONAI Label）占用的份數，從配額扣掉
        self.shared_reserved = shared_reserved
        self._clock, self._sleep = clock, sleep
        self._last_submit: dict[str, float] = {}
        self._lock = threading.RLock()
        # 平台服務所在的命名空間（路由檢查用）；叢集內以 ServiceAccount 的命名空間為準
        self.platform_namespace = os.environ.get("PLATFORM_NAMESPACE") or _own_namespace() or "ai-platform"
        # GPU 區塊：configure_capacity 記住的配置（放行時選區塊用）與放行前檢查
        self._layout: Layout | None = None
        self._layout_missing_logged = False
        self.placement = PlacementController(custom=custom, core=core, namespace=namespace)
        self.gpu_usage_agent_url = os.environ.get("GPU_USAGE_AGENT_URL", GPU_USAGE_AGENT_URL)

    @classmethod
    def from_env(cls) -> "KubernetesJobBackend":
        from kubernetes import client, config

        try:
            config.load_incluster_config()
        except config.ConfigException:
            config.load_kube_config(context=os.environ.get("KUBE_CONTEXT") or None)
        return cls(core=client.CoreV1Api(), batch=client.BatchV1Api(), custom=client.CustomObjectsApi(),
                   apps=client.AppsV1Api(),
                   namespace=os.environ.get("JOB_NAMESPACE", "platform-jobs"),
                   image=os.environ.get("JOB_IMAGE", "busybox:1.36"),
                   shared_reserved=int(os.environ.get("GPU_SHARED_RESERVED", "0")),
                   gpu_plugin_config=os.environ.get("GPU_PLUGIN_CONFIG", DEVICE_PLUGIN_CONFIG),
                   gpu_plugin_daemonset=os.environ.get("GPU_PLUGIN_DAEMONSET", DEVICE_PLUGIN_DAEMONSET),
                   pinned=PinnedShared.from_env())

    # --- JobBackend ---
    def submit(self, spec: JobSpec) -> None:
        self._create(spec.queue, build_job_manifest(spec, namespace=self.namespace, image=self.image))

    def _create(self, queue: str, manifest: dict) -> None:
        with self._lock:
            last = self._last_submit.get(queue)
            if last is not None:
                wait = SAME_QUEUE_GAP_SECONDS - (self._clock() - last)
                if wait > 0:
                    self._sleep(wait)
            self.batch.create_namespaced_job(self.namespace, manifest)
            self._last_submit[queue] = self._clock()

    def get(self, name: str) -> BackendJob | None:
        from kubernetes.client.exceptions import ApiException

        try:
            job = self.batch.read_namespaced_job(name, self.namespace)
        except ApiException as exc:
            if exc.status == 404:
                return None
            raise
        state, message = job_state(job)
        pods = self.core.list_namespaced_pod(self.namespace, label_selector=f"job-name={name}").items
        if state == JobStatus.FAILED and oom_killed(pods):
            message = OOM_MESSAGE
        elif state == JobStatus.FAILED and (detail := failure_detail(pods)):
            message = f"{message}（{detail}）"
        node = next((p.spec.node_name for p in pods if p.spec and p.spec.node_name), None)
        started, finished = job_times(job, pods)
        problem = None
        if state == JobStatus.QUEUED:
            problem = self._never_fits(job) if job.spec.suspend else stuck_problem(pods)
        return BackendJob(state=state, node=node, message=message, started_at=started, finished_at=finished,
                          waiting=is_waiting(job), problem_code=problem[0] if problem else "",
                          problem=problem[1] if problem else "")

    def _never_fits(self, job) -> tuple[str, str] | None:
        """佇列裡等待的工作：讀 Kueue Workload（以 job-uid 標籤找），需求超過佇列最大容量時回報。讀不到時不判斷。"""
        uid = job.metadata.uid if job.metadata else None
        if not uid:
            return None
        try:
            body = self.custom.list_namespaced_custom_object(
                KUEUE_GROUP, KUEUE_VERSION, self.namespace, "workloads",
                label_selector=f"kueue.x-k8s.io/job-uid={uid}")
        except Exception:  # noqa: BLE001  沒有 Kueue 或暫時讀不到：下一輪再看
            return None
        return never_fits(body.get("items") or [])

    def cancel(self, name: str) -> None:
        from kubernetes.client.exceptions import ApiException

        try:
            self.batch.delete_namespaced_job(name, self.namespace, propagation_policy="Background")
        except ApiException as exc:
            if exc.status != 404:
                raise

    def _node_usage(self) -> dict[str, tuple[float, int]]:
        """metrics-server 的節點即時用量（CPU 核心數、記憶體位元組）；沒有 metrics-server 或沒權限時回空。"""
        try:
            body = self.custom.list_cluster_custom_object("metrics.k8s.io", "v1beta1", "nodes")
        except Exception:      # noqa: BLE001 —— 用量只是顯示用，讀不到不影響節點清單
            return {}
        out = {}
        for item in body.get("items", []):
            usage = item.get("usage") or {}
            out[item["metadata"]["name"]] = (_quantity(usage.get("cpu")), int(_quantity(usage.get("memory"))))
        return out

    def nodes(self) -> list[NodeInfo]:
        layout = self._layout
        resource = self.pinned.resource if self.pinned and layout is None else None
        usage = self._node_usage()
        infos = [node_info(n, resource) for n in self.core.list_node().items]
        infos = [replace(i, cpu_usage=usage[i.name][0], memory_usage=usage[i.name][1]) if i.name in usage else i
                 for i in infos]
        if layout is not None:
            return [self._with_blocks(i, layout) for i in infos]
        if self.pinned:
            return [self._with_layout(i) for i in infos]
        # 常駐服務的份數依節點名稱順序算在有真 GPU 的節點上（單節點部署就是那一台）
        left, out = self.shared_reserved, []
        for info in sorted(infos, key=lambda i: i.name):
            take = min(left, info.gpu_allocatable) if info.real_gpu else 0
            left -= take
            out.append(replace(info, gpu_reserved=take) if take else info)
        order = {i.name: k for k, i in enumerate(infos)}
        return sorted(out, key=lambda i: order[i.name])

    def _with_layout(self, info: NodeInfo) -> NodeInfo:
        """共享卡固定時，每張卡的池與份數不同：GPU 0…（共享卡）各分到時間片份數，常駐服務占用的份數排在前面；
        其餘實體卡整張給獨占池。單節點部署，常駐份數（GPU_SHARED_RESERVED）都算在這個節點。"""
        shared_cards = len(self.pinned.devices)
        if not info.shared_capacity or not shared_cards:
            return info
        per, extra = divmod(info.shared_capacity, shared_cards)
        reserved, cards = self.shared_reserved, []
        for i in range(shared_cards):
            slots = per + (1 if i < extra else 0)
            take = min(reserved, slots)
            reserved -= take
            cards.append(GpuCard(index=i, pool="gpu-shared", slots=slots, reserved=take))
        for k in range(max(0, info.gpu_physical - shared_cards)):
            cards.append(GpuCard(index=shared_cards + k, pool="gpu-exclusive", slots=1))
        return replace(info, gpus=tuple(cards), gpu_reserved=sum(c.reserved for c in cards))

    @staticmethod
    def _with_blocks(info: NodeInfo, layout: Layout) -> NodeInfo:
        """區塊模式：實體卡＝layout 裡所在節點是這台的卡（GPU_CARDS，不把區塊算成卡），每張卡的份數見 block_slots。
        nvidia.com/gpu（device plugin time-slicing）與 platform/gpu-physical 標籤都不再用來算卡與份數。"""
        slots, reserved, _ = block_slots(layout)
        cards = []
        for space in sorted((c for c in layout.cards if c.card.node == info.name), key=lambda c: c.card.index):
            index = space.card.index
            pools = {b.pool for b in layout.blocks if b.card.index == index}
            pool = SHARED if SHARED in pools else EXCLUSIVE if pools else (info.pool or "")
            cards.append(GpuCard(index=index, pool=pool, slots=slots.get(index, 0), reserved=reserved.get(index, 0)))
        total = sum(c.slots for c in cards)
        shared = sum(slots_of(layout, b) for b in layout.shared if b.card.node == info.name)
        return replace(info, gpu_physical=len(cards), gpu_capacity=total, gpu_allocatable=total, gpus=tuple(cards),
                       gpu_reserved=sum(c.reserved for c in cards), shared_capacity=shared)

    def queue_usage(self) -> dict[str, dict]:
        """各 ClusterQueue 的配額（spec nominalQuota）與已放行工作的用量（status.flavorsUsage）。只讀。"""
        names = {"cpu": "cpu", "memory": "memory", GPU: "gpu"}
        out: dict[str, dict] = {}
        body = self.custom.list_cluster_custom_object(KUEUE_GROUP, KUEUE_VERSION, "clusterqueues")
        for cq in body.get("items", []):
            row: dict[str, dict] = {}
            for group in (cq.get("spec") or {}).get("resourceGroups") or []:
                for flavor in group.get("flavors") or []:
                    for r in flavor.get("resources") or []:
                        key = names.get(r.get("name"))
                        if key:
                            row.setdefault(key, {"quota": 0.0, "used": 0.0})["quota"] += _quantity(r.get("nominalQuota"))
            for flavor in (cq.get("status") or {}).get("flavorsUsage") or []:
                for r in flavor.get("resources") or []:
                    key = names.get(r.get("name"))
                    if key:
                        row.setdefault(key, {"quota": 0.0, "used": 0.0})["used"] += _quantity(r.get("total"))
            out[cq["metadata"]["name"]] = row
        return out

    def placements(self) -> list[Placement]:
        """路由檢查：平台服務（PLATFORM_NAMESPACE，預設 ai-platform）的 Deployment／StatefulSet 與工作命名空間的 Job，
        各自宣告的池與 Pod 實際的 nodeSelector、節點。只讀（需要 base/rbac.yaml 的 ai-platform-api-routing Role）。"""
        rows: list[Placement] = []
        ns = self.platform_namespace
        if self.apps is None:
            from kubernetes import client
            self.apps = client.AppsV1Api(getattr(self.core, "api_client", None))
        pods = self.core.list_namespaced_pod(ns).items
        workloads = [("Deployment", d) for d in self.apps.list_namespaced_deployment(ns).items]
        workloads += [("StatefulSet", d) for d in self.apps.list_namespaced_stateful_set(ns).items]
        for kind, w in workloads:
            match = (w.spec.selector.match_labels or {}) if w.spec.selector else {}
            declared = (w.spec.template.spec.node_selector or {}).get(LABEL_POOL)
            for p in pods:
                labels = p.metadata.labels or {}
                if not match or any(labels.get(k) != v for k, v in match.items()):
                    continue
                rows.append(Placement(namespace=ns, kind=kind, workload=w.metadata.name, declared_pool=declared,
                                      pod=p.metadata.name, pod_pool=(p.spec.node_selector or {}).get(LABEL_POOL),
                                      node=p.spec.node_name, phase=(p.status.phase if p.status else "") or ""))
        node_labels: dict[str, dict] | None = None
        for p in self.core.list_namespaced_pod(self.namespace, label_selector="platform/job-id").items:
            labels = p.metadata.labels or {}
            pod_pool = _selector_pool(p.spec.node_selector)
            block_label = _block_selector(p.spec.node_selector)
            if block_label and p.spec.node_name:
                # GPU 區塊工作以 platform/gpu-exclusive／gpu-shared 選節點（單節點兩者皆有），不是 platform/pool；
                # 節點確實有這個標籤＝排對了，以節點的池回報（路由檢查比對節點的 platform/pool）
                if node_labels is None:
                    node_labels = {n.metadata.name: (n.metadata.labels or {}) for n in self.core.list_node().items}
                on = node_labels.get(p.spec.node_name) or {}
                if on.get(block_label) == "true" and on.get(LABEL_POOL):
                    pod_pool = on[LABEL_POOL]
            rows.append(Placement(namespace=self.namespace, kind="Job", workload=labels.get("job-name", p.metadata.name),
                                  declared_pool=labels.get(LABEL_POOL), pod=p.metadata.name,
                                  pod_pool=pod_pool, node=p.spec.node_name,
                                  phase=(p.status.phase if p.status else "") or ""))
        return rows

    def service_workloads(self) -> list:
        """系統監控「服務狀態」：平台命名空間的 Deployment／StatefulSet 期望與就緒副本數（只讀，
        權限同路由檢查的 ai-platform-api-routing Role）。"""
        from app.scheduling.health import ServiceWorkload

        if self.apps is None:
            from kubernetes import client
            self.apps = client.AppsV1Api(getattr(self.core, "api_client", None))
        ns = self.platform_namespace
        out = []
        for kind, items in (("Deployment", self.apps.list_namespaced_deployment(ns).items),
                            ("StatefulSet", self.apps.list_namespaced_stateful_set(ns).items)):
            for w in items:
                desired = w.spec.replicas if w.spec and w.spec.replicas is not None else 1
                ready = (w.status.ready_replicas if w.status else 0) or 0
                out.append(ServiceWorkload(kind=kind, name=w.metadata.name, desired=desired, ready=ready))
        return out

    def list_job_names(self) -> dict[str, float]:
        """工作命名空間裡平台建立的 Job（帶 platform/job-id 標籤）：名稱 → 建立時間（epoch 秒）。
        同步迴圈以此找出資料庫沒有對應工作的孤兒 Job（例如送出後交易回滾）。只讀。"""
        from datetime import datetime

        out: dict[str, float] = {}
        for j in self.batch.list_namespaced_job(self.namespace, label_selector="platform/job-id").items:
            created = j.metadata.creation_timestamp
            if isinstance(created, str):
                created = datetime.fromisoformat(created.replace("Z", "+00:00"))
            out[j.metadata.name] = created.timestamp() if created is not None else 0.0
        return out

    def allocations(self) -> list[Allocation]:
        pods = self.core.list_namespaced_pod(self.namespace, label_selector="platform/job-id",
                                             field_selector="status.phase=Running").items
        if self._layout is not None:
            # 區塊模式：只看帶區塊註記的工作；nvidia.com/gpu 與舊的固定共享卡份數不再用
            return self._block_allocations(pods)
        nodes = {n.name: n for n in self.nodes()}
        shared_resource = self.pinned.resource if self.pinned else None
        rows = []
        by_node = defaultdict(list)
        for p in pods:
            if ANN_BLOCKS in (p.metadata.annotations or {}):
                continue
            uses = _pod_gpus(p) or (shared_resource and _pod_gpus(p, shared_resource))
            if p.status.phase == "Running" and uses and p.spec.node_name in nodes:
                by_node[p.spec.node_name].append(p)
        for node_name, node_pods in by_node.items():
            info = nodes[node_name]
            next_slot = next_shared = 0
            if self.pinned and info.gpus:   # 共享卡前面幾份是常駐服務，工作從後面開始排
                next_shared = sum(c.reserved for c in info.gpus)
            elif not self.pinned:           # 未固定共享卡：常駐服務占前面幾份（GPU_SHARED_RESERVED），工作排在後面
                next_slot = info.gpu_reserved
            for p in sorted(node_pods, key=lambda p: (p.status.start_time is None, p.status.start_time or 0,
                                                      p.metadata.name)):
                labels = p.metadata.labels or {}
                row = dict(node=node_name, job_name=labels.get("job-name", p.metadata.name),
                           labels={k: v for k, v in labels.items() if k.startswith("platform/")})
                if self.pinned:
                    # 共享卡排在前面（GPU 0…），獨占卡接在後面、各一件工作一張卡
                    shared_cards = len(self.pinned.devices)
                    for _ in range(_pod_gpus(p, shared_resource)):
                        gpu_index, time_slice = slot_position(next_shared, shared_cards,
                                                              info.shared_capacity or shared_cards)
                        rows.append(Allocation(gpu_index=gpu_index, slot=time_slice, **row))
                        next_shared += 1
                    for _ in range(_pod_gpus(p)):
                        rows.append(Allocation(gpu_index=shared_cards + next_slot, slot=0, **row))
                        next_slot += 1
                    continue
                for _ in range(_pod_gpus(p)):
                    gpu_index, time_slice = slot_position(next_slot, info.gpu_physical or 1,
                                                          info.gpu_capacity or 1)
                    rows.append(Allocation(gpu_index=gpu_index, slot=time_slice, **row))
                    next_slot += 1
        return rows

    def _block_allocations(self, pods) -> list[Allocation]:
        """區塊工作的卡號＝區塊所在卡（GPU_CARDS 的編號，與 nodes() 的 gpus 一致）；slot＝區塊在那張卡上的份數位置
        （block_slots：常駐服務在前；共享區塊裡的多件工作依開始時間各占一份，不重疊）。沒有配置時不回報。"""
        layout = self._layout
        if layout is None:
            return []
        _, _, offset = block_slots(layout)
        seen: dict[str, int] = defaultdict(int)
        rows = []
        ordered = sorted(pods, key=lambda p: (p.status is None or p.status.start_time is None,
                                              (p.status.start_time if p.status else None) or 0, p.metadata.name))
        for p in ordered:
            ann = p.metadata.annotations or {}
            if ANN_BLOCKS not in ann or (p.status and p.status.phase != "Running"):
                continue
            labels = p.metadata.labels or {}
            for bid in (b.strip() for b in ann[ANN_BLOCKS].split(",") if b.strip()):
                block = layout.block(bid)
                if block is None:
                    continue
                slot = offset.get(bid, 0) + seen[bid]
                if block.pool == SHARED:
                    seen[bid] += 1
                rows.append(Allocation(node=p.spec.node_name or block.card.node, gpu_index=block.card.index,
                                       slot=slot, job_name=labels.get("job-name", p.metadata.name),
                                       labels={k: v for k, v in labels.items() if k.startswith("platform/")}))
        return rows

    def configure_shared(self, replicas: int) -> None:
        # 等同甲方的 NVIDIA time-slicing replicas：節點宣告的 GPU 份數與 ClusterQueue 配額一起改
        if self.pinned:
            self._configure_pinned(replicas)
            return
        shared = [n for n in self.nodes() if n.pool == "gpu-shared"]
        if any(n.real_gpu for n in shared):
            # 真 GPU 節點的份數由 device plugin 回報：改它的 time-slicing 設定並重啟 plugin，否則 kubelet 會把份數改回去
            self._configure_device_plugin(replicas)
        for n in shared:
            physical = n.gpu_physical or 1
            # 真 GPU 節點也先改節點宣告，讓畫面與 Kueue 立即一致；plugin 重新註冊後 kubelet 回報的是同一個數字
            self.core.patch_node_status(n.name, {"status": {"capacity": {GPU: str(physical * replicas)}}})
        total = sum(max(1, n.gpu_physical) for n in self.nodes() if n.pool == "gpu-shared") * replicas
        self._patch_shared_quota(GPU, max(0, total - self.shared_reserved))

    def _patch_shared_quota(self, resource: str, total: int) -> None:
        cq = self.custom.get_cluster_custom_object(KUEUE_GROUP, KUEUE_VERSION, "clusterqueues", "gpu-shared")
        groups = cq["spec"]["resourceGroups"]
        for group in groups:
            for flavor in group["flavors"]:
                for item in flavor["resources"]:
                    if item["name"] == resource:
                        item["nominalQuota"] = str(total)
        self.custom.patch_cluster_custom_object(KUEUE_GROUP, KUEUE_VERSION, "clusterqueues", "gpu-shared",
                                                {"spec": {"resourceGroups": groups}})

    def _configure_pinned(self, replicas: int) -> None:
        """共享卡固定時：不動 device plugin（它只管獨占的卡），改節點的自訂資源份數並記在節點註記，
        讓 kubelet 重啟把自訂資源清掉後 ensure_shared_capacity 能補回。"""
        shared = [n for n in self.nodes() if n.pool == "gpu-shared"]
        per_node = len(self.pinned.devices) * replicas
        for n in shared:
            self.core.patch_node(n.name, {"metadata": {"annotations": {REPLICAS_ANNOTATION: str(replicas)}}})
            self.core.patch_node_status(n.name, {"status": {"capacity": {self.pinned.resource: str(per_node)}}})
        self._patch_shared_quota(self.pinned.resource, max(0, per_node * len(shared) - self.shared_reserved))

    def ensure_shared_capacity(self) -> None:
        """共享卡固定時，節點的自訂資源份數不是 device plugin 回報的；重開機後 kubelet 可能清掉，依節點註記補回。"""
        if not self.pinned:
            return
        for n in self.core.list_node().items:
            labels = n.metadata.labels or {}
            replicas = _qty((n.metadata.annotations or {}).get(REPLICAS_ANNOTATION))
            if labels.get(LABEL_POOL) != "gpu-shared" or not replicas:
                continue
            want = len(self.pinned.devices) * replicas
            if _qty((n.status.capacity or {}).get(self.pinned.resource)) != want:
                log.warning("節點 %s 的 %s 份數不符，補回 %d", n.metadata.name, self.pinned.resource, want)
                self.core.patch_node_status(n.metadata.name,
                                            {"status": {"capacity": {self.pinned.resource: str(want)}}})

    def _configure_device_plugin(self, replicas: int) -> None:
        """改 NVIDIA device plugin 的 time-slicing 份數（ConfigMap），再以 Pod 範本註記觸發 DaemonSet 重啟。
        plugin 只在啟動時讀設定；重啟後向 kubelet 重新註冊，節點份數約 10–20 秒後由 kubelet 回報為新值。"""
        cm_ns, cm_name = self.gpu_plugin_config.split("/", 1)
        ds_ns, ds_name = self.gpu_plugin_daemonset.split("/", 1)
        # JSON 也是合法的 YAML；kind 的設定只有 time-slicing 這一項（platform/deploy/kind/gpu/time-slicing.yaml）
        config = {"version": "v1", "sharing": {"timeSlicing": {"resources": [{"name": GPU, "replicas": replicas}]}}}
        self.core.patch_namespaced_config_map(cm_name, cm_ns,
                                              {"data": {DEVICE_PLUGIN_CONFIG_KEY: json.dumps(config, indent=2)}})
        if self.apps is None:   # 沒有另外給：沿用 core 的連線設定（例如以 new_client_from_config 指定 context）
            from kubernetes import client
            self.apps = client.AppsV1Api(getattr(self.core, "api_client", None))
        self.apps.patch_namespaced_daemon_set(
            ds_name, ds_ns,
            {"spec": {"template": {"metadata": {"annotations": {REPLICAS_ANNOTATION: str(replicas)}}}}})

    # --- GPU 區塊（docs/specs/gpu-ticket-vram.md 9.2、9.3） ---
    def cards(self) -> list[Card]:
        """實體卡清單。GPU_CARDS（部署事實，正式機 overlay 設定）優先；沒設時由節點推算（kind 假 GPU）：
        有 GPU 的節點依「共享池節點在前、再依名稱」編號，每個節點 platform/gpu-physical 張，UUID 是假的。"""
        listed = cards_from_env()
        if listed:
            if any(not c.node for c in listed):
                gpu_nodes = [n.metadata.name for n in self.core.list_node().items if _gpu_node(n)]
                if len(gpu_nodes) == 1:   # 單節點：GPU_CARDS 可以不寫 @節點
                    listed = [c if c.node else replace(c, node=gpu_nodes[0]) for c in listed]
            return listed
        nodes = [n for n in self.core.list_node().items if _gpu_node(n)]
        nodes.sort(key=lambda n: ((n.metadata.labels or {}).get(LABEL_POOL) != SHARED, n.metadata.name))
        out: list[Card] = []
        for n in nodes:
            labels = n.metadata.labels or {}
            physical = _qty(labels.get(LABEL_GPU_PHYSICAL)) or 1
            total = _qty(labels.get("nvidia.com/gpu.memory")) or FAKE_GPU_MIB
            for i in range(physical):
                out.append(Card(index=len(out), uuid=f"GPU-fake-{n.metadata.name}-{i}", total_mib=total,
                                node=n.metadata.name))
        return out

    @staticmethod
    def node_capacity(layout: Layout) -> dict[str, dict[str, int]]:
        """每個節點要宣告的自訂資源。共享池同時執行數只宣告在常駐區塊所在節點；
        共享區塊在多個節點時按共享區塊數比例分配（每個至少 1），餘數給常駐區塊的節點。"""
        out: dict[str, dict[str, int]] = defaultdict(lambda: {r: 0 for r in BLOCK_RESOURCES})
        shared_blocks: dict[str, int] = defaultdict(int)
        for b in layout.blocks:
            node = b.card.node
            if b.pool == EXCLUSIVE:
                out[node][RES_BLOCK] += 1
            else:
                out[node][RES_VRAM] += max(0, b.task_limit_mib)
                shared_blocks[node] += 1
        limit = layout.settings.max_concurrent_shared
        resident = layout.resident_block.card.node if layout.resident_block else None
        total_shared = sum(shared_blocks.values())
        if total_shared:
            for node, count in shared_blocks.items():
                if node != resident:
                    out[node][RES_SHARED] = max(1, limit * count // total_shared)
            others = sum(out[n][RES_SHARED] for n in shared_blocks if n != resident)
            if resident is not None:
                out[resident][RES_SHARED] = max(1, limit - others)
        return {k: dict(v) for k, v in out.items()}

    def configure_capacity(self, layout: Layout) -> None:
        """依區塊設定更新節點標籤、自訂資源（含註記）與 ClusterQueue 配額，並記住 layout 供放行時選區塊。"""
        with self._lock:
            self._layout = layout
            self._check_resident_devices(layout)
            want = self.node_capacity(layout)
            if "" in want:
                log.warning("GPU_CARDS 有卡沒寫所在節點（@節點），這些區塊不會宣告到任何節點")
                want.pop("")
            for n in self.core.list_node().items:
                name = n.metadata.name
                if name in want:
                    self._apply_node_capacity(n, want[name])
                elif CAPACITY_ANNOTATION in (n.metadata.annotations or {}) or _has_block_labels(n):
                    self._clear_node_capacity(n)
            self._patch_queue_quota(EXCLUSIVE, {RES_BLOCK: layout.exclusive_count})
            self._patch_queue_quota(SHARED, {RES_VRAM: layout.shared_total_mib,
                                             RES_SHARED: layout.settings.max_concurrent_shared})
        try:
            self.placement.ensure_check_active()
        except Exception:      # noqa: BLE001 —— 同步迴圈的 ensure_capacity 會再試
            log.warning("設定 AdmissionCheck 為 Active 失敗", exc_info=True)

    @staticmethod
    def _check_resident_devices(layout: Layout, env=os.environ) -> bool:
        """常駐服務（Ollama、MONAI Label）的 NVIDIA_VISIBLE_DEVICES 來自部署設定 GPU_RESIDENT_DEVICES（components/gpu-blocks），
        平台扣常駐保留的是號碼最小的共享區塊。兩者指到不同卡時只能記警告（改部署設定、重啟常駐服務），不自動修。"""
        configured = {d.strip() for d in env.get("GPU_RESIDENT_DEVICES", "").split(",") if d.strip()}
        block = layout.resident_block
        if not configured or block is None or block.card.uuid in configured:
            return True
        log.warning("常駐區塊 %s 在 GPU %d（%s），但 GPU_RESIDENT_DEVICES＝%s：常駐服務跑在別張卡上，"
                    "VRAM 記帳會不準。請改 overlay 的 gpu-blocks ConfigMap 並重啟 ollama、monai-label",
                    block.id, block.card.index, block.card.uuid, ",".join(sorted(configured)))
        return False

    def _apply_node_capacity(self, node, values: dict[str, int]) -> None:
        name = node.metadata.name
        labels = {LABEL_NODE_EXCLUSIVE: "true" if values.get(RES_BLOCK) else None,
                  LABEL_NODE_SHARED: "true" if values.get(RES_VRAM) or values.get(RES_SHARED) else None}
        self.core.patch_node(name, {"metadata": {"labels": labels,
                                                 "annotations": {CAPACITY_ANNOTATION: json.dumps(values, sort_keys=True)}}})
        capacity = {r: (str(values[r]) if values.get(r) else None) for r in BLOCK_RESOURCES}
        current = (node.status.capacity or {}) if node.status else {}
        if any(_qty(current.get(r)) != (values.get(r) or 0) or (r in current and not values.get(r))
               for r in BLOCK_RESOURCES):
            self.core.patch_node_status(name, {"status": {"capacity": capacity}})

    def _clear_node_capacity(self, node) -> None:
        name = node.metadata.name
        self.core.patch_node(name, {"metadata": {"labels": {LABEL_NODE_EXCLUSIVE: None, LABEL_NODE_SHARED: None},
                                                 "annotations": {CAPACITY_ANNOTATION: None}}})
        current = (node.status.capacity or {}) if node.status else {}
        if any(r in current for r in BLOCK_RESOURCES):
            self.core.patch_node_status(name, {"status": {"capacity": {r: None for r in BLOCK_RESOURCES}}})

    def _patch_queue_quota(self, name: str, quotas: dict[str, int]) -> None:
        """改 ClusterQueue 的區塊資源配額，cpu／memory 不動。ClusterQueue 還沒切到區塊模式（coveredResources 沒有這些資源）
        時只記警告、不改：切換要照 components/gpu-blocks/README.md 一起套用 Kueue 設定。"""
        cq = self.custom.get_cluster_custom_object(KUEUE_GROUP, KUEUE_VERSION, "clusterqueues", name)
        groups = cq["spec"]["resourceGroups"]
        changed = False
        for group in groups:
            covered = set(group.get("coveredResources") or [])
            todo = {r: q for r, q in quotas.items() if r in covered}
            for flavor in group.get("flavors") or []:
                items = flavor.setdefault("resources", [])
                for r, q in todo.items():
                    item = next((i for i in items if i.get("name") == r), None)
                    if item is None:
                        items.append({"name": r, "nominalQuota": str(q)})
                        changed = True
                    elif str(item.get("nominalQuota")) != str(q):
                        item["nominalQuota"] = str(q)
                        changed = True
            quotas = {r: q for r, q in quotas.items() if r not in covered}
        if quotas:
            log.warning("ClusterQueue %s 沒有涵蓋 %s：還沒切換到 GPU 區塊模式，配額不更新", name, ", ".join(quotas))
        if changed:
            self.custom.patch_cluster_custom_object(KUEUE_GROUP, KUEUE_VERSION, "clusterqueues", name,
                                                    {"spec": {"resourceGroups": groups}})

    def ensure_capacity(self) -> None:
        """kubelet 重啟可能清掉 status patch 宣告的自訂資源：依節點註記 platform/gpu-capacity 補回容量與標籤。
        同時確認 AdmissionCheck 是 Active（否則 GPU 佇列不放行）。同步迴圈每次呼叫；失敗只記錄。"""
        try:
            for n in self.core.list_node().items:
                raw = (n.metadata.annotations or {}).get(CAPACITY_ANNOTATION)
                if not raw:
                    continue
                try:
                    values = {k: int(v) for k, v in json.loads(raw).items() if k in BLOCK_RESOURCES}
                except (ValueError, TypeError, AttributeError):
                    log.warning("節點 %s 的 %s 註記看不懂：%s", n.metadata.name, CAPACITY_ANNOTATION, raw)
                    continue
                current = (n.status.capacity or {}) if n.status else {}
                labels = n.metadata.labels or {}
                missing = [r for r in BLOCK_RESOURCES if _qty(current.get(r)) != values.get(r, 0)]
                label_ok = ((labels.get(LABEL_NODE_EXCLUSIVE) == "true") == bool(values.get(RES_BLOCK)) and
                            (labels.get(LABEL_NODE_SHARED) == "true") == bool(values.get(RES_VRAM) or values.get(RES_SHARED)))
                if missing or not label_ok:
                    log.warning("節點 %s 的 GPU 區塊資源不符（%s），依註記補回", n.metadata.name, ", ".join(missing) or "標籤")
                    self._apply_node_capacity(n, values)
        except Exception:      # noqa: BLE001
            log.warning("補回 GPU 區塊資源失敗", exc_info=True)
        try:
            self.placement.ensure_check_active()
        except Exception:      # noqa: BLE001
            log.warning("設定 AdmissionCheck 為 Active 失敗", exc_info=True)

    def place_admitted(self) -> None:
        """放行前檢查（placement.py）：配額已保留、檢查 Pending 的 Workload 依號碼牌順序選區塊。"""
        layout = self._layout
        if layout is None:
            if not self._layout_missing_logged:
                log.warning("還沒有 GPU 區塊設定（configure_capacity 未呼叫），GPU 工作暫不放行")
                self._layout_missing_logged = True
            return
        self._layout_missing_logged = False
        try:
            self.placement.run(layout)
        except Exception:      # noqa: BLE001 —— 下一輪再試；不影響同步迴圈的其他步驟
            log.warning("GPU 區塊放行前檢查失敗", exc_info=True)

    def block_usage(self) -> dict[str, list[tuple[str, int]]]:
        """區塊代號 → [(k8s Job 名稱, 宣告 VRAM MiB)]，只含已放行（執行中或正在啟動）的工作。
        有配置時每個區塊都列出（沒有工作＝空清單），與假後端相同。"""
        out = {b.id: [] for b in self._layout.blocks} if self._layout else {}
        for block_id, rows in self.placement.usage().items():
            out.setdefault(block_id, []).extend(rows)
        return out

    def gpu_usage(self) -> dict[str, int]:
        """k8s Job 名稱 → 目前實際 VRAM MiB（用量代理 gpu-usage-agent，9.5）。讀不到回 {}。"""
        rows = _query_usage_agents(self.gpu_usage_agent_url)
        if not rows:
            return {}
        try:
            pods = self.core.list_namespaced_pod(self.namespace, label_selector="platform/job-id").items
        except Exception:      # noqa: BLE001
            log.warning("讀取工作 Pod 失敗，GPU 用量無法對回工作", exc_info=True)
            return {}
        job_by_uid = {p.metadata.uid: (p.metadata.labels or {}).get("job-name") for p in pods}
        out: dict[str, int] = defaultdict(int)
        for row in rows:
            job = job_by_uid.get(str(row.get("pod_uid") or ""))
            if job:
                out[job] += _qty(row.get("used_mib"))
        return dict(out)

    # --- 佇列順序與暫存 ---
    def order(self, queue: str) -> list[str]:
        """佇列中等待的 Job，依 Kueue 放行的先後（建立時間，同時間再比名稱）。"""
        jobs = self.batch.list_namespaced_job(self.namespace, label_selector=f"{QUEUE_LABEL}={queue}").items
        waiting = [j for j in jobs if is_waiting(j)]
        waiting.sort(key=lambda j: (j.metadata.creation_timestamp is None, j.metadata.creation_timestamp or 0,
                                    j.metadata.name))
        return [j.metadata.name for j in waiting]

    def _read_waiting(self, name: str):
        from kubernetes.client.exceptions import ApiException

        try:
            job = self.batch.read_namespaced_job(name, self.namespace)
        except ApiException as exc:
            if exc.status == 404:
                raise NotWaiting(name) from exc
            raise
        if not is_waiting(job):
            raise NotWaiting(name)
        return job

    def _delete_waiting(self, name: str, job):
        """只在 Job 仍在等待時刪除（resourceVersion 前置條件）。回傳刪除當下的 Job（定義以它為準）。"""
        from kubernetes.client.exceptions import ApiException

        for _ in range(3):
            body = {"propagationPolicy": "Background",
                    "preconditions": {"resourceVersion": job.metadata.resource_version}}
            try:
                self.batch.delete_namespaced_job(name, self.namespace, body=body)
                return job
            except ApiException as exc:
                if exc.status == 404:
                    raise NotWaiting(name) from exc
                if exc.status != 409:
                    raise
            job = self._read_waiting(name)   # 讀取後被改過（例如 Kueue 放行）：還在等待就再試
        raise NotWaiting(name)

    def _manifest(self, job, name: str) -> dict:
        manifest = portable_manifest(job)
        manifest["metadata"] |= {"name": name, "namespace": self.namespace}
        return manifest

    def reorder(self, moves: list[tuple[str, str]]) -> None:
        """moves 依新的順序排列 (舊名稱, 新名稱)。先確認全部仍在等待，再依目前的先後刪除（排頭最可能被放行，先處理），
        最後依新順序重建、相鄰間隔 SAME_QUEUE_GAP_SECONDS。中途有工作被放行：已刪除的照新順序重建（排到最後）
        並拋出 NotWaiting，moved 說明哪些已移動。"""
        with self._lock:
            jobs = {old: self._read_waiting(old) for old, _ in moves}
            current = sorted(jobs, key=lambda n: (jobs[n].metadata.creation_timestamp is None,
                                                  jobs[n].metadata.creation_timestamp or 0, n))
            deleted: dict[str, object] = {}
            blocked = None
            for old in current:
                try:
                    deleted[old] = self._delete_waiting(old, jobs[old])
                except NotWaiting as exc:
                    blocked = exc.name
                    break
            moved: dict[str, str] = {}
            pending = [(old, new) for old, new in moves if old in deleted]
            for i, (old, new) in enumerate(pending):
                job = deleted[old]
                try:
                    self._create(job.metadata.labels.get(QUEUE_LABEL, ""), self._manifest(job, new))
                except Exception as exc:
                    unplaced = {o: portable_manifest(deleted[o]) for o, _ in pending[i:]}
                    raise PartialReorder(exc, moved, unplaced) from exc
                moved[old] = new
            if blocked is not None:
                raise NotWaiting(blocked, moved)

    def hold(self, name: str) -> dict:
        with self._lock:
            job = self._delete_waiting(name, self._read_waiting(name))
        return portable_manifest(job)

    def restore(self, manifest: dict, name: str) -> None:
        body = copy.deepcopy(manifest)
        body["metadata"] = dict(body.get("metadata") or {}, name=name, namespace=self.namespace)
        body["spec"]["suspend"] = True
        self._create((body["metadata"].get("labels") or {}).get(QUEUE_LABEL, ""), body)
