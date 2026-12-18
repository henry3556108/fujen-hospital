// 與 platform/api/app/scheduling 的回應形狀一致（service.py 的 *_out）。
import type { BadgeTone } from '../../components/StatusBadge';

export type JobStatus = 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled' | 'held';
export type JobKind = 'training' | 'data-cleaning';

export interface Job {
  id: number;
  project_id: number;
  user: string;
  kind: JobKind;
  gpu_group: string | null;
  queue: string;
  status: JobStatus;
  k8s_name: string;
  message: string;
  created_at: string;
  started_at: string | null;
  finished_at: string | null;
  // ---- GPU 號碼牌與 VRAM（docs/specs/gpu-ticket-vram.md 9.4；舊版 API 沒有） ----
  /** 號碼牌（每個池各自遞增；調整順序後不變）；CPU 工作為 null */
  ticket_no?: number | null;
  /** 申請的區塊數（獨佔池可 >1；共享池固定 1；CPU 工作 0） */
  gpu_count?: number;
  /** 每塊 VRAM 需求（MiB） */
  vram_mib?: number;
  vram_source?: VramSource | '';
  /** 執行時量到的最高用量（MiB） */
  peak_vram_mib?: number | null;
  /** 放行後的區塊代號，逗號分隔（例 b1,b2） */
  gpu_blocks?: string;
  /** 排隊中才有：目前順位（1 起算） */
  position?: number | null;
  /** 排隊中才有：等待原因 */
  wait_reason?: string | null;
  /** 記憶體不足失敗才有：建議的每塊 VRAM（MiB） */
  suggested_vram_mib?: number | null;
  // ---- 失敗處理（2026-12-18；舊版 API 沒有） ----
  /** 失敗才有：原因類別、白話標題、下一步、是否示範用、是否已標為已處理 */
  failure?: JobFailure | null;
  /** 「測試工作」送出的示範用工作 */
  demo?: boolean;
  /** 第幾次送出（手動「重新送出」才會 >1；平台不會自動重試） */
  attempt?: number;
  resubmit_of?: number | null;
  /** 全平台失敗清單才有：專案名稱 */
  project_name?: string;
}

export interface JobFailure {
  code: string;
  title: string;
  /** 為什麼會這樣（白話；2026-12-18） */
  reason?: string;
  next_step: string;
  demo: boolean;
  acknowledged_at: string | null;
  acknowledged_by: string | null;
}

export interface FailureSummary {
  total: number;
  /** 未處理的真失敗（不含示範用） */
  unacknowledged: number;
  /** 未處理的示範用失敗 */
  demo_unacknowledged: number;
  acknowledged: number;
  by_reason: { code: string; title: string; count: number }[];
}

/** VRAM 需求來源（9.6 的順序：Admin 覆寫 → 使用者指定 → 歷史 → 對照表 → 範本預設） */
export type VramSource = 'admin' | 'user' | 'history' | 'benchmark' | 'default';
export const VRAM_SOURCE_LABELS: Record<VramSource, string> = {
  admin: '管理員指定',
  user: '使用者指定',
  history: '依歷史紀錄',
  benchmark: '對照表',
  default: '範本預設',
};
export function vramSourceLabel(source: string | null | undefined): string {
  return source ? (VRAM_SOURCE_LABELS[source as VramSource] ?? source) : '';
}

/** MiB → 「12.0 GB」（1 GB＝1024 MiB，一位小數） */
export function mibToGb(mib: number | null | undefined): string {
  if (mib == null || !Number.isFinite(mib)) return '—';
  return `${(mib / 1024).toFixed(1)} GB`;
}
/** 只有數字，給輸入框用：24576 → 「24.0」 */
export function mibToGbValue(mib: number | null | undefined): string {
  return mib == null ? '' : (mib / 1024).toFixed(1);
}
/** 輸入框的 GB → MiB（整數）；空白或不是數字回 null */
export function gbToMib(gb: string): number | null {
  if (!gb.trim()) return null;
  const n = Number(gb);
  return Number.isFinite(n) ? Math.round(n * 1024) : null;
}

