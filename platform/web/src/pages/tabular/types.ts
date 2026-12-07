// 與 platform/api/app/tabular_api 及 platform/libs/tabular 的回應形狀一致。

export interface SchemaColumn {
  name: string;
  type: string;
  required?: boolean;
  min?: number | null;
  max?: number | null;
  allowed?: string[] | null;
  unique?: boolean;
  pattern?: string | null;
  /** 視為缺值的寫法（不分大小寫）；空白一律是缺值 */
  missing_values?: string[] | null;
}

export interface TabularSchema {
  columns: SchemaColumn[];
}

/** POST /tabular/schema/infer 每欄摘要 */
export interface InferColumn {
  name: string;
  type: string;
  required: boolean;
  missing: number;
  distinct: number;
  examples: string[];
  non_conforming: number;
  observed_min: number | string | null;
  observed_max: number | string | null;
  rare_values: string[];
  identifier: boolean;
  range_source: 'name' | 'nonnegative' | null;
  notes: string[];
  /** 整數欄只有 0 與 1（例如 diagnosis）：畫面上顯示「整數（0／1，是／否）」，與資料頁一致；舊版 API 沒有 */
  binary01?: boolean;
}

export interface InferResult {
  row_count: number;
  encoding: string;
  missing_values: string[];
  schema: TabularSchema;
  columns: InferColumn[];
  report: ValidationReport;
  /** 長格式量測（一列一筆某項目的量測）：上傳不因單格內容拒絕列，由時間區間彙總略過；舊版 API 沒有 */
  layout?: { kind: 'long_measurements'; item_column: string; value_column: string; time_column: string } | null;
}

export interface Dataset {
  id: number;
  project_id: number;
  name: string;
  original_filename: string;
  object_key: string;
  original_key: string;
  schema: { columns: SchemaColumn[] };
  total_rows: number;
  valid_rows: number;
  rejected_rows: number;
  created_by: string;
  created_at: string;
  /** 來源檔（檔名與 SHA-256）；多檔合併時有多筆，舊版 API 沒有 */
  sources?: { filename: string; sha256: string }[];
}

export type ColumnKind = 'numeric' | 'categorical' | 'text' | 'boolean' | 'datetime';

export interface ColumnInfo {
  name: string;
  dtype: string;
  kind: ColumnKind;
  missing: number;
  /** 不同值個數（不含缺值） */
  unique?: number;
}

export interface DatasetDetail extends Dataset {
  columns: ColumnInfo[];
}

export interface RejectedRow {
  row: number;
  column: string;
  reason: string;
}

export interface ValidationReport {
  valid_rows: number;
  total_rows: number;
  rejected_row_count: number;
  rejected: RejectedRow[];
  columns: string[];
  errors: { code: string; message: string }[];
  warnings: { code?: string; message: string }[] | string[];
}

export interface UploadResult {
  dataset: Dataset;
  report: ValidationReport;
}

export type Cell = string | number | boolean | null;

export interface Preview {
  total_rows: number;
  offset: number;
  limit: number;
  columns: string[];
  rows: Cell[][];
  /** 隨機抽樣檢查：每一列在處理後資料中的列號（從 1 起算） */
  row_numbers?: number[];
  sample_seed?: number;
}

export interface DescribeColumn extends ColumnInfo {
  count: number;
  unique: number;
  mean?: number;
  std?: number;
  min?: number;
  p25?: number;
  p50?: number;
  p75?: number;
  max?: number;
  top?: Cell;
  freq?: number;
}

export interface Describe {
  row_count: number;
  columns: DescribeColumn[];
}

export interface Histogram {
  column: string;
  counts: number[];
  edges: number[];
  missing: number;
  bins: { start: number; end: number; count: number }[];
}

export interface ValueCounts {
  column: string;
  missing: number;
  distinct: number;
  items: { value: Cell; count: number }[];
}

export interface Correlation {
  method: string;
  columns: string[];
  matrix: (number | null)[][];
}

export interface Scatter {
  x: string;
  y: string;
  total: number;
  returned: number;
  sampled: boolean;
  points: [number, number][];
}

export interface ParamSpec {
  type: string | string[];
  title: string;
  default: unknown;
  minimum?: number;
  maximum?: number;
  exclusiveMinimum?: number;
  enum?: string[];
  /** column：參數值是資料的另一個欄位名稱（畫面用欄位選單） */
  format?: string;
}

