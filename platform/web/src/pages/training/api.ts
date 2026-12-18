// 建模管理（B-05）與 AI 模型部署（B-06 部署）的 API 呼叫。形狀照 platform/api/app/training（router.py、service.py、config.py）。
// 頁面只透過 useTrainingApi() 取用，不直接組路徑。
import { useMemo } from 'react';
import { ApiError, apiErrorFromResponse, filenameFromDisposition, withQuery, type ApiClient } from '../../api/client';
import { useSession } from '../../auth/SessionContext';
import type { Study } from '../imaging/types';
import type { ColumnInfo, Dataset, DatasetDetail, MissingChoice, Step, TargetFeature } from '../tabular/types';
import type { InferenceRecord, Model, ModelKind } from '../inference/api';
import { platformEnv } from '../../runtimeConfig';

export type TrainingKind = ModelKind;
export const IMAGE_KINDS: readonly TrainingKind[] = ['image_classification', 'image_segmentation', 'image_detection'];
export const isImageKind = (kind: TrainingKind) => IMAGE_KINDS.includes(kind);

/** 選項型參數的一個選項（例如影像的骨幹網路） */
export interface ParamChoice {
  value: string;
  title: string;
}

export interface ParamSpec {
  name: string;
  title: string;
  /** choice：從 choices 中選一個（網頁顯示成下拉選單） */
  type: 'int' | 'float' | 'bool' | 'choice';
  minimum: number | null;
  maximum: number | null;
  default: number | boolean | string | null;
  choices?: ParamChoice[];
  /** 白話說明與建議值 */
  help?: string;
  /** 不常調整：網頁收在「進階設定」 */
  advanced?: boolean;
}

export interface ValidationMethod {
  method: 'holdout' | 'kfold';
  name: string;
  help: string;
  folds?: { minimum: number; maximum: number; default: number };
}

export type SplitBy = 'random' | 'stratified' | 'group' | 'column';

/**
 * 切分方式：random（預設，設定裡不寫）、stratified（依 Target 分層，只限分類）、group（依欄位分組，例如病歷號）、
 * column（依欄位切分：資料的 split_column 欄已標好 train／validation／test，比例設定不適用）
 */
export type Validation = ({ method: 'holdout' } | { method: 'kfold'; folds: number }) & { split_by?: SplitBy; group_column?: string; split_column?: string };

/** 顯示名稱（只影響畫面與說明文字）：Target 的中文名稱、類別值的名稱（例如 1 →「兩年內死亡」）、欄位的中文名稱 */
export interface DisplayLabels {
  target?: string;
  classes?: Record<string, string>;
  columns?: Record<string, string>;
}

export interface SplitByEntry {
  split_by: SplitBy;
  name: string;
  help: string;
}

export interface CatalogueKind {
  kind: TrainingKind;
  name: string;
  model_format: 'h5' | 'pkl';
  source_types: ('dicom' | 'files' | 'tabular')[];
  hyperparameters?: ParamSpec[];
  algorithms?: { name: string; hyperparameters: ParamSpec[] }[];
  /** 結構式才有：固定比例分群、K 折交叉驗證 */
  validation_methods?: ValidationMethod[];
  /** 結構式才有：隨機、依 Target 分層（分類）、依欄位分組 */
  split_by?: SplitByEntry[];
}

export interface Catalogue {
  kinds: CatalogueKind[];
  augmentation: ParamSpec[];
  default_split: Split;
  executors: string[];
}

export interface Split {
  train: number;
  validation: number;
  test: number;
}

export interface LabelSource {
  provider: string;
  by?: string;
  values?: Record<string, string>;
}

export type TrainingSource =
  /** label_dataset_id：伺服器正規化後，標註資料集存在 source 裡（送出時頂層的也會併進來） */
  | { type: 'dicom'; studies: 'all' | string[]; label_source: LabelSource; label_dataset_id?: number }
  | { type: 'files'; format: 'nifti' | 'itk'; cases: 'all' | string[] }
  | { type: 'tabular'; dataset_id: number };

export type Augmentation = Record<string, number | boolean>;
export type Hyperparameters = Record<string, number | boolean | string>;

