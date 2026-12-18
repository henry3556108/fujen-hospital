"""工作後端介面。平台 API 只經由這個介面送出、查詢、取消工作。

- FakeJobBackend：記憶體版、時間由測試推進，語意與 Kueue 設定相同（StrictFIFO、獨占一卡一件、共享池時間片）。
  configure_capacity(layout) 之後 GPU 工作改依區塊排程（docs/specs/gpu-ticket-vram.md 9.2）：每個池嚴格 FIFO、
  獨佔取號碼最小的空區塊、共享放「任務上限 − 已用」最大且放得下的區塊、共享池同時執行數上限。
- KubernetesJobBackend（kube.py）：建立 Kueue 管理的 Kubernetes Job。
"""
import os
from dataclasses import asdict, dataclass, field, replace
from datetime import datetime, timedelta, timezone
from typing import Protocol

from app.scheduling.capacity import EXCLUSIVE, SHARED, Block, Card, Layout
from app.scheduling.states import JobStatus

LABEL_POOL = "platform/pool"
LABEL_GPU_PHYSICAL = "platform/gpu-physical"
# 節點的 GPU 來自 NVIDIA device plugin（值 device-plugin）。沒有這個標籤的 GPU 節點是 kind 的假 GPU
LABEL_GPU_SOURCE = "platform/gpu-source"
# NVIDIA GPU Feature Discovery 給節點加的 GPU 型號標籤（例：NVIDIA-RTX-PRO-6000-Blackwell-Workstation-Edition）
LABEL_GPU_PRODUCT = "nvidia.com/gpu.product"


@dataclass(frozen=True)
class JobSpec:
    name: str                 # Kubernetes Job 名稱（全域唯一）
    queue: str                # Kueue LocalQueue
    pool: str                 # 節點池（nodeSelector platform/pool）
    gpus: int                 # 0 表示純 CPU 工作
    duration_seconds: int
    labels: dict[str, str]
    fail: bool = False        # 假工作：跑完後以非 0 結束
    memory_mb: int = 16       # 假工作：配置的記憶體量
    timeout_seconds: int | None = None
    # 真實工作（WP5b 訓練）：指定映像與指令時不再產生假工作的 sleep 指令稿
    image: str | None = None
    command: tuple[str, ...] | None = None
    env: tuple[tuple[str, str], ...] = ()
    cpu_request: str = "10m"
    cpu_limit: str | None = None        # 工作資源設定的 CPU 上限；None＝不設
    memory_limit_mb: int | None = None  # 假工作：工作資源設定的記憶體上限（與 memory_mb 取大者）
    # GPU 區塊（docs/specs/gpu-ticket-vram.md 9.2）：gpu_count＝區塊數（gpus 保留，值相同）；vram_mib＝每塊宣告的 VRAM
    gpu_count: int = 0
    vram_mib: int = 0


@dataclass(frozen=True)
class Workload:
    """要在 Job 容器內執行的真實工作。env 只能放這一次工作需要的值，不可放任何平台憑證。"""
    image: str
    command: tuple[str, ...]
    env: dict[str, str] = field(default_factory=dict)
    memory_mb: int = 1024
    cpu_request: str = "250m"
    expected_seconds: int = 60          # 記憶體版後端用來推進時間；Kubernetes 後端不使用
    training_id: int | None = None      # 標籤 platform/training-id（GPU Dashboard 顯示）
    profile: str | None = None          # 工作資源設定的鍵（resources.py）；有值時送出前以設定值覆蓋 CPU／記憶體


@dataclass(frozen=True)
class BackendJob:
    state: JobStatus          # 只會是 queued／running／succeeded／failed；被取消的工作查不到（None）
    node: str | None = None
    message: str = ""
    # 叢集實際的開始（容器啟動）與結束時間；平台以此記錄，而不是輪詢到狀態的時間（TC-C01-05 比對佇列順序）
    started_at: datetime | None = None
    finished_at: datetime | None = None
    # 還在佇列裡等待（尚未被排程放行）；放行後到容器起來之前 state 仍是 queued，但這裡是 False
    waiting: bool = False
    # 卡住的工作（kube.stuck_problem／never_fits）：原因代碼與訊息；有值時平台直接標失敗、刪除 Job
    problem_code: str = ""
    problem: str = ""