export interface CatalogueItem {
  id: string;
  name_zh: string;
  category: string;
  category_zh: string;
  params: { type: string; properties: Record<string, ParamSpec>; required: string[]; additionalProperties: boolean };
  column_types: string[];
  requires_columns: boolean;
}

export interface Step {
  id: string;
  columns: string[];
  params: Record<string, unknown>;
}

export interface PipelinePreview {
  row_count: number;
  columns: ColumnInfo[];
  preview: Preview;
  /** 預覽時套用的缺值處理（請求帶 missing 時才有；舊版 API 沒有這欄） */
  missing?: PreviewMissing | null;
}

export interface PreviewMissing {
  missing: 'impute' | 'drop';
  dropped_rows: number;
  filled: { column: string; count: number; method: 'median' | 'most_frequent'; value: string | number | boolean }[];
}

export type MissingChoice = 'impute' | 'drop';

export interface TargetFeature {
  dataset_id: number;
  /** missing：缺值處理（impute 補值、drop 不使用有缺值的病人）；沒有＝還沒選 */
  config: { version: number; target: string; features: string[]; steps: Step[]; missing?: MissingChoice };
  updated_by: string;
  updated_at: string;
}

export interface Coefficient {
  name: string;
  coef: number;
  std_err: number;
  z?: number;
  t?: number;
  p: number;
  ci_low: number;
  ci_high: number;
  odds_ratio?: number;
  or_ci_low?: number;
  or_ci_high?: number;
  hr?: number;
  hr_ci_low?: number;
  hr_ci_high?: number;
}

export interface LogisticResult {
  model: 'logistic';
  target: string;
  features: string[];
  n: number;
  n_dropped: number;
  events: number;
  coefficients: Coefficient[];
  aic: number;
  bic: number;
  log_likelihood: number;
  pseudo_r2: number;
  llr_p_value: number;
  converged: boolean;
  roc: { fpr: number[]; tpr: number[]; thresholds: number[]; auc: number };
}

export interface LinearResult {
  model: 'linear';
  target: string;
  features: string[];
  n: number;
  n_dropped: number;
  coefficients: Coefficient[];
  r2: number;
  adj_r2: number;
  f_statistic: number;
  f_p_value: number;
  aic: number;
  bic: number;
  log_likelihood: number;
  residuals: { points: [number, number][]; total: number };
}

export interface KmGroup {
  group: string;
  n: number;
  events: number;
  median_survival: number | null;
  timeline: number[];
  survival: number[];
  ci_lower: number[];
  ci_upper: number[];
  at_risk: number[];
}

export interface KmResult {
  model: 'kaplan_meier';
  duration: string;
  event: string;
  group_by: string | null;
  n: number;
  n_dropped: number;
  groups: KmGroup[];
  logrank: { test_statistic: number; p_value: number; degrees_of_freedom: number } | null;
}

export interface CoxResult {
  model: 'cox';
  duration: string;
  event: string;
  covariates: string[];
  n: number;
  n_dropped: number;
  events: number;
  coefficients: Coefficient[];
  concordance: number;
  log_likelihood: number;
  aic_partial: number;
  forest: { name: string; hr: number; low: number; high: number }[];
  baseline_survival: { timeline: number[]; survival: number[] };
}

export const KIND_LABELS: Record<string, string> = {
  numeric: '數值',
  categorical: '類別',
  text: '文字',
  boolean: '布林',
  datetime: '日期時間',
};

// ---------- CSV 多檔上傳 ----------

export interface StagedFile {
  index: number;
  filename: string;
  size: number;
  sha256: string;
  columns: string[];
  encoding: string;
  error?: string;
}

export interface StagedUpload {
  upload_id: string;
  expires_at: string;
  files: StagedFile[];
  groups: { files: number[]; columns: string[]; error?: string | null; similar: { group: number; missing: string[]; extra: string[] }[] }[];
}

export interface BatchInferResult extends InferResult {
  source_column: string | null;
  files: { index: number; filename: string }[];
}

export interface FileCheck {
  filename: string;
  report: Pick<ValidationReport, 'total_rows' | 'valid_rows' | 'rejected_row_count' | 'errors' | 'rejected'>;
}

export interface BatchCheckResult {
  report: ValidationReport;
  files: FileCheck[];
  duplicates?: { column: string; count: number; examples: { value: string; files: string[] }[] };
}
