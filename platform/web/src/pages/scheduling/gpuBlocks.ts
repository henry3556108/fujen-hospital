// GPU 摘要的「實體卡＋區塊」說法（docs/specs/gpu-ticket-vram.md）：節點頁、系統監控、管理後台 Dashboard、GPU Dashboard 共用。
// 有 GPU 容量設定（layout）時一律用這套說法：實體卡以 GPU_CARDS 為準，區塊再多也不算成卡；
// 讀不到容量設定（舊版 API）時，各頁退回 types.ts 的 gpuShareSummary（時間片份數）。
import { useResource } from '../../api/useResource';
import { useSession } from '../../auth/SessionContext';
import { mibToGb, type CapacityLayout, type GpuCapacity, type QueueJob, type QueueOverview } from './types';

/** 與 GpuCapacityPage 的 CAPACITY_PATH 相同（這裡另外寫一份，避免管理後台首頁為了常數載入整個設定頁） */
const CAPACITY_API = '/api/admin/cluster/gpu-capacity';

/** 執行中的工作（只用得到區塊與宣告 VRAM） */
export type RunningGpuJob = Pick<QueueJob, 'gpu_blocks' | 'vram_mib'>;

export interface GpuBlockSummary {
  /** 實體卡張數 */
  cards: number;
  /** 區塊總數 */
  blocks: number;
  exclusive: { blocks: number; used: number; free: number };
  shared: {
    blocks: number;
    /** 共享區塊任務上限合計（已扣常駐保留） */
    total_mib: number;
    used_mib: number;
    free_mib: number;
    resident_mib: number;
    running: number;
    max_concurrent: number;
  };
  /** 正在使用區塊的排程工作件數 */
  jobs: number;
}

const idsOf = (j: RunningGpuJob) => (j.gpu_blocks ?? '').split(',').map((x) => x.trim()).filter(Boolean);

/** 依區塊配置與執行中的工作算出摘要。layout 可以是整體或某個節點的子集（見 layoutOnNode）。 */
export function gpuBlockSummary(layout: CapacityLayout, running: RunningGpuJob[]): GpuBlockSummary {
  const exclusiveIds = new Set(layout.blocks.filter((b) => b.pool === 'gpu-exclusive').map((b) => b.id));
  const sharedBlocks = layout.blocks.filter((b) => b.pool === 'gpu-shared');
  const sharedIds = new Set(sharedBlocks.map((b) => b.id));
  const mine = running.filter((j) => idsOf(j).some((id) => exclusiveIds.has(id) || sharedIds.has(id)));
  const usedExclusive = new Set(mine.flatMap(idsOf).filter((id) => exclusiveIds.has(id))).size;
  const onShared = mine.filter((j) => idsOf(j).some((id) => sharedIds.has(id)));
  const usedMib = onShared.reduce((a, j) => a + (j.vram_mib ?? 0), 0);
  const totalMib = sharedBlocks.reduce((a, b) => a + Math.max(0, b.task_limit_mib), 0);
  return {
    cards: layout.cards.length,
    blocks: layout.blocks.length,
    exclusive: { blocks: exclusiveIds.size, used: usedExclusive, free: Math.max(0, exclusiveIds.size - usedExclusive) },
    shared: {
      blocks: sharedBlocks.length,
      total_mib: totalMib,
      used_mib: usedMib,
      free_mib: Math.max(0, totalMib - usedMib),
      resident_mib: sharedBlocks.reduce((a, b) => a + b.resident_mib, 0),
      running: onShared.length,
      max_concurrent: layout.shared.max_concurrent,
    },
    jobs: mine.length,
  };
}

/** 只留這個節點上的實體卡與區塊 */
export function layoutOnNode(layout: CapacityLayout, node: string): CapacityLayout {
  const cards = layout.cards.filter((c) => c.node === node);
  const indexes = new Set(cards.map((c) => c.index));
  return { ...layout, cards, blocks: layout.blocks.filter((b) => indexes.has(b.card)) };
}

