"""放行前檢查：選 GPU 區塊（docs/specs/gpu-ticket-vram.md 9.3）。

Kueue 只看配額（獨佔池 platform/gpu-block 塊數、共享池 platform/vram-mib 總量），不知道「哪一塊」。
所以兩個 GPU ClusterQueue 都掛 AdmissionCheck `platform-gpu-placement`：Kueue 保留配額後，
Workload 的這項檢查是 Pending，由平台 API 的同步迴圈（`KubernetesJobBackend.place_admitted`）選區塊：

- 依號碼牌順序（Workload 建立時間，與 StrictFIFO 相同）逐一處理，每個池嚴格 FIFO：隊首選不到，後面的都不放行。
- 獨佔池：取號碼最小的空區塊 × gpu_count（每塊任務上限要放得下 vram_mib）。
- 共享池：取「任務上限 − 已用」最大且放得下的區塊（同樣大時取號碼小的）；同時執行數達上限就等待。
- 選到：檢查設為 Ready，podSetUpdates 帶 Pod 註記 platform/gpu-blocks、platform/gpu-devices、platform/vram-limit-mib，
  Kueue 放行時把註記加到 Job 的 Pod 範本，容器以 downward API 讀成 PLATFORM_GPU_BLOCKS、NVIDIA_VISIBLE_DEVICES、
  PLATFORM_VRAM_LIMIT_MIB。
- 選不到：維持 Pending（不設 Retry：Retry 會讓 Kueue 釋放配額重新排隊，隊首就失去位置，後面的可能插隊）。

區塊使用中＝檢查已 Ready、配額仍保留、尚未結束的 Workload，加上帶 platform/gpu-blocks 註記、還沒結束的 Pod
（工作被取消時 Workload 先消失，Pod 還在結束中，GPU 記憶體還沒放掉）。

前半是純函式（選區塊，單元測試不需要叢集），後半讀寫 Workload（kueue.x-k8s.io/v1beta2）。
"""
from __future__ import annotations

import logging
from collections import defaultdict
from dataclasses import dataclass
from datetime import datetime, timezone

from app.scheduling.capacity import EXCLUSIVE, SHARED, Block, Layout

log = logging.getLogger(__name__)

CHECK_NAME = "platform-gpu-placement"
CONTROLLER_NAME = "platform.fujen.ai/gpu-placement"
KUEUE_GROUP, KUEUE_VERSION = "kueue.x-k8s.io", "v1beta2"

# 放行時由 podSetUpdates 加上的 Pod 註記（送出時不能先有：Kueue 只接受新增，不接受改既有的鍵）
ANN_BLOCKS = "platform/gpu-blocks"
ANN_DEVICES = "platform/gpu-devices"
ANN_VRAM_LIMIT = "platform/vram-limit-mib"
PLACEMENT_ANNOTATIONS = (ANN_BLOCKS, ANN_DEVICES, ANN_VRAM_LIMIT)
# 送出時寫在 Pod 範本的需求（放行檢查與用量統計讀這兩個；獨佔池的資源請求只有塊數，沒有 VRAM）
ANN_VRAM = "platform/vram-mib"
ANN_GPU_COUNT = "platform/gpu-count"

# 自訂資源（節點 status 宣告、ClusterQueue 配額、工作請求）
RES_BLOCK = "platform/gpu-block"        # 獨佔區塊數
RES_VRAM = "platform/vram-mib"          # 共享區塊任務上限總和（MiB）
RES_SHARED = "platform/gpu-shared"      # 共享池同時執行數


# ---------------------------------------------------------------- 純函式

@dataclass(frozen=True)
class Request:
    """一件等待選區塊的工作。"""
    workload: str           # Workload 名稱
    job: str                # k8s Job 名稱
    pool: str               # EXCLUSIVE | SHARED
    gpu_count: int
    vram_mib: int           # 每塊
    created: str = ""       # Workload 建立時間（RFC 3339，字串比較即時間先後）