/** 設定使用的標註資料集：伺服器存在 source.label_dataset_id，前端組設定時放頂層，兩處都要看。 */
export function labelDatasetIdOf(config: Pick<TrainingConfig, 'source' | 'label_dataset_id'>): number | null {
  const fromSource = config.source?.type === 'dicom' ? config.source.label_dataset_id : undefined;
  return fromSource ?? config.label_dataset_id ?? null;
}

export interface TrainingConfig {
  version?: number;
  kind: TrainingKind;
  source: TrainingSource;
  /** 影像訓練使用的標註資料集；送出時系統自動建版本 */
  label_dataset_id?: number | null;
  split: Split;
  seed: number;
  /** 結構式的驗證方式；舊設定沒有這個欄位＝固定比例分群 */
  validation?: Validation;
  image?: { resize: [number, number] | number[]; labels: string[] | null };
  /** missing：缺值處理（impute 補值、drop 不使用有缺值的病人）；沒有＝drop */
  tabular?: { target: string; features: string[]; steps: Step[]; algorithm: string; missing?: MissingChoice;
    /** 六-8：套用資料集設定時選了保留自己的 Target；值是當時資料集的 Target（比對差異用，不影響訓練） */
    keep_target?: string;
    /** 顯示名稱；沒設時畫面用欄名與類別值 */
    labels?: DisplayLabels };
  augmentation?: Augmentation;
  hyperparameters: Hyperparameters;
}

export interface TrainingSetting {
  id: number;
  project_id: number;
  name: string;
  kind: TrainingKind;
  config: TrainingConfig;
  created_by: string;
  updated_by: string;
  created_at: string;
  updated_at: string;
  /** 由匯入檔控制的階段（只有訓練設定清單會帶） */
  locked_stages?: StageId[];
}

/** preparing：已送出、正在背景準備資料（打包訓練影像），完成後自動排進佇列 */
export type RunStatus = 'preparing' | 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled' | 'held';

export interface TrainingRun {
  id: number;
  project_id: number;
  setting_id: number | null;
  name: string;
  kind: TrainingKind;
  executor: string;
  status: RunStatus;
  message: string;
  seed: number;
  config: TrainingConfig;
  /** 準備資料中時還沒有資料版本 */
  dataset_version_id: number | null;
  job_id: number | null;
  parent_run_id: number | null;
  metrics: Record<string, unknown>;
  artifacts: Record<string, { sha256: string; size: number }>;
  created_by: string;
  created_at: string;
  started_at: string | null;
  finished_at: string | null;
  custom_source: boolean;
  model_id: number | null;
  /** 送出時由匯入檔控制的階段（各階段處理程式碼）；沒有則為空 */
  imported_stages?: StageId[];
  /** 使用的標註資料集與版本（第二期；舊訓練、結構式為 null） */
  label_dataset?: { id: number; name: string; version: number } | null;
  /** 測試集筆數（第二期；不知道時為 null） */
  test_count?: number | null;
  /** GPU 號碼牌與 VRAM（docs/specs/gpu-ticket-vram.md 9.4）；還沒送進佇列或舊版 API 沒有 */
  gpu?: TrainingRunGpu | null;
  /** 第幾次送出（沿「依原版本重跑」往回數；2026-12-18） */
  attempt?: number;
  /** 失敗才有：排程工作的失敗類別、白話標題與下一步（2026-12-18） */
  failure?: { code: string; title: string; reason?: string; next_step: string; demo: boolean } | null;
}

/** 訓練工作的 GPU 需求與結果（API run_out 的 gpu） */
export interface TrainingRunGpu {
  ticket_no: number | null;
  queue: string;
  gpu_count: number;
  /** 每張（每塊）宣告的 VRAM（MiB） */
  vram_mib: number;
  vram_source: string;
  vram_source_label?: string;
  /** 執行時量到的最高用量（MiB） */
  peak_vram_mib: number | null;
  gpu_blocks: string;
  /** 記憶體不足失敗才有：建議的每張 VRAM（MiB） */
  suggested_vram_mib: number | null;
}

/** 標註資料集（labels/datasets，第二期 API 合約） */
export interface LabelDataset {
  id: number;
  name: string;
  task: 'classification' | 'detection' | 'segmentation';
  scope_id: number | null;
  classes: string[];
  created_by: string;
  created_at: string;
  current: {
    annotations: number;
    studies: number;
    by_class: Record<string, number>;
    by_source: Partial<Record<'manual' | 'csv' | 'fhir' | 'autolabel', number>>;
    drafts_excluded: number;
  };
  latest_version: { version: number; created_at: string; created_by: string; annotations: number; by_class: Record<string, number> } | null;
}

