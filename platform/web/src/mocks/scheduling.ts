// 模擬 platform/api 的排程 API（app/scheduling）：語意照 FakeJobBackend（StrictFIFO、號碼牌、區塊；docs/specs/gpu-ticket-vram.md 9.2～9.7）。
// GPU 工作以「區塊」放行：獨佔取號碼最小的空區塊 × 張數；共享放在剩餘最多且放得下的區塊，另有同時執行數上限。
// 模擬的訓練（GPU）工作實際要用 MOCK_NEED_MIB；宣告的 VRAM 比它小就以記憶體不足（VRAM_OOM）失敗並給建議值。
import { http } from 'msw';
import type {
  AffectedJob,
  CapacityLayout,
  CapacityRejection,
  ExclusiveQueueCapacity,
  GpuCapacitySettings,
  PhysicalCard,
  SharedQueueCapacity,
  VramEstimate,
  VramSource,
  AlertChannel,
  AlertRouting,
  ClusterNode,
  GpuAllocation,
  GpuGroup,
  Job,
  JobKind,
  QueueJob,
  QueueOverview,
  SharedSchedulingSettings,
} from '../pages/scheduling/types';
import type { User } from '../api/types';
import type { TrainingRunGpu } from '../pages/training/api';
import { NODE_POOLS, NODE_PURPOSES, POOL_MODES, type JobResourceProfile, type NodeSetting, type RoutingItem } from '../pages/scheduling/types';
import { mockDb } from './handlers';
import { computeLayout, defaultCapacitySettings, EXCLUSIVE, SHARED } from './gpuCapacity';
import { API, detail, json, jsonBody, moduleState, noContent, requireAdmin, requireProject, validation } from './support';

interface SimJob extends Job {
  pool: string;
  gpus: number;
  duration: number;
  fail: boolean;
  node: string | null;
  slots: number[];
  endsAt: number | null;
  timeout: number | null;
  /** 佇列中的先後（建立順序；調整順序或恢復排隊時重新編號，排到最後） */
  seq: number;
  heldBy?: string | null;
  heldAt?: string | null;
  // ---- 號碼牌與 VRAM ----
  ticket_no?: number | null;
  gpu_count?: number;
  vram_mib?: number;
  vram_source?: VramSource | '';
  peak_vram_mib?: number | null;
  /** 放行後的區塊代號 */
  blocks?: string[];
  suggested_vram_mib?: number | null;
}

/** 模擬的訓練（GPU）工作實際需要的 VRAM（MiB）：宣告比這個小就記憶體不足 */
export const MOCK_NEED_MIB = 3000;
/** 模擬的實體卡（驗收模式：1 張 RTX PRO 6000，切 3 個區塊） */
const MOCK_CARDS: PhysicalCard[] = [
  { index: 0, uuid: 'GPU-1fbbcd09-0000-4000-8000-00000000mock', total_mib: 97887, node: 'ai-platform-worker3' },
];

interface SimNode {
  name: string;
  pool: string | null;
  physical: number;
  capacity: number;
  cpuSlots: number;
}

type NodeSettingRow = NodeSetting;

interface State {
  nodeSettings: NodeSettingRow[];
  groups: GpuGroup[];
  settings: SharedSchedulingSettings;
  capacity: GpuCapacitySettings;
  cards: PhysicalCard[];
  /** 每個池下一張號碼牌 */
  tickets: Record<string, number>;
  jobs: SimJob[];
  nodes: SimNode[];
  nextJobId: number;
  /** 模擬時鐘相對於真實時間的位移（秒），測試用 advanceMockClock 推進 */
  offset: number;
  available: boolean;
}

function seed(): State {
  return {
    nodeSettings: [],
    groups: [
      { name: 'gpu-exclusive', pool: 'gpu-exclusive', gpu_count: 2, mode: 'exclusive', queue: 'gpu-exclusive', gpu_model: '', detected_models: [], model_label: '', gpu_tier: '' },
      { name: 'gpu-shared', pool: 'gpu-shared', gpu_count: 1, mode: 'shared', queue: 'gpu-shared', gpu_model: '',
        detected_models: ['NVIDIA-RTX-PRO-6000-Blackwell-Workstation-Edition'], model_label: 'NVIDIA-RTX-PRO-6000-Blackwell-Workstation-Edition' },
    ],
    settings: { time_slice_replicas: 4, job_timeout_minutes: 60 },
    capacity: defaultCapacitySettings(),
    cards: MOCK_CARDS,
    tickets: {},
    jobs: [],
    nodes: [
      { name: 'ai-platform-control-plane', pool: null, physical: 0, capacity: 0, cpuSlots: 0 },
      { name: 'ai-platform-worker', pool: 'cpu-web', physical: 0, capacity: 0, cpuSlots: 8 },
      { name: 'ai-platform-worker2', pool: 'cpu-data', physical: 0, capacity: 0, cpuSlots: 8 },
      { name: 'ai-platform-worker3', pool: 'gpu-exclusive', physical: 2, capacity: 2, cpuSlots: 8 },
      { name: 'ai-platform-worker4', pool: 'gpu-shared', physical: 1, capacity: 4, cpuSlots: 8 },
    ],
    nextJobId: 1,
    offset: 0,
    available: true,
  };
}

const state = () => {
  const s = moduleState('scheduling', seed);
  // 舊的持久化狀態沒有區塊設定
  s.capacity ??= defaultCapacitySettings();
  s.cards ??= MOCK_CARDS;
  s.tickets ??= {};
  return s;
};

const layoutOf = (s: State): CapacityLayout | null => computeLayout(s.cards, s.capacity).layout;

/** 測試用：改模擬的實體卡（例如正式三卡） */
export function setMockGpuCards(cards: PhysicalCard[]): void {
  const s = state();
  s.cards = cards;
  s.capacity = { ...s.capacity, blocks: [] };
}
const clock = (s: State) => Date.now() / 1000 + s.offset;
const iso = (t: number) => new Date(t * 1000).toISOString();
// 舊的持久化狀態沒有 seq：以工作編號代替
const seqOf = (j: SimJob) => j.seq ?? j.id;
const bySeq = (a: SimJob, b: SimJob) => seqOf(a) - seqOf(b);
const nextSeq = (s: State) => s.jobs.reduce((m, j) => Math.max(m, seqOf(j)), 0) + 1;

/** 測試用：把模擬時鐘往前推（秒）。 */
export function advanceMockClock(seconds: number): void {
  state().offset += seconds;
}

/** 測試用：模擬「排程服務尚未設定」（503）。 */
export function setSchedulingAvailable(available: boolean): void {
  state().available = available;
}

export function mockJobs(): Job[] {
  const s = state();
  sync(s);
  return s.jobs.map(jobOut);
}

function usedSlots(s: State, node: SimNode): Set<number> {
  return new Set(s.jobs.filter((j) => j.status === 'running' && j.node === node.name).flatMap((j) => j.slots));
}

const runningGpu = (s: State) => s.jobs.filter((j) => j.status === 'running' && (j.blocks?.length ?? 0) > 0);

/** 區塊用量：區塊代號 → 執行中的工作 */
function blockJobs(s: State, id: string): SimJob[] {
  return runningGpu(s).filter((j) => j.blocks!.includes(id));
}