@dataclass(frozen=True)
class Choice:
    blocks: tuple[Block, ...]
    vram_mib: int

    @property
    def block_ids(self) -> str:
        return ",".join(b.id for b in self.blocks)

    @property
    def devices(self) -> str:
        """區塊所在卡的 UUID，去重、依區塊號碼順序。"""
        seen: list[str] = []
        for b in self.blocks:
            if b.card.uuid not in seen:
                seen.append(b.card.uuid)
        return ",".join(seen)

    @property
    def vram_limit_mib(self) -> int:
        """框架層上限（每張可見的卡各自套用）：同一張卡上有 n 塊＝vram × n；分在不同卡＝vram。
        混合時取最少的那張卡，避免某張卡被設成超過它實際分到的量。"""
        per_card: dict[str, int] = defaultdict(int)
        for b in self.blocks:
            per_card[b.card.uuid] += 1
        return self.vram_mib * (min(per_card.values()) if per_card else 1)

    def annotations(self) -> dict[str, str]:
        return {ANN_BLOCKS: self.block_ids, ANN_DEVICES: self.devices, ANN_VRAM_LIMIT: str(self.vram_limit_mib)}


Usage = dict[str, list[tuple[str, int]]]    # 區塊代號 → [(Job 名稱, 宣告 VRAM MiB)]


def used_mib(usage: Usage, block_id: str) -> int:
    return sum(v for _, v in usage.get(block_id, ()))


def shared_running(layout: Layout, usage: Usage) -> int:
    """共享池執行中（已放行）的工作數。"""
    shared = {b.id for b in layout.shared}
    return len({job for bid, rows in usage.items() if bid in shared for job, _ in rows})


def choose(layout: Layout, req: Request, usage: Usage) -> Choice | None:
    """選區塊；選不到回 None（維持等待）。usage 不會被修改。"""
    if req.pool == EXCLUSIVE:
        count = max(1, req.gpu_count)
        free = [b for b in layout.exclusive
                if not usage.get(b.id) and b.task_limit_mib >= req.vram_mib]
        free.sort(key=lambda b: b.number)
        if len(free) < count:
            return None
        return Choice(blocks=tuple(free[:count]), vram_mib=req.vram_mib)
    if req.pool == SHARED:
        if shared_running(layout, usage) >= layout.settings.max_concurrent_shared:
            return None
        fits = [(b.task_limit_mib - used_mib(usage, b.id), b) for b in layout.shared]
        fits = [(left, b) for left, b in fits if left >= req.vram_mib and b.task_limit_mib > 0]
        if not fits:
            return None
        _, best = max(fits, key=lambda t: (t[0], -t[1].number))
        return Choice(blocks=(best,), vram_mib=req.vram_mib)
    return None


def plan(layout: Layout, pending: list[Request], usage: Usage) -> list[tuple[Request, Choice]]:
    """依號碼牌順序為等待中的工作選區塊。每個池嚴格 FIFO：隊首選不到，同池後面的都不放行。"""
    usage = {k: list(v) for k, v in usage.items()}
    blocked: set[str] = set()
    out: list[tuple[Request, Choice]] = []
    for req in sorted(pending, key=lambda r: (r.created, r.workload)):
        if req.pool in blocked:
            continue
        choice = choose(layout, req, usage)
        if choice is None:
            blocked.add(req.pool)
            continue
        for b in choice.blocks:
            usage.setdefault(b.id, []).append((req.job, req.vram_mib))
        out.append((req, choice))
    return out


# ---------------------------------------------------------------- Workload 讀取

def _conditions(obj: dict) -> dict[str, str]:
    return {c.get("type"): c.get("status") for c in ((obj.get("status") or {}).get("conditions") or [])}


def _check(wl: dict) -> dict | None:
    return next((c for c in ((wl.get("status") or {}).get("admissionChecks") or []) if c.get("name") == CHECK_NAME),
                None)


def _job_name(wl: dict) -> str:
    for ref in (wl.get("metadata") or {}).get("ownerReferences") or []:
        if ref.get("kind") == "Job":
            return ref.get("name") or ""
    return ""


def _podset(wl: dict) -> dict:
    sets = (wl.get("spec") or {}).get("podSets") or []
    return sets[0] if sets else {}


def _int(value, default: int = 0) -> int:
    try:
        return int(str(value))
    except (TypeError, ValueError):
        return default


