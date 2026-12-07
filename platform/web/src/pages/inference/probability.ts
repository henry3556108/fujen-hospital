/**
 * 機率顯示成百分比、一位小數。四捨五入成整數時 0.9996 會變成「100%」，連判錯的影像也像「百分之百確定」，
 * 所以極端值改寫成「> 99.9%」「< 0.1%」，看得出不是真的 100%／0%。
 */
export function formatProb(p: number | null | undefined): string {
  if (p === null || p === undefined || !Number.isFinite(p)) return '—';
  const pct = p * 100;
  if (pct >= 99.95) return '> 99.9%';
  if (pct <= 0.05) return '< 0.1%';
  return `${pct.toFixed(1)}%`;
}
