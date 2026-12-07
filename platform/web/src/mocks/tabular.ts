// 模擬 platform/api 的結構式資料 API（app/tabular_api）。
// 上傳驗證、描述性統計、分布、預覽、相關係數、Scatter Chart 都在瀏覽器內實算；
// 4 種統計模型回傳從真實 API 擷取的固定結果（只把欄位名稱換成請求的欄位），前處理只實作常用幾種，其餘原樣通過。
import { http } from 'msw';
import type {
  CatalogueItem,
  Cell,
  ColumnInfo,
  ColumnKind,
  Dataset,
  DescribeColumn,
  SchemaColumn,
  Step,
  TargetFeature,
  ValidationReport,
} from '../pages/tabular/types';
import { CATALOGUE, COHORT_CSV, COHORT_SCHEMA, STATS_FIXTURES } from './tabularData';
import { DEFAULT_MISSING_VALUES, InferError, inferFromTable } from './tabularInfer';
import { API, detail, isoNow, json, jsonBody, moduleState, noContent, requireProject, tabularError, validation } from './support';

/** 四-9：預覽照「有缺值的病人怎麼處理」補值（數字中位數、文字最常見的值）或排除，形狀同 API 的 preview_missing。 */
function previewMissing(frame: Frame, missing: 'impute' | 'drop' | null, features: string[]): [Frame, unknown] {
  if (!missing) return [frame, null];
  const idx = features.map((f) => frame.columns.indexOf(f)).filter((i) => i >= 0);
  if (missing === 'drop') {
    const rows = frame.rows.filter((row) => idx.every((i) => row[i] !== null));
    return [{ ...frame, rows }, { missing: 'drop', dropped_rows: frame.rows.length - rows.length, filled: [] }];
  }
  const rows = frame.rows.map((row) => [...row]);
  const filled: unknown[] = [];
  for (const i of idx) {
    const present = rows.map((row) => row[i]).filter((v) => v !== null);
    const count = rows.length - present.length;
    if (!count || !present.length) continue;
    let value: Cell;
    let method: 'median' | 'most_frequent';
    if (present.every((v) => typeof v === 'number')) {
      const sorted = (present as number[]).slice().sort((a, b) => a - b);
      const mid = Math.floor(sorted.length / 2);
      value = sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
      method = 'median';
    } else {
      const tally = new Map<Cell, number>();
      for (const v of present) tally.set(v, (tally.get(v) ?? 0) + 1);
      value = [...tally.entries()].sort((a, b) => b[1] - a[1])[0][0];
      method = 'most_frequent';
    }
    for (const row of rows) if (row[i] === null) row[i] = value;
    filled.push({ column: frame.columns[i], count, method, value });
  }
  return [{ ...frame, rows }, { missing: 'impute', dropped_rows: 0, filled }];
}

interface Frame {
  columns: string[];
  kinds: Record<string, ColumnKind>;
  dtypes: Record<string, string>;
  rows: Cell[][];
}

interface StoredDataset extends Dataset {
  frame: Frame;
  report: ValidationReport;
  targetFeature: TargetFeature | null;
}

interface State {
  datasets: StoredDataset[];
  nextId: number;
  /** TC-B04-02 欄位顯示設定：`${datasetId}:${username}` → 隱藏的欄位 */
  columnViews?: Record<string, string[]>;
  /** 前處理範本（Recipe）：與 API 的 tabular_recipes 相同，每個版本一筆 */
  recipes?: MockRecipe[];
}

interface MockRecipe {
  id: number;
  project_id: number;
  name: string;
  version: number;
  description: string;
  steps: Step[];
  step_names: string[];
  required_columns: string[];
  source_dataset_id: number | null;
  source_dataset_name: string;
  created_by: string;
  created_at: string;
}

class MockError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly extra: Record<string, unknown> = {},
  ) {
    super(message);
  }
}

const catalogue = CATALOGUE as unknown as CatalogueItem[];

// ---------- CSV 與驗證 ----------

export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let quoted = false;
  const src = text.replace(/^﻿/, '');
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (quoted) {
      if (ch === '"' && src[i + 1] === '"') {
        cell += '"';
        i++;
      } else if (ch === '"') quoted = false;
      else cell += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ',') {
      row.push(cell);
      cell = '';
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && src[i + 1] === '\n') i++;
      row.push(cell);
      cell = '';
      rows.push(row);
      row = [];
    } else cell += ch;
  }
  if (cell !== '' || row.length > 0) {
    row.push(cell);
    rows.push(row);
  }
  return rows.filter((r) => !(r.length === 1 && r[0] === ''));
}

const DTYPES: Record<string, [string, ColumnKind]> = {
  int: ['Int64', 'numeric'],
  float: ['float64', 'numeric'],
  str: ['object', 'categorical'],
  category: ['category', 'categorical'],
  bool: ['boolean', 'boolean'],
  date: ['datetime64[ns]', 'datetime'],
};

function convert(spec: SchemaColumn, text: string): Cell {
  if (spec.type === 'int') {
    if (!/^[+-]?\d+$/.test(text)) throw new Error(`「${text}」不是整數`);
    return Number(text);
  }
  if (spec.type === 'float') {
    if (text.trim() === '' || Number.isNaN(Number(text))) throw new Error(`「${text}」不是數值`);
    return Number(text);
  }
  if (spec.type === 'bool') {
    const low = text.toLowerCase();
    if (['true', '1', 'yes', 'y', 't', '是'].includes(low)) return true;
    if (['false', '0', 'no', 'n', 'f', '否'].includes(low)) return false;
    throw new Error(`「${text}」不是布林值（true/false）`);
  }
  return text;
}

function checkCell(spec: SchemaColumn, text: string): Cell {
  const value = convert(spec, text);
  if (spec.pattern && !new RegExp(spec.pattern).test(text)) throw new Error(`「${text}」格式不符（應符合 ${spec.pattern}）`);
  if (spec.allowed && !spec.allowed.includes(text)) throw new Error(`「${text}」不在允許值（${spec.allowed.join('、')}）之內`);
  if (typeof value === 'number') {
    if (spec.min !== null && spec.min !== undefined && value < spec.min) throw new Error(`「${text}」小於最小值 ${spec.min}`);
    if (spec.max !== null && spec.max !== undefined && value > spec.max) throw new Error(`「${text}」大於最大值 ${spec.max}`);
  }
  return value;
}

