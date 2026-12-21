// 「從電腦上傳」的前端規劃：雜檔判斷、預檢結果彙總（病人／檢查／序列、本批重複、標註配對）、分批。
// 預檢由 API 讀每個檔案的開頭（POST /imaging/import/preflight）；跨段的彙總在這裡算。

export type PreflightKind = 'dicom' | 'nifti' | 'itk' | 'makesense' | 'skip';
/** invalid：內容不是這個格式（例如 .dcm 其實是 JPEG），不上傳；conflict：與平台既有研究的病歷號／檢查編號不同，上傳會被拒收，不上傳 */
export type PreflightStatus =
  | 'new'
  | 'duplicate'
  | 'pending_review'
  | 'invalid_accession'
  | 'skip'
  | 'unreadable'
  | 'need_more'
  | 'invalid'
  | 'conflict';

/** 本專案已有的研究的欄位（預檢回傳 existing_studies），用來比對本批是否一致 */
export interface ExistingStudy {
  patient_id: string;
  patient_sex: string;
  accession_number: string;
  study_date: string;
}

export interface PreflightFile {
  name: string;
  size?: number | null;
  kind: PreflightKind;
  status: PreflightStatus;
  reason?: string;
  patient_id?: string;
  patient_sex?: string;
  accession_number?: string;
  study_instance_uid?: string;
  series_instance_uid?: string;
  sop_instance_uid?: string;
  modality?: string;
  study_date?: string;
  study_description?: string;
  series_description?: string;
  role?: 'image' | 'label';
  case?: string | null;
  file_names?: string[] | null;
  matched_in_project?: string[];
  image_in_project?: boolean;
  /** 網頁合併：這張的研究在本專案已有時，既有研究的欄位 */
  existing_study?: ExistingStudy;
}

export interface PreflightResponse {
  files: PreflightFile[];
  accession_list: boolean;
  existing_studies?: Record<string, ExistingStudy>;
}

/** 把回應的 existing_studies 併到每個檔案（預檢分段送，跨段比對時要用） */
export function withExisting(res: PreflightResponse, f: PreflightFile): PreflightFile {
  const st = f.study_instance_uid ? res.existing_studies?.[f.study_instance_uid] : undefined;
  return st ? { ...f, existing_study: st } : f;
}

/** 檔案在使用者電腦上的相對路徑；選資料夾時保留資料夾結構（makesense 標註靠路徑配對）。 */
export function sourcePath(file: File): string {
  return (file as File & { webkitRelativePath?: string }).webkitRelativePath || file.name;
}

export const HEAD_BYTES = 64 * 1024;
export const PREFLIGHT_CHUNK = 200;
/** 檔頭超過 64 KB 的 DICOM（大型私有標籤、內嵌縮圖）：API 回 need_more，再送最多 4 MB 重讀，每次 4 個檔案 */
export const MAX_HEAD_BYTES = 4 * 1024 * 1024;
export const RETRY_CHUNK = 4;
/** 每批上限（約 50 個檔案或 50 MB）；可調整的物件，測試用小數字驗證分批 */
export const BATCH_LIMITS = { files: 50, bytes: 50 * 1024 * 1024 };

const OTHER_FORMAT = /\.(nii|nii\.gz|mha|nrrd|json)$/i;
const DICOM_EXT = ['', '.dcm', '.dicom', '.ima'];
const JUNK = new Set(['thumbs.db', 'desktop.ini', '.ds_store']);
const DICOMDIR_REASON = 'DICOMDIR 是光碟的目錄檔（列出光碟裡有哪些影像），不是影像，略過';

/** NIfTI／ITK／makesense 走 /files，其餘（.dcm、沒有副檔名…）走 /dicom */
export function endpointOfName(name: string): 'dicom' | 'files' {
  return OTHER_FORMAT.test(name) ? 'files' : 'dicom';
}

export function endpointOf(file: File): 'dicom' | 'files' {
  return endpointOfName(file.name);
}