/** 區塊代號 b3 → 「區塊 3」；不是 bN 形式就原樣 */
export function blockName(id: string): string {
  const m = /^b(\d+)$/.exec(id.trim());
  return m ? `區塊 ${m[1]}` : id.trim();
}
export function blocksText(ids: string | null | undefined): string {
  return (ids ?? '').split(',').map((x) => x.trim()).filter(Boolean).map(blockName).join('、');
}

/** GPU 容量設定（GET/PUT /api/admin/cluster/gpu-capacity，9.7；capacity.py） */
export interface BlockDef {
  id: string;
  card: number;
  pool: GpuPool;
  /** null＝這張卡剩下的全部（每張卡最多一個） */
  size_mib: number | null;
}

export interface GpuCapacitySettings {
  driver_reserve_mib: number;
  safety_margin_pct: number;
  /** 常駐服務保留（MiB），例 {"ollama": 16384, "monai-label": 8192} */
  resident_reserve: Record<string, number>;
  /** 空陣列＝預設配置（default_blocks） */
  blocks: BlockDef[];
  max_concurrent_shared: number;
  job_timeout_minutes: number;
  updated_by?: string;
  updated_at?: string | null;
}

/** 實體卡（部署事實，GPU_CARDS；不在網頁上改） */
export interface PhysicalCard {
  index: number;
  uuid: string;
  total_mib: number;
  node: string;
}

/** Layout.to_dict() 的 cards */
export interface LayoutCard extends PhysicalCard {
  allocatable_mib: number;
  margin_mib: number;
  task_space_mib: number;
  assigned_mib: number;
}

export interface LayoutBlock {
  id: string;
  number: number;
  card: number;
  pool: GpuPool;
  size_mib: number;
  resident_mib: number;
  task_limit_mib: number;
}

export interface CapacityLayout {
  cards: LayoutCard[];
  blocks: LayoutBlock[];
  exclusive: { blocks: number; max_vram_mib: number };
  shared: {
    blocks: number;
    max_vram_mib: number;
    total_mib: number;
    resident_mib: number;
    resident_block: string | null;
    max_concurrent: number;
  };
}

export interface GpuCapacity {
  settings: GpuCapacitySettings;
  cards: PhysicalCard[];
  /** 設定不合法時為 null，原因在 error */
  layout: CapacityLayout | null;
  error: string[] | null;
}

/** 改設定會受影響的排隊中工作（preview 與 PUT 409） */
export interface AffectedJob {
  job_id: number;
  ticket_no: number | null;
  pool: string;
  vram_mib: number;
  gpu_count: number;
  reason: string;
}

export interface CapacityPreview {
  layout?: CapacityLayout | null;
  error?: string[] | null;
  affected: AffectedJob[];
}

/** GET /api/projects/{id}/vram-estimate（9.6） */
export interface VramEstimate {
  vram_mib: number;
  source: VramSource;
  source_label: string;
  detail: string;
  limits: { pool: string; max_vram_mib: number; max_gpu_count: number };
}

/** 送出被 GPU 容量拒絕（HTTP 422 的 detail） */
export interface CapacityRejection {
  code: string;
  title: string;
  reason: string;
  action: string;
  technical: string;
}

/** 佇列頁每個池的容量（GET /api/admin/queues 的 capacity） */
export interface ExclusiveQueueCapacity {
  blocks: number;
  used_blocks: number;
  max_vram_mib: number;
}
export interface SharedQueueCapacity {
  total_mib: number;
  used_mib: number;
  resident_mib: number;
  free_mib: number;
  max_vram_mib: number;
  running: number;
  max_concurrent: number;
}

export type GpuPool = 'gpu-exclusive' | 'gpu-shared';
export type GpuMode = 'exclusive' | 'shared';

export const POOL_MODES: Record<GpuPool, GpuMode> = { 'gpu-exclusive': 'exclusive', 'gpu-shared': 'shared' };
export const POOL_LABELS: Record<GpuPool, string> = { 'gpu-exclusive': '獨占池（gpu-exclusive）', 'gpu-shared': '共享池（gpu-shared）' };
/** 區塊的池（短名稱）：「獨佔」「共享」 */
export const BLOCK_POOL_SHORT: Record<GpuPool, string> = { 'gpu-exclusive': '獨佔', 'gpu-shared': '共享' };
export const MODE_LABELS: Record<GpuMode, string> = { exclusive: '獨占', shared: '共享（時間片）' };

