// 模擬 platform/api/app/scheduling/capacity.py 的 compute()：實體卡 → 區塊 → 兩個池的上限。
// 規則與錯誤訊息照後端（docs/specs/gpu-ticket-vram.md 第 2 節）；回傳形狀＝Layout.to_dict()。
import type { BlockDef, CapacityLayout, GpuCapacitySettings, LayoutBlock, PhysicalCard } from '../pages/scheduling/types';

export const EXCLUSIVE = 'gpu-exclusive';
export const SHARED = 'gpu-shared';
const POOLS = [EXCLUSIVE, SHARED];
export const DEFAULT_ACCEPTANCE_BLOCK_MIB = 24576;

export function defaultCapacitySettings(): GpuCapacitySettings {
  return {
    driver_reserve_mib: 512,
    safety_margin_pct: 5,
    resident_reserve: { ollama: 16384, 'monai-label': 8192 },
    blocks: [],
    max_concurrent_shared: 4,
    job_timeout_minutes: 60,
    updated_by: '系統（部署時自動建立）',
    updated_at: null,
  };
}

export function defaultBlocks(cards: PhysicalCard[]): BlockDef[] {
  const ordered = [...cards].sort((a, b) => a.index - b.index);
  if (!ordered.length) return [];
  if (ordered.length === 1) {
    const i = ordered[0].index;
    return [
      { id: 'b1', card: i, pool: EXCLUSIVE, size_mib: DEFAULT_ACCEPTANCE_BLOCK_MIB },
      { id: 'b2', card: i, pool: EXCLUSIVE, size_mib: DEFAULT_ACCEPTANCE_BLOCK_MIB },
      { id: 'b3', card: i, pool: SHARED, size_mib: null },
    ];
  }
  return [
    { id: 'b1', card: ordered[0].index, pool: SHARED, size_mib: null },
    ...ordered.slice(1).map((c, n) => ({ id: `b${n + 2}`, card: c.index, pool: EXCLUSIVE as BlockDef['pool'], size_mib: null })),
  ];
}

const fmt = (n: number) => n.toLocaleString('en-US');

function cardSpace(card: PhysicalCard, s: GpuCapacitySettings): [number, number, number] {
  const allocatable = Math.max(0, card.total_mib - s.driver_reserve_mib);
  const margin = Math.floor((allocatable * Number(s.safety_margin_pct)) / 100 + 0.5);
  return [allocatable, margin, allocatable - margin];
}

export type ComputeResult = { layout: CapacityLayout; error: null } | { layout: null; error: string[] };

export function computeLayout(cards: PhysicalCard[], s: GpuCapacitySettings): ComputeResult {
  const errors: string[] = [];
  const byIndex = new Map(cards.map((c) => [c.index, c]));
  const defs = s.blocks.length ? s.blocks : defaultBlocks(cards);
  const residentTotal = Object.values(s.resident_reserve).reduce((a, v) => a + Number(v), 0);
  if (!Number.isFinite(s.driver_reserve_mib) || s.driver_reserve_mib < 0) errors.push('驅動保留不能是負數');
  if (!(Number(s.safety_margin_pct) >= 0 && Number(s.safety_margin_pct) < 50)) errors.push('安全緩衝比例要在 0～49% 之間');
  if (!(s.max_concurrent_shared >= 1)) errors.push('共享池同時執行數上限至少 1');
  if (Object.values(s.resident_reserve).some((v) => !(Number(v) >= 0))) errors.push('常駐服務保留不能是負數');
  const ids = defs.map((d) => d.id);
  if (new Set(ids).size !== ids.length) errors.push('區塊代號重複');
  for (const d of defs) {
    if (!POOLS.includes(d.pool)) errors.push(`區塊 ${d.id} 的池「${d.pool}」不存在，只能是獨佔池或共享池`);
    if (!byIndex.has(d.card)) {
      errors.push(`區塊 ${d.id} 指定的 GPU ${d.card} 不存在（目前有 ${[...byIndex.keys()].sort().join(', ') || '0 張卡'}）`);
    }
    if (d.size_mib !== null && !(d.size_mib > 0)) errors.push(`區塊 ${d.id} 的大小要大於 0`);
  }
  const spaces = new Map([...byIndex].map(([i, c]) => [i, cardSpace(c, s)]));
  const sizes = new Map<string, number>();
  for (const [index] of [...byIndex].sort((a, b) => a[0] - b[0])) {
    const onCard = defs.filter((d) => d.card === index);
    const fixed = onCard.reduce((a, d) => a + (d.size_mib && d.size_mib > 0 ? d.size_mib : 0), 0);
    const rest = onCard.filter((d) => d.size_mib === null);
    const taskSpace = spaces.get(index)![2];
    if (rest.length > 1) errors.push(`GPU ${index} 有 ${rest.length} 個區塊設成「其餘全部」，每張卡最多一個`);
    if (fixed > taskSpace) errors.push(`GPU ${index} 的區塊合計 ${fmt(fixed)} MiB，超過這張卡的任務空間 ${fmt(taskSpace)} MiB`);
    for (const d of onCard) sizes.set(d.id, d.size_mib ? d.size_mib : Math.max(0, taskSpace - fixed));
    if (rest.length && taskSpace - fixed <= 0) errors.push(`GPU ${index} 已經沒有剩餘空間給區塊 ${rest[0].id}`);
  }
  const ordered = defs
    .filter((d) => byIndex.has(d.card) && POOLS.includes(d.pool))
    .sort((a, b) => a.card - b.card || ids.indexOf(a.id) - ids.indexOf(b.id));
  const residentId = ordered.find((d) => d.pool === SHARED)?.id ?? null;
  if (residentTotal && residentId === null) errors.push('有常駐服務保留，但沒有任何共享區塊可以放');
  const blocks: LayoutBlock[] = ordered.map((d, n) => {
    const resident = d.id === residentId ? residentTotal : 0;
    const size = sizes.get(d.id) ?? 0;
    if (d.id === residentId && size - resident <= 0) {
      errors.push(`共享區塊 ${d.id} 大小 ${fmt(size)} MiB，不夠放常駐服務 ${fmt(resident)} MiB`);
    }
    return { id: d.id, number: n + 1, card: d.card, pool: d.pool, size_mib: size, resident_mib: resident, task_limit_mib: Math.max(0, size - resident) };
  });
  if (errors.length) return { layout: null, error: errors };
  const exclusive = blocks.filter((b) => b.pool === EXCLUSIVE);
  const shared = blocks.filter((b) => b.pool === SHARED);
  return {
    error: null,
    layout: {
      cards: [...byIndex]
        .sort((a, b) => a[0] - b[0])
        .map(([i, c]) => {
          const [allocatable, margin, taskSpace] = spaces.get(i)!;
          return {
            ...c,
            allocatable_mib: allocatable,
            margin_mib: margin,
            task_space_mib: taskSpace,
            assigned_mib: blocks.filter((b) => b.card === i).reduce((a, b) => a + b.size_mib, 0),
          };
        }),
      blocks,
      exclusive: { blocks: exclusive.length, max_vram_mib: exclusive.length ? Math.min(...exclusive.map((b) => b.task_limit_mib)) : 0 },
      shared: {
        blocks: shared.length,
        max_vram_mib: shared.length ? Math.max(...shared.map((b) => b.task_limit_mib)) : 0,
        total_mib: shared.reduce((a, b) => a + Math.max(0, b.task_limit_mib), 0),
        resident_mib: residentTotal,
        resident_block: residentId,
        max_concurrent: s.max_concurrent_shared,
      },
    },
  };
}
