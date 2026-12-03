/** 權杖代號只顯示「前綴＋4 碼」（例如 fjp_ab12…）；舊資料的代號較長，一樣截短。比對與撤銷一律用 id。 */
export function tokenCode(prefix: string | null | undefined): string {
  return prefix ? `${prefix.slice(0, 8)}…` : '—';
}