export interface GpuGroup {
  name: string;
  pool: string;
  gpu_count: number;
  mode: string;
  queue: string;
  /** 管理者填的 GPU 型號；空白時以 detected_models（節點標籤 nvidia.com/gpu.product）為準 */
  gpu_model?: string;
  detected_models?: string[];
  model_label?: string;
  /** GPU 等級（高階／中階／入門）；空白＝未設定 */
  gpu_tier?: string;
}

/** GPU 等級選項（與後端 GPU_TIERS 相同） */
export const GPU_TIERS = ['高階', '中階', '入門'] as const;

/** 群組的「等級＋型號」顯示文字，例如「高階・NVIDIA RTX PRO 6000」；都沒有回空字串 */
export function tierModelText(g: Pick<GpuGroup, 'gpu_tier' | 'model_label' | 'gpu_model'>): string {
  return [g.gpu_tier, g.model_label || g.gpu_model].filter(Boolean).join('・');
}

export interface ClusterNode {
  name: string;
  pool: string | null;
  ready: boolean;
  gpu_capacity: number;
  gpu_allocatable: number;
  gpu_physical: number;
  /** 不經 Kueue 的常駐服務（LLM、自動影像標注）在這個節點占用的份數；舊版 API 沒有這個欄位 */
  gpu_reserved?: number;
  /** 每張卡的配置（共享池固定在指定卡時才有）；沒有時前端以份數平均推算 */
  gpus?: GpuCard[];
  /** 節點標籤 nvidia.com/gpu.product（例如 NVIDIA-RTX-PRO-6000-Blackwell-Server-Edition）；沒有 GPU Feature Discovery 時為 null */
  gpu_product?: string | null;
  /** CPU 核心數與記憶體位元組（節點 status）；用量來自 metrics-server，讀不到時為 null。舊版 API 沒有這些欄位 */
  cpu_capacity?: number;
  cpu_allocatable?: number;
  memory_capacity?: number;
  memory_allocatable?: number;
  cpu_usage?: number | null;
  memory_usage?: number | null;
}

/** 0.58 → 「0.6」；12.3 → 「12」 */
export function formatCores(cores: number): string {
  return cores < 10 ? cores.toFixed(1).replace(/\.0$/, '') : String(Math.round(cores));
}

/** 位元組 → GB（GiB），10 以下留一位小數 */
export function formatGb(bytes: number): string {
  const gb = bytes / 1024 ** 3;
  return gb < 10 ? gb.toFixed(1).replace(/\.0$/, '') : String(Math.round(gb));
}

/** 「已用／總量 單位」；用量讀不到時「—／總量 單位」 */
export function usageText(used: number | null | undefined, total: number, fmt: (v: number) => string, unit: string): string {
  return `${used == null ? '—' : fmt(used)}／${fmt(total)} ${unit}`;
}

export interface GpuCard {
  index: number;
  pool: string;
  slots: number;
  /** 常駐服務（Ollama、MONAI Label）占用的份數，排在前面 */
  reserved: number;
}

export interface GpuAllocation {
  node: string;
  gpu_index: number;
  slot: number;
  k8s_name: string;
  project_id: number | null;
  job_id: number | null;
  training_id: number | null;
  user: string | null;
  /** 工作的 GPU 群組與 Kueue 佇列（舊版 API 沒有） */
  gpu_group?: string | null;
  queue?: string | null;
}

export interface SharedSchedulingSettings {
  time_slice_replicas: number;
  job_timeout_minutes: number;
}

export const JOB_STATUS_LABELS: Record<JobStatus, string> = {
  queued: '等待中',
  running: '執行中',
  succeeded: '已完成',
  failed: '失敗',
  cancelled: '已取消',
  held: '已暫存',
};

