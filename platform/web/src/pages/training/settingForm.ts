// 訓練設定表單的狀態與 API 設定（config）的雙向轉換。表單數值一律存成字串，送出時才轉型；
// 從 API 讀回的設定轉成表單、再轉回 config，必須逐欄相同（TC-B05-02）。
import type { MissingChoice, Step } from '../tabular/types';
import {
  isImageKind,
  labelDatasetIdOf,
  type Catalogue,
  type DisplayLabels,
  type LabelSource,
  type ParamSpec,
  type SplitBy,
  type TrainingConfig,
  type TrainingKind,
  type TrainingSetting,
} from './api';

export interface FormState {
  name: string;
  kind: TrainingKind;
  // 影像
  sourceType: 'dicom' | 'files';
  studiesMode: 'all' | 'selected';
  studies: string[];
  labelProvider: string;
  /** inline 標註（由 API 建立的設定）原樣保留 */
  inlineSource: LabelSource | null;
  filesFormat: 'nifti' | 'itk';
  cases: string;
  resizeH: string;
  resizeW: string;
  labels: string;
  augmentation: Record<string, string | boolean>;
  /** 影像：使用的標註資料集（空字串＝不指定，沿用標註來源） */
  labelDatasetId: string;
  // 結構式
  datasetId: string;
  target: string;
  features: string[];
  steps: Step[];
  algorithm: string;
  /** 有缺值的病人：補值或不使用（新設定預設補值；舊設定沒有＝不使用） */
  missing: MissingChoice;
  /** 六-8：套用資料集設定時保留自己 Target 的標記（當時資料集的 Target）；空字串＝沒有 */
  keepTarget: string;
  /** 結構式的驗證方式（舊設定沒有＝固定比例分群） */
  validationMethod: 'holdout' | 'kfold';
  folds: string;
  /** 結構式的切分方式（舊設定沒有＝隨機）與分組欄位 */
  splitBy: SplitBy;
  groupColumn: string;
  /** 依欄位切分時的切分欄位（值是 train／validation／test） */
  splitColumn: string;
  /** 顯示名稱（選填）：Target 的中文名稱；類別、欄位的中文名稱每行一個「值＝名稱」 */
  targetLabel: string;
  classLabels: string;
  columnLabels: string;
  // 共用
  train: string;
  validation: string;
  test: string;
  seed: string;
  hyper: Record<string, string | boolean>;
}

/** 比例（0–1）↔ 百分比字串；保留到 0.1%。 */
const pct = (v: number) => String(Math.round(v * 1000) / 10);
const ratio = (v: string) => Math.round(Number(v) * 10) / 1000;

function paramValue(spec: ParamSpec, value: unknown): string | boolean {
  if (spec.type === 'bool') return typeof value === 'boolean' ? value : Boolean(spec.default);
  if (spec.type === 'choice') return typeof value === 'string' ? value : String(spec.default ?? '');
  if (typeof value === 'number') return String(value);
  return spec.default === null || spec.default === undefined ? '' : String(spec.default);
}

function paramOut(spec: ParamSpec, value: string | boolean | undefined): number | boolean | string | undefined {
  if (spec.type === 'bool') return Boolean(value);
  if (spec.type === 'choice') return typeof value === 'string' && value ? value : undefined;
  if (value === undefined || value === '' || typeof value === 'boolean') return undefined;
  const n = Number(value);
  return Number.isNaN(n) ? (value as unknown as number) : n;
}

export function hyperSpecs(catalogue: Catalogue, kind: TrainingKind, algorithm: string): ParamSpec[] {
  const entry = catalogue.kinds.find((k) => k.kind === kind);
  if (!entry) return [];
  if (entry.hyperparameters) return entry.hyperparameters;
  return entry.algorithms?.find((a) => a.name === algorithm)?.hyperparameters ?? entry.algorithms?.[0]?.hyperparameters ?? [];
}

