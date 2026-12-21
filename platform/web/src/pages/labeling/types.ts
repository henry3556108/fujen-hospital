// 與 platform/api/app/labeling 的回應形狀一致。

export type AnnotationKind = 'classification' | 'segmentation' | 'detection';
export type AnnotationSource = 'manual' | 'csv' | 'fhir' | 'autolabel' | 'dicom_seg';
/** 標註狀態：自動影像標注先是草稿（待確認），人工與診斷表匯入直接是已確認；
 *  同影像同模型重跑時，還沒人改過的舊草稿變成已取代（保留內容、可還原，不進待處理與訓練） */
export type AnnotationStatus = 'draft' | 'confirmed' | 'superseded';

export interface ClassificationPayload {
  label: string;
}
export interface SegmentationPayload {
  shape: [number, number];
  encoding: 'rle';
  rle: [number, number][];
  label_names: Record<string, number>;
}
export interface DetectionBox {
  label: string;
  box: [number, number, number, number];
  score?: number;
}
export interface DetectionPayload {
  shape: [number, number];
  box_format: 'xyxy';
  boxes: DetectionBox[];
}
export type AnnotationPayload = ClassificationPayload | SegmentationPayload | DetectionPayload;

export interface Annotation {
  id: number;
  project_id: number;
  study_instance_uid: string;
  series_instance_uid: string | null;
  sop_instance_uid: string | null;
  kind: AnnotationKind;
  payload: AnnotationPayload;
  source: AnnotationSource;
  rating: number | null;
  version: number;
  autolabel_run_id: number | null;
  created_by: string;
  updated_by: string;
  created_at: string;
  updated_at: string;
  /** 舊後端沒有這三欄，視為已確認 */
  status?: AnnotationStatus;
  confirmed_by?: string | null;
  confirmed_at?: string | null;
  /** 已取代時：取代它的標註與時間 */
  superseded_by?: number | null;
  superseded_at?: string | null;
}

/** 沒有 status 的舊資料一律當作已確認。 */
export const isDraft = (a: Pick<Annotation, 'status'>) => a.status === 'draft';

export interface NewAnnotation {
  study_instance_uid: string;
  series_instance_uid?: string | null;
  sop_instance_uid?: string | null;
  kind: AnnotationKind;
  payload: AnnotationPayload;
}

export interface StudySummary {
  study_instance_uid: string;
  accession_number: string;
  patient_id: string;
  study_date: string;
  study_description: string;
  annotations: number;
  by_kind: Record<AnnotationKind, number>;
  /** 這個研究用到的分類標籤（研究層級與影像層級合併、排序） */
  classification_labels: string[];
  /** 待確認的草稿數、已確認的標註數（第二期欄位，舊後端沒有） */
  drafts?: number;
  confirmed?: number;
}

export interface LabelSummary {
  total: number;
  rated: number;
  /** 待處理數＝沒有已確認標註的研究數＋草稿數；已確認數＝有已確認標註的研究數 */
  pending?: number;
  confirmed?: number;
  by_kind: Record<AnnotationKind, number>;
  by_source: Record<AnnotationSource, number>;
  labels: Record<AnnotationKind, Record<string, number>>;
  studies: StudySummary[];
}

export type CsvKey = 'patient_id' | 'accession_number';
export type CsvRowStatus = 'matched' | 'unmatched' | 'conflict' | 'invalid';
export interface CsvRowResult {
  row: number;
  key: string;
  label: string;
  status: CsvRowStatus;
  reason: string;
  study_instance_uids: string[];
  annotation_ids: number[];
}
export interface CsvResult {
  key: CsvKey;
  rows: number;
  matched: number;
  unmatched: number;
  conflict: number;
  invalid: number;
  created: number;
  updated: number;
  unchanged: number;
  annotated_studies: number;
  results: CsvRowResult[];
  /** 這次匯入寫進的標註資料集 */
  dataset_id?: number | null;
}

/** 匯入 DICOM-SEG 的結果（POST /labels/import/dicom-seg） */
export interface SegImportResult {
  files: number;
  files_ok: number;
  /** 讀不到或不是 SEG 的檔案數 */
  failed: number;
  frames: number;
  frames_used: number;
  /** SEG 裡有遮罩的影像張數 */
  images: number;
  created: number;
  updated: number;
  /** 內容與上次匯入相同 */
  skipped: number;
  /** 本專案找不到（或不在檢查編號（Accession）清單內）的影像張數 */
  unmatched: number;
  labels: string[];
  annotation_ids: number[];
  errors: { file: string; reason: string }[];
}

// ---------- 標註資料集 ----------

export interface LabelDatasetCounts {
  annotations: number;
  studies: number;
  by_class: Record<string, number>;
  by_source: Record<AnnotationSource, number>;
  /** 待確認、不會用在訓練的草稿數 */
  drafts_excluded: number;
}

export interface LabelDatasetVersion {
  version: number;
  created_at: string;
  created_by: string;
  annotations: number;
  by_class: Record<string, number>;
}

export interface LabelDataset {
  id: number;
  name: string;
  task: AnnotationKind;
  scope_id: number | null;
  classes: string[];
  /** 固定成員：只含建立時（與之後加入時）匯入的診斷結果標註，不隨新標註增加 */
  pinned?: boolean;
  created_by: string;
  created_at: string;
  current: LabelDatasetCounts;
  latest_version: LabelDatasetVersion | null;
  /** 清單 API 才有：目前使用者能否刪除（建立者、計畫主持人、管理者，且有標註權限） */
  can_delete?: boolean;
  /** 清單 API 才有：用過這份資料集的訓練編號；有就不能刪除 */
  used_by_runs?: number[];
}