/** 「區塊 3 個（獨佔 2、共享 1）」 */
export function blockCountText(s: GpuBlockSummary): string {
  return `${s.blocks} 個（獨佔 ${s.exclusive.blocks}、共享 ${s.shared.blocks}）`;
}

/** 可用：「獨佔 1 塊・共享 16.0 GB」（沒有的池不寫） */
export function blockFreeText(s: GpuBlockSummary): string {
  return [
    s.exclusive.blocks ? `獨佔 ${s.exclusive.free} 塊` : '',
    s.shared.blocks ? `共享 ${mibToGb(s.shared.free_mib)}` : '',
  ].filter(Boolean).join('・') || '—';
}

/**
 * 一行說法，例：
 * 「實體卡 1 張・區塊 3 個：獨佔 2 塊（使用中 1・可用 1）；共享 1 塊（任務上限 20.0 GB・使用中 4.0 GB・可用 16.0 GB，常駐服務另保留 24.0 GB）」
 */
export function gpuBlockText(s: GpuBlockSummary): string {
  const parts: string[] = [];
  if (s.exclusive.blocks) parts.push(`獨佔 ${s.exclusive.blocks} 塊（使用中 ${s.exclusive.used}・可用 ${s.exclusive.free}）`);
  if (s.shared.blocks) {
    parts.push(
      `共享 ${s.shared.blocks} 塊（任務上限 ${mibToGb(s.shared.total_mib)}・使用中 ${mibToGb(s.shared.used_mib)}・可用 ${mibToGb(s.shared.free_mib)}` +
        `${s.shared.resident_mib ? `，常駐服務另保留 ${mibToGb(s.shared.resident_mib)}` : ''}）`,
    );
  }
  return `實體卡 ${s.cards} 張・區塊 ${s.blocks} 個${parts.length ? `：${parts.join('；')}` : ''}`;
}

export interface GpuBlocksData {
  layout: CapacityLayout;
  running: QueueJob[];
  summary: GpuBlockSummary;
}

/** 讀容量設定與佇列（Admin）。沒有容量設定、設定不合法或讀不到時 data 為 null（各頁改用份數的說法）。 */
export function useGpuBlocks() {
  const { api } = useSession();
  return useResource<GpuBlocksData | null>(async () => {
    const [cap, queues] = await Promise.all([
      api.get<GpuCapacity>(CAPACITY_API).catch(() => null),
      api.get<QueueOverview[]>('/api/admin/queues').catch(() => [] as QueueOverview[]),
    ]);
    if (!cap?.layout) return null;
    const running = queues.filter((q) => q.queue.startsWith('gpu-')).flatMap((q) => q.running);
    return { layout: cap.layout, running, summary: gpuBlockSummary(cap.layout, running) };
  });
}

/** 這個節點上區塊所屬的池（依區塊編號順序、去重）。驗收模式一張卡同時有獨佔與共享區塊，不能只看節點回報的 gpus[].pool。 */
export function poolsOnNode(layout: CapacityLayout, node: string): string[] {
  return [...new Set(layoutOnNode(layout, node).blocks.sort((a, b) => a.number - b.number).map((b) => b.pool))];
}

/** 「GPU 0：區塊 1、2 獨佔，區塊 3 共享」；這張卡沒有區塊回「GPU 0：沒有區塊」 */
export function cardBlocksText(layout: CapacityLayout, card: number): string {
  const blocks = layout.blocks.filter((b) => b.card === card).sort((a, b) => a.number - b.number);
  if (!blocks.length) return `GPU ${card}：沒有區塊`;
  const groups: { pool: string; numbers: number[] }[] = [];
  for (const b of blocks) {
    const last = groups[groups.length - 1];
    if (last && last.pool === b.pool) last.numbers.push(b.number);
    else groups.push({ pool: b.pool, numbers: [b.number] });
  }
  return `GPU ${card}：${groups.map((g) => `區塊 ${g.numbers.join('、')} ${g.pool === 'gpu-exclusive' ? '獨佔' : '共享'}`).join('，')}`;
}