export function defaultAlgorithm(catalogue: Catalogue, kind: TrainingKind): string {
  return catalogue.kinds.find((k) => k.kind === kind)?.algorithms?.[0]?.name ?? '';
}

export function emptyForm(catalogue: Catalogue, kind: TrainingKind = 'image_classification'): FormState {
  const algorithm = defaultAlgorithm(catalogue, kind);
  return {
    name: '',
    kind,
    sourceType: 'dicom',
    studiesMode: 'all',
    studies: [],
    labelProvider: 'annotations',
    inlineSource: null,
    filesFormat: 'nifti',
    cases: '',
    resizeH: '224',
    resizeW: '224',
    labels: '',
    augmentation: Object.fromEntries(catalogue.augmentation.map((a) => [a.name, paramValue(a, undefined)])),
    labelDatasetId: '',
    datasetId: '',
    target: '',
    features: [],
    steps: [],
    algorithm,
    missing: 'impute',
    keepTarget: '',
    validationMethod: 'holdout',
    folds: '5',
    splitBy: 'random',
    groupColumn: '',
    splitColumn: '',
    targetLabel: '',
    classLabels: '',
    columnLabels: '',
    train: pct(catalogue.default_split.train),
    validation: pct(catalogue.default_split.validation),
    test: pct(catalogue.default_split.test),
    seed: '42',
    hyper: Object.fromEntries(hyperSpecs(catalogue, kind, algorithm).map((p) => [p.name, paramValue(p, undefined)])),
  };
}

/** 資料少於這麼多列時，新設定預選 K 折交叉驗證（只切一次時測試集太小，分數容易受分組影響）。 */
export const KFOLD_BELOW_ROWS = 1000;

/** 依資料列數建議驗證方式：少於 1,000 列用 K 折，否則固定比例分群。只用在新設定；既有設定照存的設定。 */
export function suggestedValidation(rows: number): FormState['validationMethod'] {
  return rows < KFOLD_BELOW_ROWS ? 'kfold' : 'holdout';
}

/** 換訓練種類時：共用欄位保留，種類相關的欄位回到預設值。 */
export function changeKind(catalogue: Catalogue, form: FormState, kind: TrainingKind): FormState {
  const fresh = emptyForm(catalogue, kind);
  return { ...fresh, name: form.name, train: form.train, validation: form.validation, test: form.test, seed: form.seed,
    datasetId: form.datasetId, target: form.target, features: form.features, steps: form.steps, missing: form.missing,
    keepTarget: form.keepTarget, validationMethod: form.validationMethod, folds: form.folds,
    // 依 Target 分層只限分類：換成迴歸時改回隨機
    splitBy: form.splitBy === 'stratified' && kind !== 'tabular_classification' ? 'random' : form.splitBy, groupColumn: form.groupColumn,
    splitColumn: form.splitColumn, targetLabel: form.targetLabel, classLabels: form.classLabels, columnLabels: form.columnLabels };
}

export function changeAlgorithm(catalogue: Catalogue, form: FormState, algorithm: string): FormState {
  const hyper = Object.fromEntries(hyperSpecs(catalogue, form.kind, algorithm).map((p) => [p.name, paramValue(p, undefined)]));
  return { ...form, algorithm, hyper };
}