def _requests(template: dict) -> dict[str, int]:
    out: dict[str, int] = defaultdict(int)
    for c in ((template.get("spec") or {}).get("containers") or []):
        res = c.get("resources") or {}
        for key in (RES_BLOCK, RES_VRAM, RES_SHARED):
            out[key] += _int((res.get("requests") or {}).get(key) or (res.get("limits") or {}).get(key))
    return out


def request_of(wl: dict, pool: str) -> Request:
    meta = wl.get("metadata") or {}
    template = _podset(wl).get("template") or {}
    ann = ((template.get("metadata") or {}).get("annotations")) or {}
    req = _requests(template)
    if pool == EXCLUSIVE:
        count = req[RES_BLOCK] or _int(ann.get(ANN_GPU_COUNT), 1)
        vram = _int(ann.get(ANN_VRAM))
    else:
        count = 1
        vram = req[RES_VRAM] or _int(ann.get(ANN_VRAM))
    return Request(workload=meta.get("name", ""), job=_job_name(wl), pool=pool, gpu_count=count, vram_mib=vram,
                   created=meta.get("creationTimestamp") or "")


def _pool_of(wl: dict) -> str | None:
    cq = ((wl.get("status") or {}).get("admission") or {}).get("clusterQueue")
    return cq if cq in (EXCLUSIVE, SHARED) else None


def _placed_annotations(check: dict | None) -> dict[str, str]:
    for update in (check or {}).get("podSetUpdates") or []:
        ann = update.get("annotations") or {}
        if ANN_BLOCKS in ann:
            return ann
    return {}


def in_use(workloads: list[dict], pods: list | None = None) -> Usage:
    """區塊使用中：檢查 Ready、配額仍保留、未結束的 Workload，加上帶區塊註記、尚未結束的 Pod。"""
    usage: Usage = defaultdict(list)
    seen: set[tuple[str, str]] = set()

    def add(blocks: str, job: str, vram: int) -> None:
        for bid in (b.strip() for b in blocks.split(",") if b.strip()):
            if (bid, job) not in seen:
                seen.add((bid, job))
                usage[bid].append((job, vram))

    for wl in workloads:
        cond = _conditions(wl)
        check = _check(wl)
        if cond.get("Finished") == "True" or cond.get("QuotaReserved") != "True":
            continue
        if not check or check.get("state") != "Ready":
            continue
        ann = _placed_annotations(check)
        if not ann:
            continue
        pool = _pool_of(wl) or (SHARED if _requests((_podset(wl).get("template") or {}))[RES_SHARED] else EXCLUSIVE)
        add(ann[ANN_BLOCKS], _job_name(wl) or wl["metadata"]["name"], request_of(wl, pool).vram_mib)
    for p in pods or []:
        meta = p.metadata
        ann = meta.annotations or {}
        phase = (p.status.phase if p.status else "") or ""
        if ANN_BLOCKS not in ann or phase in ("Succeeded", "Failed"):
            continue
        job = (meta.labels or {}).get("job-name") or meta.name
        vram = _int(ann.get(ANN_VRAM))
        if not vram:
            vram = sum(_int(((c.resources.requests or {}) if c.resources else {}).get(RES_VRAM))
                       for c in (p.spec.containers or []))
        add(ann[ANN_BLOCKS], job, vram)
    return dict(usage)


def waiting_requests(workloads: list[dict]) -> list[Request]:
    """配額已保留、本檢查仍 Pending（或 Retry）、尚未放行的 Workload。"""
    out = []
    for wl in workloads:
        cond = _conditions(wl)
        check = _check(wl)
        pool = _pool_of(wl)
        if not check or pool is None or check.get("state") not in ("Pending", "Retry"):
            continue
        if cond.get("QuotaReserved") != "True" or cond.get("Finished") == "True" or cond.get("Admitted") == "True":
            continue
        out.append(request_of(wl, pool))
    return out