/** 各階段處理程式碼（錄製巨集）的階段：資料匯入、標註、資料清理與前處理、訓練、部署。
 * 標註、前處理、訓練有程式檔（需要 Coding 權限）；資料匯入與部署只有設定檔。 */
export type StageId = 'import' | 'labels' | 'preprocess' | 'train' | 'deploy';

export interface StageLock {
  stage: StageId;
  name: string;
  sha256: string;
  files: Record<string, string>;
  /** 程式與平台預設不同（只改設定值時為 false） */
  code_changed: boolean;
  imported_by: string;
  imported_at: string;
}

export interface StageEntry {
  stage: StageId;
  name: string;
  /** 有程式檔（標註、前處理、訓練）；資料匯入與部署為 false */
  code?: boolean;
  files: string[];
  entrypoints: Record<string, string[]>;
  /** 由匯入檔控制時的匯入資訊；介面控制時為 null */
  locked: StageLock | null;
  /** 與其他階段合併後的問題（需要處理） */
  problem: string | null;
}

export interface StageOverview {
  setting_id: number;
  kind: TrainingKind;
  stages: StageEntry[];
  problem: string | null;
  locked: StageId[];
  /** 可以匯入或修改程式（Coding 權限） */
  can_code?: boolean;
  /** 套用、上傳、改回後的訓練設定 */
  setting?: TrainingSetting;
}

export interface StageView {
  setting_id: number;
  stage: StageId;
  name: string;
  kind: TrainingKind;
  files: Record<string, string>;
  /** 平台預設程式；只有設定檔的階段為空字串 */
  default_code: string;
  code?: boolean;
  locked: StageLock | null;
}

/** 部署由匯入的 deploy.json 控制時（授權帳號不能在部署頁修改） */
export interface DeploymentLock {
  sha256: string;
  files: Record<string, string>;
  imported_by: string;
  imported_at: string;
  setting: { id: number; name: string } | null;
}

/** 匯入專案包時的資料對應 */
export interface PackageMapping {
  /** package：用專案包內的資料建立新資料集；matched：本專案已有內容相同的資料集；chosen：使用者選的資料集；
   * version：本專案已有內容相同的影像資料版本；studies：使用者選的研究範圍；choose：需要使用者選擇 */
  mode: 'package' | 'matched' | 'chosen' | 'version' | 'studies' | 'choose';
  dataset_id?: number;
  dataset_name?: string;
  rows?: number | null;
  candidates?: { id: number; name: string; valid_rows: number | null }[];
  version_id?: number;
  studies_available?: number;
  source?: Record<string, unknown>;
}

/** 匯入專案包的檢核結果（照 flow_import.check_package） */
export interface PackagePlan {
  name: string;
  kind: TrainingKind;
  kind_name: string;
  locked: StageId[];
  platform_version?: string | null;
  warnings: string[];
  includes: Record<string, unknown>;
  ready: boolean;
  errors: string[];
  mapping?: PackageMapping;
}

/** 專案包的資料對應選擇：結構式選資料集；影像選全部影像或研究清單 */
export interface PackageChoice {
  datasetId?: number | null;
  studies?: 'all' | string[] | null;
}

export interface PackageImported extends StageOverview {
  setting: TrainingSetting;
  mapping: PackageMapping;
  warnings: string[];
}

export interface Deployment {
  id: number;
  project_id: number;
  model_id: number;
  /** 技術名稱（網址上的，小寫英數字與 -） */
  name: string;
  /** 顯示名稱（可用中文） */
  title?: string;
  /** 授權帳號中不是本專案成員或沒有推論權限的人：在「推論服務管理」看不到這個模型 */
  cannot_use_in_platform?: string[];
  allowed_users: string[];
  /** 開放給所有帳號（含之後新增的帳號）；為真時 allowed_users 不影響誰能呼叫 */
  open_to_all?: boolean;
  endpoint: string;
  /** 由匯入的 deploy.json 控制時的匯入資訊 */
  stage_lock?: DeploymentLock | null;
  /** 部署的模型名稱與種類（模型已刪除時為 null） */
  model_name?: string | null;
  model_kind?: TrainingKind | null;
  created_by: string;
  created_at: string;
}