export function formFromSetting(catalogue: Catalogue, setting: TrainingSetting): FormState {
  const c = setting.config;
  const form = emptyForm(catalogue, c.kind);
  form.name = setting.name;
  form.train = pct(c.split.train);
  form.validation = pct(c.split.validation);
  form.test = pct(c.split.test);
  form.seed = String(c.seed);
  if (c.source.type === 'dicom') {
    form.sourceType = 'dicom';
    form.studiesMode = c.source.studies === 'all' ? 'all' : 'selected';
    form.studies = c.source.studies === 'all' ? [] : [...c.source.studies];
    form.labelProvider = c.source.label_source.provider;
    form.inlineSource = c.source.label_source.provider === 'inline' ? c.source.label_source : null;
  } else if (c.source.type === 'files') {
    form.sourceType = 'files';
    form.filesFormat = c.source.format;
    form.cases = c.source.cases === 'all' ? '' : c.source.cases.join('\n');
  } else {
    form.datasetId = String(c.source.dataset_id);
  }
  if (c.image) {
    form.resizeH = String(c.image.resize[0]);
    form.resizeW = String(c.image.resize[1]);
    form.labels = (c.image.labels ?? []).join(', ');
  }
  const labelDatasetId = labelDatasetIdOf(c);
  if (labelDatasetId) form.labelDatasetId = String(labelDatasetId);
  if (c.augmentation) {
    form.augmentation = Object.fromEntries(catalogue.augmentation.map((a) => [a.name, paramValue(a, c.augmentation![a.name])]));
  }
  if (c.tabular) {
    form.target = c.tabular.target;
    form.features = [...c.tabular.features];
    form.steps = c.tabular.steps;
    form.algorithm = c.tabular.algorithm;
    form.missing = c.tabular.missing ?? 'drop';
    form.keepTarget = c.tabular.keep_target ?? '';
    if (c.validation?.method === 'kfold') {
      form.validationMethod = 'kfold';
      form.folds = String(c.validation.folds);
    }
    form.splitBy = c.validation?.split_by ?? 'random';
    form.groupColumn = c.validation?.group_column ?? '';
    form.splitColumn = c.validation?.split_column ?? '';
    form.targetLabel = c.tabular.labels?.target ?? '';
    form.classLabels = pairsText(c.tabular.labels?.classes);
    form.columnLabels = pairsText(c.tabular.labels?.columns);
  }
  const specs = hyperSpecs(catalogue, c.kind, form.algorithm);
  form.hyper = Object.fromEntries(specs.map((p) => [p.name, paramValue(p, c.hyperparameters[p.name])]));
  return form;
}

/** 依 Target 欄位預選種類：類別、文字、是否 → 分類；數字且不同值不超過 10 個 → 分類；其他數字 → 迴歸。 */
export function suggestKind(kind: string | undefined, distinct: number | null): TrainingKind {
  if (kind === 'numeric' && (distinct === null || distinct > 10)) return 'tabular_regression';
  return 'tabular_classification';
}

/** 「值＝名稱」每行一個（＝或 = 都可以）↔ 物件；空白行與沒有名稱的行略過 */
export function parsePairs(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of text.split(/\n+/)) {
    const at = line.search(/[＝=]/);
    if (at <= 0) continue;
    const key = line.slice(0, at).trim();
    const value = line.slice(at + 1).trim();
    if (key && value) out[key] = value;
  }
  return out;
}

export const pairsText = (pairs: Record<string, string> | undefined) => Object.entries(pairs ?? {}).map(([k, v]) => `${k}＝${v}`).join('\n');

/** 表單的顯示名稱 → 設定的 labels；全部空白時是 undefined（設定裡不出現，與舊設定相同） */
export function labelsFromForm(form: Pick<FormState, 'targetLabel' | 'classLabels' | 'columnLabels'>): DisplayLabels | undefined {
  const classes = parsePairs(form.classLabels);
  const columns = parsePairs(form.columnLabels);
  const out: DisplayLabels = {
    ...(form.targetLabel.trim() ? { target: form.targetLabel.trim() } : {}),
    ...(Object.keys(classes).length ? { classes } : {}),
    ...(Object.keys(columns).length ? { columns } : {}),
  };
  return Object.keys(out).length ? out : undefined;
}

const list = (text: string) => text.split(/[,，、\n]+/).map((s) => s.trim()).filter(Boolean);