/** 不是影像的雜檔：略過、不上傳、不算失敗（與 API 的 preflight.skip_reason 相同規則） */
export function skipReason(path: string): string | null {
  const parts = path.replaceAll('\\', '/').split('/');
  const base = parts.at(-1) ?? '';
  const lower = base.toLowerCase();
  if (parts.some((p) => p.startsWith('.'))) return '隱藏檔或隱藏資料夾，略過';
  if (JUNK.has(lower)) return '系統產生的檔案，略過';
  if (lower === 'dicomdir') return DICOMDIR_REASON;
  if (OTHER_FORMAT.test(lower)) return null;
  const ext = /\.[^./]+$/.exec(lower)?.[0] ?? '';
  if (DICOM_EXT.includes(ext)) return null;
  return `副檔名 ${ext} 不是影像或標註格式，略過`;
}

export interface Item {
  key: string;
  path: string;
  file: File;
}

export function itemKey(file: File): string {
  return `${sourcePath(file)}\u0000${file.size}`;
}

export interface SeriesNode {
  uid: string;
  description: string;
  modality: string;
  images: number;
}
export interface StudyNode {
  uid: string;
  accession: string;
  date: string;
  description: string;
  status: PreflightStatus;
  series: SeriesNode[];
}
export interface PatientNode {
  id: string;
  studies: StudyNode[];
}

/** 同一個檢查（Study Instance UID）裡欄位不一致：哪個欄位、各值出現在哪些檔案 */
export interface StudyConflict {
  studyUid: string;
  field: ConflictField;
  label: string;
  values: { value: string; files: string[]; existing: boolean }[];
  /** 病歷號、檢查編號不同時，與先匯入值不同的影像會被拒收；性別、檢查日期不同時研究沿用先匯入的值 */
  rejects: boolean;
}
export type ConflictField = 'patient_id' | 'patient_sex' | 'accession_number' | 'study_date';
export const CONFLICT_FIELDS: { field: ConflictField; label: string; rejects: boolean }[] = [
  { field: 'patient_id', label: '病歷號（Patient ID）', rejects: true },
  { field: 'patient_sex', label: "性別（Patient's Sex）", rejects: false },
  { field: 'accession_number', label: '檢查編號（Accession Number）', rejects: true },
  { field: 'study_date', label: '檢查日期（Study Date）', rejects: false },
];

export interface Plan {
  /** 會送出的檔案（依送出順序：DICOM 先、標註檔後） */
  send: Item[];
  /** 不送出的檔案與原因 */
  skipped: { item: Item; reason: string }[];
  dicom: { patients: number; studies: number; series: number; images: number };
  counts: { new: number; duplicate: number; pending: number; invalid: number; unreadable: number; skip: number; notDicom: number; conflict: number };
  /** 內容與副檔名不符、或會被拒收的檔案（不上傳，在確認畫面列出原因） */
  rejected: { item: Item; reason: string }[];
  /** 同一個檢查裡欄位不一致（要使用者確認後才能上傳） */
  conflicts: StudyConflict[];
  pendingAccessions: string[];
  labels: { nifti: number; itk: number; makesense: number };
  warnings: string[];
  tree: PatientNode[];
  duplicatesSent: number;
}

/**
 * 依預檢結果決定要送哪些檔案：雜檔不送；已在專案的預設不送（includeDuplicates 時照送）；
 * 本批內同一張影像（SOP Instance UID）只送第一個；makesense 用到的已在專案影像會一併送出以補記路徑。
 */
