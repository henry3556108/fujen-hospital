// 與 platform/api/app/imaging 的回應形狀一致（service.py 的 job_to_dict、studies_to_dicts、list_files）。

export interface SeriesSummary {
  series_instance_uid: string;
  modality: string | null;
  series_description: string | null;
  instances: number;
}

export interface Study {
  study_instance_uid: string;
  accession_number: string | null;
  patient_id: string | null;
  patient_sex: string | null;
  study_date: string | null;
  study_description: string | null;
  modalities: string[];
  series: SeriesSummary[];
  instances: number;
}

/** pending：專案設有 Accession Number 清單、檢查編號不在清單內，已存進來但送計畫主持人／管理者審核 */
export type FileStatus = 'imported' | 'pending' | 'duplicate' | 'failed';
export type ImportStatus = 'succeeded' | 'partial' | 'failed';
export type ImportKind = 'dicom' | 'files' | 'pacs' | 'dimse' | 'stow';
/** 送出匯入的程式：網頁或批次匯入程式（platform/tools/importer，請求帶 X-Import-Client） */
export type ImportSource = 'web' | 'importer';

export interface ImportFileResult {
  filename: string;
  status: FileStatus;
  reason: string;
}

export interface ImportJob {
  id: number;
  kind: ImportKind;
  /** 舊版 API 沒有這個欄位，視為 web */
  source?: ImportSource;
  status: ImportStatus;
  created_by: string;
  created_at: string;
  /** pending 只在有送審的檔案時才出現 */
  counts: Record<Exclude<FileStatus, 'pending'>, number> & { pending?: number };
  files?: ImportFileResult[];
}

export interface ImagingFile {
  id: number;
  filename: string;
  format: 'nifti' | 'itk' | 'makesense';
  role: 'image' | 'label';
  case: string | null;
  meta: Record<string, unknown>;
  pairing: 'n/a' | 'paired' | 'unpaired';
  pairing_note: string;
  paired_image: string | null;
  paired_sop_instance_uids: string[];
  /** makesense：配到的 DICOM 所屬研究 */
  paired_studies: PairedStudy[];
}

/** 「檢視」：GET /imaging/files/{id}/view。NIfTI／ITK 回切面資訊；makesense 回每張影像對到的 DICOM 與方框。 */
export interface FileBrief {
  id: number;
  filename: string;
}
export interface VolumeView {
  id: number;
  filename: string;
  format: 'nifti' | 'itk';
  role: 'image' | 'label';
  image: FileBrief;
  labels: FileBrief[];
  label_id: number | null;
  slices: number;
  rows: number;
  columns: number;
  window: { center: number; width: number };
}
export interface MakesenseImage {
  file_name: string;
  width: number | null;
  height: number | null;
  /** [x1, y1, x2, y2]，影像像素座標 */
  boxes: { label: string; box: [number, number, number, number] }[];
  study_instance_uid: string | null;
  series_instance_uid: string | null;
  sop_instance_uid: string | null;
  accession_number: string | null;
  note: string;
}
export interface MakesenseView {
  id: number;
  filename: string;
  format: 'makesense';
  role: 'label';
  categories: string[];
  images: MakesenseImage[];
}
export type FileView = VolumeView | MakesenseView;
/** GET /imaging/files/{id}/slices/{index}：像素為 little-endian int16（base64），值＝像素 × slope ＋ intercept */
export interface VolumeSlice {
  index: number;
  pixels: string;
  slope: number;
  intercept: number;
  /** uint8（base64）：0＝背景，k＝label_values[k-1] */
  mask: string | null;
  label_values: number[];
}

export interface PairedStudy {
  study_instance_uid: string;
  accession_number: string;
  study_description: string;
  instances: number;
}

export interface Allowlist {
  accession_numbers: string[];
}

/** POST accession-allowlist/impact：儲存清單前的影響預覽 */
export interface AllowlistImpact {
  hidden: { accessions: string[]; studies: number; instances: number };
  blank: { studies: number; instances: number };
  released: { accessions: string[]; studies: number; instances: number };
}

/** PACS C-FIND 的回答（Study 層級），鍵為 DICOM 標籤名稱 */
export interface PacsAnswer {
  StudyInstanceUID: string;
  AccessionNumber?: string;
  PatientID?: string;
  PatientSex?: string;
  StudyDate?: string;
  StudyDescription?: string;
  ModalitiesInStudy?: string;
  Modality?: string;
  NumberOfStudyRelatedSeries?: string;
  NumberOfStudyRelatedInstances?: string;
}

export interface StudyFilters {
  modality: string;
  patient_sex: string;
  study_description: string;
  study_date: string;
  series_description: string;
  /** 檢查編號（Accession Number），部分文字即可 */
  accession_number: string;
  /** 病歷號（Patient ID），部分文字即可 */
  patient_id: string;
}

export const EMPTY_FILTERS: StudyFilters = {
  modality: '',
  patient_sex: '',
  study_description: '',
  study_date: '',
  series_description: '',
  accession_number: '',
  patient_id: '',
};