export function configFromForm(catalogue: Catalogue, form: FormState): TrainingConfig {
  const kfold = !isImageKind(form.kind) && form.validationMethod === 'kfold';
  // K 折：測試集照比例保留，其餘全部做交叉驗證（不另切驗證集）
  const split = kfold
    ? { train: Math.round((1 - ratio(form.test)) * 1000) / 1000, validation: 0, test: ratio(form.test) }
    : { train: ratio(form.train), validation: ratio(form.validation), test: ratio(form.test) };
  const hyperparameters: Record<string, number | boolean | string> = {};
  for (const spec of hyperSpecs(catalogue, form.kind, form.algorithm)) {
    const v = paramOut(spec, form.hyper[spec.name]);
    if (v !== undefined) hyperparameters[spec.name] = v;
  }
  const base = { version: 1, kind: form.kind, split, seed: Number(form.seed), hyperparameters };
  if (!isImageKind(form.kind)) {
    return {
      ...base,
      source: { type: 'tabular', dataset_id: Number(form.datasetId) },
      validation: {
        ...(kfold ? { method: 'kfold' as const, folds: Number(form.folds) } : { method: 'holdout' as const }),
        ...(form.splitBy === 'stratified' ? { split_by: 'stratified' as const } : {}),
        ...(form.splitBy === 'group' ? { split_by: 'group' as const, group_column: form.groupColumn } : {}),
        ...(form.splitBy === 'column' ? { split_by: 'column' as const, split_column: form.splitColumn } : {}),
      },
      tabular: { target: form.target, features: form.features, steps: form.steps, algorithm: form.algorithm, missing: form.missing,
        ...(form.keepTarget && form.keepTarget !== form.target ? { keep_target: form.keepTarget } : {}),
        ...(labelsFromForm(form) ? { labels: labelsFromForm(form) } : {}) },
    };
  }
  const labels = list(form.labels);
  const augmentation: Record<string, number | boolean> = {};
  for (const spec of catalogue.augmentation) augmentation[spec.name] = (paramOut(spec, form.augmentation[spec.name]) ?? 0) as number | boolean;
  const source: TrainingConfig['source'] =
    form.sourceType === 'files'
      ? { type: 'files', format: form.filesFormat, cases: list(form.cases).length ? list(form.cases) : 'all' }
      : {
          type: 'dicom',
          studies: form.studiesMode === 'all' ? 'all' : [...form.studies].sort(),
          label_source: form.labelProvider === 'inline' && form.inlineSource ? form.inlineSource : { provider: form.labelProvider },
        };
  return {
    ...base,
    source,
    image: { resize: [Number(form.resizeH), Number(form.resizeW)], labels: labels.length ? labels : null },
    ...(form.labelDatasetId ? { label_dataset_id: Number(form.labelDatasetId) } : {}),
    augmentation,
  };
}

/** 訓練表單的一個 Feature 選項：原始欄位一項；One Hot Encoding 過的欄位也只有一項，勾選時列入它產生的全部欄位。 */
export interface FeatureChoice {
  /** 畫面上的名稱（原始欄位名，或前處理產生、不屬於任何 One Hot Encoding 的新欄位） */
  name: string;
  /** 勾選時列入 features 的欄位（前處理後的欄位名稱） */
  columns: string[];
  /** 是否為 One Hot Encoding 轉換過的原始欄位 */
  encoded: boolean;
}

function onehotSources(steps: Step[]): Set<string> {
  return new Set(steps.filter((s) => s.id === 'onehot').flatMap((s) => s.columns ?? []));
}

/**
 * 由原始欄位與前處理後的欄位組出 Feature 選項。processed 為 null（還不知道前處理結果）時每個原始欄位一項。
 * One Hot Encoding 產生的欄位以「原始欄位名_」開頭；多個來源都符合時歸給名稱最長的來源（例如 smoker 與 smoker_x）。
 */