export function buildPlan(items: Item[], results: Map<string, PreflightFile>, includeDuplicates: boolean): Plan {
  const skipped: Plan['skipped'] = [];
  const sendDicom: Item[] = [];
  const sendOther: Item[] = [];
  const counts = { new: 0, duplicate: 0, pending: 0, invalid: 0, unreadable: 0, skip: 0, notDicom: 0, conflict: 0 };
  const rejected: Plan['rejected'] = [];
  const seenSop = new Map<string, string>();
  const pending = new Set<string>();
  const labels = { nifti: 0, itk: 0, makesense: 0 };
  const warnings: string[] = [];
  const patients = new Map<string, Map<string, StudyNode>>();
  let images = 0;

  // makesense 參照到的路徑（已在專案的影像若被參照，要送出以補記來源路徑，標註才配得到）
  const referenced = new Set<string>();
  for (const it of items) {
    const r = results.get(it.key);
    if (r?.kind === 'makesense' && r.file_names) for (const fn of r.file_names) referenced.add(normalize(fn));
  }
  const isReferenced = (path: string) => {
    const parts = normalize(path).split('/');
    return parts.some((_, i) => referenced.has(parts.slice(i).join('/')));
  };

  let duplicatesSent = 0;
  for (const it of items) {
    const r = results.get(it.key);
    const local = skipReason(it.path);
    if (local || !r || r.status === 'skip') {
      counts.skip++;
      skipped.push({ item: it, reason: local ?? r?.reason ?? '略過' });
      continue;
    }
    if (r.status === 'invalid' || r.status === 'conflict') {
      if (r.status === 'invalid') counts.notDicom++;
      else counts.conflict++;
      const reason = r.reason ?? '內容與副檔名不符，不會上傳';
      rejected.push({ item: it, reason });
      skipped.push({ item: it, reason });
      continue;
    }
    if (r.kind === 'dicom' && r.sop_instance_uid) {
      const first = seenSop.get(r.sop_instance_uid);
      if (first !== undefined) {
        counts.duplicate++;
        skipped.push({ item: it, reason: `與本批的 ${first} 是同一張影像（SOP Instance UID 相同），只送一次` });
        continue;
      }
      seenSop.set(r.sop_instance_uid, it.path);
    }
    if (r.status === 'duplicate') {
      counts.duplicate++;
      const keep = includeDuplicates || (r.kind === 'dicom' && isReferenced(it.path));
      if (!keep) {
        skipped.push({ item: it, reason: r.reason ?? '已在專案裡' });
        continue;
      }
      duplicatesSent++;
    } else if (r.status === 'pending_review') {
      counts.pending++;
      if (r.accession_number) pending.add(r.accession_number);
    } else if (r.status === 'invalid_accession') counts.invalid++;
    else if (r.status === 'unreadable') counts.unreadable++;
    else counts.new++;

    if (r.kind === 'dicom') {
      sendDicom.push(it);
      if (r.status !== 'unreadable' && r.study_instance_uid) {
        images++;
        const pid = r.patient_id || '（無病歷號）';
        const studies = patients.get(pid) ?? new Map<string, StudyNode>();
        patients.set(pid, studies);
        const study = studies.get(r.study_instance_uid) ?? {
          uid: r.study_instance_uid,
          accession: r.accession_number ?? '',
          date: r.study_date ?? '',
          description: r.study_description ?? '',
          status: r.status,
          series: [],
        };
        studies.set(r.study_instance_uid, study);
        let series = study.series.find((s) => s.uid === r.series_instance_uid);
        if (!series) {
          series = { uid: r.series_instance_uid ?? '', description: r.series_description ?? '', modality: r.modality ?? '', images: 0 };
          study.series.push(series);
        }
        series.images++;
      }
    } else {
      sendOther.push(it);
      if (r.kind === 'nifti' || r.kind === 'itk' || r.kind === 'makesense') labels[r.kind]++;
    }
  }

  // 標註配對（本批＋專案內）
  const batch = items.map((it) => ({ it, r: results.get(it.key) })).filter((x) => x.r && x.r.status !== 'skip' && x.r.status !== 'unreadable');
  for (const { it, r } of batch) {
    if (!r) continue;
    if ((r.kind === 'nifti' || r.kind === 'itk') && r.role === 'label' && !r.image_in_project) {
      const has = batch.some((x) => x.r?.kind === r.kind && x.r.role === 'image' && x.r.case === r.case);
      if (!has) warnings.push(`${it.path}：找不到對應的影像（${r.case}_image），上傳後會是「未配對」`);
    }
    if (r.kind === 'makesense') {
      if (!r.file_names) {
        warnings.push(`${it.path}：檔案較大，配對結果上傳後才能確認`);
        continue;
      }
      const inProject = new Set(r.matched_in_project ?? []);
      const dicomPaths = batch.filter((x) => x.r?.kind === 'dicom').map((x) => normalize(x.it.path));
      const missing = r.file_names.filter((fn) => {
        if (inProject.has(fn)) return false;
        const t = normalize(fn);
        return !dicomPaths.some((p) => p === t || p.endsWith(`/${t}`));
      });
      if (missing.length) warnings.push(`${it.path}：有 ${missing.length} 張影像在這批與專案內都找不到（例如 ${missing[0]}），這些方框不會配對`);
    }
  }

  const tree: PatientNode[] = [...patients.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([id, studies]) => ({ id, studies: [...studies.values()].sort((a, b) => a.accession.localeCompare(b.accession)) }));
  return {
    send: [...sendDicom, ...sendOther],
    skipped,
    dicom: { patients: tree.length, studies: tree.reduce((n, p) => n + p.studies.length, 0), series: tree.reduce((n, p) => n + p.studies.reduce((m, st) => m + st.series.length, 0), 0), images },
    counts,
    pendingAccessions: [...pending].sort(),
    labels,
    warnings,
    tree,
    duplicatesSent,
    rejected,
    conflicts: findConflicts(items, results),
  };
}