export const JOB_STATUS_TONE: Record<JobStatus, BadgeTone> = {
  queued: 'info',
  running: 'warning',
  succeeded: 'success',
  failed: 'error',
  cancelled: 'neutral',
  held: 'neutral',
};

export const JOB_KIND_LABELS: Record<JobKind, string> = {
  training: '訓練（GPU）',
  'data-cleaning': '資料清洗（CPU）',
};

/** 佇列頁也會出現平台送出的批次推論工作 */
export const QUEUE_KIND_LABELS: Record<string, string> = {
  ...JOB_KIND_LABELS,
  inference: '批次推論（GPU）',
  'inference-cpu': '批次推論（CPU）',
};

/** 排隊或執行中（畫面要自動更新）；暫存的工作不會自己變化，不算 */
export const isActive = (s: JobStatus) => s === 'queued' || s === 'running';
/** 還沒結束、可以取消（含暫存） */
export const isOpen = (s: JobStatus) => isActive(s) || s === 'held';

/** 後台佇列順序（GET /api/admin/queues） */
export interface QueueJob {
  id: number;
  project_id: number;
  project_name: string;
  user: string;
  kind: string;
  status: JobStatus;
  queue: string;
  k8s_name: string;
  created_at: string;
  started_at: string | null;
  /** 等待中的第幾位（1 起算）；執行中與暫存為 null */
  position: number | null;
  /** 已被排程放行、容器啟動中（狀態仍是 queued） */
  admitted: boolean;
  training_run: { id: number; name: string } | null;
  inference_id: number | null;
  held_by: string | null;
  held_at: string | null;
  // ---- 號碼牌與 VRAM（9.4；舊版 API 沒有） ----
  ticket_no?: number | null;
  gpu_count?: number;
  vram_mib?: number;
  vram_source?: VramSource | '';
  wait_reason?: string | null;
  gpu_blocks?: string;
}

export interface QueueOverview {
  queue: string;
  running: QueueJob[];
  waiting: QueueJob[];
  held: QueueJob[];
  /** 佇列配額與已放行工作的用量（memory 為位元組、gpu 為份數）；讀不到或舊版 API 為 null／沒有 */
  usage?: Partial<Record<'cpu' | 'memory' | 'gpu', { quota: number; used: number }>> | null;
  /** GPU 池的容量（獨佔：區塊數；共享：VRAM）；CPU 佇列或舊版 API 沒有 */
  capacity?: ExclusiveQueueCapacity | SharedQueueCapacity | null;
}

export function isSharedCapacity(c: ExclusiveQueueCapacity | SharedQueueCapacity): c is SharedQueueCapacity {
  return 'total_mib' in c;
}

/** GET /api/admin/monitoring/alert-routing（app/scheduling/alert_routing.py） */
export interface AlertChannel {
  kind: 'email' | 'chat';
  type: string;
  target?: string;
}

export interface AlertRoute {
  category: string | null;
  label: string;
  receiver: string | null;
  channels: AlertChannel[];
  group_by: string[];
  group_wait: string | null;
  group_interval: string | null;
  repeat_interval: string | null;
}

export interface AlertRouting {
  routes: AlertRoute[];
  default: AlertRoute;
  receivers: { name: string; channels: AlertChannel[] }[];
  inhibit_rules: number;
}

/** POST /api/admin/monitoring/test-alert（app/scheduling/alert_test.py） */
export interface TestAlertResult {
  category: string;
  label: string;
  test_id: string;
  repeat: boolean;
  labels: Record<string, string>;
  starts_at: string;
  ends_at: string;
}

/** 節點納管設定（平台資料庫；不改節點標籤） */
export interface NodeSetting {
  node_name: string;
  purpose: string;
  purpose_label: string;
  pool: string;
  note: string;
  updated_by: string;
  updated_at: string | null;
}

export const NODE_PURPOSES: Record<string, string> = { gpu: 'GPU 運算', 'cpu-data': 'CPU 資料處理', 'cpu-web': '網頁服務', control: '控制平面' };
export const NODE_POOLS = ['gpu-exclusive', 'gpu-shared', 'cpu-data', 'cpu-web'] as const;