export function featureChoices(original: string[], processed: string[] | null, steps: Step[], target: string): FeatureChoice[] {
  if (!processed) return original.filter((c) => c !== target).map((c) => ({ name: c, columns: [c], encoded: false }));
  const originals = new Set(original);
  const sources = [...onehotSources(steps)].filter((c) => originals.has(c) && !processed.includes(c));
  const owner = (col: string) =>
    sources.filter((s) => col.startsWith(`${s}_`)).sort((a, b) => b.length - a.length)[0] ?? null;
  const children = new Map<string, string[]>();
  const extra: string[] = [];
  for (const col of processed) {
    if (originals.has(col) || col === target) continue;
    const src = owner(col);
    if (src) children.set(src, [...(children.get(src) ?? []), col]);
    else extra.push(col);
  }
  const out: FeatureChoice[] = [];
  for (const col of original) {
    if (col === target) continue;
    if (processed.includes(col)) out.push({ name: col, columns: [col], encoded: false });
    else if (children.get(col)?.length) out.push({ name: col, columns: children.get(col)!, encoded: true });
  }
  return [...out, ...extra.map((c) => ({ name: c, columns: [c], encoded: false }))];
}

/** 把 features 裡 One Hot Encoding 過的原始欄位換成它產生的欄位（舊設定可能同時存原始欄位與 One Hot Encoding 步驟）；不重複、保留順序。 */
export function normaliseFeatures(features: string[], choices: FeatureChoice[]): string[] {
  const encoded = new Map(choices.filter((c) => c.encoded).map((c) => [c.name, c.columns]));
  return [...new Set(features.flatMap((f) => encoded.get(f) ?? [f]))];
}

/** 前處理後不存在的 Feature（送出前在畫面上檢查）。 */
export function unknownFeatures(features: string[], processed: string[] | null): string[] {
  return processed ? features.filter((f) => !processed.includes(f)) : [];
}

export const choiceChecked = (choice: FeatureChoice, features: string[]) => choice.columns.every((c) => features.includes(c));

export function toggleChoice(choice: FeatureChoice, features: string[]): string[] {
  return choiceChecked(choice, features)
    ? features.filter((f) => !choice.columns.includes(f))
    : [...features, ...choice.columns.filter((c) => !features.includes(c))];
}

/** 「全部選取」：資料集裡每個可選的 Feature（Target 除外，One Hot Encoding 的展開欄位全部帶入）；保留原本的順序再補上其他欄位。 */
export function selectAllChoices(choices: FeatureChoice[], features: string[]): string[] {
  const all = choices.flatMap((c) => c.columns);
  return [...features.filter((f) => all.includes(f)), ...all.filter((c) => !features.includes(c))];
}

export function choiceLabel(choice: FeatureChoice): string {
  return choice.encoded ? `${choice.name}（已轉成 ${choice.columns.join('、')}）` : choice.name;
}

/** 遞迴排序物件的鍵，空的 params 與沒有 params 視為相同（比較前處理步驟用）。 */
function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value as object).sort().map((k) => [k, canonical((value as Record<string, unknown>)[k])]));
  }
  return value;
}

const stepKey = (steps: Step[]) => JSON.stringify(canonical(steps.map((s) => ({ id: s.id, columns: s.columns ?? [], params: s.params ?? {} }))));

const MISSING_NAMES: Record<MissingChoice, string> = { impute: '補值', drop: '不使用有缺值的病人' };

/**
 * 訓練設定與資料集目前的 Target／Feature／前處理／缺值處理的差異，一句話；相同時回傳 null。
 * Feature 不看順序；前處理以正規化後的內容比較；資料集沒有選缺值處理時不比較缺值處理。
 */