export const FILE_STATUS_LABELS: Record<FileStatus, string> = { imported: '新增', pending: '待審核', duplicate: '重複', failed: '失敗' };
export const IMPORT_STATUS_LABELS: Record<ImportStatus, string> = { succeeded: '全部成功', partial: '部分失敗', failed: '全部失敗' };
export const IMPORT_KIND_LABELS: Record<ImportKind, string> = { dicom: '從電腦上傳（DICOM）', files: '影像與標註檔（NIfTI／ITK／makesense）', pacs: '影像儲傳系統（PACS）', dimse: 'DICOM 接收（設備送入）', stow: 'DICOMweb 存入（STOW-RS）' };
const IMPORTER_KIND_LABELS: Partial<Record<ImportKind, string>> = { dicom: '批次匯入程式（DICOM）', files: '批次匯入程式（NIfTI／ITK／makesense）' };

/** 匯入紀錄的「來源」：批次匯入程式送來的工作和網頁上傳分開顯示 */
export function importSourceLabel(job: Pick<ImportJob, 'kind' | 'source'>): string {
  if (job.source === 'importer') return IMPORTER_KIND_LABELS[job.kind] ?? '批次匯入程式';
  return IMPORT_KIND_LABELS[job.kind] ?? job.kind;
}
export const FORMAT_LABELS: Record<ImagingFile['format'], string> = { nifti: 'NIfTI', itk: 'ITK（.mha／.nrrd）', makesense: 'makesense' };
export const PAIRING_LABELS: Record<ImagingFile['pairing'], string> = { 'n/a': '影像（不需配對）', paired: '已配對', unpaired: '未配對' };
export const SEX_LABELS: Record<string, string> = { F: '女（F）', M: '男（M）', O: '其他（O）' };

/** 資料範圍的篩選條件：key 與研究列表 API 的查詢參數同名（study_date 為 YYYYMMDD 或 YYYYMMDD-YYYYMMDD） */
export type ScopeFilters = Partial<StudyFilters>;

/** 資料範圍：存篩選條件，不存影像清單；之後新匯入的影像符合條件就會算進來 */
export interface Scope {
  id: number;
  name: string;
  filters: ScopeFilters;
  study_count: number;
  created_by: string;
  created_at: string;
}

// ---------- Accession 審核（platform/api/app/imaging/reviews.py 的 review_out、list_reviews） ----------

export type ReviewStatus = 'pending' | 'approved' | 'rejected';

export const REVIEW_STATUS_LABELS: Record<ReviewStatus, string> = { pending: '審核中', approved: '審核通過', rejected: '已駁回' };

export interface ReviewStudy {
  study_instance_uid: string;
  patient_id: string;
  study_date: string;
  study_description: string;
  modalities: string[];
  instances: number;
}

export interface AccessionReview {
  id: number;
  accession_number: string;
  status: ReviewStatus;
  status_label: string;
  requested_by: string;
  requested_at: string;
  reviewed_by: string | null;
  reviewed_at: string | null;
  /** 駁回原因 */
  note: string;
  studies: ReviewStudy[];
  instances: number;
}

export interface AccessionReviewList {
  /** 本專案的計畫主持人或系統管理者：看全部、可以審核；其他成員只看到自己送審的 */
  can_review: boolean;
  items: AccessionReview[];
}

/** 刪除影像的對象：整個研究、一個序列，或指定的影像（API POST /imaging/delete、/imaging/delete/impact） */
export interface DeleteTarget {
  study_instance_uid: string;
  series_instance_uid?: string;
  sop_instance_uids?: string[];
}

/** 刪除前的影響範圍 */
export interface DeleteImpact {
  level: 'study' | 'series' | 'instances';
  study: { study_instance_uid: string; accession_number: string; patient_id: string; study_date: string; study_description: string };
  series_instance_uid: string | null;
  counts: { studies: number; series: number; instances: number };
  annotations: { total: number; by_status: Record<string, number> };
  label_datasets: { id: number; name: string; versions: number[] }[];
  training_runs: { id: number; name: string; status: string }[];
  preparing_runs: { id: number; name: string }[];
  /** 訓練引用檢查只做了一部分（資料版本太多）；舊版 API 沒有這個欄位 */
  training_check?: { partial: boolean; unchecked_versions: number };
  autolabel_pending: number;
  requires_acknowledgement: boolean;
  blocked: boolean;
  blocked_reason: string;
}

export interface DeleteResult extends DeleteImpact {
  annotations_deleted: number;
  autolabel_cancelled: number;
  makesense_unpaired: number;
  pending_reviews_removed: number;
  /** deferred：時間上限內沒輪到、留待之後清理的張數（不是失敗；舊版 API 沒有這個欄位） */
  node: { deleted: number; failed: number; deferred?: number; kept_shared: number };
}

export interface SeriesInstances {
  total: number;
  offset: number;
  limit: number;
  items: { sop_instance_uid: string; source_path: string; position: number }[];
}