/** 放行前選區塊（9.3）；選不到回 null，並回等待原因 */
function chooseBlocks(s: State, job: SimJob, layout: CapacityLayout): { blocks: string[] | null; reason: string } {
  if (job.pool === EXCLUSIVE) {
    const ex = layout.blocks.filter((b) => b.pool === EXCLUSIVE);
    const free = ex.filter((b) => blockJobs(s, b.id).length === 0);
    const need = job.gpu_count || 1;
    if (free.length >= need) return { blocks: free.slice(0, need).map((b) => b.id), reason: '' };
    const busy = ex
      .filter((b) => blockJobs(s, b.id).length > 0)
      .map((b) => `區塊 ${b.number} 執行 ${blockJobs(s, b.id).map((j) => `#${j.ticket_no ?? j.id}`).join('、')}`);
    return { blocks: null, reason: `需要 ${need} 塊，目前空 ${free.length} 塊${busy.length ? `（${busy.join('；')}）` : ''}` };
  }
  const sharedBlocks = layout.blocks.filter((b) => b.pool === SHARED);
  const running = runningGpu(s).filter((j) => j.pool === SHARED).length;
  if (running >= layout.shared.max_concurrent) {
    return { blocks: null, reason: `共享池已有 ${running} 件執行中（上限 ${layout.shared.max_concurrent}）` };
  }
  const room = sharedBlocks
    .map((b) => ({ b, left: b.task_limit_mib - blockJobs(s, b.id).reduce((a, j) => a + (j.vram_mib ?? 0), 0) }))
    .sort((x, y) => y.left - x.left);
  const best = room[0];
  const need = job.vram_mib ?? 0;
  if (best && best.left >= need) return { blocks: [best.b.id], reason: '' };
  return {
    blocks: null,
    reason: `需要 ${(need / 1024).toFixed(1)} GB，可用最多 ${(Math.max(0, best?.left ?? 0) / 1024).toFixed(1)} GB${best ? `（區塊 ${best.b.number}）` : ''}`,
  };
}

function place(s: State, job: SimJob): boolean {
  if (job.pool === EXCLUSIVE || job.pool === SHARED) {
    const layout = layoutOf(s);
    if (!layout) return false;
    const chosen = chooseBlocks(s, job, layout);
    if (!chosen.blocks) return false;
    job.blocks = chosen.blocks;
    const card = layout.blocks.find((b) => b.id === chosen.blocks![0])!.card;
    job.node = layout.cards.find((c) => c.index === card)?.node ?? null;
    job.slots = [];
    return true;
  }
  for (const node of s.nodes.filter((n) => n.pool === job.pool)) {
    if (job.gpus > 0) {
      const used = usedSlots(s, node);
      const free = Array.from({ length: node.capacity }, (_, i) => i).filter((i) => !used.has(i));
      if (free.length >= job.gpus) {
        job.slots = free.slice(0, job.gpus);
        job.node = node.name;
        return true;
      }
    } else if (s.jobs.filter((j) => j.status === 'running' && j.node === node.name).length < node.cpuSlots) {
      job.node = node.name;
      return true;
    }
  }
  return false;
}

function schedule(s: State, now: number): void {
  const queues = new Set(s.jobs.filter((j) => j.status === 'queued').map((j) => j.queue));
  for (const queue of queues) {
    // StrictFIFO：排頭放不下時，後面的也不能插隊
    for (const job of s.jobs.filter((j) => j.status === 'queued' && j.queue === queue).sort(bySeq)) {
      if (!place(s, job)) break;
      job.status = 'running';
      job.started_at = iso(now);
      const runtime = job.timeout ? Math.min(job.duration, job.timeout) : job.duration;
      job.endsAt = now + runtime;
    }
  }
}

function finish(job: SimJob): void {
  const gpuJob = (job.blocks?.length ?? 0) > 0;
  if (gpuJob) job.peak_vram_mib = Math.min(MOCK_NEED_MIB, job.vram_mib ?? MOCK_NEED_MIB);
  if (gpuJob && (job.vram_mib ?? 0) < MOCK_NEED_MIB) {
    // 記憶體不足（9.5）：建議值＝max(最高用量, 宣告) × 1.15，進位到 GB
    const peak = job.peak_vram_mib ?? 0;
    job.status = 'failed';
    job.suggested_vram_mib = suggestedVram(peak, job.vram_mib ?? 0);
    job.message = `VRAM_OOM：GPU 記憶體不足，實際用到 ${(peak / 1024).toFixed(1)} GB（宣告 ${((job.vram_mib ?? 0) / 1024).toFixed(1)} GB）`;
  } else if (job.timeout && job.duration > job.timeout) {
    job.status = 'failed';
    job.message = '超過執行時限';
  } else if (job.fail) {
    job.status = 'failed';
    job.message = '工作執行失敗：容器以錯誤結束（容器結束碼 1；最後的紀錄：測試工作：依設定以失敗結束）';
  } else {
    job.status = 'succeeded';
  }
  job.finished_at = iso(job.endsAt!);
  job.slots = [];
}

function sync(s: State): void {
  const now = clock(s);
  for (;;) {
    const due = s.jobs.filter((j) => j.status === 'running' && j.endsAt !== null && j.endsAt <= now);
    if (due.length === 0) break;
    const first = due.reduce((a, b) => (a.endsAt! <= b.endsAt! ? a : b));
    finish(first);
    schedule(s, first.endsAt!);
  }
  schedule(s, now);
}

/** 排隊中的順位與等待原因（9.4：前面還有號碼 → 隊首等資源） */
function waitInfo(s: State, j: SimJob): { position: number | null; wait_reason: string | null } {
  if (j.status !== 'queued') return { position: null, wait_reason: null };
  const waiting = s.jobs.filter((x) => x.queue === j.queue && x.status === 'queued').sort(bySeq);
  const i = waiting.findIndex((x) => x.id === j.id);
  if (i > 0) {
    const ahead = waiting.slice(0, i).map((x) => `#${x.ticket_no ?? x.id}`);
    return { position: i + 1, wait_reason: `前面還有 ${i} 個號碼（${ahead.slice(0, 5).join('、')}${ahead.length > 5 ? '…' : ''}）` };
  }
  const layout = layoutOf(s);
  if ((j.pool === EXCLUSIVE || j.pool === SHARED) && layout) return { position: 1, wait_reason: chooseBlocks(s, j, layout).reason || null };
  return { position: 1, wait_reason: null };
}

function jobOut(j: SimJob): Job {
  const { id, project_id, user, kind, gpu_group, queue, status, k8s_name, message, created_at, started_at, finished_at } = j;
  const gpu = j.pool === EXCLUSIVE || j.pool === SHARED;
  return {
    id, project_id, user, kind, gpu_group, queue, status, k8s_name, message, created_at, started_at, finished_at,
    ticket_no: j.ticket_no ?? null,
    gpu_count: gpu ? (j.gpu_count ?? 1) : 0,
    vram_mib: gpu ? (j.vram_mib ?? 0) : 0,
    vram_source: j.vram_source ?? '',
    peak_vram_mib: j.peak_vram_mib ?? null,
    gpu_blocks: (j.blocks ?? []).join(','),
    ...waitInfo(state(), j),
    suggested_vram_mib: j.suggested_vram_mib ?? null,
  };
}

function nodeOut(n: SimNode): ClusterNode {
  return {
    name: n.name,
    pool: n.pool,
    ready: true,
    gpu_capacity: n.capacity,
    gpu_allocatable: n.capacity,
    gpu_physical: n.physical,
    gpu_reserved: 0,
    // 與後端 FakeJobBackend 相同的假值：16 核、64 GiB；用量 0.5 核＋每件執行中工作 1 核
    cpu_capacity: 16,
    cpu_allocatable: 16,
    memory_capacity: 64 * 1024 ** 3,
    memory_allocatable: 64 * 1024 ** 3,
    cpu_usage: 0.5,
    memory_usage: 2 * 1024 ** 3,
  };
}

function dashboard(s: State): GpuAllocation[] {
  const rows: GpuAllocation[] = [];
  const layout = layoutOf(s);
  for (const job of s.jobs) {
    if (job.status !== 'running' || job.gpus === 0 || !job.node) continue;
    if (job.blocks?.length && layout) {
      // 區塊工作：GPU 編號＝區塊所在卡、時間片欄位放區塊號碼 − 1
      for (const id of job.blocks) {
        const b = layout.blocks.find((x) => x.id === id);
        if (!b) continue;
        rows.push({ node: job.node, gpu_index: b.card, slot: b.number - 1, k8s_name: job.k8s_name, project_id: job.project_id, job_id: job.id,
          training_id: job.kind === 'training' ? job.id : null, user: job.user, gpu_group: job.gpu_group, queue: job.queue });
      }
      continue;
    }
    const node = s.nodes.find((n) => n.name === job.node)!;
    const replicas = Math.max(1, Math.floor(node.capacity / Math.max(1, node.physical)));
    for (const slot of job.slots) {
      rows.push({
        node: node.name,
        gpu_index: Math.floor(slot / replicas),
        slot: slot % replicas,
        k8s_name: job.k8s_name,
        project_id: job.project_id,
        job_id: job.id,
        training_id: job.kind === 'training' ? job.id : null,
        user: job.user,
        gpu_group: job.gpu_group,
        queue: job.queue,
      });
    }
  }
  return rows.sort((a, b) => a.node.localeCompare(b.node) || a.gpu_index - b.gpu_index || a.slot - b.slot);
}

const unavailable = () => detail(503, '排程服務尚未設定（JOB_BACKEND）');
const ACTIONS = ['hold', 'resume'] as const;

const k8sName = (id: number, salt: number) => `job-${id}-${((id + salt) * 2654435761).toString(16).slice(-6)}`;

function hold(s: State, job: SimJob, user: User): Response {
  if (job.status === 'running') return detail(409, `工作 ${job.id} 已在執行中，無法暫存（執行中的訓練無法中途保存進度，只能取消）`);
  if (job.status === 'held') return detail(409, `工作 ${job.id} 已經暫存`);
  if (job.status !== 'queued') return detail(409, `工作 ${job.id} 已結束（${job.status}），無法暫存`);
  Object.assign(job, { status: 'held', message: `由 ${user.username} 暫存，恢復排隊後重新排到佇列最後`, heldBy: user.username, heldAt: iso(clock(s)) });
  return json(jobOut(job));
}

function resume(s: State, job: SimJob): Response {
  if (job.status !== 'held') return detail(409, `工作 ${job.id} 不是暫存狀態（${job.status}），無法恢復排隊`);
  const seq = nextSeq(s);
  Object.assign(job, { status: 'queued', message: '', heldBy: null, heldAt: null, seq, k8s_name: k8sName(job.id, seq) });
  schedule(s, clock(s));
  return json(jobOut(job));
}

function queueNames(s: State): string[] {
  const names = [...new Set(s.groups.map((g) => g.pool))].sort();
  if (!names.includes('cpu-data')) names.push('cpu-data');
  for (const j of s.jobs) if (!names.includes(j.queue) && ['queued', 'running', 'held'].includes(j.status)) names.push(j.queue);
  return names;
}

function overview(s: State): QueueOverview[] {
  const projects = mockDb().projects;
  const row = (j: SimJob, position: number | null): QueueJob => ({
    id: j.id, project_id: j.project_id, project_name: projects.find((p) => p.id === j.project_id)?.name ?? '', user: j.user,
    kind: j.kind, status: j.status, queue: j.queue, k8s_name: j.k8s_name, created_at: j.created_at, started_at: j.started_at,
    position, admitted: false, training_run: null, inference_id: null, held_by: j.heldBy ?? null, held_at: j.heldAt ?? null,
    ticket_no: j.ticket_no ?? null, gpu_count: j.gpu_count ?? 0, vram_mib: j.vram_mib ?? 0, vram_source: j.vram_source ?? '',
    wait_reason: waitInfo(s, j).wait_reason, gpu_blocks: (j.blocks ?? []).join(','),
  });
  const layout = layoutOf(s);
  return queueNames(s).map((queue) => {
    const jobs = s.jobs.filter((j) => j.queue === queue);
    return {
      queue,
      running: jobs.filter((j) => j.status === 'running').map((j) => row(j, null)),
      waiting: jobs.filter((j) => j.status === 'queued').sort(bySeq).map((j, i) => row(j, i + 1)),
      held: jobs.filter((j) => j.status === 'held').map((j) => row(j, null)),
      usage: queue === 'cpu-data'
        ? { cpu: { quota: 16, used: jobs.filter((x) => x.status === 'running').length }, memory: { quota: 24 * 1024 ** 3, used: 0 } }
        : null,
      capacity: layout ? queueCapacity(s, queue, layout) : null,
    };
  });
}

function queueCapacity(s: State, queue: string, layout: CapacityLayout): ExclusiveQueueCapacity | SharedQueueCapacity | null {
  const running = runningGpu(s).filter((j) => j.pool === queue);
  if (queue === EXCLUSIVE) {
    const ids = new Set(layout.blocks.filter((b) => b.pool === EXCLUSIVE).map((b) => b.id));
    const used = new Set(running.flatMap((j) => j.blocks ?? []).filter((id) => ids.has(id))).size;
    return { blocks: layout.exclusive.blocks, used_blocks: used, max_vram_mib: layout.exclusive.max_vram_mib };
  }
  if (queue === SHARED) {
    const used = running.reduce((a, j) => a + (j.vram_mib ?? 0), 0);
    return {
      total_mib: layout.shared.total_mib, used_mib: used, resident_mib: layout.shared.resident_mib,
      free_mib: Math.max(0, layout.shared.total_mib - used), max_vram_mib: layout.shared.max_vram_mib,
      running: running.length, max_concurrent: layout.shared.max_concurrent,
    };
  }
  return null;
}

// ---- VRAM 需求與送出檢查（9.4、9.6） ----

const TEMPLATE_DEFAULT_MIB: Record<string, number> = {
  image_classification: 8192, image_detection: 8192, image_segmentation: 8192,
  tabular_classification: 2048, tabular_regression: 2048,
};
/** 對照表（T0-6 的格式；模擬兩筆） */
const MOCK_BENCHMARKS = [
  { template: 'image_classification', backbone: 'DenseNet121', image_size: 224, batch_size: 16, peak_mib: 5800 },
  { template: 'image_segmentation', backbone: 'ResNet50', image_size: 256, batch_size: 8, peak_mib: 9200 },
];

export interface EstimateQuery {
  template?: string | null;
  backbone?: string | null;
  image_size?: number | null;
  batch_size?: number | null;
}

/** 依 9.6 的順序估 VRAM（模擬：管理員覆寫略過） */
export function estimateVram(projectId: number, q: EstimateQuery): { vram_mib: number; source: VramSource; detail: string } {
  const s = state();
  const sameKey = s.jobs.filter((j) => j.project_id === projectId && j.status === 'succeeded' && j.peak_vram_mib && !q.template).slice(-10);
  if (sameKey.length >= 3) {
    const peaks = sameKey.map((j) => j.peak_vram_mib!).sort((a, b) => a - b);
    const p95 = peaks[Math.min(peaks.length - 1, Math.ceil(peaks.length * 0.95) - 1)];
    return { vram_mib: Math.ceil(p95 * 1.15), source: 'history',
      detail: `最近 ${sameKey.length} 件成功的同類工作，最高用量 P95 ${(p95 / 1024).toFixed(1)} GB × 1.15` };
  }
  const bench = MOCK_BENCHMARKS.find((b) => b.template === q.template && b.backbone === q.backbone && b.image_size === q.image_size && b.batch_size === q.batch_size);
  if (bench) {
    return { vram_mib: Math.ceil((bench.peak_mib + 600) * 1.15), source: 'benchmark',
      detail: `對照表實測 ${(bench.peak_mib / 1024).toFixed(1)} GB（${bench.backbone}、${bench.image_size}×${bench.image_size}、batch ${bench.batch_size}）＋ CUDA context 0.6 GB，× 1.15` };
  }
  const mib = q.template ? (TEMPLATE_DEFAULT_MIB[q.template] ?? 8192) : 4096;
  return { vram_mib: mib, source: 'default', detail: q.template ? '這個範本的預設值（還沒有歷史紀錄或對照表）' : '測試工作「訓練（GPU）」的預設值' };
}

export const VRAM_SOURCE_TEXT: Record<VramSource, string> = {
  admin: '管理員指定', user: '使用者指定', history: '依歷史紀錄', benchmark: '對照表', default: '範本預設',
};

function poolOfGroup(s: State, group: string | null | undefined): string | null {
  return s.groups.find((g) => g.name === group)?.pool ?? null;
}

/** 這個專案的 GPU 上限（vram-estimate 的 limits） */
export function gpuLimits(group: string | null | undefined): VramEstimate['limits'] | null {
  const s = state();
  const pool = poolOfGroup(s, group);
  const layout = layoutOf(s);
  if (!pool || !layout) return null;
  return pool === EXCLUSIVE
    ? { pool, max_vram_mib: layout.exclusive.max_vram_mib, max_gpu_count: layout.exclusive.blocks }
    : { pool, max_vram_mib: layout.shared.max_vram_mib, max_gpu_count: 1 };
}

const gb = (mib: number) => `${(mib / 1024).toFixed(1)} GB`;

/** 送出檢查：超過上限回 422（四段說明），通過回 null */
export function capacityCheck(pool: string, gpuCount: number, vramMib: number): Response | null {
  const layout = layoutOf(state());
  if (!layout) return null;
  const reject = (r: CapacityRejection) => json({ detail: r }, 422);
  if (pool === EXCLUSIVE) {
    if (gpuCount > layout.exclusive.blocks) {
      return reject({ code: 'gpu_count_exceeds_pool', title: '不允許送出：申請的區塊數超過獨佔池',
        reason: `獨佔池只有 ${layout.exclusive.blocks} 個區塊，一件工作最多申請 ${layout.exclusive.blocks} 張。`,
        action: `把 GPU 張數改成 ${layout.exclusive.blocks} 張以下；需要更多請洽管理員調整「GPU 容量與區塊」。`,
        technical: `gpu_count_exceeds_pool（申請 ${gpuCount} 塊，上限 ${layout.exclusive.blocks} 塊）` });
    }
    if (vramMib > layout.exclusive.max_vram_mib) {
      return reject({ code: 'vram_exceeds_block', title: '不允許送出：VRAM 需求超過獨佔區塊上限',
        reason: `獨佔池每個區塊最多 ${gb(layout.exclusive.max_vram_mib)}，這件工作每張需要 ${gb(vramMib)}。`,
        action: `把 VRAM 需求改成 ${gb(layout.exclusive.max_vram_mib)} 以下（可調小影像大小或 batch），或改用多張 GPU；仍不夠請洽管理員。`,
        technical: `vram_exceeds_block（需要 ${vramMib} MiB，上限 ${layout.exclusive.max_vram_mib} MiB）` });
    }
    return null;
  }
  if (pool === SHARED && vramMib > layout.shared.max_vram_mib) {
    return reject({ code: 'vram_exceeds_pool', title: '不允許送出：VRAM 需求超過共享池上限',
      reason: `共享池一件工作最多 ${gb(layout.shared.max_vram_mib)}（已扣除常駐服務保留），這件工作需要 ${gb(vramMib)}。`,
      action: `把 VRAM 需求改成 ${gb(layout.shared.max_vram_mib)} 以下（可調小影像大小或 batch），或請管理員把專案改到獨佔池的 GPU 群組。`,
      technical: `vram_exceeds_pool（需要 ${vramMib} MiB，上限 ${layout.shared.max_vram_mib} MiB）` });
  }
  return null;
}

/** 訓練送出（mocks/training.ts）共用：依專案的 GPU 群組檢查張數與 VRAM。沒有群組或沒有區塊設定時不檢查。 */
export function gpuRequestRejection(group: string | null | undefined, body: Record<string, unknown>, template: string | null): Response | null {
  const s = state();
  const pool = poolOfGroup(s, group);
  if (!pool) return null;
  const count = pool === SHARED ? 1 : Number(body.gpu_count ?? 1) || 1;
  const vram = typeof body.vram_mib === 'number' && body.vram_mib > 0 ? body.vram_mib : TEMPLATE_DEFAULT_MIB[template ?? ''] ?? 8192;
  return capacityCheck(pool, count, vram);
}

/** 訓練送出與重跑（mocks/training.ts）：專案綁 GPU 群組時，決定張數與 VRAM（使用者指定 → 範本預設），回 run 的 gpu 欄位；沒有群組回 null。
 *  號碼牌由訓練模擬自己數（ticket），不動測試工作的號碼。 */
export function trainingGpu(group: string | null | undefined, body: Record<string, unknown>, template: string | null, ticket: number): TrainingRunGpu | null {
  const pool = poolOfGroup(state(), group);
  if (!pool) return null;
  const count = pool === SHARED ? 1 : Number(body.gpu_count ?? 1) || 1;
  const user = typeof body.vram_mib === 'number' && body.vram_mib > 0;
  const vram = user ? Math.round(body.vram_mib as number) : TEMPLATE_DEFAULT_MIB[template ?? ''] ?? 8192;
  const source: VramSource = user ? 'user' : 'default';
  return { ticket_no: ticket, queue: pool, gpu_count: count, vram_mib: vram, vram_source: source, vram_source_label: VRAM_SOURCE_TEXT[source],
    peak_vram_mib: null, gpu_blocks: '', suggested_vram_mib: null };
}

/** 記憶體不足的建議值（9.5）：max(最高用量, 宣告) × 1.15，進位到 GB */
export function suggestedVram(peak: number, declared: number): number {
  return Math.ceil((Math.max(peak, declared) * 1.15) / 1024) * 1024;
}

/** 改設定後，排隊中的工作會超過新上限的清單 */
function affectedBy(s: State, layout: CapacityLayout | null): AffectedJob[] {
  if (!layout) return [];
  const out: AffectedJob[] = [];
  for (const j of s.jobs.filter((x) => x.status === 'queued' && (x.pool === EXCLUSIVE || x.pool === SHARED))) {
    const count = j.gpu_count ?? 1;
    const vram = j.vram_mib ?? 0;
    let reason = '';
    if (j.pool === EXCLUSIVE && count > layout.exclusive.blocks) reason = `申請 ${count} 張，新設定獨佔池只有 ${layout.exclusive.blocks} 塊`;
    else if (j.pool === EXCLUSIVE && vram > layout.exclusive.max_vram_mib) reason = `每張 ${gb(vram)}，新設定每塊最多 ${gb(layout.exclusive.max_vram_mib)}`;
    else if (j.pool === SHARED && vram > layout.shared.max_vram_mib) reason = `需要 ${gb(vram)}，新設定共享池一件最多 ${gb(layout.shared.max_vram_mib)}`;
    if (reason) out.push({ job_id: j.id, ticket_no: j.ticket_no ?? null, pool: j.pool, vram_mib: vram, gpu_count: count, reason });
  }
  return out;
}

/** 設定本文 → GpuCapacitySettings（缺的欄位沿用目前值） */
function capacityFromBody(cur: GpuCapacitySettings, b: Record<string, unknown>): GpuCapacitySettings {
  const num = (v: unknown, fallback: number) => (v === undefined ? fallback : Number(v));
  const blocks = Array.isArray(b.blocks)
    ? (b.blocks as Record<string, unknown>[]).map((x) => ({
        id: String(x.id), card: Number(x.card), pool: String(x.pool) as GpuCapacitySettings['blocks'][number]['pool'],
        size_mib: x.size_mib === null || x.size_mib === undefined || x.size_mib === '' ? null : Number(x.size_mib),
      }))
    : cur.blocks;
  const resident = b.resident_reserve && typeof b.resident_reserve === 'object'
    ? Object.fromEntries(Object.entries(b.resident_reserve as Record<string, unknown>).map(([k, v]) => [k, Number(v)]))
    : cur.resident_reserve;
  return {
    ...cur,
    driver_reserve_mib: num(b.driver_reserve_mib, cur.driver_reserve_mib),
    safety_margin_pct: num(b.safety_margin_pct, cur.safety_margin_pct),
    resident_reserve: resident,
    blocks,
    max_concurrent_shared: num(b.max_concurrent_shared, cur.max_concurrent_shared),
    job_timeout_minutes: num(b.job_timeout_minutes, cur.job_timeout_minutes),
  };
}

function capacityOut(s: State) {
  const r = computeLayout(s.cards, s.capacity);
  return { settings: s.capacity, cards: s.cards, layout: r.layout, error: r.error };
}

function intField(b: Record<string, unknown>, field: string, min: number, max: number, fallback?: number): number | Response {
  const v = b[field] === undefined ? fallback : b[field];
  if (v === undefined) return validation(field, 'Field required', 'missing');
  if (typeof v !== 'number' || !Number.isInteger(v)) return validation(field, 'Input should be a valid integer', 'int_type', v);
  if (v < min) return validation(field, `Input should be greater than or equal to ${min}`, 'greater_than_equal', v);
  if (v > max) return validation(field, `Input should be less than or equal to ${max}`, 'less_than_equal', v);
  return v;
}

function validateGroup(pool: unknown, mode: unknown, count: unknown): Response | null {
  if (typeof pool !== 'string' || !(pool in POOL_MODES)) {
    return detail(422, `不存在的 GPU 池：${String(pool)}（可用：${Object.keys(POOL_MODES).join(', ')}）`);
  }
  const expected = POOL_MODES[pool as keyof typeof POOL_MODES];
  if (mode !== expected) return detail(422, `${pool} 只能使用 ${expected} 模式`);
  if (typeof count !== 'number' || count < 1) return detail(422, 'GPU 數量至少為 1');
  return null;
}

export const schedulingHandlers = [
  // ---- 專案工作 ----
  http.get(`${API}/projects/:pid/jobs`, ({ request, params }) => {
    const ctx = requireProject(request, params.pid, 'training');
    if (ctx instanceof Response) return ctx;
    const s = state();
    if (!s.available) return unavailable();
    sync(s);
    return json(s.jobs.filter((j) => j.project_id === ctx.project.id).map(jobOut));
  }),
  http.post(`${API}/projects/:pid/jobs`, async ({ request, params }) => {
    const ctx = requireProject(request, params.pid, 'training');
    if (ctx instanceof Response) return ctx;
    const s = state();
    if (!s.available) return unavailable();
    const b = await jsonBody(request);
    const kind = (b.kind ?? 'training') as JobKind;
    if (kind !== 'training' && kind !== 'data-cleaning') {
      return validation('kind', "Input should be 'training' or 'data-cleaning'", 'literal_error', kind);
    }
    const duration = intField(b, 'duration_seconds', 1, 3600, 30);
    if (duration instanceof Response) return duration;
    const memory = intField(b, 'memory_mb', 1, 256, 16);
    if (memory instanceof Response) return memory;
    let group: GpuGroup | undefined;
    if (kind === 'training') {
      if (!ctx.project.gpu_group) return detail(409, `專案「${ctx.project.name}」尚未綁定 GPU 群組，無法送出 GPU 工作`);
      group = s.groups.find((g) => g.name === ctx.project.gpu_group);
      if (!group) return detail(409, `專案綁定的 GPU 群組「${ctx.project.gpu_group}」不存在`);
    }
    const pool = group ? group.pool : 'cpu-data';
    // GPU 需求（9.4、9.6）：先決定 VRAM，再依區塊上限檢查；拒絕時不建立工作、不取號
    let gpuCount = 0;
    let vramMib = 0;
    let vramSource: VramSource | '' = '';
    if (group) {
      gpuCount = pool === SHARED ? 1 : (b.gpu_count === undefined ? 1 : Number(b.gpu_count));
      if (!Number.isInteger(gpuCount) || gpuCount < 1) return validation('gpu_count', 'Input should be greater than or equal to 1', 'greater_than_equal', b.gpu_count);
      if (typeof b.vram_mib === 'number' && b.vram_mib > 0) {
        vramMib = Math.round(b.vram_mib);
        vramSource = 'user';
      } else {
        const e = estimateVram(ctx.project.id, {});
        vramMib = e.vram_mib;
        vramSource = e.source;
      }
      const rejected = capacityCheck(pool, gpuCount, vramMib);
      if (rejected) return rejected;
    }
    sync(s);
    const now = clock(s);
    const id = s.nextJobId++;
    const ticket = group ? (s.tickets[pool] ?? 1) : null;
    if (group) s.tickets[pool] = (ticket ?? 0) + 1;
    const job: SimJob = {
      id,
      project_id: ctx.project.id,
      user: ctx.user.username,
      kind,
      gpu_group: group ? group.name : null,
      queue: pool,
      status: 'queued',
      k8s_name: `job-${id}-${(id * 2654435761).toString(16).slice(-6)}`,
      message: '',
      created_at: iso(now),
      started_at: null,
      finished_at: null,
      pool,
      gpus: group ? 1 : 0,
      duration,
      fail: b.fail === true,
      node: null,
      slots: [],
      endsAt: null,
      timeout: group?.mode === 'shared' ? s.capacity.job_timeout_minutes * 60 : null,
      seq: nextSeq(s),
      ticket_no: ticket,
      gpu_count: gpuCount,
      vram_mib: vramMib,
      vram_source: vramSource,
      peak_vram_mib: null,
      blocks: [],
      suggested_vram_mib: null,
    };
    s.jobs.push(job);
    return json(jobOut(job), 201);
  }),
  http.get(`${API}/projects/:pid/jobs/:jid`, ({ request, params }) => {
    const ctx = requireProject(request, params.pid, 'training');
    if (ctx instanceof Response) return ctx;
    const s = state();
    if (!s.available) return unavailable();
    sync(s);
    const job = s.jobs.find((j) => j.id === Number(params.jid) && j.project_id === ctx.project.id);
    return job ? json(jobOut(job)) : detail(404, `找不到工作 ${params.jid}`);
  }),
  http.post(`${API}/projects/:pid/jobs/:jid/cancel`, ({ request, params }) => {
    const ctx = requireProject(request, params.pid, 'training');
    if (ctx instanceof Response) return ctx;
    const s = state();
    if (!s.available) return unavailable();
    sync(s);
    const job = s.jobs.find((j) => j.id === Number(params.jid) && j.project_id === ctx.project.id);
    if (!job) return detail(404, `找不到工作 ${params.jid}`);
    if (job.status !== 'queued' && job.status !== 'running' && job.status !== 'held') {
      return detail(409, `工作 ${job.id} 已結束（${job.status}），無法取消`);
    }
    job.status = 'cancelled';
    job.finished_at = iso(clock(s));
    job.slots = [];
    job.endsAt = null;
    schedule(s, clock(s));
    return json(jobOut(job));
  }),

  // 測試工作「立即失敗」（後端 service.fail_test_job_now）
  http.post(`${API}/projects/:pid/jobs/:jid/fail-now`, ({ request, params }) => {
    const ctx = requireProject(request, params.pid, 'training');
    if (ctx instanceof Response) return ctx;
    const s = state();
    if (!s.available) return unavailable();
    sync(s);
    const job = s.jobs.find((j) => j.id === Number(params.jid) && j.project_id === ctx.project.id);
    if (!job) return detail(404, `找不到工作 ${params.jid}`);
    if (job.user !== ctx.user.username && ctx.user.account_type !== 'admin') {
      return detail(403, `只有送出工作 ${job.id} 的使用者（${job.user}）或 Admin 可以暫存或恢復排隊`);
    }
    if (job.status !== 'queued' && job.status !== 'running') {
      return detail(409, `工作 ${job.id} 目前是「${job.status}」，只有排隊中或執行中的工作可以立即失敗`);
    }
    job.status = 'failed';
    job.message = `測試工作：由 ${ctx.user.username} 要求立即以失敗結束（區塊已釋放）`;
    job.finished_at = iso(clock(s));
    job.slots = [];
    job.endsAt = null;
    schedule(s, clock(s));
    return json(jobOut(job));
  }),

  // ---- 暫存與恢復排隊 ----
  ...ACTIONS.map((action) => http.post(`${API}/projects/:pid/jobs/:jid/${action}`, ({ request, params }) => {
    const ctx = requireProject(request, params.pid, 'training');
    if (ctx instanceof Response) return ctx;
    const s = state();
    if (!s.available) return unavailable();
    sync(s);
    const job = s.jobs.find((j) => j.id === Number(params.jid) && j.project_id === ctx.project.id);
    if (!job) return detail(404, `找不到工作 ${params.jid}`);
    if (job.user !== ctx.user.username && ctx.user.account_type !== 'admin') {
      return detail(403, `只有送出工作 ${job.id} 的使用者（${job.user}）或 Admin 可以暫存或恢復排隊`);
    }
    return action === 'hold' ? hold(s, job, ctx.user) : resume(s, job);
  })),

  // ---- 佇列順序（Admin） ----
  http.get(`${API}/admin/queues`, ({ request }) => {
    const a = requireAdmin(request);
    if (a instanceof Response) return a;
    const s = state();
    if (!s.available) return unavailable();
    sync(s);
    return json(overview(s));
  }),
  http.put(`${API}/admin/queues/:queue/order`, async ({ request, params }) => {
    const a = requireAdmin(request);
    if (a instanceof Response) return a;
    const s = state();
    if (!s.available) return unavailable();
    const queue = String(params.queue);
    if (!queueNames(s).includes(queue)) return detail(404, `找不到佇列 ${queue}`);
    const b = await jsonBody(request);
    const ids = b.job_ids;
    if (!Array.isArray(ids) || !ids.every((x) => Number.isInteger(x))) {
      return validation('job_ids', 'Input should be a valid list', 'list_type', ids ?? null);
    }
    if (new Set(ids).size !== ids.length) return detail(422, '工作清單有重複的編號');
    sync(s);
    const waiting = s.jobs.filter((j) => j.queue === queue && j.status === 'queued').sort(bySeq);
    const current = waiting.map((j) => j.id);
    if (current.length !== ids.length || !ids.every((id) => current.includes(id as number))) {
      return detail(409, `佇列 ${queue} 目前等待中的工作是 ${current.join('、') || '（沒有）'}，與送出的清單不同（可能有工作已開始或剛送出）；請重新整理後再調整`);
    }
    // 與平台相同：開頭已在正確位置的不動，其餘依新順序排到最後
    let keep = 0;
    while (keep < current.length && current[keep] === ids[keep]) keep += 1;
    for (const id of ids.slice(keep) as number[]) {
      const job = waiting.find((j) => j.id === id)!;
      job.seq = nextSeq(s);
      job.k8s_name = k8sName(job.id, job.seq);
    }
    return json({ queue, job_ids: ids });
  }),
  ...ACTIONS.map((action) => http.post(`${API}/admin/jobs/:jid/${action}`, ({ request, params }) => {
    const a = requireAdmin(request);
    if (a instanceof Response) return a;
    const s = state();
    if (!s.available) return unavailable();
    sync(s);
    const job = s.jobs.find((j) => j.id === Number(params.jid));
    if (!job) return detail(404, `找不到工作 ${params.jid}`);
    return action === 'hold' ? hold(s, job, a) : resume(s, job);
  })),

  // ---- GPU 群組 ----
  http.get(`${API}/admin/gpu-groups`, ({ request }) => {
    const a = requireAdmin(request);
    if (a instanceof Response) return a;
    return json(state().groups);
  }),
  http.post(`${API}/admin/gpu-groups`, async ({ request }) => {
    const a = requireAdmin(request);
    if (a instanceof Response) return a;
    const s = state();
    const b = await jsonBody(request);
    if (typeof b.name !== 'string' || !b.name) {
      return validation('name', 'String should have at least 1 character', 'string_too_short', b.name ?? '');
    }
    const bad = validateGroup(b.pool, b.mode, b.gpu_count);
    if (bad) return bad;
    if (s.groups.some((g) => g.name === b.name)) return detail(409, `GPU 群組「${b.name}」已存在`);
    const model = typeof b.gpu_model === 'string' ? b.gpu_model : '';
    const g: GpuGroup = { name: b.name, pool: b.pool as string, gpu_count: b.gpu_count as number, mode: b.mode as string, queue: b.pool as string,
      gpu_model: model, detected_models: [], model_label: model, gpu_tier: typeof b.gpu_tier === 'string' ? b.gpu_tier : '' };
    s.groups.push(g);
    return json(g, 201);
  }),
  http.patch(`${API}/admin/gpu-groups/:name`, async ({ request, params }) => {
    const a = requireAdmin(request);
    if (a instanceof Response) return a;
    const s = state();
    const g = s.groups.find((x) => x.name === params.name);
    if (!g) return detail(404, `找不到 GPU 群組 ${params.name}`);
    const b = await jsonBody(request);
    const next = { pool: b.pool ?? g.pool, mode: b.mode ?? g.mode, gpu_count: b.gpu_count ?? g.gpu_count };
    const bad = validateGroup(next.pool, next.mode, next.gpu_count);
    if (bad) return bad;
    Object.assign(g, next, { queue: next.pool });
    if (typeof b.gpu_model === 'string') Object.assign(g, { gpu_model: b.gpu_model, model_label: b.gpu_model || (g.detected_models ?? []).join('、') });
    if (typeof b.gpu_tier === 'string') Object.assign(g, { gpu_tier: b.gpu_tier });
    return json(g);
  }),
  http.delete(`${API}/admin/gpu-groups/:name`, ({ request, params }) => {
    const a = requireAdmin(request);
    if (a instanceof Response) return a;
    const s = state();
    if (!s.groups.some((x) => x.name === params.name)) return detail(404, `找不到 GPU 群組 ${params.name}`);
    const bound = mockDb().projects.filter((p) => p.gpu_group === params.name).map((p) => p.name);
    if (bound.length) return detail(409, `GPU 群組「${params.name}」仍綁定專案：${bound.join(', ')}`);
    s.groups = s.groups.filter((x) => x.name !== params.name);
    return noContent();
  }),

  // ---- 叢集 ----
  http.get(`${API}/admin/cluster/nodes`, ({ request }) => {
    const a = requireAdmin(request);
    if (a instanceof Response) return a;
    const s = state();
    if (!s.available) return unavailable();
    return json([...s.nodes].sort((x, y) => x.name.localeCompare(y.name)).map(nodeOut));
  }),
  http.get(`${API}/admin/cluster/node-settings`, ({ request }) => {
    const a = requireAdmin(request);
    if (a instanceof Response) return a;
    return json([...state().nodeSettings].sort((x, y) => x.node_name.localeCompare(y.node_name)));
  }),
  http.put(`${API}/admin/cluster/node-settings/:name`, async ({ request, params }) => {
    const a = requireAdmin(request);
    if (a instanceof Response) return a;
    const s = state();
    const name = String(params.name);
    const b = await jsonBody(request);
    const purpose = String(b.purpose ?? '').trim();
    const pool = String(b.pool ?? '').trim();
    const note = String(b.note ?? '').trim();
    if (purpose && !NODE_PURPOSES[purpose]) return detail(422, '節點用途不正確');
    if (pool && !(NODE_POOLS as readonly string[]).includes(pool)) return detail(422, '所屬池不正確');
    if (!s.nodes.some((n) => n.name === name)) return detail(404, `叢集裡沒有節點 ${name}`);
    const row: NodeSettingRow = { node_name: name, purpose, purpose_label: NODE_PURPOSES[purpose] ?? '', pool, note,
      updated_by: 'admin01', updated_at: new Date().toISOString() };
    s.nodeSettings = [...s.nodeSettings.filter((r) => r.node_name !== name), row];
    return json(row);
  }),
  http.get(`${API}/admin/cluster/routing`, ({ request }) => {
    const a = requireAdmin(request);
    if (a instanceof Response) return a;
    const s = state();
    if (!s.available) return unavailable();
    sync(s);
    const poolOf = (node: string | null) => s.nodes.find((n) => n.name === node)?.pool ?? null;
    const deploy = (names: string[]): RoutingItem[] => names.map((w) => ({ namespace: 'ai-platform', kind: 'Deployment', workload: w, pod: `${w}-0`,
      phase: 'Running', expected_pool: 'cpu-web', pod_pool: 'cpu-web', node: 'ai-platform-worker', node_pool: 'cpu-web', ok: true,
      note: '依宣告的池排到節點' }));
    const jobRow = (j: SimJob): RoutingItem => ({ namespace: 'platform-jobs', kind: 'Job', workload: j.k8s_name ?? `job-${j.id}`, pod: `${j.k8s_name}-pod`,
      phase: String(j.status), expected_pool: j.pool, pod_pool: j.pool, node: j.node, node_pool: poolOf(j.node),
      ok: j.node ? poolOf(j.node) === j.pool : null, note: j.node ? '依宣告的池排到節點' : '尚未排到節點' });
    const cat = (category: string, label: string, items: RoutingItem[]) =>
      ({ category, label, items, ok: items.filter((i) => i.ok).length, total: items.length });
    const jobs = [...s.jobs].sort((x, y) => y.id - x.id);
    return json({
      categories: [
        cat('web', '網頁功能', deploy(['api', 'web', 'apisix'])),
        cat('platform', '平台基礎服務', deploy(['postgres', 'minio', 'keycloak'])),
        cat('data', '資料清洗', jobs.filter((j) => j.pool.startsWith('cpu-')).map(jobRow)),
        cat('gpu', 'GPU 訓練／推論', jobs.filter((j) => j.pool.startsWith('gpu-')).map(jobRow)),
      ],
      nodes: s.nodes.map((n) => ({ name: n.name, pool: n.pool })),
    });
  }),
  http.get(`${API}/admin/cluster/gpu-dashboard`, ({ request }) => {
    const a = requireAdmin(request);
    if (a instanceof Response) return a;
    const s = state();
    if (!s.available) return unavailable();
    sync(s);
    return json(dashboard(s));
  }),
  http.get(`${API}/admin/monitoring/alert-routing`, ({ request }) => {
    const a = requireAdmin(request);
    if (a instanceof Response) return a;
    return json(mockAlertRouting());
  }),
  // 服務狀態與目前的告警（後端 app/scheduling/health.py）
  http.get(`${API}/admin/monitoring/status`, ({ request }) => {
    const a = requireAdmin(request);
    if (a instanceof Response) return a;
    const svc = (name: string, label: string, kind = 'Deployment') =>
      ({ name, label, kind, desired: 1, ready: 1, state: 'ok', state_label: '正常' });
    return json({
      services: {
        error: null,
        items: [svc('web', '平台網頁'), svc('api', '平台 API'), svc('apisix', 'API Gateway（APISIX）'),
          svc('keycloak', '登入服務（Keycloak）'), svc('postgres', '資料庫（PostgreSQL）', 'StatefulSet'),
          svc('minio', '物件儲存（MinIO）', 'StatefulSet'), svc('orthanc', '影像伺服器（Orthanc）', 'StatefulSet'),
          svc('hapi', 'FHIR 伺服器（HAPI）'), svc('ollama', '大型語言模型（Ollama）')],
      },
      alerts: {
        error: null,
        items: testAlertSeq > 0
          ? [{ name: 'PlatformTestAlert', category: 'job-failure', category_label: '平台工作失敗', severity: 'info',
              severity_label: '資訊', summary: '【測試告警】平台工作失敗（category=job-failure）',
              starts_at: '2026-12-03T08:00:00Z', state: 'active', test: true }]
          : [],
      },
    });
  }),
  // 發送測試告警（後端 app/scheduling/alert_test.py）：沒帶 test_id 是新的一則，帶上一次的 test_id 是同一則再送一次
  http.post(`${API}/admin/monitoring/test-alert`, async ({ request }) => {
    const a = requireAdmin(request);
    if (a instanceof Response) return a;
    const b = (await jsonBody(request)) as { category?: string; test_id?: string | null };
    const labels: Record<string, string> = { 'job-failure': '平台工作失敗', resource: '資源異常', node: '節點失聯' };
    if (!b.category || !labels[b.category]) return json({ detail: 'category 不正確' }, 422);
    const testId = b.test_id ?? `t${String(++testAlertSeq).padStart(6, '0')}`;
    return json({ category: b.category, label: labels[b.category], test_id: testId, repeat: !!b.test_id,
      labels: { alertname: 'PlatformTestAlert', category: b.category, test: 'true', test_id: testId },
      starts_at: '2026-12-03T08:00:00Z', ends_at: '2026-12-03T08:10:00Z' });
  }),
  // 工作資源設定（platform/api/app/scheduling/resources.py）
  http.get(`${API}/admin/cluster/job-resources`, ({ request }) => {
    const a = requireAdmin(request);
    if (a instanceof Response) return a;
    return json(jobResources().map(profileOut));
  }),
  http.put(`${API}/admin/cluster/job-resources/:key`, async ({ request, params }) => {
    const a = requireAdmin(request);
    if (a instanceof Response) return a;
    const row = jobResources().find((r) => r.key === params.key);
    if (!row) return detail(404, `沒有工作種類 ${String(params.key)}`);
    const b = (await jsonBody(request)) as { cpu_request?: number; cpu_limit?: number | null; memory_mb?: number };
    const req = Number(b.cpu_request), lim = b.cpu_limit == null ? null : Number(b.cpu_limit), mem = Number(b.memory_mb);
    const q = row.queues[0];
    if (!(req >= 0.1)) return detail(422, 'CPU 需求最少 0.1 核');
    if (lim != null && lim < req) return detail(422, 'CPU 上限不能小於 CPU 需求');
    if (!(mem >= 256)) return detail(422, '記憶體上限最少 256 MB');
    if (q?.cpu_quota != null && req > q.cpu_quota)
      return detail(422, `CPU 需求 ${req} 核超過佇列 ${q.queue} 的配額 ${q.cpu_quota} 核，這種工作會永遠排不進去`);
    Object.assign(row, { cpu_request: req, cpu_limit: lim, memory_mb: mem, customized: true, updated_by: a.username,
      updated_at: new Date().toISOString() });
    return json(profileOut(row));
  }),
  http.delete(`${API}/admin/cluster/job-resources/:key`, ({ request, params }) => {
    const a = requireAdmin(request);
    if (a instanceof Response) return a;
    const row = jobResources().find((r) => r.key === params.key);
    if (!row) return detail(404, `沒有工作種類 ${String(params.key)}`);
    Object.assign(row, { ...row.default, customized: false, updated_by: '', updated_at: null });
    return json(profileOut(row));
  }),
  // 瀏覽器測試用：換模擬的實體卡（例如正式三卡），POST /api/__mock/gpu-cards {cards: [{index, uuid, total_mib, node}]}；區塊回到預設配置
  http.post('*/api/__mock/gpu-cards', async ({ request }) => {
    const b = await jsonBody(request);
    if (!Array.isArray(b.cards)) return detail(422, 'cards 必須是清單');
    setMockGpuCards(b.cards as PhysicalCard[]);
    return json(capacityOut(state()));
  }),
  // ---- GPU 容量與區塊（9.7） ----
  http.get(`${API}/admin/cluster/gpu-capacity`, ({ request }) => {
    const a = requireAdmin(request);
    if (a instanceof Response) return a;
    return json(capacityOut(state()));
  }),
  http.post(`${API}/admin/cluster/gpu-capacity/preview`, async ({ request }) => {
    const a = requireAdmin(request);
    if (a instanceof Response) return a;
    const s = state();
    sync(s);
    const next = capacityFromBody(s.capacity, await jsonBody(request));
    const r = computeLayout(s.cards, next);
    return json({ layout: r.layout, error: r.error, affected: affectedBy(s, r.layout) });
  }),
  http.put(`${API}/admin/cluster/gpu-capacity`, async ({ request }) => {
    const a = requireAdmin(request);
    if (a instanceof Response) return a;
    const s = state();
    if (!s.available) return unavailable();
    sync(s);
    const b = await jsonBody(request);
    const next = capacityFromBody(s.capacity, b);
    if (!(next.job_timeout_minutes >= 1 && next.job_timeout_minutes <= 1440)) {
      return validation('job_timeout_minutes', 'Input should be less than or equal to 1440', 'less_than_equal', next.job_timeout_minutes);
    }
    const r = computeLayout(s.cards, next);
    if (!r.layout) return json({ detail: { message: 'GPU 容量設定不合法', errors: r.error } }, 422);
    const affected = affectedBy(s, r.layout);
    if (affected.length && b.confirm !== true) return json({ detail: { affected } }, 409);
    const now = clock(s);
    for (const x of affected) {
      const job = s.jobs.find((j) => j.id === x.job_id)!;
      Object.assign(job, { status: 'failed', finished_at: iso(now), message: `GPU 容量設定已變更（${a.username}）：${x.reason}，這件工作排不到，請調整後重新送出` });
    }
    s.capacity = { ...next, updated_by: a.username, updated_at: new Date().toISOString() };
    s.settings = { ...s.settings, job_timeout_minutes: next.job_timeout_minutes };
    schedule(s, now);
    return json(capacityOut(s));
  }),
  // ---- VRAM 預估（9.6） ----
  http.get(`${API}/projects/:pid/vram-estimate`, ({ request, params }) => {
    const ctx = requireProject(request, params.pid, 'training');
    if (ctx instanceof Response) return ctx;
    const limits = gpuLimits(ctx.project.gpu_group);
    if (!limits) return detail(409, `專案「${ctx.project.name}」尚未綁定 GPU 群組，或沒有 GPU 區塊設定`);
    const u = new URL(request.url);
    const n = (k: string) => (u.searchParams.get(k) ? Number(u.searchParams.get(k)) : null);
    const e = estimateVram(ctx.project.id, { template: u.searchParams.get('template'), backbone: u.searchParams.get('backbone'),
      image_size: n('image_size'), batch_size: n('batch_size') });
    const out: VramEstimate = { ...e, source_label: VRAM_SOURCE_TEXT[e.source], limits };
    return json(out);
  }),
  http.get(`${API}/admin/cluster/shared-scheduling`, ({ request }) => {
    const a = requireAdmin(request);
    if (a instanceof Response) return a;
    return json(state().settings);
  }),
  http.put(`${API}/admin/cluster/shared-scheduling`, async ({ request }) => {
    const a = requireAdmin(request);
    if (a instanceof Response) return a;
    const s = state();
    if (!s.available) return unavailable();
    const b = await jsonBody(request);
    const replicas = intField(b, 'time_slice_replicas', 1, 16);
    if (replicas instanceof Response) return replicas;
    const timeout = intField(b, 'job_timeout_minutes', 1, 1440);
    if (timeout instanceof Response) return timeout;
    s.settings = { time_slice_replicas: replicas, job_timeout_minutes: timeout };
    // 相容：舊設定寫入時轉成新設定的同時執行數與時限（9.7）
    s.capacity = { ...s.capacity, max_concurrent_shared: replicas, job_timeout_minutes: timeout };
    for (const n of s.nodes) if (n.pool === 'gpu-shared') n.capacity = n.physical * replicas;
    sync(s);
    return json(s.settings);
  }),
];

let testAlertSeq = 0;

const GPU_Q = [
  { queue: 'gpu-exclusive', cpu_quota: 16, memory_quota_mb: 32768 },
  { queue: 'gpu-shared', cpu_quota: 16, memory_quota_mb: 32768 },
];
const CPU_Q = [{ queue: 'cpu-data', cpu_quota: 16, memory_quota_mb: 24576 }];

function seedJobResources(): JobResourceProfile[] {
  const mk = (key: string, label: string, description: string, gpu: boolean, cpu: number, memory: number): JobResourceProfile => ({
    key, label, description, queue_kind: gpu ? 'gpu' : 'cpu', queues: gpu ? GPU_Q : CPU_Q,
    cpu_request: cpu, cpu_limit: null, memory_mb: memory,
    default: { cpu_request: cpu, cpu_limit: null, memory_mb: memory }, customized: false, updated_by: '', updated_at: null,
  });
  return [
    mk('training-image', '影像訓練', '影像分類、物件偵測、分割的 No-code 訓練', true, 0.25, 8192),
    mk('training-tabular', '結構式資料訓練', 'CSV 分類、迴歸模型訓練', true, 0.25, 4096),
    mk('inference-image', '影像批次推論', '從資料集批次預測（影像模型）', true, 0.25, 4096),
    mk('inference-tabular', '結構式資料批次推論', '從資料集批次預測（CSV 模型），不占 GPU', false, 0.25, 2048),
    mk('data-cleaning', '資料清洗（CPU）', '資料清洗類 CPU 工作（含「測試工作」送出的資料清洗）', false, 0.1, 512),
  ];
}

const jobResources = () => moduleState('job-resources', seedJobResources);
const profileOut = (r: JobResourceProfile) => ({ ...r, queues: r.queues.map((q) => ({ ...q })), default: { ...r.default } });

/** Dashboard 模擬用：GPU 群組數。 */
export function mockGpuGroupCount(): number {
  return state().groups.length;
}

/** 與 platform/deploy/kind/monitoring/alertmanager.yaml 相同的路由（後端 app/scheduling/alert_routing.py 的回應形狀） */
export function mockAlertRouting(): AlertRouting {
  const email = { kind: 'email' as const, type: 'Email', target: 'ops@ai-platform.local' };
  const webhook = { kind: 'chat' as const, type: 'Webhook' };
  const route = (category: string | null, label: string, receiver: string, channels: AlertChannel[], group_by: string[]) => ({
    category,
    label,
    receiver,
    channels,
    group_by,
    group_wait: '5s',
    group_interval: '1m',
    repeat_interval: '4h',
  });
  return {
    routes: [
      route('job-failure', '平台工作失敗', 'ops-email-webhook', [email, webhook], ['alertname', 'namespace', 'job_name']),
      route('resource', '資源異常', 'ops-webhook', [webhook], ['alertname', 'namespace', 'pod', 'node']),
      route('node', '節點失聯', 'ops-email', [email], ['alertname', 'node']),
    ],
    default: route(null, '未分類（預設路由）', 'ops-email-webhook', [email, webhook], ['alertname', 'namespace', 'job_name', 'node', 'pod']),
    receivers: [
      { name: 'ops-email', channels: [email] },
      { name: 'ops-webhook', channels: [webhook] },
      { name: 'ops-email-webhook', channels: [email, webhook] },
    ],
    inhibit_rules: 1,
  };
}