export interface NewLabelDataset {
  name: string;
  task: AnnotationKind;
  scope_id?: number | null;
  classes?: string[];
}

export interface LabelDatasetItem {
  annotation_id: number;
  study_instance_uid: string;
  accession_number: string;
  sop_instance_uid: string | null;
  label: string;
  source: AnnotationSource;
  status: AnnotationStatus;
  updated_by: string;
  updated_at: string;
}

export interface LabelDatasetItems {
  total: number;
  items: LabelDatasetItem[];
}

export const STATUS_LABELS: Record<AnnotationStatus, string> = {
  draft: '待確認',
  confirmed: '已確認',
  superseded: '已取代',
};

export const TASK_LABELS: Record<AnnotationKind, string> = {
  classification: '影像分類',
  segmentation: '影像分割',
  detection: '物件偵測',
};

/** 模型對輸入的要求（API autolabel_models 的 requirements）：volume＝要整個序列組成立體影像 */
export interface ModelRequirements {
  volume: boolean;
  min_slices: number;
  modalities: string[];
}
export interface AutolabelModel {
  name: string;
  type: 'segmentation' | 'detection';
  labels: string[];
  dimension: number;
  description: string;
  /** 舊版 API 沒有：視為逐張 2D 模型，不限制 */
  requirements?: ModelRequirements;
}
export interface AutolabelRun {
  id: number;
  project_id: number;
  model: string;
  model_type: 'segmentation' | 'detection';
  study_instance_uid: string;
  sop_instance_uid: string;
  annotation_id: number;
  duration_ms: number;
  created_by: string;
  created_at: string;
  /** 這次結果取代掉的舊草稿（目前仍是已取代）；舊後端沒有 */
  superseded_annotation_ids?: number[];
  /** 這次結果目前的狀態；標註已刪除為 null */
  annotation_status?: AnnotationStatus | null;
}

/** 標註內容的類別摘要（偵測：框的類別與個數；分割：非背景類別；分類：類別） */
export function annotationLabels(a: Pick<Annotation, 'kind' | 'payload'>): string {
  if (a.kind === 'classification') return (a.payload as ClassificationPayload).label;
  if (a.kind === 'detection') {
    const counts = new Map<string, number>();
    for (const b of (a.payload as DetectionPayload).boxes) counts.set(b.label, (counts.get(b.label) ?? 0) + 1);
    return [...counts].map(([l, n]) => `${l} ×${n}`).join('、') || '（沒有框）';
  }
  return Object.keys((a.payload as SegmentationPayload).label_names).filter((l) => l !== 'background').join('、');
}

export const KIND_LABELS: Record<AnnotationKind, string> = {
  classification: '影像分類',
  segmentation: '影像分割',
  detection: '物件偵測',
};
export const SOURCE_LABELS: Record<AnnotationSource, string> = {
  manual: '手動',
  csv: 'CSV 匯入',
  fhir: 'FHIR 匯入',
  autolabel: '自動影像標注',
  dicom_seg: 'DICOM-SEG 匯入',
};

export function isSegmentation(a: Annotation): a is Annotation & { payload: SegmentationPayload } {
  return a.kind === 'segmentation';
}
export function isDetection(a: Annotation): a is Annotation & { payload: DetectionPayload } {
  return a.kind === 'detection';
}
export function isClassification(a: Annotation): a is Annotation & { payload: ClassificationPayload } {
  return a.kind === 'classification';
}

export type AutolabelBatchStatus = 'queued' | 'running' | 'done' | 'cancelled';
export type AutolabelBatchItemStatus = 'pending' | 'running' | 'succeeded' | 'skipped' | 'failed' | 'cancelled';

/** 批次自動影像標注（POST /labels/autolabel/batches）：背景逐張處理 */
export interface AutolabelBatch {
  id: number;
  project_id: number;
  model: string;
  replace: boolean;
  scope: string;
  status: AutolabelBatchStatus;
  total: number;
  processed: number;
  succeeded: number;
  skipped: number;
  failed: number;
  created_by: string;
  created_at: string;
  updated_at: string;
  finished_at: string | null;
  cancelled_by: string | null;
}

export interface AutolabelBatchItem {
  id: number;
  position: number;
  study_instance_uid: string;
  sop_instance_uid: string;
  label: string;
  status: AutolabelBatchItemStatus;
  reason: string;
  run_id: number | null;
  annotation_id: number | null;
  annotation_status: AnnotationStatus | null;
  duration_ms: number;
}

export interface NewAutolabelBatch {
  model: string;
  items: { study_instance_uid: string; sop_instance_uid: string; label: string }[];
  replace: boolean;
  scope: string;
}

export const BATCH_STATUS_LABELS: Record<AutolabelBatchStatus, string> = {
  queued: '等待中',
  running: '處理中',
  done: '已完成',
  cancelled: '已取消',
};

export const BATCH_ITEM_LABELS: Record<AutolabelBatchItemStatus, string> = {
  pending: '等待中',
  running: '處理中',
  succeeded: '成功',
  skipped: '略過',
  failed: '失敗',
  cancelled: '已取消',
};