def _now() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def ready_patch(wl: dict, choice: Choice) -> dict:
    """把本檢查設為 Ready 並帶 podSetUpdates 的 status 合併修補。admissionChecks 整份送出（合併修補會取代清單），
    其他檢查原樣保留；帶 resourceVersion，期間被改過就 409、下一輪再試。"""
    name = _podset(wl).get("name") or "main"
    checks = []
    for c in (wl.get("status") or {}).get("admissionChecks") or []:
        c = dict(c)
        if c.get("name") == CHECK_NAME:
            c.update(state="Ready", lastTransitionTime=_now(),
                     message=f"已分配 GPU 區塊 {choice.block_ids}（{choice.devices}）",
                     podSetUpdates=[{"name": name, "annotations": choice.annotations()}])
        checks.append(c)
    return {"metadata": {"resourceVersion": wl["metadata"].get("resourceVersion")},
            "status": {"admissionChecks": checks}}


# ---------------------------------------------------------------- 叢集讀寫

class PlacementController:
    """kube.py 使用：列 Workload、算使用中、放行。custom＝CustomObjectsApi，core＝CoreV1Api。"""

    def __init__(self, *, custom, core, namespace: str):
        self.custom, self.core, self.namespace = custom, core, namespace

    def workloads(self) -> list[dict]:
        body = self.custom.list_namespaced_custom_object(KUEUE_GROUP, KUEUE_VERSION, self.namespace, "workloads")
        return list(body.get("items") or [])

    def pods(self) -> list:
        try:
            return self.core.list_namespaced_pod(self.namespace, label_selector="platform/job-id").items
        except Exception:   # noqa: BLE001 —— Pod 只是補強；讀不到時以 Workload 為準
            log.warning("讀取工作 Pod 失敗，區塊使用中只依 Workload 判斷", exc_info=True)
            return []

    def usage(self, workloads: list[dict] | None = None) -> Usage:
        return in_use(self.workloads() if workloads is None else workloads, self.pods())

    def run(self, layout: Layout) -> list[tuple[Request, Choice]]:
        """一輪放行前檢查。回傳這一輪放行的工作。"""
        from kubernetes.client.exceptions import ApiException

        items = self.workloads()
        pending = waiting_requests(items)
        if not pending:
            return []
        by_name = {wl["metadata"]["name"]: wl for wl in items}
        done = []
        for req, choice in plan(layout, pending, self.usage(items)):
            try:
                self.custom.patch_namespaced_custom_object_status(
                    KUEUE_GROUP, KUEUE_VERSION, self.namespace, "workloads", req.workload,
                    ready_patch(by_name[req.workload], choice))
            except ApiException as exc:
                if exc.status in (404, 409):
                    # Workload 被刪（取消、調整順序）或剛被改過：這一輪先停，下一輪重算（不能讓後面的插隊）
                    log.info("Workload %s 放行時狀態已變（%s），下一輪重試", req.workload, exc.status)
                    break
                raise
            log.info("放行 %s（%s）：區塊 %s、GPU %s、上限 %d MiB", req.job, req.pool, choice.block_ids,
                     choice.devices, choice.vram_limit_mib)
            done.append((req, choice))
        return done

    def ensure_check_active(self) -> None:
        """AdmissionCheck 的 Active 條件由控制器（平台 API）負責設定；不是 True 時 ClusterQueue 不放行任何工作。"""
        from kubernetes.client.exceptions import ApiException

        try:
            ac = self.custom.get_cluster_custom_object(KUEUE_GROUP, KUEUE_VERSION, "admissionchecks", CHECK_NAME)
        except ApiException as exc:
            if exc.status == 404:
                log.warning("AdmissionCheck %s 不存在：GPU 佇列不會放行（套用 components/gpu-blocks 的 Kueue 設定）",
                            CHECK_NAME)
                return
            raise
        if (ac.get("spec") or {}).get("controllerName") != CONTROLLER_NAME:
            return
        if _conditions(ac).get("Active") == "True":
            return
        self.custom.patch_cluster_custom_object_status(
            KUEUE_GROUP, KUEUE_VERSION, "admissionchecks", CHECK_NAME,
            {"status": {"conditions": [{"type": "Active", "status": "True", "reason": "Active",
                                        "message": "平台 API 的 GPU 區塊放行檢查運作中", "lastTransitionTime": _now(),
                                        "observedGeneration": (ac.get("metadata") or {}).get("generation", 0)}]}})