export function settingDifference(
  setting: { target: string; features: string[]; steps: Step[]; missing?: MissingChoice; keep_target?: string },
  dataset: { target: string; features: string[]; steps: Step[]; missing?: MissingChoice },
): string | null {
  const parts: string[] = [];
  // 六-8：這份設定已選擇保留自己的 Target（當時資料集的 Target 和現在相同）時，Target 不同、
  // 以及自己的 Target 不在 Feature 裡都是刻意的，不算差異；資料集之後換了 Target 或改了其他設定仍會提示。
  const kept = !!setting.keep_target && setting.keep_target === dataset.target && setting.target !== dataset.target;
  const datasetFeatures = kept ? dataset.features.filter((f) => f !== setting.target) : dataset.features;
  if (setting.target !== dataset.target && !kept) parts.push(`Target 欄位是「${setting.target}」，資料集是「${dataset.target}」`);
  const more = setting.features.filter((f) => !datasetFeatures.includes(f));
  const fewer = datasetFeatures.filter((f) => !setting.features.includes(f));
  if (more.length || fewer.length) {
    const bits = [more.length ? `多了 ${more.join('、')}` : '', fewer.length ? `少了 ${fewer.join('、')}` : ''].filter(Boolean);
    parts.push(`Feature ${bits.join('，')}`);
  }
  if (stepKey(setting.steps) !== stepKey(dataset.steps)) {
    parts.push(`前處理步驟不同（這裡 ${setting.steps.length} 個，資料集 ${dataset.steps.length} 個）`);
  }
  if (dataset.missing && (setting.missing ?? 'drop') !== dataset.missing) {
    parts.push(`缺值處理是「${MISSING_NAMES[setting.missing ?? 'drop']}」，資料集是「${MISSING_NAMES[dataset.missing]}」`);
  }
  return parts.length ? `與資料集目前的設定不同：${parts.join('；')}。` : null;
}

type TabularConfig = NonNullable<TrainingConfig['tabular']>;
type DatasetTF = { target: string; features: string[]; steps: Step[]; missing?: MissingChoice };

const TASK_NAMES: Record<string, string> = { tabular_classification: '結構式分類', tabular_regression: '結構式迴歸' };
const COLUMN_KIND_NAMES: Record<string, string> = { numeric: '數值', categorical: '類別', text: '文字', boolean: '是否', datetime: '日期時間' };

/** 「套用資料集設定」的計畫：全部套用後的設定、任務類型是否相符、會變更的內容，以及保留原 Target 的替代做法。 */
export interface ApplyPlan {
  /** 全部套用（Target 也換成資料集的） */
  full: TabularConfig;
  /** 資料集的 Target 與這份設定的任務類型不符時的說明；相符或無法判斷時為 null */
  mismatch: string | null;
  /** 不符時是否仍可全部套用：迴歸的結果必須是數值欄位，非數值 Target 不能套到迴歸設定 */
  fullAllowed: boolean;
  /** 保留原 Target、其餘照資料集套用；原 Target 在資料集前處理後已不存在（或不能當迴歸結果）時為 null */
  keepTarget: TabularConfig | null;
  /** 全部套用會變更的內容（一行一項） */
  changes: string[];
  /** 保留 Target 時會變更的內容 */
  keepChanges: string[];
}

function changesOf(from: TabularConfig, to: TabularConfig): string[] {
  const out: string[] = [];
  if (from.target !== to.target) out.push(`Target 欄位：「${from.target}」改成「${to.target}」`);
  const more = to.features.filter((f) => !from.features.includes(f));
  const fewer = from.features.filter((f) => !to.features.includes(f));
  if (more.length) out.push(`Feature 欄位：加入 ${more.join('、')}`);
  if (fewer.length) out.push(`Feature 欄位：移除 ${fewer.join('、')}`);
  if (stepKey(from.steps) !== stepKey(to.steps)) out.push(`前處理步驟：${from.steps.length} 個改成資料集的 ${to.steps.length} 個`);
  if ((from.missing ?? 'drop') !== (to.missing ?? 'drop')) {
    out.push(`缺值處理：「${MISSING_NAMES[from.missing ?? 'drop']}」改成「${MISSING_NAMES[to.missing ?? 'drop']}」`);
  }
  return out;
}

/**
 * 六-8：迴歸設定套用 Target 是分類欄位的資料集設定（或相反）時，先警告再讓使用者決定。
 * columns 是資料集套用自己的前處理步驟後的欄位（含種類與不同值個數），用來判斷 Target 適合分類還是迴歸（規則同 suggestKind）。
 */
