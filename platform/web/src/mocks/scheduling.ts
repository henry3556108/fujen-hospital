// 模擬 platform/api 的排程 API（app/scheduling）：語意照 FakeJobBackend（StrictFIFO、獨占一卡一件、共享池時間片）。
import { http } from 'msw';
import type {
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
import { NODE_POOLS, NODE_PURPOSES, POOL_MODES, type JobResourceProfile, type NodeSetting, type RoutingItem } from '../pages/scheduling/types';
import { mockDb } from './handlers';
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
}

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

const state = () => moduleState('scheduling', seed);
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

function place(s: State, job: SimJob): boolean {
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
  if (job.timeout && job.duration > job.timeout) {
    job.status = 'failed';
    job.message = '超過執行時限';
  } else if (job.fail) {
    job.status = 'failed';
    job.message = '工作以非 0 結束';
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

function jobOut(j: SimJob): Job {
  const { id, project_id, user, kind, gpu_group, queue, status, k8s_name, message, created_at, started_at, finished_at } = j;
  return { id, project_id, user, kind, gpu_group, queue, status, k8s_name, message, created_at, started_at, finished_at };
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
  for (const job of s.jobs) {
    if (job.status !== 'running' || job.gpus === 0 || !job.node) continue;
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
  });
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
    };
  });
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
    sync(s);
    const now = clock(s);
    const id = s.nextJobId++;
    const pool = group ? group.pool : 'cpu-data';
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
      timeout: group?.mode === 'shared' ? s.settings.job_timeout_minutes * 60 : null,
      seq: nextSeq(s),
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