class NotWaiting(Exception):
    """工作已被排程放行（或已不在佇列），不能再調整順序或暫存。
    moved：發現之前已經移動（重建為新名稱）的工作 {舊名稱: 新名稱}。"""

    def __init__(self, name: str, moved: dict[str, str] | None = None):
        super().__init__(name)
        self.name = name
        self.moved = dict(moved or {})


class PartialReorder(Exception):
    """調整順序時已刪除舊工作、但重建失敗。moved：已重建 {舊名稱: 新名稱}；
    unplaced：沒能重建的工作 {舊名稱: manifest}，由呼叫端改為暫存，之後可恢復排隊。"""

    def __init__(self, cause: Exception, moved: dict[str, str], unplaced: dict[str, dict]):
        super().__init__(str(cause))
        self.moved, self.unplaced = moved, unplaced


@dataclass(frozen=True)
class GpuCard:
    """一張實體 GPU 的配置（共享池固定在指定卡時才有；其他情況由前端以份數平均推算）。"""
    index: int
    pool: str
    slots: int                # 這張卡可排的份數（共享卡＝時間片份數，獨占卡＝1）
    reserved: int = 0         # 常駐服務（Ollama、MONAI Label）占用的份數，排在前面


@dataclass(frozen=True)
class NodeInfo:
    name: str
    pool: str | None
    ready: bool
    gpu_capacity: int = 0     # 可排程的 GPU 份數（共享池 = 實體張數 × 時間片份數）
    gpu_allocatable: int = 0
    gpu_physical: int = 0
    # 份數由 NVIDIA device plugin 回報（真 GPU，標籤 platform/gpu-source=device-plugin）；否則是假 GPU 的 status patch
    real_gpu: bool = False
    # 共享池固定在指定實體卡時（GPU_SHARED_DEVICES），共享份數另以自訂資源宣告；gpu_capacity 已含這些份數
    shared_capacity: int = 0
    gpus: tuple[GpuCard, ...] = ()
    # 不經 Kueue 的常駐服務（Ollama、MONAI Label）在這個節點占用的份數（GPU_SHARED_RESERVED），已配置份數要算進去
    gpu_reserved: int = 0
    gpu_product: str | None = None   # 節點標籤 nvidia.com/gpu.product；沒有裝 GPU Feature Discovery 時為空
    # CPU／記憶體（2026-12-06：招標一-2 要在網頁顯示 CPU 資源）。cores 為核心數；bytes 為位元組。
    # usage 來自 metrics-server（metrics.k8s.io）；讀不到時為 None（畫面顯示「—」）
    cpu_capacity: float = 0.0
    cpu_allocatable: float = 0.0
    memory_capacity: int = 0
    memory_allocatable: int = 0
    cpu_usage: float | None = None
    memory_usage: int | None = None


@dataclass(frozen=True)
class Allocation:
    node: str
    gpu_index: int            # 實體 GPU 編號
    slot: int                 # 該卡上的時間片序號（獨占池恆為 0）
    job_name: str
    labels: dict[str, str]


@dataclass(frozen=True)
class Placement:
    """路由檢查（招標九-4）：一個 Pod 宣告要去哪個池、實際被放到哪個節點。
    declared_pool：工作負載定義（Deployment／StatefulSet 範本、Job 標籤）寫的 platform/pool；
    pod_pool：Pod 實際的 nodeSelector（單節點導向政策可能把它改到主機所在的池）。"""
    namespace: str
    kind: str                 # Deployment | StatefulSet | Job
    workload: str
    declared_pool: str | None
    pod: str
    pod_pool: str | None
    node: str | None
    phase: str
    job_kind: str | None = None   # 平台工作的 platform/pool 以外，資料清洗／訓練由佇列區分