/**
 * 同一個 Study Instance UID 裡，病歷號、性別、檢查編號、檢查日期不一致的地方（本批各檔案＋本專案既有的研究）。
 * 匯入時研究欄位取自先匯入的那張；病歷號、檢查編號不同的影像會被拒收（避免取得其他研究的影像）。
 */
export function findConflicts(items: Item[], results: Map<string, PreflightFile>): StudyConflict[] {
  const byStudy = new Map<string, { path: string; r: PreflightFile }[]>();
  for (const it of items) {
    const r = results.get(it.key);
    if (!r || r.kind !== 'dicom' || !r.study_instance_uid) continue;
    // 只比對會上傳的檔案：略過、讀不到、內容不符（invalid）、與既有研究衝突（conflict，已列在不上傳清單）、
    // 已在專案（duplicate，預設不送）的都不算
    if (['skip', 'unreadable', 'invalid', 'need_more', 'conflict', 'duplicate'].includes(r.status)) continue;
    const list = byStudy.get(r.study_instance_uid) ?? [];
    list.push({ path: it.path, r });
    byStudy.set(r.study_instance_uid, list);
  }
  const out: StudyConflict[] = [];
  for (const [studyUid, list] of byStudy) {
    const existing = list.find((x) => x.r.existing_study)?.r.existing_study;
    for (const { field, label, rejects } of CONFLICT_FIELDS) {
      const values = new Map<string, { value: string; files: string[]; existing: boolean }>();
      if (existing) values.set((existing[field] ?? '').trim(), { value: (existing[field] ?? '').trim(), files: [], existing: true });
      for (const { path, r } of list) {
        const v = (r[field] ?? '').trim();
        const entry = values.get(v) ?? { value: v, files: [], existing: false };
        entry.files.push(path);
        values.set(v, entry);
      }
      if (values.size > 1) out.push({ studyUid, field, label, values: [...values.values()], rejects });
    }
  }
  return out;
}

function normalize(p: string): string {
  return p.replaceAll('\\', '/').replace(/^\/+/, '');
}

export interface UploadBatch {
  endpoint: 'dicom' | 'files';
  items: Item[];
}

/** 分批：DICOM 先（makesense 才配得到）、標註檔後；每批最多 BATCH_LIMITS.files 個或 BATCH_LIMITS.bytes（單檔超過也自成一批）。 */
export function makeBatches(send: Item[], maxFiles = BATCH_LIMITS.files, maxBytes = BATCH_LIMITS.bytes): UploadBatch[] {
  const out: UploadBatch[] = [];
  for (const endpoint of ['dicom', 'files'] as const) {
    let cur: Item[] = [];
    let bytes = 0;
    for (const it of send.filter((x) => endpointOfName(x.path) === endpoint)) {
      if (cur.length && (cur.length >= maxFiles || bytes + it.file.size > maxBytes)) {
        out.push({ endpoint, items: cur });
        cur = [];
        bytes = 0;
      }
      cur.push(it);
      bytes += it.file.size;
    }
    if (cur.length) out.push({ endpoint, items: cur });
  }
  return out;
}

export function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)} MB`;
  return `${(n / 1024 / 1024 / 1024).toFixed(2)} GB`;
}

// ---- 上傳中離開頁面的提醒（BrowserRouter 沒有 useBlocker，用全域旗標＋點連結攔截） ----
let uploading = false;
export const LEAVE_MESSAGE = '影像還在上傳中，離開後未送出的檔案不會上傳（已送出的會保留）。確定要離開嗎？';
export function setUploading(v: boolean) {
  uploading = v;
}
export function isUploading(): boolean {
  return uploading;
}
/** 上傳中要離開時詢問；回傳 true 表示可以離開 */
export function confirmLeave(): boolean {
  return !uploading || window.confirm(LEAVE_MESSAGE);
}