export function validateCsv(text: string, schema: { columns: SchemaColumn[] }): { report: ValidationReport; frame: Frame } {
  const table = parseCsv(text);
  const header = table[0] ?? [];
  const report: ValidationReport = {
    valid_rows: 0,
    total_rows: Math.max(0, table.length - 1),
    rejected_row_count: 0,
    rejected: [],
    columns: header,
    errors: [],
    warnings: [],
  };
  const frame: Frame = { columns: [], kinds: {}, dtypes: {}, rows: [] };
  if (header.length === 0) {
    report.errors.push({ code: 'empty_file', message: '檔案是空的，沒有任何欄位或資料' });
    return { report, frame };
  }
  const missing = schema.columns.filter((c) => c.required && !header.includes(c.name)).map((c) => c.name);
  if (missing.length) {
    report.total_rows = 0;
    report.errors.push({ code: 'missing_required_columns', message: `缺少必要欄位：${missing.join('、')}` });
    return { report, frame };
  }
  if (table.length < 2) {
    report.errors.push({ code: 'no_data_rows', message: '檔案只有標題列，沒有任何資料列' });
    return { report, frame };
  }
  const unknown = header.filter((h) => !schema.columns.some((c) => c.name === h));
  if (unknown.length) report.warnings = [{ code: 'unknown_columns', message: `結構定義中沒有下列欄位，將忽略：${unknown.join('、')}` }];
  const specs = schema.columns.filter((c) => header.includes(c.name));
  frame.columns = specs.map((c) => c.name);
  for (const c of specs) [frame.dtypes[c.name], frame.kinds[c.name]] = DTYPES[c.type] ?? ['object', 'categorical'];
  const seen: Record<string, Map<string, number>> = {};
  table.slice(1).forEach((cells, index) => {
    const reject = (column: string, reason: string) => report.rejected.push({ row: index, column, reason });
    if (cells.length !== header.length) return reject('', `欄位數不符：應為 ${header.length} 欄，實際 ${cells.length} 欄`);
    const out: Cell[] = [];
    for (const spec of specs) {
      const text = cells[header.indexOf(spec.name)].trim();
      const token = text !== '' && (spec.missing_values ?? []).some((m) => m.trim().toLowerCase() === text.toLowerCase());
      if (text === '' || token) {
        if (spec.required) return reject(spec.name, text === '' ? '必填欄位為空值' : `必填欄位為缺值（「${text}」）`);
        out.push(null);
        continue;
      }
      try {
        out.push(checkCell(spec, text));
      } catch (e) {
        return reject(spec.name, (e as Error).message);
      }
      if (spec.unique) {
        const index0 = (seen[spec.name] ??= new Map()).get(text);
        if (index0 !== undefined) return reject(spec.name, `值「${text}」重複（與第 ${index0 + 1} 列相同），此欄位不可重複`);
      }
    }
    for (const spec of specs.filter((s) => s.unique)) seen[spec.name].set(cells[header.indexOf(spec.name)], index);
    frame.rows.push(out);
    return undefined;
  });
  report.valid_rows = frame.rows.length;
  report.rejected_row_count = report.rejected.length;
  return { report, frame };
}

// ---------- 統計 ----------

const round = (v: number) => Number(v.toPrecision(12));

function column(frame: Frame, name: string): Cell[] {
  const i = frame.columns.indexOf(name);
  if (i < 0) throw new MockError('column_not_found', `資料中找不到欄位：${name}`, { columns: [name] });
  return frame.rows.map((r) => r[i]);
}

function numeric(frame: Frame, name: string): (number | null)[] {
  const values = column(frame, name);
  if (frame.kinds[name] !== 'numeric') {
    throw new MockError('column_not_numeric', `欄位「${name}」不是數值欄位，無法進行數值分析。內容是數字的文字欄位請到「資料清洗」加「轉為數值」步驟，類別欄位請做 One-Hot；儲存前處理步驟後，在這裡勾選「先套用前處理步驟」，再改選處理後的欄位`, { column: name });
  }
  return values as (number | null)[];
}

function requireColumns(frame: Frame, names: string[]): void {
  const missing = names.filter((n) => !frame.columns.includes(n));
  if (missing.length) throw new MockError('column_not_found', `資料中找不到欄位：${missing.join('、')}`, { columns: missing });
}