class JobBackend(Protocol):
    def submit(self, spec: JobSpec) -> None: ...
    def get(self, name: str) -> BackendJob | None: ...
    def cancel(self, name: str) -> None: ...
    def nodes(self) -> list[NodeInfo]: ...
    def allocations(self) -> list[Allocation]: ...
    def configure_shared(self, replicas: int) -> None: ...
    # --- 佇列順序與暫存 ---
    def order(self, queue: str) -> list[str]: ...
    def reorder(self, moves: list[tuple[str, str]]) -> None: ...
    def hold(self, name: str) -> dict: ...
    def restore(self, manifest: dict, name: str) -> None: ...
    # --- 佇列配額與用量（ClusterQueue）：{"cpu": {"quota": 16.0, "used": 2.0}, "memory": {...位元組}, "gpu": {...}} ---
    def queue_usage(self) -> dict[str, dict]: ...
    # --- GPU 區塊（docs/specs/gpu-ticket-vram.md 9.2） ---
    def configure_capacity(self, layout: Layout) -> None: ...
    def ensure_capacity(self) -> None: ...
    def place_admitted(self) -> None: ...
    def block_usage(self) -> dict[str, list[tuple[str, int]]]: ...
    def gpu_usage(self) -> dict[str, int]: ...
    def cards(self) -> list[Card]: ...
    # --- 系統監控「服務狀態」：平台命名空間的 Deployment／StatefulSet 就緒數（只讀） ---
    def service_workloads(self) -> list: ...
    # --- 孤兒清理：叢集裡所有平台 Job（帶 platform/job-id 標籤）{名稱: 建立時間（epoch 秒）} ---
    def list_job_names(self) -> dict[str, float]: ...


def backend_from_env() -> JobBackend | None:
    """依 JOB_BACKEND 建立後端：kubernetes（kind／甲方叢集）或 fake（前端開發用）；未設定回 None。"""
    kind = os.environ.get("JOB_BACKEND", "").strip().lower()
    if kind == "kubernetes":
        from app.scheduling.kube import KubernetesJobBackend
        return KubernetesJobBackend.from_env()
    if kind == "fake":
        return FakeJobBackend()
    return None