/** 線上推論測試線上推論的回應（照 service.online_predict）：結構式回 predictions，影像回 results。 */
export interface OnlinePrediction {
  inference_id: number;
  deployment: string;
  model_id: number;
  predictions?: (string | null)[];
  notes?: (string | null)[];
  probabilities?: (number | null)[];
  positive_label?: string;
  positive_probabilities?: (number | null)[];
  results?: { name: string; label?: string; scores?: Record<string, number> }[];
  blocked?: { name: string; reason: string }[];
}

/** 訓練紀錄的一頁（GET /training/runs?limit=…）。 */
export interface RunPage {
  items: TrainingRun[];
  total: number;
  offset: number;
  limit: number;
}

/** 逐筆預測表：病歷號（id_column 的值）、實際、預測、機率（二元分類是陽性類別的機率） */
export interface PredictionRows {
  subset: 'test' | 'validation' | 'train';
  id_column: string | null;
  total: number;
  sampled: boolean;
  probability: 'positive' | 'predicted' | null;
  positive?: string;
  rows: { row: number | null; id: string | null; actual: string | number | null; predicted: string | number | null; probability?: number | null }[];
}

/** charts.json（platform/training/trainer/templates/tabularkit.py 的 charts()）。 */
export interface Charts {
  version: number;
  kind: TrainingKind;
  subset: 'test' | 'validation' | 'train';
  rows: number;
  confusion_matrix: { labels: string[]; matrix: number[][] } | null;
  roc: { positive: string; auc: number; points: [number, number][] } | null;
  feature_importance: { method: string; metric: string; repeats: number; items: { feature: string; mean: number; std: number }[] } | null;
  regression: {
    points: [number, number][];
    total: number;
    sampled: boolean;
    residuals: { start: number; end: number; count: number }[];
  } | null;
  /** SHAP（tabularml.shap_chart）；舊訓練沒有 */
  shap?: ShapChart | null;
  /** 學習曲線（tabularml.learning_curve）；舊訓練沒有 */
  learning_curve?: LearningCurve | null;
  /** 逐筆預測（tabularkit.prediction_rows，圖表用的那一份，通常是測試集）；舊訓練沒有 */
  predictions?: PredictionRows | null;
  /** 前處理 One-Hot 產生的欄位 → [原始欄位, 類別值]（tabularkit.onehot_sources）；舊訓練沒有 */
  onehot?: Record<string, [string, string]> | null;
  /** 影像分割（image_segmentation.py）：前景類別與疊色、預測與標註並排圖；舊訓練與其他種類沒有 */
  labels?: string[];
  colors?: string[];
  segmentation_examples?: SegmentationExample[];
}

/** G3-22：一張測試切片的並排比較（三張 base64 PNG：原圖、原圖＋醫師標註、原圖＋模型預測） */
export interface SegmentationExample {
  id: string;
  /** 病例（同一位病人的切片同一組） */
  group: string;
  /** 這張切片的 Dice；預測與標註都沒有前景時為 null */
  dice: number | null;
  image: string;
  truth: string;
  predicted: string;
}

export interface ShapChart {
  method: 'tree' | 'linear' | 'permutation';
  output: 'probability' | 'log_odds' | 'value';
  subset: 'test' | 'validation' | 'train';
  rows: number;
  requested: number;
  partial: boolean;
  seconds: number;
  /** 二元分類的陽性類別；多類別是 "predicted"（每位病人預測的那一類）；迴歸是 null */
  class: string | null;
  multiclass: boolean;
  /** 依平均影響由大到小；前 15 個有 points：[SHAP 值, 特徵值高低 0～1（文字或缺值為 null）] */
  items: { feature: string; mean_abs: number; points?: [number | null, number | null][] }[];
}

export interface LearningCurve {
  metric: 'auc' | 'accuracy' | 'r2';
  method: 'kfold' | 'holdout' | 'cv3';
  folds: number;
  points: { size: number; train: number | null; train_std: number | null; validation: number | null; validation_std: number | null }[];
  reading: 'more_data' | 'overfit' | 'underfit' | 'plateau';
}

export interface RunCharts {
  run_id: number;
  kind: TrainingKind;
  charts: Charts | null;
  /** 影像訓練以病例／研究為單位切分時，各組的病例／研究數（舊版 API 沒有這欄）。 */
  split_groups?: SplitGroups | null;
}