/** 路由檢查（招標九-4）的一列：工作負載應去的池與實際所在節點 */
export interface RoutingItem {
  namespace: string;
  kind: string;
  workload: string;
  pod: string;
  phase: string;
  expected_pool: string | null;
  pod_pool: string | null;
  node: string | null;
  node_pool: string | null;
  ok: boolean | null;
  note: string;
}

export interface RoutingCategory {
  category: string;
  label: string;
  items: RoutingItem[];
  ok: number;
  total: number;
}

export interface RoutingReport {
  categories: RoutingCategory[];
  nodes: { name: string; pool: string | null }[];
}

/**
 * GPU 份數的統一說法（GPU Dashboard、節點頁、系統監控、管理後台 Dashboard 共用）：
 * - 總份數：各節點可分配的 GPU 份數（實體張數 × 時間片份數）
 * - 常駐服務：不經排程佇列、一直占用的份數（LLM＝Ollama、自動影像標注＝MONAI Label；GPU_SHARED_RESERVED）
 * - 排程工作使用中：執行中的訓練／推論工作占用的份數
 * - 可用：總份數 − 常駐服務 − 排程工作使用中
 */
export interface GpuShareSummary {
  total: number;
  resident: number;
  jobs: number;
  free: number;
}

export function gpuShareSummary(nodes: ClusterNode[], rows: GpuAllocation[] | null | undefined): GpuShareSummary {
  const total = nodes.reduce((a, n) => a + n.gpu_allocatable, 0);
  const resident = nodes.reduce((a, n) => a + (n.gpu_reserved ?? 0), 0);
  const jobs = rows?.length ?? 0;
  return { total, resident, jobs, free: Math.max(0, total - resident - jobs) };
}

/** 例：「總份數 4：常駐服務 2（LLM、自動影像標注）・排程工作使用中 1・可用 1」 */
export function gpuShareText(s: GpuShareSummary): string {
  return `總份數 ${s.total}：常駐服務 ${s.resident}（LLM、自動影像標注）・排程工作使用中 ${s.jobs}・可用 ${s.free}`;
}

/** 常駐服務依序占前面幾份：第 1 份 LLM（Ollama）、第 2 份自動影像標注（MONAI Label） */
const RESIDENT_NAMES = ['常駐服務：LLM', '常駐服務：自動影像標注'];
export function residentLabel(k: number, reserved: number): string {
  if (reserved === 1) return '常駐服務：LLM／自動影像標注';
  return RESIDENT_NAMES[k] ?? '常駐服務';
}

/** GET /api/admin/cluster/job-resources：每種工作的 CPU／記憶體（工作資源設定） */
export interface JobResourceProfile {
  key: string;
  label: string;
  description: string;
  queue_kind: 'gpu' | 'cpu';
  queues: { queue: string; cpu_quota: number | null; memory_quota_mb: number | null }[];
  cpu_request: number;
  cpu_limit: number | null;
  memory_mb: number;
  default: { cpu_request: number; cpu_limit: number | null; memory_mb: number };
  customized: boolean;
  updated_by: string;
  updated_at: string | null;
}

/** 系統監控「服務狀態」：平台命名空間各 Deployment／StatefulSet 的就緒數（GET /api/admin/monitoring/status） */
export interface ServiceHealth {
  name: string;
  label: string;
  kind: string;
  desired: number;
  ready: number;
  state: 'ok' | 'degraded' | 'down' | 'stopped';
  state_label: string;
}

/** 系統監控「目前的告警」：Alertmanager 目前觸發中的告警 */
export interface ActiveAlert {
  name: string;
  category: string;
  category_label: string;
  severity: string;
  severity_label: string;
  summary: string;
  starts_at: string | null;
  state: string;
  test: boolean;
}

export interface MonitoringStatus {
  services: { items: ServiceHealth[]; error: string | null };
  alerts: { items: ActiveAlert[]; error: string | null };
}

export const SERVICE_STATE_TONE: Record<ServiceHealth['state'], 'success' | 'warning' | 'error' | 'neutral'> = {
  ok: 'success',
  degraded: 'warning',
  down: 'error',
  stopped: 'neutral',
};