def slot_position(slot: int, physical: int, capacity: int) -> tuple[int, int]:
    """第 slot 份 GPU 落在哪張實體卡的第幾個時間片。"""
    replicas = max(1, capacity // max(1, physical))
    return slot // replicas, slot % replicas


@dataclass
class _FakeJob:
    spec: JobSpec
    state: JobStatus = JobStatus.QUEUED
    node: str | None = None
    slots: list[int] = field(default_factory=list)
    ends_at: float | None = None
    message: str = ""
    started: float | None = None
    finished: float | None = None
    blocks: list[str] = field(default_factory=list)   # 區塊模式：放行時選到的區塊代號
    created: float = 0.0      # 建立時刻（self.now）；reorder／restore 重建時更新，同 Kubernetes Job


@dataclass
class _FakeNode:
    name: str
    pool: str
    physical: int = 0
    capacity: int = 0          # GPU 份數；CPU 節點以 cpu_slots 限制併行
    cpu_slots: int = 8
    product: str | None = None
    cpu_cores: float = 16.0
    memory_bytes: int = 64 * 1024 ** 3


class FakeJobBackend:
    def __init__(self, *, time_slice_replicas: int = 4):
        self.now = 0.0
        self.epoch = datetime.now(timezone.utc)   # now＝0 對應的真實時刻（回報開始／結束時間用）
        self._jobs: dict[str, _FakeJob] = {}
        self._queue: list[str] = []      # 提交順序
        self._started: list[str] = []
        self._layout: Layout | None = None          # configure_capacity 之後才依區塊排程
        self._cards: dict[int, Card] = {}          # add_gpu_card 宣告的卡；沒有時 cards() 回模擬的三卡
        self._gpu_usage: dict[str, int] = {}        # 測試注入的實際 VRAM 用量（Job 名稱 → MiB）
        self.services: list = []                     # 測試注入的服務狀態（health.ServiceWorkload）
        self._nodes = [
            _FakeNode("ai-platform-control-plane", ""),
            _FakeNode("cpu-web-1", "cpu-web"),
            _FakeNode("cpu-data-1", "cpu-data"),
            _FakeNode("gpu-exclusive-1", "gpu-exclusive", physical=2, capacity=2),
            _FakeNode("gpu-shared-1", "gpu-shared", physical=1, capacity=time_slice_replicas),
        ]

    # --- 測試用控制 ---
    def advance(self, seconds: float) -> None:
        target = self.now + seconds
        while True:
            running = [j for j in self._jobs.values() if j.state == JobStatus.RUNNING and j.ends_at <= target]
            if not running:
                break
            first = min(running, key=lambda j: j.ends_at)
            self.now = first.ends_at
            self._finish(first)
            self._schedule()
        self.now = target
        self._schedule()

    def start_order(self) -> list[str]:
        return list(self._started)

    def add_node(self, name: str, pool: str, *, gpus: int = 0, product: str | None = None) -> None:
        self._nodes.append(_FakeNode(name, pool, physical=gpus, capacity=gpus, product=product))

    # 預設模擬正式三卡：GPU 0 共享（在 gpu-shared-1）、GPU 1、2 獨佔（在 gpu-exclusive-1）
    DEFAULT_CARD_MIB = 97887

    def add_gpu_card(self, index: int, uuid: str, total_mib: int, node: str) -> None:
        """測試用：宣告一張實體卡（第一次呼叫後 cards() 只回宣告過的卡，例：驗收模式 1 張卡）。"""
        self._cards[index] = Card(index=index, uuid=uuid, total_mib=total_mib, node=node)
        if not any(n.name == node for n in self._nodes):
            self._nodes.append(_FakeNode(node, ""))

    def set_gpu_usage(self, name: str, mib: int | None) -> None:
        """測試用：設定某個 Job 目前實際的 VRAM 用量（None＝移除）。"""
        if mib is None:
            self._gpu_usage.pop(name, None)
        else:
            self._gpu_usage[name] = int(mib)

    @property
    def layout(self) -> Layout | None:
        return self._layout

    def set_product(self, name: str, product: str | None) -> None:
        """測試用：模擬節點的 nvidia.com/gpu.product 標籤。"""
        self._node(name).product = product

    # --- JobBackend ---
    def service_workloads(self) -> list:
        return list(self.services)

    def submit(self, spec: JobSpec) -> None:
        self._jobs[spec.name] = _FakeJob(spec, created=self.now)
        self._queue.append(spec.name)
        self._schedule()

    def get(self, name: str) -> BackendJob | None:
        job = self._jobs.get(name)
        if job is None:
            return None
        at = lambda t: None if t is None else self.epoch + timedelta(seconds=t)  # noqa: E731
        return BackendJob(state=job.state, node=job.node, message=job.message, started_at=at(job.started),
                          finished_at=at(job.finished), waiting=name in self._queue)

    def cancel(self, name: str) -> None:
        job = self._jobs.pop(name, None)
        if job and name in self._queue:
            self._queue.remove(name)
        self._schedule()

    def nodes(self) -> list[NodeInfo]:
        return [NodeInfo(name=n.name, pool=n.pool or None, ready=True, gpu_capacity=n.capacity,
                         gpu_allocatable=n.capacity, gpu_physical=n.physical, gpu_product=n.product,
                         cpu_capacity=n.cpu_cores, cpu_allocatable=n.cpu_cores, memory_capacity=n.memory_bytes,
                         memory_allocatable=n.memory_bytes,
                         cpu_usage=0.5 + self._running_on(n.name), memory_usage=(2 + self._running_on(n.name)) * 1024 ** 3)
                for n in self._nodes]

    def _running_on(self, node: str) -> int:
        return sum(1 for j in self._jobs.values() if j.node == node and self._is_running(j))

    @staticmethod
    def _is_running(job: "_FakeJob") -> bool:
        return job.state == JobStatus.RUNNING

    FAKE_QUOTAS = {"cpu-data": {"cpu": 16.0, "memory": 24 * 1024 ** 3}, "cpu-web": {"cpu": 8.0, "memory": 16 * 1024 ** 3}}

    def queue_usage(self) -> dict[str, dict]:
        """假後端：CPU 池固定配額，每件執行中的工作算 1 核、1 GiB。"""
        out = {}
        for queue, quota in self.FAKE_QUOTAS.items():
            running = sum(1 for j in self._jobs.values() if j.spec.queue == queue and self._is_running(j))
            out[queue] = {"cpu": {"quota": quota["cpu"], "used": float(running)},
                          "memory": {"quota": quota["memory"], "used": running * 1024 ** 3}}
        return out

    def allocations(self) -> list[Allocation]:
        rows = []
        if self._layout is not None:
            rows = self._block_allocations()
        for job in self._jobs.values():
            if job.state != JobStatus.RUNNING or not job.spec.gpus or job.blocks:
                continue
            node = self._node(job.node)
            for slot in job.slots:
                gpu_index, time_slice = slot_position(slot, node.physical, node.capacity)
                rows.append(Allocation(node=node.name, gpu_index=gpu_index, slot=time_slice,
                                       job_name=job.spec.name, labels=dict(job.spec.labels)))
        return rows

    def placements(self) -> list[Placement]:
        """假後端：平台常駐服務放在 cpu-web-1；工作依池放到該池的節點。"""
        rows = [Placement(namespace="ai-platform", kind="Deployment", workload=w, declared_pool="cpu-web",
                          pod=f"{w}-0", pod_pool="cpu-web", node="cpu-web-1", phase="Running")
                for w in ("api", "web", "apisix", "postgres", "minio", "keycloak")]
        for job in self._jobs.values():
            rows.append(Placement(namespace="platform-jobs", kind="Job", workload=job.spec.name,
                                  declared_pool=job.spec.pool, pod=f"{job.spec.name}-pod", pod_pool=job.spec.pool,
                                  node=job.node, phase={JobStatus.RUNNING: "Running", JobStatus.SUCCEEDED: "Succeeded",
                                                        JobStatus.FAILED: "Failed"}.get(job.state, "Pending")))
        return rows

    def configure_shared(self, replicas: int) -> None:
        for node in self._nodes:
            if node.pool == "gpu-shared":
                node.capacity = node.physical * replicas
        self._schedule()

    # --- GPU 區塊 ---
    def cards(self) -> list[Card]:
        if self._cards:
            return [self._cards[i] for i in sorted(self._cards)]
        return [Card(index=0, uuid="GPU-fake-0000", total_mib=self.DEFAULT_CARD_MIB, node="gpu-shared-1"),
                Card(index=1, uuid="GPU-fake-0001", total_mib=self.DEFAULT_CARD_MIB, node="gpu-exclusive-1"),
                Card(index=2, uuid="GPU-fake-0002", total_mib=self.DEFAULT_CARD_MIB, node="gpu-exclusive-1")]

    def configure_capacity(self, layout: Layout) -> None:
        self._layout = layout
        # 節點清單的共享份數跟著同時執行數上限（畫面與舊的 shared-scheduling 相容）
        for node in self._nodes:
            if node.pool == "gpu-shared":
                node.capacity = node.physical * layout.settings.max_concurrent_shared
        self._schedule()

    def ensure_capacity(self) -> None:
        """假後端沒有會被 kubelet 清掉的節點資源，不用補。"""

    def place_admitted(self) -> None:
        """假後端放行時已選好區塊（_schedule），沒有另外的放行前檢查。"""

    def block_usage(self) -> dict[str, list[tuple[str, int]]]:
        if self._layout is None:
            return {}
        out: dict[str, list[tuple[str, int]]] = {b.id: [] for b in self._layout.blocks}
        for job in self._running_by_start():
            for block_id in job.blocks:
                out.setdefault(block_id, []).append((job.spec.name, job.spec.vram_mib))
        return out

    def gpu_usage(self) -> dict[str, int]:
        return {name: mib for name, mib in self._gpu_usage.items()
                if name in self._jobs and self._is_running(self._jobs[name])}

    def job_blocks(self, name: str) -> list[str]:
        job = self._jobs.get(name)
        return list(job.blocks) if job else []

    def list_job_names(self) -> dict[str, float]:
        base = self.epoch.timestamp()
        return {name: base + job.created for name, job in self._jobs.items()}

    def add_orphan(self, name: str, *, age_seconds: float = 0.0) -> None:
        """測試用：叢集裡出現一件資料庫不知道的平台 Job（例：送出回應遺失），建立於 age_seconds 秒前。"""
        spec = JobSpec(name=name, queue=EXCLUSIVE, pool=EXCLUSIVE, gpus=0, duration_seconds=3600, labels={})
        self._jobs[name] = _FakeJob(spec, created=self.now - age_seconds)
        self._queue.append(name)
        self._schedule()

    def order(self, queue: str) -> list[str]:
        return [n for n in self._queue if self._jobs[n].spec.queue == queue]

    def reorder(self, moves: list[tuple[str, str]]) -> None:
        # 與 Kubernetes 後端相同的語意：移動＝以新名稱重建，排到佇列最後；先確認全部都還在等待
        for old, _ in moves:
            if old not in self._queue:
                raise NotWaiting(old)
        for old, new in moves:
            job = self._jobs.pop(old)
            self._queue.remove(old)
            job.spec = replace(job.spec, name=new)
            job.created = self.now
            self._jobs[new] = job
            self._queue.append(new)
        self._schedule()

    def hold(self, name: str) -> dict:
        if name not in self._queue:
            raise NotWaiting(name)
        job = self._jobs.pop(name)
        self._queue.remove(name)
        return asdict(job.spec)

    def restore(self, manifest: dict, name: str) -> None:
        data = dict(manifest, name=name, command=tuple(manifest["command"]) if manifest.get("command") else None,
                    env=tuple(tuple(e) for e in manifest.get("env") or ()))
        self.submit(JobSpec(**data))

    # --- 內部 ---
    def _running_by_start(self) -> list["_FakeJob"]:
        return sorted((j for j in self._jobs.values() if self._is_running(j)),
                      key=lambda j: (j.started if j.started is not None else 0.0, self._started.index(j.spec.name)
                                     if j.spec.name in self._started else 0))

    def _block_allocations(self) -> list[Allocation]:
        """區塊模式的 GPU 配置：gpu_index＝卡在所在節點上的序號；slot＝區塊在卡上的序號（共享區塊再加上
        這個工作在區塊內的序號），同一張卡上的工作不會重疊。"""
        layout = self._layout
        by_node: dict[str, list[int]] = {}
        for c in sorted((c.card for c in layout.cards), key=lambda c: c.index):
            by_node.setdefault(c.node, []).append(c.index)
        offset: dict[str, int] = {}
        for card_space in layout.cards:
            base = 0
            for b in (b for b in layout.blocks if b.card.index == card_space.card.index):
                offset[b.id] = base
                base += 1 if b.pool == EXCLUSIVE else max(1, layout.settings.max_concurrent_shared)
        rows, seen = [], {b.id: 0 for b in layout.blocks}
        for job in self._running_by_start():
            for block_id in job.blocks:
                block = layout.block(block_id)
                if block is None:
                    continue
                local = by_node.get(block.card.node, []).index(block.card.index)
                rows.append(Allocation(node=block.card.node, gpu_index=local,
                                       slot=offset.get(block_id, 0) + seen[block_id], job_name=job.spec.name,
                                       labels=dict(job.spec.labels)))
                if block.pool == SHARED:
                    seen[block_id] += 1
        return rows

    def _block_free(self, block: Block) -> int:
        used = sum(j.spec.vram_mib for j in self._jobs.values() if self._is_running(j) and block.id in j.blocks)
        return block.task_limit_mib - used

    def _place_blocks(self, job: "_FakeJob") -> bool:
        layout, spec = self._layout, job.spec
        busy = {b for j in self._jobs.values() if self._is_running(j) for b in j.blocks}
        if spec.pool == EXCLUSIVE:
            need = max(1, spec.gpu_count or spec.gpus)
            free = [b for b in sorted(layout.exclusive, key=lambda b: b.number)
                    if b.id not in busy and b.task_limit_mib >= spec.vram_mib]
            if len(free) < need:
                return False
            chosen = free[:need]
        else:
            running = sum(1 for j in self._jobs.values() if self._is_running(j) and j.spec.pool == SHARED and j.blocks)
            if running >= layout.settings.max_concurrent_shared:
                return False
            fits = [(self._block_free(b), -b.number, b) for b in layout.shared if self._block_free(b) >= spec.vram_mib]
            if not fits:
                return False
            chosen = [max(fits, key=lambda t: (t[0], t[1]))[2]]
        job.blocks = [b.id for b in chosen]
        job.node = chosen[0].card.node
        return True

    def _node(self, name: str) -> _FakeNode:
        return next(n for n in self._nodes if n.name == name)

    def _used(self, node: _FakeNode) -> set[int]:
        return {s for j in self._jobs.values() if j.state == JobStatus.RUNNING and j.node == node.name for s in j.slots}

    def _cpu_used(self, node: _FakeNode) -> int:
        return sum(1 for j in self._jobs.values() if j.state == JobStatus.RUNNING and j.node == node.name)

    def _place(self, job: _FakeJob) -> bool:
        if self._layout is not None and job.spec.pool in (EXCLUSIVE, SHARED) and (job.spec.gpus or job.spec.gpu_count):
            return self._place_blocks(job)
        for node in (n for n in self._nodes if n.pool == job.spec.pool):
            if job.spec.gpus:
                free = [s for s in range(node.capacity) if s not in self._used(node)]
                if len(free) >= job.spec.gpus:
                    job.slots = free[: job.spec.gpus]
                    job.node = node.name
                    return True
            elif self._cpu_used(node) < node.cpu_slots:
                job.node = node.name
                return True
        return False

    def _schedule(self) -> None:
        # StrictFIFO：每個佇列只看排頭，排頭放不下時後面的也不能插隊
        for queue in {self._jobs[n].spec.queue for n in self._queue}:
            for name in [n for n in self._queue if self._jobs[n].spec.queue == queue]:
                job = self._jobs[name]
                if not self._place(job):
                    break
                self._queue.remove(name)
                job.state = JobStatus.RUNNING
                timeout = job.spec.timeout_seconds
                runtime = job.spec.duration_seconds if not timeout else min(job.spec.duration_seconds, timeout)
                job.ends_at = self.now + runtime
                job.started = self.now
                self._started.append(name)

    def _finish(self, job: _FakeJob) -> None:
        timeout = job.spec.timeout_seconds
        if timeout and job.spec.duration_seconds > timeout:
            job.state, job.message = JobStatus.FAILED, "超過執行時限"
        elif job.spec.fail:
            job.state, job.message = JobStatus.FAILED, "工作執行失敗：容器以錯誤結束（容器結束碼 1，非 0）"
        else:
            job.state = JobStatus.SUCCEEDED
        job.finished = self.now
        job.slots = []
        job.blocks = []