export type SplitGroups = Record<'train' | 'validation' | 'test', number>;

export interface Download {
  blob: Blob;
  filename: string;
  sha256: string | null;
}

export interface TrainingApi {
  projectId: number;
  catalogue(): Promise<Catalogue>;
  settings(): Promise<TrainingSetting[]>;
  setting(id: number): Promise<TrainingSetting>;
  createSetting(name: string, config: TrainingConfig): Promise<TrainingSetting>;
  updateSetting(id: number, name: string, config: TrainingConfig): Promise<TrainingSetting>;
  deleteSetting(id: number): Promise<void>;
  /** 複製設定：伺服器自動取不重複的名稱（「X（複本）」「X（複本 2）」…） */
  copySetting(id: number): Promise<TrainingSetting>;
  /** gpu：GPU 張數與每張 VRAM（MiB，選填；沒帶由平台預估），docs/specs/gpu-ticket-vram.md 9.6 */
  submit(settingId: number, executor: string, gpu?: { gpu_count?: number; vram_mib?: number }): Promise<TrainingRun>;
  runs(): Promise<TrainingRun[]>;
  /** 訓練紀錄分頁：由新到舊；mine 只列自己送出的 */
  runPage(params: { limit: number; offset: number; mine: boolean }): Promise<RunPage>;
  run(id: number): Promise<TrainingRun>;
  cancel(id: number): Promise<TrainingRun>;
  /** 刪除訓練紀錄（連同產生的模型與檔案）；等待中／執行中／已暫存或模型部署中時回 409 */
  deleteRun(id: number): Promise<void>;
  /** gpu：用建議值重新送出時帶 GPU 張數與每張 VRAM（MiB）；沒帶＝沿用平台預估 */
  rerun(id: number, gpu?: { gpu_count?: number; vram_mib?: number }): Promise<TrainingRun>;
  /** 暫存等待中的訓練（移出佇列，稍後恢復排隊） */
  hold(id: number): Promise<TrainingRun>;
  /** 恢復排隊：排到佇列最後 */
  resume(id: number): Promise<TrainingRun>;
  /** 把這次訓練用的設定另存成新的訓練設定 */
  saveAsSetting(runId: number, name: string): Promise<TrainingSetting>;
  log(id: number): Promise<{ run_id: number; status: RunStatus; log: string }>;
  exportSource(runId: number): Promise<Download>;
  charts(runId: number): Promise<RunCharts>;
  report(runId: number): Promise<Download>;
  models(): Promise<Model[]>;
  downloadModel(modelId: number): Promise<Download>;
  deployments(): Promise<Deployment[]>;
  /** name 省略時伺服器自動產生技術名稱；title 是顯示名稱 */
  deploy(body: { model_id: number; name?: string; title?: string; allowed_users: string[]; open_to_all?: boolean }): Promise<Deployment>;
  /** openToAll 省略時不改「開放給所有帳號」 */
  setAccess(id: number, users: string[], openToAll?: boolean): Promise<Deployment>;
  /** 這個部署的推論紀錄（經部署端點的呼叫，新的在前） */
  deploymentRecords(id: number): Promise<InferenceRecord[]>;
  /** 下載一筆推論紀錄的結果（需要 Prediction 權限） */
  downloadRecord(id: number): Promise<Download>;
  undeploy(id: number): Promise<void>;
  /** 招標七-8：gRPC 推論介面的定義檔 inference.proto（需登入） */
  grpcProto(): Promise<Download>;
  /** 以目前登入的帳號線上推論測試部署的線上端點：結構式送 JSON rows，影像上傳檔案 */
  callDeployment(endpoint: string, input: { rows: Record<string, unknown>[] } | File[]): Promise<OnlinePrediction>;
  studies(): Promise<Study[]>;
  datasets(): Promise<Dataset[]>;
  dataset(id: number): Promise<DatasetDetail>;
  /** 資料集尚未設定 Target 與 Feature 時回傳 null */
  targetFeature(id: number): Promise<TargetFeature | null>;
  /** 欄位的不同值數（用來判斷 Target 是分類還是迴歸） */
  distinct(datasetId: number, column: string): Promise<number>;
  /** 套用前處理步驟後的欄位（名稱、型態、缺值數）；不改動資料集 */
  processedColumns(datasetId: number, steps: Step[]): Promise<ColumnInfo[]>;
  /** 各階段處理程式碼：各階段由介面或匯入檔控制 */
  stages(settingId: number): Promise<StageOverview>;
  stageView(settingId: number, stage: StageId): Promise<StageView>;
  /** 網頁編輯後套用（設定檔與程式檔的文字） */
  applyStage(settingId: number, stage: StageId, files: Record<string, string>): Promise<StageOverview>;
  uploadStage(settingId: number, stage: StageId, file: File): Promise<StageOverview>;
  /** 改回用介面設定：刪除匯入檔，設定回到匯入前 */
  unlockStage(settingId: number, stage: StageId): Promise<StageOverview>;
  exportStage(settingId: number, stage: StageId): Promise<Download>;
  /** 整個流程（專案包）；includeData 只有計畫主持人可以 */
  exportPackage(settingId: number, includeData: boolean): Promise<Download>;
  /** 匯入專案包第一步：檢核與資料對應（不建立任何東西） */
  packageCheck(file: File, choice: PackageChoice): Promise<PackagePlan>;
  /** 匯入專案包：建立新的訓練設定 */
  packageImport(file: File, choice: PackageChoice): Promise<PackageImported>;
  /** 標註資料集（建立訓練任務精靈選資料用） */
  labelDatasets(): Promise<LabelDataset[]>;
  /** 標註資料集內（有已確認標註）的研究，依檢查編號（Accession）排序 */
  labelDatasetStudies(id: number): Promise<{ study_instance_uid: string; accession_number: string }[]>;
}