export function planApplyDataset(kind: TrainingKind, tabular: TabularConfig, dataset: DatasetTF,
  columns: { name: string; kind: string; unique?: number }[]): ApplyPlan {
  const { keep_target: _kept, ...rest } = tabular; // 全部套用（Target 換成資料集的）時不再保留標記
  void _kept;
  const full: TabularConfig = { ...rest, target: dataset.target, features: [...dataset.features], steps: dataset.steps,
    ...(dataset.missing ? { missing: dataset.missing } : {}) };
  const col = (name: string) => columns.find((c) => c.name === name);
  const target = col(dataset.target);
  const suggested = target ? suggestKind(target.kind, target.unique ?? null) : null;
  const mismatch = dataset.target !== tabular.target && suggested !== null && suggested !== kind && kind in TASK_NAMES
    ? `資料集的 Target「${dataset.target}」是${COLUMN_KIND_NAMES[target!.kind] ?? target!.kind}欄位${target!.kind === 'numeric' && typeof target!.unique === 'number' ? `（${target!.unique} 種不同的值）` : ''}，適合「${TASK_NAMES[suggested]}」；這份設定是「${TASK_NAMES[kind]}」。`
    : null;
  const fullAllowed = !(mismatch && kind === 'tabular_regression' && target?.kind !== 'numeric');
  const own = col(tabular.target);
  const keepOk = !!tabular.target && !!own && !(kind === 'tabular_regression' && own.kind !== 'numeric');
  const keepTarget = keepOk
    ? { ...full, target: tabular.target, features: full.features.filter((f) => f !== tabular.target), keep_target: dataset.target }
    : null;
  return { full, mismatch, fullAllowed, keepTarget, changes: changesOf(tabular, full), keepChanges: keepTarget ? changesOf(tabular, keepTarget) : [] };
}

/** 資料增強各項的名稱（與後端 AUGMENTATION 相同順序），結果頁「這次訓練的資料與設定」用 */
const AUGMENTATION_TITLES: [string, string][] = [
  ['rotation_range', '旋轉角度範圍（度）'],
  ['width_shift_range', '寬度位移比例'],
  ['height_shift_range', '長度位移比例'],
  ['shear_range', 'Shear 角度範圍（度）'],
  ['zoom_range', 'Zoom 比例範圍'],
  ['horizontal_flip', '水平翻轉'],
  ['vertical_flip', '垂直翻轉'],
];

/** 招標六-4：影像前處理 Resize（高×寬）；結構式回 null */
export function resizeText(config: TrainingConfig): string | null {
  const r = config.image?.resize;
  return r && r.length === 2 ? `${r[0]}×${r[1]}（高×寬，像素）` : null;
}

/** 招標六-5：資料增強各項設定值與每張影像的增強份數；結構式回 null */
export function augmentationText(config: TrainingConfig): string | null {
  if (!config.image) return null;
  const aug = config.augmentation ?? {};
  const copies = Number(config.hyperparameters?.augmentation_copies ?? 0) || 0;
  const parts = [`每張影像的增強份數 ${copies}${copies ? '' : '（0 代表不增強）'}`];
  for (const [key, title] of AUGMENTATION_TITLES) {
    const v = aug[key];
    const flag = key.endsWith('_flip');
    parts.push(flag ? `${title} ${v ? '是' : '否'}` : `${title} ${v ?? 0}`);
  }
  return parts.join('、');
}

/** 訓練紀錄「切分方式」一行（結構式）：舊設定沒有 split_by＝隨機。 */
export function splitByText(validation: TrainingConfig['validation']): string {
  if (validation?.split_by === 'stratified') return '依 Target 分層切分（各份的類別比例與全體相同）';
  if (validation?.split_by === 'group') return `依欄位「${validation.group_column}」分組切分（同一個值只會在同一份）`;
  if (validation?.split_by === 'column') return `依欄位「${validation.split_column}」切分（資料已標好 train／validation／test）`;
  return '隨機切分';
}
