/** API 的時間字串有時不帶時區（資料庫讀回的 UTC 時間），一律當成 UTC。 */
export function parseApiTime(value: string): Date {
  const hasZone = /(Z|[+-]\d{2}:?\d{2})$/.test(value);
  return new Date(hasZone ? value : `${value}Z`);
}

/** 全站時間一律以台灣時間（Asia/Taipei，+08:00）顯示，不受瀏覽器或主機時區影響。 */
export const DISPLAY_TIME_ZONE = 'Asia/Taipei';

export function formatTime(value: string | Date | null | undefined): string {
  if (!value) return '—';
  const d = typeof value === 'string' ? parseApiTime(value) : value;
  if (Number.isNaN(d.getTime())) return String(value);
  return d.toLocaleString('zh-TW', { hour12: false, timeZone: DISPLAY_TIME_ZONE });
}

const PARTS = new Intl.DateTimeFormat('en-CA', {
  timeZone: DISPLAY_TIME_ZONE, hourCycle: 'h23',
  year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
});

/** 台灣時間的年月日時分秒（皆為補零字串）。 */
export function taipeiParts(d: Date): { year: string; month: string; day: string; hour: string; minute: string; second: string } {
  const out: Record<string, string> = {};
  for (const p of PARTS.formatToParts(d)) out[p.type] = p.value;
  return { year: out.year, month: out.month, day: out.day, hour: out.hour, minute: out.minute, second: out.second };
}

/** datetime-local 欄位的值（YYYY-MM-DDTHH:mm[:ss]）視為台灣時間，轉成 UTC ISO 字串。 */
export function taipeiInputToIso(value: string): string {
  const m = /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2})(:\d{2})?$/.exec(value);
  const d = m ? new Date(`${m[1]}T${m[2]}${m[3] ?? ':00'}+08:00`) : new Date(value);
  return d.toISOString();
}

/** 台灣時間的日期 YYYY-MM-DD；無法解析時回原字串前 10 碼。 */
export function formatDay(value: string | Date): string {
  const d = typeof value === 'string' ? parseApiTime(value) : value;
  if (Number.isNaN(d.getTime())) return String(value).slice(0, 10);
  const p = taipeiParts(d);
  return `${p.year}-${p.month}-${p.day}`;
}

/** 台灣時間 YYYY-MM-DD HH:mm。 */
export function formatMinute(value: string | Date): string {
  const d = typeof value === 'string' ? parseApiTime(value) : value;
  if (Number.isNaN(d.getTime())) return String(value);
  const p = taipeiParts(d);
  return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}`;
}

/** DICOM 日期 YYYYMMDD → YYYY-MM-DD */
export function formatDicomDate(value: string | null | undefined): string {
  if (!value) return '—';
  const m = /^(\d{4})(\d{2})(\d{2})$/.exec(value);
  return m ? `${m[1]}-${m[2]}-${m[3]}` : value;
}

/** 數值顯示：整數原樣，小數最多 digits 位有效位數；極小的 p 值用科學記號。 */
export function formatNumber(value: number | null | undefined, digits = 4): string {
  if (value === null || value === undefined || Number.isNaN(value)) return '—';
  if (Number.isInteger(value)) return value.toLocaleString('en-US');
  const abs = Math.abs(value);
  if (abs !== 0 && abs < 0.0001) return value.toExponential(2);
  return Number(value.toPrecision(digits)).toLocaleString('en-US', { maximumFractionDigits: 6 });
}

/**
 * 統計量（平均、標準差、百分位數）的畫面顯示：100 以上留 1 位小數、1 以上留 2 位、小於 1 取 3 位有效數字。
 * 只用在畫面；下載與 API 保留完整精度（TC-B04-01 以 pandas 比對 API 數值）。
 */
export function formatStat(value: number | null | undefined): string {
  if (value === null || value === undefined || Number.isNaN(value)) return '—';
  if (Number.isInteger(value)) return value.toLocaleString('en-US');
  const abs = Math.abs(value);
  const digits = abs >= 100 ? 1 : abs >= 1 ? 2 : null;
  if (digits !== null) return value.toLocaleString('en-US', { maximumFractionDigits: digits });
  return formatNumber(value, 3);
}