function packageForm(file: File, choice: PackageChoice): FormData {
  const form = new FormData();
  form.append('file', file);
  if (choice.datasetId != null) form.append('dataset_id', String(choice.datasetId));
  if (choice.studies != null) form.append('studies', choice.studies === 'all' ? 'all' : JSON.stringify(choice.studies));
  return form;
}

const errorOf = apiErrorFromResponse;

export function createTrainingApi(
  api: ApiClient,
  projectId: number,
  getToken: () => Promise<string | null>,
  base: string,
): TrainingApi {
  const root = `/api/projects/${projectId}`;
  async function download(path: string, fallback: string): Promise<Download> {
    const token = await getToken();
    let res: Response;
    try {
      res = await fetch(new URL(path, base || window.location.origin), {
        headers: token ? { Authorization: `Bearer ${token}` } : {},
      });
    } catch {
      throw new ApiError(0, '無法連線到伺服器，請確認網路或稍後再試');
    }
    if (!res.ok) throw await errorOf(res);
    const filename = filenameFromDisposition(res.headers.get('content-disposition'), fallback);
    return { blob: await res.blob(), filename, sha256: res.headers.get('x-content-sha256') };
  }
  return {
    projectId,
    catalogue: () => api.get(`${root}/training/catalogue`),
    settings: () => api.get(`${root}/training/settings`),
    setting: (id) => api.get(`${root}/training/settings/${id}`),
    createSetting: (name, config) => api.post(`${root}/training/settings`, { name, config }),
    updateSetting: (id, name, config) => api.put(`${root}/training/settings/${id}`, { name, config }),
    deleteSetting: (id) => api.delete(`${root}/training/settings/${id}`),
    copySetting: (id) => api.post(`${root}/training/settings/${id}/copy`, {}),
    submit: (settingId, executor, gpu) => api.post(`${root}/training/settings/${settingId}/runs`, { executor, ...(gpu ?? {}) }),
    runs: () => api.get(`${root}/training/runs`),
    runPage: ({ limit, offset, mine }) =>
      api.get(withQuery(`${root}/training/runs`, { limit, offset, mine: mine ? 'true' : undefined })),
    run: (id) => api.get(`${root}/training/runs/${id}`),
    cancel: (id) => api.post(`${root}/training/runs/${id}/cancel`),
    deleteRun: (id) => api.delete(`${root}/training/runs/${id}`),
    rerun: (id, gpu) => api.post(`${root}/training/runs/${id}/rerun`, gpu),
    hold: (id) => api.post(`${root}/training/runs/${id}/hold`),
    resume: (id) => api.post(`${root}/training/runs/${id}/resume`),
    saveAsSetting: (runId, name) => api.post(`${root}/training/runs/${runId}/save-setting`, { name }),
    log: (id) => api.get(`${root}/training/runs/${id}/log`),
    exportSource: (runId) => download(`${root}/training/runs/${runId}/source`, `training-run-${runId}-source.zip`),
    charts: (runId) => api.get(`${root}/training/runs/${runId}/charts`),
    report: (runId) => download(`${root}/training/runs/${runId}/report`, `training-run-${runId}-report.html`),
    models: () => api.get(`${root}/models`),
    downloadModel: (modelId) => download(`${root}/models/${modelId}/download`, `model-${modelId}`),
    deployments: () => api.get(`${root}/deployments`),
    deploy: (body) => api.post(`${root}/deployments`, body),
    setAccess: (id, users, openToAll) =>
      api.put(`${root}/deployments/${id}/access`, { allowed_users: users, ...(openToAll === undefined ? {} : { open_to_all: openToAll }) }),
    deploymentRecords: (id) => api.get(`${root}/deployments/${id}/inference`),
    downloadRecord: (id) => download(`${root}/inference/${id}/download`, `inference-${id}`),
    grpcProto: () => download('/api/inference/grpc/proto', 'inference.proto'),
    undeploy: (id) => api.delete(`${root}/deployments/${id}`),
    callDeployment(endpoint, input) {
      if (!Array.isArray(input)) return api.post(endpoint, input);
      const form = new FormData();
      input.forEach((f) => form.append('files', f));
      return api.postForm(endpoint, form);
    },
    studies: () => api.get(`${root}/imaging/studies`),
    datasets: () => api.get(`${root}/tabular/datasets`),
    dataset: (id) => api.get(`${root}/tabular/datasets/${id}`),
    async distinct(datasetId, column) {
      const out = await api.get<{ distinct: number }>(
        `${root}/tabular/datasets/${datasetId}/value-counts?column=${encodeURIComponent(column)}&limit=1`,
      );
      return out.distinct;
    },
    async processedColumns(datasetId, steps) {
      const out = await api.post<{ columns: ColumnInfo[] }>(`${root}/tabular/datasets/${datasetId}/preprocess/preview`, { steps, limit: 1 });
      return out.columns;
    },
    stages: (id) => api.get(`${root}/training/settings/${id}/stages`),
    stageView: (id, stage) => api.get(`${root}/training/settings/${id}/stages/${stage}`),
    applyStage: (id, stage, files) => api.put(`${root}/training/settings/${id}/stages/${stage}`, { files }),
    uploadStage(id, stage, file) {
      const form = new FormData();
      form.append('file', file);
      return api.postForm(`${root}/training/settings/${id}/stages/${stage}/upload`, form);
    },
    unlockStage: (id, stage) => api.delete(`${root}/training/settings/${id}/stages/${stage}`),
    exportStage: (id, stage) => download(`${root}/training/settings/${id}/stages/${stage}/export`, `${stage}.zip`),
    exportPackage: (id, includeData) =>
      download(`${root}/training/settings/${id}/package${includeData ? '?include_data=true' : ''}`, `flow-${id}.zip`),
    packageCheck: (file, choice) => api.postForm(`${root}/training/package-import/check`, packageForm(file, choice)),
    packageImport: (file, choice) => api.postForm(`${root}/training/package-import`, packageForm(file, choice)),
    labelDatasets: () => api.get(`${root}/labels/datasets`),
    labelDatasetStudies: (id) => api.get(`${root}/labels/datasets/${id}/studies`),
    async targetFeature(id) {
      try {
        return await api.get<TargetFeature>(`${root}/tabular/datasets/${id}/target-feature`);
      } catch (err) {
        if (err instanceof ApiError && err.status === 404) return null;
        throw err;
      }
    },
  };
}

/** 讓瀏覽器把下載內容存成檔案。 */
export function saveFile({ blob, filename }: Download) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}

/** 以逗號、頓號或空白分隔的帳號清單。 */
export function parseUsers(text: string): string[] {
  return [...new Set(text.split(/[,，、\s]+/).map((s) => s.trim()).filter(Boolean))];
}

const API_BASE: string = platformEnv().VITE_API_BASE ?? '';

export function useTrainingApi(): TrainingApi | null {
  const { api, auth, project } = useSession();
  const projectId = project?.id ?? null;
  return useMemo(
    () =>
      projectId === null
        ? null
        : createTrainingApi(api, projectId, async () => (await auth.getUser())?.accessToken ?? null, API_BASE),
    [api, auth, projectId],
  );
}