function quantile(sorted: number[], q: number): number {
  const pos = (sorted.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
}

export function columnInfo(frame: Frame): ColumnInfo[] {
  return frame.columns.map((name, i) => ({
    name,
    dtype: frame.dtypes[name],
    kind: frame.kinds[name],
    missing: frame.rows.filter((r) => r[i] === null).length,
    unique: new Set(frame.rows.map((r) => r[i]).filter((v) => v !== null)).size,
  }));
}

export function describe(frame: Frame): { row_count: number; columns: DescribeColumn[] } {
  const columns = columnInfo(frame).map((info): DescribeColumn => {
    const values = column(frame, info.name).filter((v): v is Exclude<Cell, null> => v !== null);
    const base = { ...info, count: values.length, unique: new Set(values).size };
    if (info.kind === 'numeric') {
      const nums = (values as number[]).slice().sort((a, b) => a - b);
      if (nums.length === 0) return base;
      const mean = nums.reduce((a, b) => a + b, 0) / nums.length;
      const std = nums.length > 1 ? Math.sqrt(nums.reduce((a, b) => a + (b - mean) ** 2, 0) / (nums.length - 1)) : 0;
      return {
        ...base,
        mean: round(mean),
        std: round(std),
        min: nums[0],
        p25: round(quantile(nums, 0.25)),
        p50: round(quantile(nums, 0.5)),
        p75: round(quantile(nums, 0.75)),
        max: nums.at(-1)!,
      };
    }
    const counts = new Map<Cell, number>();
    for (const v of values) counts.set(v, (counts.get(v) ?? 0) + 1);
    const top = [...counts.entries()].sort((a, b) => b[1] - a[1])[0];
    return top ? { ...base, top: top[0], freq: top[1] } : base;
  });
  return { row_count: frame.rows.length, columns };
}

function histogram(frame: Frame, name: string, bins: number) {
  if (!Number.isInteger(bins) || bins < 1) throw new MockError('invalid_argument', '分組數（bins）必須是大於 0 的整數');
  const all = numeric(frame, name);
  const values = all.filter((v): v is number => v !== null);
  const lo = Math.min(...values);
  const hi = Math.max(...values);
  const span = hi - lo || 1;
  // 與 numpy.histogram 相同：先以比例估計分箱，再用邊界值校正（邊界上的值歸到右邊的箱，最後一箱含右端點）
  const raw = Array.from({ length: bins + 1 }, (_, i) => (i === bins ? lo + span : lo + (span / bins) * i));
  const counts = new Array<number>(bins).fill(0);
  for (const v of values) {
    let i = Math.min(bins - 1, Math.floor(((v - lo) * bins) / span));
    if (v < raw[i]) i--;
    else if (i !== bins - 1 && v >= raw[i + 1]) i++;
    counts[i]++;
  }
  const edges = raw.map(round);
  return {
    column: name,
    counts,
    edges,
    missing: all.length - values.length,
    bins: counts.map((count, i) => ({ start: edges[i], end: edges[i + 1], count })),
  };
}

/** 與 explore.boxplot 相同：線性內插的四分位數、1.5×IQR 鬚線、離群值最多 200 點。 */
function boxplot(frame: Frame, name: string) {
  const all = numeric(frame, name);
  const values = all.filter((v): v is number => v !== null).sort((a, b) => a - b);
  const q = (p: number) => {
    const at = (values.length - 1) * p;
    const lo = Math.floor(at);
    return values[lo] + (values[Math.min(lo + 1, values.length - 1)] - values[lo]) * (at - lo);
  };
  const q1 = q(0.25);
  const q3 = q(0.75);
  const iqr = q3 - q1;
  const low = q1 - 1.5 * iqr;
  const high = q3 + 1.5 * iqr;
  const inside = values.filter((v) => v >= low && v <= high);
  const outliers = values.filter((v) => v < low || v > high);
  return {
    column: name, count: values.length, missing: all.length - values.length, method: 'linear', whisker_iqr: 1.5,
    min: values[0], q1, median: q(0.5), q3, max: values[values.length - 1], iqr, lower_fence: low, upper_fence: high,
    whisker_low: inside[0] ?? q1, whisker_high: inside[inside.length - 1] ?? q3, outlier_count: outliers.length,
    outliers_low: values.filter((v) => v < low).length, outliers_high: values.filter((v) => v > high).length,
    outliers: outliers.slice(0, 200), outliers_sampled: outliers.length > 200,
  };
}

function valueCounts(frame: Frame, name: string, limit: number) {
  const values = column(frame, name);
  const counts = new Map<Cell, number>();
  for (const v of values) if (v !== null) counts.set(v, (counts.get(v) ?? 0) + 1);
  const items = [...counts.entries()].sort((a, b) => b[1] - a[1]).map(([value, count]) => ({ value, count }));
  return { column: name, missing: values.filter((v) => v === null).length, distinct: items.length, items: items.slice(0, limit) };
}

function preview(frame: Frame, offset: number, limit: number, columns: string[] | null) {
  if (offset < 0) throw new MockError('invalid_argument', '起始列（offset）不可為負數');
  if (limit < 1 || limit > 500) throw new MockError('invalid_argument', '筆數（limit）必須介於 1 到 500');
  const cols = columns ?? frame.columns;
  requireColumns(frame, cols);
  const index = cols.map((c) => frame.columns.indexOf(c));
  return {
    total_rows: frame.rows.length,
    offset,
    limit,
    columns: cols,
    rows: frame.rows.slice(offset, offset + limit).map((r) => index.map((i) => r[i])),
  };
}

function pearson(a: (number | null)[], b: (number | null)[]): number | null {
  const pairs = a.map((x, i) => [x, b[i]] as const).filter((p): p is [number, number] => p[0] !== null && p[1] !== null);
  if (pairs.length < 2) return null;
  const mx = pairs.reduce((s, p) => s + p[0], 0) / pairs.length;
  const my = pairs.reduce((s, p) => s + p[1], 0) / pairs.length;
  let sxy = 0;
  let sxx = 0;
  let syy = 0;
  for (const [x, y] of pairs) {
    sxy += (x - mx) * (y - my);
    sxx += (x - mx) ** 2;
    syy += (y - my) ** 2;
  }
  return sxx === 0 || syy === 0 ? null : round(sxy / Math.sqrt(sxx * syy));
}

function correlation(frame: Frame, columns: string[] | null, method: string) {
  if (!['pearson', 'spearman', 'kendall'].includes(method)) {
    throw new MockError('invalid_argument', `不支援的相關係數方法「${method}」，可用：pearson、spearman、kendall`);
  }
  const cols = columns ?? frame.columns.filter((c) => frame.kinds[c] === 'numeric' && column(frame, c).some((v) => v !== null));
  if (cols.length < 2) throw new MockError('invalid_argument', 'Correlation Matrix 至少需要 2 個數值欄位');
  requireColumns(frame, cols);
  const data = cols.map((c) => numeric(frame, c));
  return { method, columns: cols, matrix: data.map((a, i) => data.map((b, j) => (i === j ? 1 : pearson(a, b)))) };
}

function scatter(frame: Frame, x: string, y: string, limit: number) {
  const xs = numeric(frame, x);
  const ys = numeric(frame, y);
  const points = xs.map((v, i) => [v, ys[i]]).filter((p): p is [number, number] => p[0] !== null && p[1] !== null);
  const sampled = points.length > limit;
  const stride = sampled ? points.length / limit : 1;
  const kept = sampled ? Array.from({ length: limit }, (_, i) => points[Math.floor(i * stride)]) : points;
  return { x, y, total: points.length, returned: kept.length, sampled, points: kept };
}

// ---------- 前處理 ----------

export function validateSteps(steps: unknown): Step[] {
  if (!Array.isArray(steps)) throw new MockError('invalid_steps', '前處理步驟必須是清單');
  return steps.map((raw, i): Step => {
    if (!raw || typeof raw !== 'object' || !('id' in raw)) throw new MockError('invalid_steps', `第 ${i + 1} 個前處理步驟缺少 id`);
    const r = raw as { id: string; columns?: unknown; params?: Record<string, unknown> };
    const item = catalogue.find((c) => c.id === r.id);
    if (!item) throw new MockError('unknown_step', `找不到前處理方法「${r.id}」`, { id: r.id });
    const columns = (r.columns ?? []) as unknown;
    if (!Array.isArray(columns) || !columns.every((c) => typeof c === 'string')) {
      throw new MockError('invalid_steps', `「${item.name_zh}」的欄位清單格式錯誤`);
    }
    if (item.requires_columns && columns.length === 0) throw new MockError('invalid_steps', `「${item.name_zh}」必須指定欄位`);
    const params: Record<string, unknown> = {};
    const given = r.params ?? {};
    const unknown = Object.keys(given).filter((k) => !(k in item.params.properties));
    if (unknown.length) throw new MockError('invalid_params', `「${item.name_zh}」不支援參數：${unknown.join('、')}`);
    for (const [key, spec] of Object.entries(item.params.properties)) {
      const value = given[key] ?? spec.default;
      if (item.params.required.includes(key) && (value === null || value === undefined || value === '')) {
        throw new MockError('invalid_params', `「${item.name_zh}」缺少必要參數「${spec.title}」（${key}）`);
      }
      if (typeof value === 'number' && spec.minimum !== undefined && value < spec.minimum) {
        throw new MockError('invalid_params', `「${item.name_zh}」的參數「${spec.title}」不可小於 ${spec.minimum}`);
      }
      params[key] = value;
    }
    return { id: item.id, columns: columns as string[], params };
  });
}

function targets(frame: Frame, step: Step, item: CatalogueItem): string[] {
  requireColumns(frame, step.columns);
  const fits = (c: string) => item.column_types.includes('any') || item.column_types.includes(frame.kinds[c]);
  for (const c of step.columns) {
    if (!fits(c)) {
      throw new MockError(
        'column_type_mismatch',
        `「${item.name_zh}」不適用於欄位「${c}」（型別：${frame.kinds[c]}），適用型別：${item.column_types.join('、')}`,
        { column: c },
      );
    }
  }
  return step.columns.length ? step.columns : frame.columns.filter(fits);
}

function mapColumn(frame: Frame, name: string, fn: (values: Cell[]) => Cell[], dtype?: [string, ColumnKind]): void {
  const i = frame.columns.indexOf(name);
  const next = fn(frame.rows.map((r) => r[i]));
  frame.rows.forEach((r, k) => (r[i] = next[k]));
  if (dtype) [frame.dtypes[name], frame.kinds[name]] = dtype;
}

const FLOAT: [string, ColumnKind] = ['float64', 'numeric'];

export function applyPipeline(source: Frame, rawSteps: unknown): Frame {
  const steps = validateSteps(rawSteps);
  const frame: Frame = {
    columns: [...source.columns],
    kinds: { ...source.kinds },
    dtypes: { ...source.dtypes },
    rows: source.rows.map((r) => [...r]),
  };
  const drop = (names: string[]) => {
    const keep = frame.columns.map((c, i) => (names.includes(c) ? -1 : i)).filter((i) => i >= 0);
    frame.rows = frame.rows.map((r) => keep.map((i) => r[i]));
    frame.columns = keep.map((i) => frame.columns[i]);
  };
  for (const step of steps) {
    const item = catalogue.find((c) => c.id === step.id)!;
    const cols = targets(frame, step, item);
    const nums = (values: Cell[]) => values.filter((v): v is number => typeof v === 'number');
    switch (step.id) {
      case 'impute_mean':
      case 'impute_median':
        for (const c of cols) {
          mapColumn(
            frame,
            c,
            (values) => {
              const sorted = nums(values).sort((a, b) => a - b);
              if (sorted.length === 0) return values;
              const fill = step.id === 'impute_mean' ? sorted.reduce((a, b) => a + b, 0) / sorted.length : quantile(sorted, 0.5);
              return values.map((v) => (v === null ? round(fill) : v));
            },
            FLOAT,
          );
        }
        break;
      case 'impute_most_frequent':
        for (const c of cols) {
          mapColumn(frame, c, (values) => {
            const top = valueCounts({ ...frame, rows: values.map((v) => [v]), columns: [c] }, c, 1).items[0];
            return top ? values.map((v) => (v === null ? top.value : v)) : values;
          });
        }
        break;
      case 'impute_constant':
        for (const c of cols) mapColumn(frame, c, (values) => values.map((v) => (v === null ? (step.params.fill_value as Cell) : v)));
        break;
      case 'drop_missing_rows': {
        const index = cols.map((c) => frame.columns.indexOf(c));
        frame.rows = frame.rows.filter((r) => index.every((i) => r[i] !== null));
        break;
      }
      case 'scale_standard':
        for (const c of cols) {
          mapColumn(
            frame,
            c,
            (values) => {
              const n = nums(values);
              const mean = n.reduce((a, b) => a + b, 0) / n.length;
              const sd = Math.sqrt(n.reduce((a, b) => a + (b - mean) ** 2, 0) / n.length) || 1;
              return values.map((v) => (typeof v === 'number' ? round((v - mean) / sd) : v));
            },
            FLOAT,
          );
        }
        break;
      case 'scale_minmax':
        for (const c of cols) {
          mapColumn(
            frame,
            c,
            (values) => {
              const n = nums(values);
              const lo = Math.min(...n);
              const span = Math.max(...n) - lo || 1;
              const a = Number(step.params.min ?? 0);
              const b = Number(step.params.max ?? 1);
              return values.map((v) => (typeof v === 'number' ? round(a + ((v - lo) / span) * (b - a)) : v));
            },
            FLOAT,
          );
        }
        break;
      case 'log1p':
        for (const c of cols) mapColumn(frame, c, (values) => values.map((v) => (typeof v === 'number' ? round(Math.log1p(v)) : v)), FLOAT);
        break;
      case 'onehot':
        for (const c of cols) {
          const values = column(frame, c);
          let levels = [...new Set(values.filter((v) => v !== null).map(String))].sort();
          if (step.params.drop_first) levels = levels.slice(1);
          const at = frame.columns.indexOf(c);
          frame.rows = frame.rows.map((r, k) => [...r.slice(0, at), ...levels.map((l) => (String(values[k]) === l ? 1 : 0)), ...r.slice(at + 1)]);
          frame.columns = [...frame.columns.slice(0, at), ...levels.map((l) => `${c}_${l}`), ...frame.columns.slice(at + 1)];
          for (const l of levels) [frame.dtypes[`${c}_${l}`], frame.kinds[`${c}_${l}`]] = ['int64', 'numeric'];
        }
        break;
      case 'cast_type':
        if (step.params.dtype === 'category' || step.params.dtype === 'str') {
          const dtype: [string, ColumnKind] = step.params.dtype === 'category' ? ['category', 'categorical'] : ['object', 'categorical'];
          for (const c of cols) mapColumn(frame, c, (values) => values.map((v) => (v === null ? null : String(v))), dtype);
        }
        break;
      case 'drop_columns':
        drop(step.columns);
        break;
      case 'select_columns':
        drop(frame.columns.filter((c) => !step.columns.includes(c)));
        break;
      default:
        // 其餘方法在模擬 API 中只驗證參數與欄位型別，資料原樣通過
        break;
    }
  }
  return frame;
}

// ---------- 狀態 ----------

function datasetOut(d: StoredDataset): Dataset {
  const { frame: _f, report: _r, targetFeature: _t, ...rest } = d;
  return rest;
}

function makeDataset(id: number, projectId: number, name: string, filename: string, user: string, text: string, schema: { columns: SchemaColumn[] }) {
  const { report, frame } = validateCsv(text, schema);
  const prefix = `projects/${projectId}/tabular/${id}/`;
  const normalised = schema.columns.map((c) => ({
    name: c.name,
    type: c.type,
    required: c.required ?? false,
    min: c.min ?? null,
    max: c.max ?? null,
    allowed: c.allowed ?? null,
    unique: c.unique ?? false,
    pattern: c.pattern ?? null,
    ...(c.missing_values ? { missing_values: c.missing_values } : {}),
  }));
  const dataset: StoredDataset = {
    id,
    project_id: projectId,
    name,
    original_filename: filename,
    object_key: `${prefix}clean.csv`,
    original_key: `${prefix}original.csv`,
    schema: { columns: normalised },
    total_rows: report.total_rows,
    valid_rows: report.valid_rows,
    rejected_rows: report.rejected_row_count,
    created_by: user,
    created_at: isoNow(),
    frame,
    report,
    targetFeature: null,
  };
  return { dataset, report };
}

function seed(): State {
  const schema = COHORT_SCHEMA as { columns: SchemaColumn[] };
  return {
    datasets: [
      makeDataset(1, 2, 'cohort_01', 'cohort_01.csv', 'admin01', COHORT_CSV, schema).dataset,
      makeDataset(2, 1, 'lung-clinical', 'cohort_01.csv', 'pi01', COHORT_CSV, schema).dataset,
    ],
    nextId: 3,
  };
}

const state = () => moduleState('tabular', seed);

function find(pid: number, id: unknown): StoredDataset | Response {
  const d = state().datasets.find((x) => x.id === Number(id) && x.project_id === pid);
  return d ?? detail(404, `找不到資料集 ${id}`);
}

function guarded(run: () => unknown, status = 200): Response {
  try {
    return json(run(), status);
  } catch (e) {
    if (e instanceof MockError) return tabularError(e.code, e.message, e.extra);
    throw e;
  }
}

function renamed<T>(fixture: T, names: string[], intercept: boolean): T {
  const f = JSON.parse(JSON.stringify(fixture)) as { coefficients: { name: string }[]; forest?: { name: string }[] };
  const template = f.coefficients.filter((c) => c.name !== 'const');
  const make = <C extends { name: string }>(rows: C[]) => names.map((name, i) => ({ ...rows[i % rows.length], name }));
  f.coefficients = [...(intercept ? f.coefficients.filter((c) => c.name === 'const') : []), ...make(template)];
  if (f.forest) f.forest = make(f.forest);
  return f as T;
}

function parseSchema(schemaText: string): { columns: SchemaColumn[] } | Response {
  let schema: { columns: SchemaColumn[] };
  try {
    schema = JSON.parse(schemaText);
  } catch (e) {
    return tabularError('schema_invalid', `結構定義不是有效的 JSON：${(e as Error).message}`);
  }
  if (!Array.isArray(schema?.columns) || schema.columns.length === 0) {
    return tabularError('schema_invalid', '結構定義必須包含至少一個欄位（columns）');
  }
  const bad = schema.columns.find((c) => !(c.type in DTYPES));
  if (bad) return tabularError('schema_invalid', `欄位「${bad.name}」的型別「${bad.type}」不支援，可用型別：${Object.keys(DTYPES).join(', ')}`);
  return schema;
}

const BASE = `${API}/projects/:pid/tabular`;
const DS = `${BASE}/datasets/:id`;

function dataset(request: Request, params: Record<string, unknown>, permission: 'project' | 'training' = 'project') {
  const ctx = requireProject(request, params.pid, permission);
  if (ctx instanceof Response) return ctx;
  const d = find(ctx.project.id, params.id);
  if (d instanceof Response) return d;
  return { ctx, d };
}

const query = (request: Request) => new URL(request.url).searchParams;
const list = (q: URLSearchParams, key: string) => (q.has(key) ? q.getAll(key) : null);

/** 與 API 的 required_columns 相同：步驟用到、而且是資料本來就有的欄位（前面步驟產生的不算）。 */
function requiredColumns(frame: Frame, steps: Step[]): string[] {
  const original = new Set(frame.columns);
  const produced = new Set<string>();
  const needed: string[] = [];
  let out = frame;
  for (const step of steps) {
    const refs = [...step.columns, ...(step.id === 'rename_columns' ? Object.keys((step.params.mapping as Record<string, string>) ?? {}) : [])];
    for (const c of refs) if (!produced.has(c) && original.has(c) && !needed.includes(c)) needed.push(c);
    const before = new Set(out.columns);
    out = applyPipeline(out, [step]);
    for (const c of out.columns) if (!before.has(c)) produced.add(c);
  }
  return needed;
}

const recipeOut = (r: MockRecipe, versions?: number) => {
  const { project_id: _p, ...rest } = r;
  void _p;
  return versions === undefined ? rest : { ...rest, versions };
};

const recipeHandlers = [
  http.get(`${BASE}/recipes`, ({ request, params }) => {
    const ctx = requireProject(request, params.pid, 'project');
    if (ctx instanceof Response) return ctx;
    const mine = (state().recipes ?? []).filter((r) => r.project_id === ctx.project.id);
    const name = query(request).get('name');
    if (name !== null) {
      const versions = mine.filter((r) => r.name === name).sort((a, b) => b.version - a.version);
      return versions.length ? json(versions.map((r) => recipeOut(r))) : detail(404, `找不到前處理範本「${name}」`);
    }
    const names = [...new Set(mine.map((r) => r.name))].sort();
    return json(names.map((n) => {
      const rows = mine.filter((r) => r.name === n);
      return recipeOut(rows.reduce((a, b) => (b.version > a.version ? b : a)), rows.length);
    }));
  }),

  http.post(`${BASE}/recipes`, async ({ request, params }) => {
    const ctx = requireProject(request, params.pid, 'training');
    if (ctx instanceof Response) return ctx;
    const b = await jsonBody(request);
    const d = find(ctx.project.id, b.dataset_id);
    if (d instanceof Response) return d;
    return guarded(() => {
      const name = String(b.name ?? '').trim();
      if (!name) throw new MockError('invalid_argument', '請輸入範本名稱');
      const steps = validateSteps(b.steps ?? []);
      if (!steps.length) throw new MockError('invalid_steps', '範本至少要有一個前處理步驟');
      const s = state();
      const all = s.recipes ?? (s.recipes = []);
      const version = Math.max(0, ...all.filter((r) => r.project_id === ctx.project.id && r.name === name).map((r) => r.version)) + 1;
      const row: MockRecipe = {
        id: s.nextId++, project_id: ctx.project.id, name, version, description: String(b.description ?? ''), steps,
        step_names: steps.map((st) => catalogue.find((c) => c.id === st.id)?.name_zh ?? st.id),
        required_columns: requiredColumns(d.frame, steps), source_dataset_id: d.id, source_dataset_name: d.name,
        created_by: ctx.user.username, created_at: isoNow(),
      };
      all.push(row);
      return recipeOut(row);
    }, 201);
  }),

  http.delete(`${BASE}/recipes/:rid`, ({ request, params }) => {
    const ctx = requireProject(request, params.pid, 'training');
    if (ctx instanceof Response) return ctx;
    const s = state();
    const row = (s.recipes ?? []).find((r) => r.id === Number(params.rid) && r.project_id === ctx.project.id);
    if (!row) return detail(404, `找不到前處理範本 ${params.rid}`);
    const all = query(request).get('all_versions') === 'true';
    const gone = (s.recipes ?? []).filter((r) => (all ? r.project_id === row.project_id && r.name === row.name : r.id === row.id));
    s.recipes = (s.recipes ?? []).filter((r) => !gone.includes(r));
    return json({ deleted: gone.length });
  }),

  http.post(`${BASE}/recipes/:rid/apply`, async ({ request, params }) => {
    const ctx = requireProject(request, params.pid, 'training');
    if (ctx instanceof Response) return ctx;
    const row = (state().recipes ?? []).find((r) => r.id === Number(params.rid) && r.project_id === ctx.project.id);
    if (!row) return detail(404, `找不到前處理範本 ${params.rid}`);
    const b = await jsonBody(request);
    const d = find(ctx.project.id, b.dataset_id);
    if (d instanceof Response) return d;
    return guarded(() => {
      const missing = row.required_columns.filter((c) => !d.frame.columns.includes(c));
      if (missing.length) {
        throw new MockError('recipe_columns_missing', `資料集「${d.name}」缺少範本「${row.name}」（第 ${row.version} 版）需要的欄位：${missing.join('、')}`, { columns: missing });
      }
      const out = applyPipeline(d.frame, row.steps);
      return { recipe: recipeOut(row), dataset_id: d.id, steps: row.steps, row_count: out.rows.length, columns: columnInfo(out) };
    });
  }),
];


// ---------- CSV 多檔上傳（暫存＋合併） ----------

interface Staged {
  owner: string;
  project: number;
  files: { filename: string; text: string; sha256: string }[];
}
const staged = new Map<string, Staged>();

function csvLine(cells: string[]): string {
  return cells.map((c) => (/[",\n]/.test(c) ? `"${c.replace(/"/g, '""')}"` : c)).join(',');
}

function sourceName(columns: string[]): string {
  let name = '來源檔名';
  for (let n = 2; columns.includes(name); n++) name = `來源檔名_${n}`;
  return name;
}

/** 與 API batch.combine 相同：欄名須與第一個檔相同（順序可不同），可加來源檔名欄。 */
function combineStaged(files: Staged['files'], addSource: boolean): { text: string; parts: { filename: string; text: string }[]; source: string | null } | Response {
  const parsed = files.map((f) => {
    const rows = parseCsv(f.text).filter((r) => r.some((c) => c.trim()));
    return { f, header: (rows[0] ?? []).map((h) => h.trim()), body: rows.slice(1) };
  });
  const columns = parsed[0].header;
  for (const p of parsed.slice(1)) {
    const same = p.header.length === columns.length && p.header.every((h) => columns.includes(h));
    if (!same) {
      return tabularError('header_mismatch', `「${p.f.filename}」的欄位與「${parsed[0].f.filename}」不同，不能合併成一個資料集，請改成分別建立`);
    }
  }
  const source = addSource ? sourceName(columns) : null;
  const head = [...columns, ...(source ? [source] : [])];
  const parts = parsed.map((p) => {
    const order = columns.map((c) => p.header.indexOf(c));
    const rows = p.body.map((r) => [...(r.length === p.header.length ? order.map((k) => r[k]) : r), ...(source ? [p.f.filename] : [])]);
    return { filename: p.f.filename, rows };
  });
  const text = [head, ...parts.flatMap((p) => p.rows)].map(csvLine).join('\n') + '\n';
  return { text, source, parts: parts.map((p) => ({ filename: p.filename, text: [head, ...p.rows].map(csvLine).join('\n') + '\n' })) };
}

function stagedFiles(form: FormData, owner: string, project: number): { files: Staged['files']; indices: number[]; addSource: boolean } | Response {
  const id = String(form.get('upload_id') ?? '');
  const entry = staged.get(id);
  if (!entry || entry.owner !== owner || entry.project !== project) return detail(404, '找不到這批上傳的檔案，請重新選擇檔案');
  let indices: number[];
  try {
    indices = form.get('files') ? JSON.parse(String(form.get('files'))) : entry.files.map((_, i) => i);
  } catch {
    return detail(422, 'files 必須是檔案序號的 JSON 陣列，例如 [0, 1]');
  }
  return { files: indices.map((i) => entry.files[i]), indices, addSource: form.get('source_column') === 'true' };
}

async function sha256Hex(buf: ArrayBuffer): Promise<string> {
  try {
    const digest = await crypto.subtle.digest('SHA-256', buf);
    return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
  } catch {
    return '0'.repeat(64);
  }
}

export const tabularHandlers = [
  http.post(`${BASE}/uploads`, async ({ request, params }) => {
    const ctx = requireProject(request, params.pid, 'training');
    if (ctx instanceof Response) return ctx;
    const form = await request.formData();
    const list = form.getAll('files').filter((f): f is File => typeof f !== 'string');
    if (!list.length) return detail(422, '請至少選擇一個 CSV 檔案');
    if (list.length > 20) return detail(413, `一次最多 20 個檔案（這次選了 ${list.length} 個），請分批上傳`);
    const files: Staged['files'] = [];
    const out = [];
    for (const [index, f] of list.entries()) {
      const buf = await f.arrayBuffer();
      const text = new TextDecoder().decode(buf);
      const sha256 = await sha256Hex(buf);
      const header = (parseCsv(text)[0] ?? []).map((h) => h.trim());
      files.push({ filename: f.name, text, sha256 });
      out.push({ index, filename: f.name, size: buf.byteLength, sha256, columns: header, encoding: 'utf-8' });
    }
    const uploadId = Array.from({ length: 32 }, (_, i) => ((staged.size + 1) * 7 + i).toString(16).slice(-1)).join('');
    staged.set(uploadId, { owner: ctx.user.username, project: ctx.project.id, files });
    const groups: { files: number[]; columns: string[]; similar: never[] }[] = [];
    for (const f of out) {
      const key = [...f.columns].sort().join('\u0000');
      const g = groups.find((x) => [...x.columns].sort().join('\u0000') === key);
      if (g) g.files.push(f.index);
      else groups.push({ files: [f.index], columns: f.columns, similar: [] });
    }
    return json({ upload_id: uploadId, expires_at: isoNow(), files: out, groups }, 201);
  }),

  ...recipeHandlers,
  http.get(`${BASE}/preprocessing/catalogue`, ({ request, params }) => {
    const ctx = requireProject(request, params.pid, 'project');
    return ctx instanceof Response ? ctx : json(catalogue);
  }),

  http.get(`${BASE}/datasets`, ({ request, params }) => {
    const ctx = requireProject(request, params.pid, 'project');
    if (ctx instanceof Response) return ctx;
    return json(state().datasets.filter((d) => d.project_id === ctx.project.id).map(datasetOut));
  }),

  http.post(`${BASE}/schema/infer`, async ({ request, params }) => {
    const ctx = requireProject(request, params.pid, 'project');
    if (ctx instanceof Response) return ctx;
    const form = await request.formData();
    const file = form.get('file');
    let batchText: string | null = null;
    let batchExtra: Record<string, unknown> = {};
    if (form.get('upload_id')) {
      const sf = stagedFiles(form, ctx.user.username, ctx.project.id);
      if (sf instanceof Response) return sf;
      const merged = combineStaged(sf.files, sf.addSource);
      if (merged instanceof Response) return merged;
      batchText = merged.text;
      batchExtra = { source_column: merged.source, files: sf.indices.map((index, i) => ({ index, filename: sf.files[i].filename })) };
    } else if (!file || typeof file === 'string') return json({ detail: [{ type: 'missing', loc: ['body', 'file'], msg: 'Field required', input: null }] }, 422);
    let tokens = DEFAULT_MISSING_VALUES;
    const raw = form.get('missing_values');
    if (typeof raw === 'string') {
      try {
        tokens = JSON.parse(raw);
        if (!Array.isArray(tokens) || tokens.some((t) => typeof t !== 'string')) throw new Error('not a list');
      } catch {
        return tabularError('invalid_missing_values', '缺值寫法必須是 JSON 文字陣列，例如 ["NA", "-"]');
      }
    }
    const text = batchText ?? new TextDecoder().decode(await (file as File).arrayBuffer());
    try {
      const inferred = inferFromTable(parseCsv(text), tokens);
      const { report } = validateCsv(text, inferred.schema);
      return json({ ...inferred, encoding: 'utf-8', report, ...batchExtra });
    } catch (e) {
      if (e instanceof InferError) return tabularError(e.code, e.message);
      throw e;
    }
  }),

  http.post(`${BASE}/schema/check`, async ({ request, params }) => {
    const ctx = requireProject(request, params.pid, 'project');
    if (ctx instanceof Response) return ctx;
    const form = await request.formData();
    const file = form.get('file');
    const schemaText = form.get('schema');
    if (form.get('upload_id') && typeof schemaText === 'string') {
      const sf = stagedFiles(form, ctx.user.username, ctx.project.id);
      if (sf instanceof Response) return sf;
      const merged = combineStaged(sf.files, sf.addSource);
      if (merged instanceof Response) return merged;
      const schema = parseSchema(schemaText);
      if (schema instanceof Response) return schema;
      const files = merged.parts.map((p) => ({ filename: p.filename, report: validateCsv(p.text, schema).report }));
      const out: Record<string, unknown> = { report: validateCsv(merged.text, schema).report, files };
      const idColumn = form.get('id_column');
      if (typeof idColumn === 'string' && idColumn) {
        const seen = new Map<string, Set<string>>();
        for (const p of merged.parts) {
          const rows = parseCsv(p.text);
          const k = rows[0].indexOf(idColumn);
          if (k < 0) continue;
          for (const r of rows.slice(1)) if (r[k]?.trim()) seen.set(r[k].trim(), new Set([...(seen.get(r[k].trim()) ?? []), p.filename]));
        }
        const dup = [...seen.entries()].filter(([, fs]) => fs.size > 1);
        out.duplicates = { column: idColumn, count: dup.length, examples: dup.slice(0, 5).map(([value, fs]) => ({ value, files: [...fs].sort() })) };
      }
      return json(out);
    }
    if (!file || typeof file === 'string' || typeof schemaText !== 'string') return json({ detail: [{ type: 'missing', loc: ['body'], msg: 'Field required', input: null }] }, 422);
    const schema = parseSchema(schemaText);
    if (schema instanceof Response) return schema;
    const text = new TextDecoder().decode(await file.arrayBuffer());
    return json({ report: validateCsv(text, schema).report });
  }),

  http.post(`${BASE}/datasets`, async ({ request, params }) => {
    const ctx = requireProject(request, params.pid, 'training'); // 建立資料集需要 Training
    if (ctx instanceof Response) return ctx;
    const form = await request.formData();
    const file = form.get('file');
    const schemaText = form.get('schema');
    if (form.get('upload_id') && typeof schemaText === 'string') {
      const sf = stagedFiles(form, ctx.user.username, ctx.project.id);
      if (sf instanceof Response) return sf;
      const merged = combineStaged(sf.files, sf.addSource);
      if (merged instanceof Response) return merged;
      const schema = parseSchema(schemaText);
      if (schema instanceof Response) return schema;
      const s = state();
      const first = sf.files[0].filename;
      const name = (typeof form.get('name') === 'string' ? (form.get('name') as string).trim() : '') || first;
      const filename = sf.files.length > 1 ? `${first} 等 ${sf.files.length} 個檔案` : first;
      const { dataset: d, report } = makeDataset(s.nextId, ctx.project.id, name, filename, ctx.user.username, merged.text, schema);
      if (report.errors.length) return tabularError(report.errors[0].code, report.errors[0].message, { report });
      if (report.valid_rows === 0) return tabularError('no_valid_rows', '沒有任何一列通過驗證，未建立資料集', { report });
      if (s.datasets.some((x) => x.project_id === ctx.project.id && x.name === name)) return detail(409, '資料重複，請改用其他名稱');
      d.sources = sf.files.map((f) => ({ filename: f.filename, sha256: f.sha256 }));
      s.nextId++;
      s.datasets.push(d);
      return json({ dataset: datasetOut(d), report }, 201);
    }
    if (!file || typeof file === 'string') return json({ detail: [{ type: 'missing', loc: ['body', 'file'], msg: 'Field required', input: null }] }, 422);
    if (typeof schemaText !== 'string') return json({ detail: [{ type: 'missing', loc: ['body', 'schema'], msg: 'Field required', input: null }] }, 422);
    const schema = parseSchema(schemaText);
    if (schema instanceof Response) return schema;
    const s = state();
    const name = (typeof form.get('name') === 'string' ? (form.get('name') as string).trim() : '') || file.name || 'data.csv';
    const text = new TextDecoder().decode(await file.arrayBuffer());
    const { dataset: d, report } = makeDataset(s.nextId, ctx.project.id, name, file.name || 'data.csv', ctx.user.username, text, schema);
    if (report.errors.length) return tabularError(report.errors[0].code, report.errors[0].message, { report });
    if (report.valid_rows === 0) return tabularError('no_valid_rows', '沒有任何一列通過驗證，未建立資料集', { report });
    if (s.datasets.some((x) => x.project_id === ctx.project.id && x.name === name)) return detail(409, '資料重複，請改用其他名稱');
    s.nextId++;
    s.datasets.push(d);
    return json({ dataset: datasetOut(d), report }, 201);
  }),

  http.get(DS, ({ request, params }) => {
    const r = dataset(request, params);
    return r instanceof Response ? r : json({ ...datasetOut(r.d), columns: columnInfo(r.d.frame) });
  }),

  http.get(`${DS}/report`, ({ request, params }) => {
    const r = dataset(request, params);
    return r instanceof Response ? r : json(r.d.report);
  }),

  http.delete(DS, ({ request, params }) => {
    const r = dataset(request, params, 'training'); // 刪除需要 Training
    if (r instanceof Response) return r;
    const s = state();
    s.datasets = s.datasets.filter((x) => x.id !== r.d.id);
    if (s.columnViews) s.columnViews = Object.fromEntries(Object.entries(s.columnViews).filter(([k]) => !k.startsWith(`${r.d.id}:`)));
    return noContent();
  }),

  http.get(`${DS}/describe`, ({ request, params }) => {
    const r = dataset(request, params);
    return r instanceof Response ? r : guarded(() => describe(r.d.frame));
  }),

  http.get(`${DS}/histogram`, ({ request, params }) => {
    const r = dataset(request, params);
    if (r instanceof Response) return r;
    const q = query(request);
    return guarded(() => histogram(r.d.frame, q.get('column') ?? '', Number(q.get('bins') ?? 10)));
  }),

  http.get(`${DS}/boxplot`, ({ request, params }) => {
    const r = dataset(request, params);
    if (r instanceof Response) return r;
    return guarded(() => boxplot(r.d.frame, query(request).get('column') ?? ''));
  }),

  http.get(`${DS}/value-counts`, ({ request, params }) => {
    const r = dataset(request, params);
    if (r instanceof Response) return r;
    const q = query(request);
    return guarded(() => valueCounts(r.d.frame, q.get('column') ?? '', Number(q.get('limit') ?? 50)));
  }),

  http.get(`${DS}/preview`, ({ request, params }) => {
    const r = dataset(request, params);
    if (r instanceof Response) return r;
    const q = query(request);
    return guarded(() => preview(r.d.frame, Number(q.get('offset') ?? 0), Number(q.get('limit') ?? 50), list(q, 'columns')));
  }),

  http.get(`${DS}/correlation`, ({ request, params }) => {
    const r = dataset(request, params);
    if (r instanceof Response) return r;
    const q = query(request);
    return guarded(() => correlation(r.d.frame, list(q, 'columns'), q.get('method') ?? 'pearson'));
  }),

  http.post(`${DS}/correlation`, async ({ request, params }) => {
    const r = dataset(request, params);
    if (r instanceof Response) return r;
    const b = await jsonBody(request);
    return guarded(() => correlation(applyPipeline(r.d.frame, b.steps ?? []), (b.columns as string[] | null) ?? null, (b.method as string) ?? 'pearson'));
  }),

  http.post(`${DS}/scatter`, async ({ request, params }) => {
    const r = dataset(request, params);
    if (r instanceof Response) return r;
    const b = await jsonBody(request);
    return guarded(() => scatter(applyPipeline(r.d.frame, b.steps ?? []), String(b.x ?? ''), String(b.y ?? ''), Number(b.limit ?? 5000)));
  }),

  http.get(`${DS}/scatter`, ({ request, params }) => {
    const r = dataset(request, params);
    if (r instanceof Response) return r;
    const q = query(request);
    return guarded(() => scatter(r.d.frame, q.get('x') ?? '', q.get('y') ?? '', Number(q.get('limit') ?? 5000)));
  }),

  http.post(`${DS}/preprocess/preview`, async ({ request, params }) => {
    const r = dataset(request, params);
    if (r instanceof Response) return r;
    const b = await jsonBody(request);
    return guarded(() => {
      const piped = applyPipeline(r.d.frame, b.steps ?? []);
      const [out, missing] = previewMissing(piped, (b.missing as 'impute' | 'drop' | undefined) ?? null, (b.features as string[] | undefined) ?? []);
      if (b.sample) {
        // 隨機抽樣檢查：以種子決定的固定順序抽列（模擬，不需與真實 API 的抽法相同）
        const n = Math.min(Number(b.sample), out.rows.length);
        const seed = Number(b.sample_seed ?? 42);
        const picked = out.rows.map((_, i) => i).sort((a, c) => ((a * 7919 + seed) % 104729) - ((c * 7919 + seed) % 104729)).slice(0, n).sort((a, c) => a - c);
        const part = { ...out, rows: picked.map((i) => out.rows[i]) };
        return {
          row_count: out.rows.length,
          columns: columnInfo(out),
          preview: { ...preview(part, 0, Math.max(1, n), (b.columns as string[] | null) ?? null), total_rows: out.rows.length, row_numbers: picked.map((i) => i + 1), sample_seed: seed },
          missing,
        };
      }
      return {
        row_count: out.rows.length,
        columns: columnInfo(out),
        preview: preview(out, Number(b.offset ?? 0), Number(b.limit ?? 50), (b.columns as string[] | null) ?? null),
        missing,
      };
    });
  }),

  http.get(`${DS}/column-view`, ({ request, params }) => {
    const r = dataset(request, params);
    if (r instanceof Response) return r;
    const saved = state().columnViews?.[`${r.d.id}:${r.ctx.user.username}`];
    return json({ hidden: saved ?? [], saved: saved !== undefined });
  }),

  http.put(`${DS}/column-view`, async ({ request, params }) => {
    const r = dataset(request, params);
    if (r instanceof Response) return r;
    const b = await jsonBody(request);
    const hidden = b.hidden as unknown;
    if (!Array.isArray(hidden) || hidden.some((c) => typeof c !== 'string')) return validation('hidden', 'Input should be a valid list', 'list_type');
    if (new Set(hidden).size !== hidden.length) return detail(422, '隱藏欄位有重複的名稱');
    const unknown = hidden.filter((c) => !r.d.frame.columns.includes(c as string));
    if (unknown.length) return detail(422, `資料集沒有這些欄位：${unknown.join('、')}`);
    const s = state();
    s.columnViews = { ...(s.columnViews ?? {}), [`${r.d.id}:${r.ctx.user.username}`]: [...(hidden as string[])] };
    return json({ hidden, saved: true });
  }),

  http.get(`${DS}/target-feature`, ({ request, params }) => {
    const r = dataset(request, params);
    if (r instanceof Response) return r;
    return r.d.targetFeature ? json(r.d.targetFeature) : detail(404, `資料集 ${r.d.id} 尚未設定 Target 與 Feature`);
  }),

  http.put(`${DS}/target-feature`, async ({ request, params }) => {
    const r = dataset(request, params, 'training');
    if (r instanceof Response) return r;
    const b = await jsonBody(request);
    return guarded(() => {
      if (typeof b.target !== 'string' || !('features' in b)) throw new MockError('invalid_config', '設定格式錯誤：必須包含 target 與 features');
      if (!b.target) throw new MockError('invalid_config', '請指定 Target 欄位（Target）');
      const features = b.features as string[];
      if (!Array.isArray(features) || features.length === 0) throw new MockError('invalid_config', '請至少選擇一個 Feature 欄位（Feature）');
      if (features.includes(b.target)) throw new MockError('invalid_config', `Target 欄位「${b.target}」不可同時作為 Feature 欄位`);
      const steps = validateSteps(b.steps ?? []);
      requireColumns(applyPipeline(r.d.frame, steps), [b.target, ...features]);
      const missing = b.missing as unknown;
      if (missing !== undefined && missing !== null && missing !== 'impute' && missing !== 'drop') {
        throw new MockError('invalid_config', '缺值處理必須是 impute（補值）或 drop（不使用有缺值的病人）');
      }
      r.d.targetFeature = {
        dataset_id: r.d.id,
        config: { version: 1, target: b.target, features: [...features], steps, ...(missing ? { missing: missing as 'impute' | 'drop' } : {}) },
        updated_by: r.ctx.user.username,
        updated_at: isoNow(),
      };
      return r.d.targetFeature;
    });
  }),

  http.post(`${DS}/stats/fields`, async ({ request, params }) => {
    const r = dataset(request, params);
    if (r instanceof Response) return r;
    const b = await jsonBody(request);
    return guarded(() => {
      const frame = applyPipeline(r.d.frame, b.steps ?? []);
      const fields = frame.columns.map((name) => {
        const present = column(frame, name).filter((v) => v !== null && v !== '');
        const levels = new Set(present.map(String)).size;
        const k = frame.kinds[name];
        if (present.length === 0) return { name, kind: 'empty', levels, nonnegative: null };
        if (k === 'boolean') return { name, kind: 'binary', levels, nonnegative: null };
        if (k === 'numeric') {
          const nums = present as number[];
          const binary = nums.every((v) => v === 0 || v === 1);
          return { name, kind: binary ? 'binary' : 'numeric', levels, nonnegative: Math.min(...nums) >= 0 };
        }
        if (k === 'datetime') return { name, kind: 'date', levels, nonnegative: null };
        return { name, kind: levels <= 20 ? 'category' : 'text', levels, nonnegative: null };
      });
      return { fields, max_groups: 20 };
    });
  }),

  ...(['logistic', 'linear'] as const).map((model) =>
    http.post(`${DS}/stats/${model}`, async ({ request, params }) => {
      const r = dataset(request, params);
      if (r instanceof Response) return r;
      const b = await jsonBody(request);
      return guarded(() => {
        const frame = applyPipeline(r.d.frame, b.steps ?? []);
        const target = String(b.target ?? '');
        const features = (b.features ?? []) as string[];
        if (features.length === 0) throw new MockError('invalid_argument', '請至少選擇一個 Feature 欄位');
        if (features.includes(target)) throw new MockError('invalid_argument', `欄位「${target}」不可同時作為結果與特徵`);
        const y = numeric(frame, target);
        features.forEach((f) => numeric(frame, f));
        if (model === 'logistic' && y.some((v) => v !== null && v !== 0 && v !== 1)) {
          throw new MockError('not_binary', `結果欄位「${target}」必須只包含 0 與 1`);
        }
        return { ...renamed(STATS_FIXTURES[model], features, true), target, features, n: frame.rows.length };
      });
    }),
  ),

  http.post(`${DS}/stats/kaplan-meier`, async ({ request, params }) => {
    const r = dataset(request, params);
    if (r instanceof Response) return r;
    const b = await jsonBody(request);
    return guarded(() => {
      const frame = applyPipeline(r.d.frame, b.steps ?? []);
      numeric(frame, String(b.duration ?? ''));
      numeric(frame, String(b.event ?? ''));
      const group = typeof b.group === 'string' && b.group ? b.group : null;
      const base = { duration: b.duration, event: b.event, group_by: group, n: frame.rows.length };
      if (!group) return { ...STATS_FIXTURES.km_all, ...base };
      const levels = [...new Set(column(frame, group).filter((v) => v !== null).map(String))].sort();
      const template = STATS_FIXTURES.km.groups;
      return { ...STATS_FIXTURES.km, ...base, groups: levels.map((g, i) => ({ ...template[i % template.length], group: g })) };
    });
  }),

  http.post(`${DS}/stats/cox`, async ({ request, params }) => {
    const r = dataset(request, params);
    if (r instanceof Response) return r;
    const b = await jsonBody(request);
    return guarded(() => {
      const frame = applyPipeline(r.d.frame, b.steps ?? []);
      numeric(frame, String(b.duration ?? ''));
      numeric(frame, String(b.event ?? ''));
      const covariates = (b.covariates ?? []) as string[];
      if (covariates.length === 0) throw new MockError('invalid_argument', '請至少選擇一個共變項');
      covariates.forEach((c) => numeric(frame, c));
      return { ...renamed(STATS_FIXTURES.cox, covariates, false), duration: b.duration, event: b.event, covariates, n: frame.rows.length };
    });
  }),
];

/** Dashboard 模擬用：每個專案的結構式資料集數。 */
export function mockDatasetCounts(): Map<number, number> {
  const out = new Map<number, number>();
  for (const d of state().datasets) out.set(d.project_id, (out.get(d.project_id) ?? 0) + 1);
  return out;
}

/** 各階段處理程式碼的專案包匯入：本專案的結構式資料集（可對應的候選）。 */
export function mockDatasetList(projectId: number): { id: number; name: string; valid_rows: number | null }[] {
  return state().datasets.filter((d) => d.project_id === projectId).map((d) => ({ id: d.id, name: d.name, valid_rows: d.valid_rows ?? null }));
}
