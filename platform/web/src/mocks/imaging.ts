// 模擬 platform/api 的影像 API（app/imaging）。上傳的 DICOM 會真的解析標頭（Explicit VR Little Endian）。
import { http, HttpResponse } from 'msw';
import type { AccessionReview, DeleteImpact, DeleteTarget, ImagingFile, ImportFileResult, ImportJob, ImportKind, PacsAnswer, PairedStudy, ReviewStatus, Scope, ScopeFilters, Study } from '../pages/imaging/types';
import { endpointOfName, skipReason, type PreflightFile, type PreflightResponse } from '../pages/imaging/importPlan';
import { mockDb } from './handlers';
import { API, authUser, detail, isoNow, json, jsonBody, moduleState, requireProject, validation } from './support';

interface DicomInfo {
  sop: string;
  study: string;
  series: string;
  accession: string;
  patientId: string;
  sex: string;
  date: string;
  studyDescription: string;
  seriesDescription: string;
  modality: string;
}

interface StoredInstance extends DicomInfo {
  projectId: number;
  sourcePath: string;
}

interface StoredFile extends Omit<ImagingFile, 'paired_image' | 'paired_studies'> {
  projectId: number;
  digest: string;
  pairedFileId: number | null;
}

interface State {
  instances: StoredInstance[];
  files: StoredFile[];
  jobs: (ImportJob & { projectId: number; files: ImportFileResult[] })[];
  allowlists: Record<number, string[]>;
  pacs: DicomInfo[];
  /** 資料範圍（存篩選條件）；舊的持久化狀態可能沒有這欄 */
  scopes?: (Omit<Scope, 'study_count'> & { projectId: number })[];
  nextScopeId?: number;
  nextJobId: number;
  nextFileId: number;
  /** Accession 審核（清單外的研究）；舊的持久化狀態可能沒有這欄 */
  reviews?: (Omit<AccessionReview, 'status_label' | 'studies' | 'instances'> & { projectId: number; snapshot?: Pick<AccessionReview, 'studies' | 'instances'> })[];
  nextReviewId?: number;
}

const ROOT = '1.2.826.0.1.3680043.10.9999';

function synth(prefix: string, no: number, slices: number, meta: Omit<DicomInfo, 'sop' | 'study' | 'series' | 'accession' | 'patientId'>): DicomInfo[] {
  return Array.from({ length: slices }, (_, i) => ({
    sop: `${ROOT}.${prefix}.3.${no}.${i + 1}`,
    study: `${ROOT}.${prefix}.1.${no}`,
    series: `${ROOT}.${prefix}.2.${no}.1`,
    accession: `ACC${String(no).padStart(4, '0')}`,
    patientId: `PAT${String(no).padStart(4, '0')}`,
    ...meta,
  }));
}

const m = (modality: string, sex: string, date: string, studyDescription: string, seriesDescription: string) => ({
  modality,
  sex,
  date,
  studyDescription,
  seriesDescription,
});

function seed(): State {
  // P1-lung-ct 已有 6 個研究；模擬 PACS 另有 4 個（對應 platform/api 測試的合成研究）
  const indexed = [
    synth('88', 11, 4, m('CT', 'F', '20240105', 'CT CHEST WO CONTRAST', 'AXIAL 5MM SOFT TISSUE')),
    synth('88', 12, 3, m('CT', 'M', '20240212', 'CT CHEST W CONTRAST', 'AXIAL 1MM LUNG')),
    synth('88', 13, 5, m('MR', 'F', '20240303', 'MR BRAIN WWO CONTRAST', 'AX T1')),
    synth('88', 14, 2, m('MR', 'M', '20240418', 'MR KNEE WO CONTRAST', 'SAG PD FS')),
    synth('88', 15, 3, m('CT', 'M', '20240520', 'CT ABDOMEN PELVIS W CONTRAST', 'AXIAL 5MM SOFT TISSUE')),
    synth('88', 16, 4, m('CT', 'F', '20240611', 'CT CHEST LOW DOSE', 'AXIAL 1MM LUNG')),
  ].flat();
  const pacs = [
    synth('77', 1, 3, m('CT', 'F', '20240115', 'CT CHEST WO CONTRAST', 'AXIAL 5MM SOFT TISSUE')),
    synth('77', 2, 3, m('MR', 'M', '20240220', 'MR BRAIN WWO CONTRAST', 'AX T1')),
    synth('77', 3, 3, m('CT', 'M', '20240310', 'CT ABDOMEN PELVIS W CONTRAST', 'AXIAL 1MM LUNG')),
    synth('77', 4, 3, m('MR', 'F', '20240405', 'MR KNEE WO CONTRAST', 'AX T2 FLAIR')),
  ].flat();
  return {
    instances: indexed.map((d, i) => ({
      ...d,
      projectId: 1,
      sourcePath: `study_${d.accession.slice(3)}/series_001/IM${String(i + 1).padStart(4, '0')}.dcm`,
    })),
    files: [],
    jobs: [],
    allowlists: {},
    pacs,
    nextJobId: 1,
    nextFileId: 1,
  };
}

const state = () => moduleState('imaging', seed);

/** 管理後台新增專案時一併設定的 Accession Number 清單（POST /api/admin/projects 的 accession_numbers） */
export function setMockAllowlist(projectId: number, accessions: string[]): void {
  state().allowlists[projectId] = [...new Set(accessions)].sort();
}

// ---------- 檔案解析 ----------

const LONG_VR = new Set(['OB', 'OD', 'OF', 'OL', 'OV', 'OW', 'SQ', 'UC', 'UN', 'UR', 'UT']);
const TAGS: Record<string, keyof DicomInfo> = {
  '0008,0018': 'sop',
  '0008,0020': 'date',
  '0008,0050': 'accession',
  '0008,0060': 'modality',
  '0008,1030': 'studyDescription',
  '0008,103e': 'seriesDescription',
  '0010,0020': 'patientId',
  '0010,0040': 'sex',
  '0020,000d': 'study',
  '0020,000e': 'series',
};

class InvalidFile extends Error {}

/** 解析 DICOM Part 10 檔（Explicit VR Little Endian），只取索引需要的標籤。 */
export function parseDicom(bytes: Uint8Array): DicomInfo {
  if (bytes.length < 132 || String.fromCharCode(...bytes.slice(128, 132)) !== 'DICM') {
    throw new InvalidFile('不是 DICOM 檔案（缺少 DICM 檔頭或格式錯誤）');
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const out: Partial<DicomInfo> = {};
  let p = 132;
  while (p + 8 <= bytes.length) {
    const group = view.getUint16(p, true);
    const element = view.getUint16(p + 2, true);
    const vr = String.fromCharCode(bytes[p + 4], bytes[p + 5]);
    let length: number;
    let start: number;
    if (LONG_VR.has(vr)) {
      if (p + 12 > bytes.length) break;
      length = view.getUint32(p + 8, true);
      start = p + 12;
    } else {
      length = view.getUint16(p + 6, true);
      start = p + 8;
    }
    if (length === 0xffffffff) break; // 未定長度序列：索引標籤都在前面，不再往下
    if (start + length > bytes.length) {
      if (group === 0x7fe0) throw new InvalidFile('DICOM 檔案不完整（影像資料被截斷）');
      throw new InvalidFile('DICOM 檔案不完整（標頭被截斷）');
    }
    const key = `${group.toString(16).padStart(4, '0')},${element.toString(16).padStart(4, '0')}`;
    const field = TAGS[key];
    if (field) {
      out[field] = new TextDecoder().decode(bytes.slice(start, start + length)).replace(/[\0 ]+$/, '');
    }
    p = start + length;
  }
  for (const [field, label] of [
    ['sop', 'SOP Instance UID'],
    ['study', 'Study Instance UID'],
    ['series', 'Series Instance UID'],
  ] as const) {
    if (!out[field]) throw new InvalidFile(`DICOM 缺少 ${label}（檔案可能被截斷）`);
  }
  return {
    sop: out.sop!,
    study: out.study!,
    series: out.series!,
    accession: out.accession ?? '',
    patientId: out.patientId ?? '',
    sex: out.sex ?? '',
    date: out.date ?? '',
    studyDescription: out.studyDescription ?? '',
    seriesDescription: out.seriesDescription ?? '',
    modality: out.modality ?? '',
  };
}

const EXTENSIONS: [string, StoredFile['format']][] = [
  ['.nii.gz', 'nifti'],
  ['.nii', 'nifti'],
  ['.mha', 'itk'],
  ['.nrrd', 'itk'],
  ['.json', 'makesense'],
];

function parseOther(name: string, bytes: Uint8Array): Pick<StoredFile, 'format' | 'role' | 'case' | 'meta'> {
  const lower = name.toLowerCase();
  const hit = EXTENSIONS.find(([ext]) => lower.endsWith(ext));
  if (!hit) throw new InvalidFile('不支援的副檔名（可用 .nii、.nii.gz、.mha、.nrrd、makesense .json）');
  const [ext, format] = hit;
  const base = name.split('/').pop()!;
  const stem = base.slice(0, base.length - ext.length);
  if (format === 'makesense') {
    let doc: { images?: { file_name?: string }[]; annotations?: unknown[] };
    try {
      doc = JSON.parse(new TextDecoder().decode(bytes));
    } catch {
      throw new InvalidFile('makesense 檔案不是有效的 JSON');
    }
    if (!Array.isArray(doc.images) || !Array.isArray(doc.annotations)) throw new InvalidFile('makesense 檔案缺少 images 或 annotations');
    if (doc.images.length === 0) throw new InvalidFile('makesense 檔案沒有任何 images');
    return {
      format,
      role: 'label',
      case: null,
      meta: { file_names: doc.images.map((i) => String(i.file_name ?? '')), annotations: doc.annotations.length },
    };
  }
  if (format === 'nifti') {
    const gz = bytes[0] === 0x1f && bytes[1] === 0x8b;
    if (!gz && bytes.length < 348) throw new InvalidFile('NIfTI 標頭不完整');
    if (gz && bytes.length < 20) throw new InvalidFile('NIfTI 解壓縮失敗（檔案可能被截斷）');
  } else if (lower.endsWith('.nrrd')) {
    if (!new TextDecoder().decode(bytes.slice(0, 8)).startsWith('NRRD000')) throw new InvalidFile('NRRD 標頭錯誤（開頭不是 NRRD000x）');
  } else if (!new TextDecoder().decode(bytes.slice(0, 64)).includes('ObjectType')) {
    throw new InvalidFile('MetaImage 標頭錯誤（缺少 ObjectType）');
  }
  const suffix = /^(?<case>.+)[_-](?<role>image|img|label|seg|mask)$/i.exec(stem);
  const role = suffix ? (/^(image|img)$/i.test(suffix.groups!.role) ? 'image' : 'label') : 'image';
  return { format, role, case: suffix ? suffix.groups!.case : stem, meta: { dims: [4, 4, 2] } };
}

async function digest(bytes: Uint8Array): Promise<string> {
  let h = 2166136261;
  for (const b of bytes) h = Math.imul(h ^ b, 16777619) >>> 0;
  return `${bytes.length}-${h.toString(16)}`;
}

// ---------- 索引與配對 ----------

function allowed(s: State, pid: number): Set<string> {
  return new Set(s.allowlists[pid] ?? []);
}

function studiesOf(s: State, pid: number): Study[] {
  const byStudy = new Map<string, StoredInstance[]>();
  for (const i of s.instances.filter((x) => x.projectId === pid)) {
    byStudy.set(i.study, [...(byStudy.get(i.study) ?? []), i]);
  }
  const studies = [...byStudy.values()].map((rows) => {
    const first = rows[0];
    const seriesIds = [...new Set(rows.map((r) => r.series))];
    const series = seriesIds.map((uid) => {
      const inSeries = rows.filter((r) => r.series === uid);
      return {
        series_instance_uid: uid,
        modality: inSeries[0].modality || null,
        series_description: inSeries[0].seriesDescription || null,
        instances: inSeries.length,
      };
    });
    return {
      study_instance_uid: first.study,
      accession_number: first.accession || null,
      patient_id: first.patientId || null,
      patient_sex: first.sex || null,
      study_date: first.date || null,
      study_description: first.studyDescription || null,
      modalities: [...new Set(series.map((x) => x.modality).filter((x): x is string => !!x))].sort(),
      series,
      instances: rows.length,
    };
  });
  const list = allowed(s, pid);
  return studies
    .filter((st) => list.size === 0 || (st.accession_number !== null && list.has(st.accession_number)))
    .sort((a, b) => (a.study_date ?? '').localeCompare(b.study_date ?? '') || a.study_instance_uid.localeCompare(b.study_instance_uid));
}

function resolvePairings(s: State, pid: number): void {
  const files = s.files.filter((f) => f.projectId === pid);
  for (const label of files.filter((f) => f.role === 'label' && f.pairing !== 'paired')) {
    if (label.format === 'makesense') {
      const names = (label.meta.file_names as string[]) ?? [];
      const matched: string[] = [];
      const missing: string[] = [];
      for (const name of names) {
        const hits = s.instances.filter((i) => i.projectId === pid && (i.sourcePath === name || i.sourcePath.endsWith(`/${name}`)));
        if (hits.length === 1) matched.push(hits[0].sop);
        else missing.push(name);
      }
      if (missing.length === 0 && matched.length > 0) {
        Object.assign(label, { paired_sop_instance_uids: matched, pairing: 'paired', pairing_note: '' });
      } else {
        label.pairing_note = missing.length ? `找不到 ${missing.length} 張影像` : '';
      }
    } else {
      const images = files.filter((f) => f.role === 'image' && f.format === label.format && f.case === label.case);
      if (images.length === 1) Object.assign(label, { pairedFileId: images[0].id, pairing: 'paired', pairing_note: '' });
      else label.pairing_note = images.length === 0 ? '尚未匯入對應影像' : '對應影像不唯一';
    }
  }
}

/** 與 API 相同：批次匯入程式的請求帶 X-Import-Client: importer/<版本> */
function sourceOf(request: Request): 'web' | 'importer' {
  return /^importer\/[0-9A-Za-z.+-]{1,32}$/.test((request.headers.get('x-import-client') ?? '').trim()) ? 'importer' : 'web';
}

function finishJob(s: State, pid: number, kind: ImportKind, user: string, results: ImportFileResult[], source: 'web' | 'importer' = 'web', jobId?: number | null): ImportJob {
  const existing = jobId ? s.jobs.find((j) => j.id === jobId) : undefined;
  const all = existing ? [...existing.files, ...results] : results;
  const counts: ImportJob['counts'] = { imported: 0, duplicate: 0, failed: 0 };
  for (const r of all) {
    if (r.status === 'pending') counts.pending = (counts.pending ?? 0) + 1;
    else counts[r.status]++;
  }
  const status = counts.failed === 0 ? 'succeeded' : counts.imported + counts.duplicate + (counts.pending ?? 0) === 0 ? 'failed' : 'partial';
  if (existing) {
    Object.assign(existing, { files: all, counts, status });
    resolvePairings(s, pid);
    return jobOut(existing, true);
  }
  const job = { id: s.nextJobId++, kind, source, status, created_by: user, created_at: isoNow(), counts, files: results, projectId: pid } as State['jobs'][number];
  s.jobs.push(job);
  resolvePairings(s, pid);
  return jobOut(job, true);
}

/** 與 API 相同：網頁分批上傳的後續批次帶 ?job_id= 接在同一筆匯入工作（同專案、同建立者、同類型） */
function appendTarget(s: State, request: Request, pid: number, kind: ImportKind, user: string): number | null | Response {
  const raw = new URL(request.url).searchParams.get('job_id');
  if (!raw) return null;
  const job = s.jobs.find((j) => j.id === Number(raw));
  if (!job || job.projectId !== pid) return json({ detail: `找不到匯入工作 ${raw}` }, 404);
  if (job.created_by !== user) return json({ detail: '只能接續自己建立的匯入工作' }, 403);
  if (job.kind !== kind) return json({ detail: `匯入工作 ${raw} 不是這種檔案的匯入（${job.kind}），請不要帶 job_id 重新上傳` }, 409);
  return job.id;
}

function jobOut(job: State['jobs'][number], withFiles: boolean): ImportJob {
  const { projectId: _pid, files, ...rest } = job;
  return withFiles ? { ...rest, files } : rest;
}

function indexDicom(s: State, pid: number, info: DicomInfo, sourcePath: string, actor = 'system'): ImportFileResult {
  if (s.instances.some((i) => i.projectId === pid && i.sop === info.sop)) {
    return { filename: sourcePath, status: 'duplicate', reason: `SOP Instance UID ${info.sop} 已匯入` };
  }
  const list = allowed(s, pid);
  const accession = info.accession.trim();
  const outside = list.size > 0 && !list.has(accession);
  if (outside && !accession) {
    return { filename: sourcePath, status: 'failed', reason: '本專案設有檢查編號（Accession）清單，這張影像沒有檢查編號，無法送審；請洽系統管理者' };
  }
  s.instances.push({ ...info, projectId: pid, sourcePath });
  if (outside) {
    ensurePending(s, pid, accession, actor);
    return { filename: sourcePath, status: 'pending', reason: `檢查編號（Accession）${accession} 不在本專案清單內，已送計畫主持人／管理者審核；通過後才會出現在影像清單` };
  }
  return { filename: sourcePath, status: 'imported', reason: '' };
}

// ---------- Accession 審核（platform/api/app/imaging/reviews.py） ----------

/** 與 reviews.allowlist_impact／sync_with_allowlist 同規則 */
function allowlistImpact(s: State, pid: number, current: string[], wanted: string[]) {
  const counts = new Map<string, { studies: Set<string>; instances: number }>();
  for (const i of s.instances.filter((x) => x.projectId === pid)) {
    const c = counts.get(i.accession) ?? { studies: new Set<string>(), instances: 0 };
    c.studies.add(i.study);
    c.instances += 1;
    counts.set(i.accession, c);
  }
  const visible = (a: string, lst: string[]) => lst.length === 0 || (a !== '' && lst.includes(a));
  const sum = (accs: string[]) => ({
    accessions: accs,
    studies: accs.reduce((n, a) => n + (counts.get(a)?.studies.size ?? 0), 0),
    instances: accs.reduce((n, a) => n + (counts.get(a)?.instances ?? 0), 0),
  });
  const hidden = [...counts.keys()].filter((a) => a && visible(a, current) && !visible(a, wanted)).sort();
  const pending = (s.reviews ?? []).filter((r) => r.projectId === pid && r.status === 'pending').map((r) => r.accession_number);
  const released = [...new Set(pending)].filter((a) => visible(a, wanted)).sort();
  const blank = wanted.length && !current.length ? counts.get('') : undefined;
  return {
    hidden: sum(hidden),
    blank: { studies: blank?.studies.size ?? 0, instances: blank?.instances ?? 0 },
    released: sum(released),
  };
}


const REVIEW_LABELS: Record<ReviewStatus, string> = { pending: '審核中', approved: '審核通過', rejected: '已駁回' };

function ensurePending(s: State, pid: number, accession: string, actor: string): void {
  s.reviews ??= [];
  if (s.reviews.some((r) => r.projectId === pid && r.accession_number === accession && r.status === 'pending')) return;
  s.nextReviewId ??= 1;
  s.reviews.push({
    id: s.nextReviewId++,
    projectId: pid,
    accession_number: accession,
    status: 'pending',
    requested_by: actor,
    requested_at: isoNow(),
    reviewed_by: null,
    reviewed_at: null,
    note: '',
  });
}

function reviewSummary(s: State, pid: number, accession: string): Pick<AccessionReview, 'studies' | 'instances'> {
  const rows = s.instances.filter((i) => i.projectId === pid && i.accession === accession);
  const byStudy = new Map<string, StoredInstance[]>();
  for (const r of rows) byStudy.set(r.study, [...(byStudy.get(r.study) ?? []), r]);
  const studies = [...byStudy.values()].map((list) => ({
    study_instance_uid: list[0].study,
    patient_id: list[0].patientId,
    study_date: list[0].date,
    study_description: list[0].studyDescription,
    modalities: [...new Set(list.map((x) => x.modality).filter(Boolean))].sort(),
    instances: list.length,
  }));
  return { studies, instances: rows.length };
}

function reviewOut(s: State, r: NonNullable<State['reviews']>[number]): AccessionReview {
  const { projectId, snapshot, ...rest } = r;
  const summary = r.status === 'pending' ? reviewSummary(s, projectId, r.accession_number) : (snapshot ?? { studies: [], instances: 0 });
  return { ...rest, status_label: REVIEW_LABELS[r.status], ...summary };
}

function isReviewer(user: { id: number; account_type: string }, pid: number): boolean {
  if (user.account_type === 'admin') return true;
  return mockDb().memberships.some((m) => m.project_id === pid && m.user_id === user.id && m.role === 'principal_investigator');
}

function pendingReview(request: Request, params: Record<string, unknown>) {
  const ctx = requireProject(request, params.pid, 'project');
  if (ctx instanceof Response) return ctx;
  if (!isReviewer(ctx.user, ctx.project.id)) return detail(403, '只有本專案的計畫主持人或系統管理者可以審核');
  const s = state();
  const r = (s.reviews ?? []).find((x) => x.id === Number(params.rid) && x.projectId === ctx.project.id);
  if (!r) return detail(404, `找不到審核紀錄 ${String(params.rid)}`);
  if (r.status !== 'pending') return detail(409, `這筆已經是「${REVIEW_LABELS[r.status]}」，不能再審核`);
  return { ctx, s, r };
}

async function uploaded(request: Request): Promise<{ name: string; bytes: Uint8Array }[] | Response> {
  let form: FormData;
  try {
    form = await request.formData();
  } catch {
    return json({ detail: [{ type: 'missing', loc: ['body', 'files'], msg: 'Field required', input: null }] }, 422);
  }
  const files = form.getAll('files').filter((f): f is File => typeof f !== 'string');
  if (files.length === 0) {
    return json({ detail: [{ type: 'missing', loc: ['body', 'files'], msg: 'Field required', input: null }] }, 422);
  }
  return Promise.all(files.map(async (f) => ({ name: f.name, bytes: new Uint8Array(await f.arrayBuffer()) })));
}

const QUERY_KEYS = ['AccessionNumber', 'Modality', 'PatientID', 'PatientSex', 'StudyDate', 'StudyDescription', 'StudyInstanceUID'];

function wildcard(pattern: string): RegExp {
  const escaped = pattern.toUpperCase().replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.');
  return new RegExp(`^${escaped}$`);
}

function matches(value: string, pattern: string, key: string): boolean {
  if (!pattern) return true;
  if (key === 'StudyDate' && pattern.includes('-')) {
    const [lo, hi] = pattern.split('-', 2);
    return (!lo || value >= lo) && (!hi || value <= hi);
  }
  if (key === 'Modality') return value.toUpperCase().split('\\').includes(pattern.toUpperCase());
  return wildcard(pattern).test(value.toUpperCase());
}

function pacsFind(s: State, query: Record<string, string>): PacsAnswer[] {
  const byStudy = new Map<string, DicomInfo[]>();
  for (const d of s.pacs) byStudy.set(d.study, [...(byStudy.get(d.study) ?? []), d]);
  const answers = [...byStudy.values()].map((rows) => {
    const mods = [...new Set(rows.map((r) => r.modality))].sort().join('\\');
    return {
      StudyInstanceUID: rows[0].study,
      AccessionNumber: rows[0].accession,
      PatientID: rows[0].patientId,
      PatientSex: rows[0].sex,
      StudyDate: rows[0].date,
      StudyDescription: rows[0].studyDescription,
      ModalitiesInStudy: mods,
      Modality: mods,
      NumberOfStudyRelatedSeries: String(new Set(rows.map((r) => r.series)).size),
      NumberOfStudyRelatedInstances: String(rows.length),
    };
  });
  return answers
    .filter((a) => Object.entries(query).every(([k, v]) => matches(String(a[k as keyof PacsAnswer] ?? ''), v, k)))
    .sort((a, b) => a.StudyInstanceUID.localeCompare(b.StudyInstanceUID));
}

const BASE = `${API}/projects/:pid/imaging`;

function deleteSelection(s: State, pid: number, t: DeleteTarget): { rows: StoredInstance[]; impact: DeleteImpact } | Response {
  const study = studiesOf(s, pid).find((x) => x.study_instance_uid === t.study_instance_uid);
  if (!study) return detail(404, '找不到研究，或不在本專案的檢查編號（Accession）清單內');
  const inStudy = s.instances.filter((x) => x.projectId === pid && x.study === t.study_instance_uid);
  let rows = t.series_instance_uid ? inStudy.filter((x) => x.series === t.series_instance_uid) : inStudy;
  if (t.series_instance_uid && !rows.length) return detail(404, `研究裡找不到序列 ${t.series_instance_uid}`);
  if (t.sop_instance_uids) rows = rows.filter((x) => t.sop_instance_uids!.includes(x.sop));
  const seriesIds = [...new Set(inStudy.map((x) => x.series))];
  const emptied = seriesIds.filter((se) => inStudy.filter((x) => x.series === se).every((x) => rows.includes(x)));
  return {
    rows,
    impact: {
      level: t.sop_instance_uids ? 'instances' : t.series_instance_uid ? 'series' : 'study',
      study: { study_instance_uid: study.study_instance_uid, accession_number: study.accession_number ?? '', patient_id: study.patient_id ?? '',
        study_date: study.study_date ?? '', study_description: study.study_description ?? '' },
      series_instance_uid: t.series_instance_uid ?? null,
      counts: { studies: rows.length === inStudy.length ? 1 : 0, series: emptied.length, instances: rows.length },
      annotations: { total: 0, by_status: {} }, label_datasets: [], training_runs: [], preparing_runs: [], autolabel_pending: 0,
      requires_acknowledgement: false, blocked: false, blocked_reason: '',
    },
  };
}

const MOCK_IMPORTER = { version: '0.1.0', filename: 'ai-platform-importer-0.1.0.zip', sha256: '0'.repeat(64) };
const MOCK_IMPORTER_ZIP = new Uint8Array([0x50, 0x4b, 0x05, 0x06, ...new Array<number>(18).fill(0)]);
const DATE = /^(\d{8})$|^(\d{8})?-(\d{8})?$/;
const like = (value: string | null, needle: string) => (value ?? '').toUpperCase().includes(needle.trim().toUpperCase());

const FILTER_KEYS = ['modality', 'patient_sex', 'study_description', 'study_date', 'series_description', 'accession_number', 'patient_id'] as const;

/** 研究列表的五個篩選條件（資料範圍存的也是同樣的 key） */
function filterStudies(input: Study[], f: ScopeFilters): Study[] | Response {
  let list = input;
  const modality = f.modality;
  const sex = f.patient_sex;
  const studyDescription = f.study_description;
  const seriesDescription = f.series_description;
  const date = f.study_date;
  const accession = f.accession_number;
  if (accession) list = list.filter((st) => like(st.accession_number, accession));
  if (f.patient_id) list = list.filter((st) => like(st.patient_id, f.patient_id!));
  if (modality) list = list.filter((st) => st.series.some((x) => (x.modality ?? '').toUpperCase() === modality.trim().toUpperCase()));
  if (sex) list = list.filter((st) => (st.patient_sex ?? '').toUpperCase() === sex.trim().toUpperCase());
  if (studyDescription) list = list.filter((st) => like(st.study_description, studyDescription));
  if (seriesDescription) list = list.filter((st) => st.series.some((x) => like(x.series_description, seriesDescription)));
  if (date) {
    const hit = DATE.exec(date.trim());
    if (!hit) return detail(422, 'study_date 格式需為 YYYYMMDD 或 YYYYMMDD-YYYYMMDD');
    if (hit[1]) list = list.filter((st) => st.study_date === hit[1]);
    else {
      if (hit[2]) list = list.filter((st) => (st.study_date ?? '') >= hit[2]);
      if (hit[3]) list = list.filter((st) => (st.study_date ?? '') <= hit[3]);
    }
  }
  return list;
}

function scopesOf(s: State, pid: number) {
  s.scopes ??= [];
  return s.scopes.filter((x) => x.projectId === pid);
}

function scopeOut(s: State, scope: NonNullable<State['scopes']>[number]): Scope {
  const hit = filterStudies(studiesOf(s, scope.projectId), scope.filters);
  const { projectId: _p, ...rest } = scope;
  return { ...rest, study_count: hit instanceof Response ? 0 : hit.length };
}

/** body.filters 只留研究列表認得的 key、字串值 */
function cleanFilters(raw: unknown): ScopeFilters {
  const src = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  return Object.fromEntries(FILTER_KEYS.filter((k) => typeof src[k] === 'string' && (src[k] as string).trim()).map((k) => [k, (src[k] as string).trim()]));
}

/** 模擬縮圖：黑底、兩個灰色橢圓（像胸部切面），只給畫面示意 */
const THUMBNAIL_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" width="128" height="128" viewBox="0 0 128 128">' +
  '<rect width="128" height="128" fill="black"/><ellipse cx="64" cy="64" rx="54" ry="44" fill="gray"/>' +
  '<ellipse cx="44" cy="62" rx="18" ry="28" fill="black"/><ellipse cx="84" cy="62" rx="18" ry="28" fill="black"/>' +
  '<circle cx="64" cy="70" r="8" fill="white"/></svg>';

const MOCK_CA_SHA256 = 'D8:C0:86:27:18:18:F8:75:5D:09:79:7B:E8:75:A8:D2:F0:20:0A:38:0A:7C:B7:45:B3:69:99:C2:1D:B8:5D:0E';
const MOCK_CA_PEM = '-----BEGIN CERTIFICATE-----\nTU9DSw==\n-----END CERTIFICATE-----\n';

/** 與後端相同：批次匯入程式只給 Admin 或在任一專案擔任資訊助理的帳號 */
function itStaff(request: Request) {
  const u = authUser(request);
  if (u instanceof Response) return u;
  const db = mockDb();
  const ok = u.account_type === 'admin' || db.memberships.some((m) => m.user_id === u.id && m.role === 'coder_assistant');
  return ok ? u : detail(403, '批次匯入程式只提供資訊人員（Admin 或專案的資訊助理）下載');
}

export const imagingHandlers = [
  // 下載批次匯入程式（API 映像建置時打包；見 platform/api/app/routers/tools.py）
  http.get(`${API}/tools/importer`, ({ request }) => {
    const u = itStaff(request);
    if (u instanceof Response) return u;
    return json({ available: true, ...MOCK_IMPORTER, size: MOCK_IMPORTER_ZIP.length, readme: '# 批次匯入程式（importer）\n\n開發用模擬說明。' });
  }),
  http.get(`${API}/tools/importer/download`, ({ request }) => {
    const u = itStaff(request);
    if (u instanceof Response) return u;
    return new HttpResponse(MOCK_IMPORTER_ZIP, {
      headers: { 'Content-Type': 'application/zip', 'Content-Disposition': `attachment; filename="${MOCK_IMPORTER.filename}"` },
    });
  }),

  // 院內 CA 憑證：公開、不需登入（platform/api/app/routers/tools.py）
  http.get(`${API}/tools/ca-cert`, () =>
    json({ available: true, filename: 'ca.crt', sha256: MOCK_CA_SHA256, subject: 'CN=AI Platform Internal CA,O=Mock', not_after: '2036-11-11T07:51:21+00:00', count: 1 }),
  ),
  http.get(`${API}/tools/ca-cert/download`, () =>
    new HttpResponse(MOCK_CA_PEM, {
      headers: { 'Content-Type': 'application/x-x509-ca-cert', 'Content-Disposition': 'attachment; filename="ca.crt"' },
    }),
  ),

  // 上傳前預檢（只讀檔頭、不存資料）：platform/api/app/imaging/preflight.py
  http.post(`${BASE}/import/preflight`, async ({ request, params }) => {
    const ctx = requireProject(request, params.pid, 'labeling');
    if (ctx instanceof Response) return ctx;
    const form = await request.formData();
    const parts = form.getAll('files').filter((f): f is File => typeof f !== 'string');
    const sizes = JSON.parse(String(form.get('sizes') ?? '[]')) as (number | null)[];
    const s = state();
    const list = allowed(s, ctx.project.id);
    const files: PreflightFile[] = [];
    for (const [i, f] of parts.entries()) {
      const name = f.name;
      const bytes = new Uint8Array(await f.arrayBuffer());
      const skip = skipReason(name);
      if (skip) {
        files.push({ name, size: sizes[i] ?? null, kind: 'skip', status: 'skip', reason: skip });
        continue;
      }
      if (endpointOfName(name) === 'dicom') {
        try {
          const d = parseDicom(bytes);
          const base: PreflightFile = {
            name, size: sizes[i] ?? null, kind: 'dicom', status: 'new', patient_id: d.patientId, accession_number: d.accession,
            study_instance_uid: d.study, series_instance_uid: d.series, sop_instance_uid: d.sop, modality: d.modality,
            study_date: d.date, study_description: d.studyDescription, series_description: d.seriesDescription,
          };
          if (s.instances.some((x) => x.projectId === ctx.project.id && x.sop === d.sop)) {
            Object.assign(base, { status: 'duplicate', reason: '這張影像（SOP Instance UID）已在專案裡，預設不再上傳' });
          } else if (list.size && !d.accession.trim()) {
            Object.assign(base, { status: 'invalid_accession', reason: '本專案設有檢查編號（Accession）清單，這張影像沒有檢查編號，上傳會列為失敗' });
          } else if (list.size && !list.has(d.accession.trim())) {
            Object.assign(base, { status: 'pending_review', reason: `檢查編號（Accession）${d.accession} 不在本專案清單內，上傳後要等計畫主持人或系統管理者審核` });
          }
          files.push(base);
        } catch {
          files.push({ name, size: sizes[i] ?? null, kind: 'dicom', status: 'unreadable', reason: '讀不到 DICOM 檔頭（不是 DICOM 或檔案損壞），上傳會列為失敗' });
        }
        continue;
      }
      try {
        const parsed = parseOther(name, bytes);
        const base = name.split('/').pop()!;
        const entry: PreflightFile = { name, size: sizes[i] ?? null, kind: parsed.format as PreflightFile['kind'], status: 'new', role: parsed.role as 'image' | 'label', case: parsed.case };
        if (s.files.some((x) => x.projectId === ctx.project.id && x.filename === base)) {
          Object.assign(entry, { status: 'duplicate', reason: '專案裡已有同名檔案；內容相同會略過，不同會列為失敗' });
        }
        if (parsed.format === 'makesense') {
          const names = (parsed.meta as { file_names: string[] }).file_names;
          const paths = s.instances.filter((x) => x.projectId === ctx.project.id).map((x) => x.sourcePath);
          entry.file_names = names;
          entry.matched_in_project = names.filter((fn) => paths.some((p) => p === fn || p.endsWith(`/${fn}`)));
        } else if (parsed.role === 'label') {
          entry.image_in_project = s.files.some((x) => x.projectId === ctx.project.id && x.role === 'image' && x.format === parsed.format && x.case === parsed.case);
        }
        files.push(entry);
      } catch (e) {
        files.push({ name, size: sizes[i] ?? null, kind: 'makesense', status: 'unreadable', reason: e instanceof Error ? e.message : String(e) });
      }
    }
    const out: PreflightResponse = { files, accession_list: list.size > 0 };
    return json(out);
  }),

  http.post(`${BASE}/dicom`, async ({ request, params }) => {
    const ctx = requireProject(request, params.pid, 'labeling');
    if (ctx instanceof Response) return ctx;
    const items = await uploaded(request);
    if (items instanceof Response) return items;
    const s = state();
    const target = appendTarget(s, request, ctx.project.id, 'dicom', ctx.user.username);
    if (target instanceof Response) return target;
    const results = items.map(({ name, bytes }): ImportFileResult => {
      const ext = /\.[^./]+$/.exec(name.toLowerCase())?.[0] ?? '';
      if (!['', '.dcm', '.dicom', '.ima'].includes(ext)) {
        return { filename: name, status: 'failed', reason: `副檔名 ${ext} 不是 DICOM（可用 .dcm 或無副檔名）` };
      }
      try {
        return indexDicom(s, ctx.project.id, parseDicom(bytes), name, ctx.user.username);
      } catch (e) {
        return { filename: name, status: 'failed', reason: e instanceof Error ? e.message : String(e) };
      }
    });
    return json(finishJob(s, ctx.project.id, 'dicom', ctx.user.username, results, sourceOf(request), target), 201);
  }),

  http.post(`${BASE}/files`, async ({ request, params }) => {
    const ctx = requireProject(request, params.pid, 'labeling');
    if (ctx instanceof Response) return ctx;
    const items = await uploaded(request);
    if (items instanceof Response) return items;
    const s = state();
    const target = appendTarget(s, request, ctx.project.id, 'files', ctx.user.username);
    if (target instanceof Response) return target;
    const results: ImportFileResult[] = [];
    for (const { name, bytes } of items) {
      try {
        const parsed = parseOther(name, bytes);
        const d = await digest(bytes);
        const base = name.split('/').pop()!;
        if (s.files.some((f) => f.projectId === ctx.project.id && f.filename === base && f.digest === d)) {
          results.push({ filename: name, status: 'duplicate', reason: '相同內容的檔案已匯入' });
          continue;
        }
        s.files.push({
          id: s.nextFileId++,
          filename: base,
          ...parsed,
          pairing: parsed.role === 'image' ? 'n/a' : 'unpaired',
          pairing_note: '',
          paired_sop_instance_uids: [],
          projectId: ctx.project.id,
          digest: d,
          pairedFileId: null,
        });
        results.push({ filename: name, status: 'imported', reason: '' });
      } catch (e) {
        results.push({ filename: name, status: 'failed', reason: e instanceof Error ? e.message : String(e) });
      }
    }
    return json(finishJob(s, ctx.project.id, 'files', ctx.user.username, results, sourceOf(request), target), 201);
  }),

  http.get(`${BASE}/files`, ({ request, params }) => {
    const ctx = requireProject(request, params.pid, 'project');
    if (ctx instanceof Response) return ctx;
    const s = state();
    const files = s.files.filter((f) => f.projectId === ctx.project.id);
    const pairedStudies = (sops: string[]): PairedStudy[] => {
      const byStudy = new Map<string, PairedStudy>();
      for (const sop of sops) {
        const i = s.instances.find((x) => x.projectId === ctx.project.id && x.sop === sop);
        if (!i) continue;
        const st = byStudy.get(i.study) ?? {
          study_instance_uid: i.study,
          accession_number: i.accession,
          study_description: i.studyDescription,
          instances: 0,
        };
        st.instances += 1;
        byStudy.set(i.study, st);
      }
      return [...byStudy.values()].sort((a, b) => a.accession_number.localeCompare(b.accession_number));
    };
    return json(
      files.map(({ projectId: _p, digest: _d, pairedFileId, ...f }) => ({
        ...f,
        paired_image: pairedFileId ? (files.find((x) => x.id === pairedFileId)?.filename ?? null) : null,
        paired_studies: pairedStudies(f.paired_sop_instance_uids),
      })),
    );
  }),

  // 「檢視」：NIfTI／ITK 切面（模擬資料：漸層影像、中央方塊標註）；makesense 方框對到 DICOM
  http.get(`${BASE}/files/:fid/view`, ({ request, params }) => {
    const ctx = requireProject(request, params.pid, 'project');
    if (ctx instanceof Response) return ctx;
    const s = state();
    const files = s.files.filter((f) => f.projectId === ctx.project.id);
    const f = files.find((x) => x.id === Number(params.fid));
    if (!f) return detail(404, `找不到檔案 ${String(params.fid)}`);
    const out = { id: f.id, filename: f.filename, format: f.format, role: f.role };
    if (f.format === 'makesense') {
      const names = Array.isArray(f.meta.file_names) ? (f.meta.file_names as string[]) : [];
      return json({
        ...out,
        categories: ['nodule'],
        images: names.map((name) => {
          const i = s.instances.find((x) => x.projectId === ctx.project.id && (x.sourcePath === name || x.sourcePath.endsWith(`/${name}`)));
          return {
            file_name: name,
            width: null,
            height: null,
            boxes: [{ label: 'nodule', box: [1, 1, 3, 3] }],
            study_instance_uid: i?.study ?? null,
            series_instance_uid: i?.series ?? null,
            sop_instance_uid: i?.sop ?? null,
            accession_number: i?.accession ?? null,
            note: i ? '' : '找不到對應的 DICOM 影像',
          };
        }),
      });
    }
    const image = f.role === 'image' ? f : files.find((x) => x.id === f.pairedFileId);
    if (!image) return detail(409, '這個標註還沒有配對到影像，請先匯入同一個 case 的影像');
    const labels = files.filter((x) => x.role === 'label' && x.pairedFileId === image.id);
    const [columns, rows, slices] = (Array.isArray(image.meta.dims) ? (image.meta.dims as number[]) : [4, 4, 2]).concat(1);
    return json({
      ...out,
      image: { id: image.id, filename: image.filename },
      labels: labels.map((l) => ({ id: l.id, filename: l.filename })),
      label_id: f.role === 'label' ? f.id : (labels[0]?.id ?? null),
      slices,
      rows,
      columns,
      window: { center: 50, width: 100 },
    });
  }),

  http.get(`${BASE}/files/:fid/slices/:index`, ({ request, params }) => {
    const ctx = requireProject(request, params.pid, 'project');
    if (ctx instanceof Response) return ctx;
    const f = state().files.find((x) => x.projectId === ctx.project.id && x.id === Number(params.fid));
    if (!f || f.role !== 'image') return detail(404, `找不到檔案 ${String(params.fid)}`);
    const [columns, rows, slices] = (Array.isArray(f.meta.dims) ? (f.meta.dims as number[]) : [4, 4, 2]).concat(1);
    const index = Number(params.index);
    if (!(index >= 0 && index < slices)) return detail(404, `切面 ${index + 1} 超出範圍（共 ${slices} 張）`);
    const pixels = new Int16Array(rows * columns).map((_, i) => Math.round((100 * (i % columns)) / Math.max(1, columns - 1)));
    const labelId = new URL(request.url).searchParams.get('label_id');
    const mask = new Uint8Array(rows * columns).map((_, i) => {
      const x = i % columns;
      const y = Math.floor(i / columns);
      return x >= columns / 4 && x < (3 * columns) / 4 && y >= rows / 4 && y < (3 * rows) / 4 ? 1 : 0;
    });
    const b64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes));
    return json({
      index,
      pixels: b64(new Uint8Array(pixels.buffer)),
      slope: 1,
      intercept: 0,
      mask: labelId ? b64(mask) : null,
      label_values: labelId ? [1] : [],
    });
  }),

  http.get(`${BASE}/jobs`, ({ request, params }) => {
    const ctx = requireProject(request, params.pid, 'project');
    if (ctx instanceof Response) return ctx;
    const jobs = state().jobs.filter((j) => j.projectId === ctx.project.id);
    return json(jobs.map((j) => jobOut(j, false)).sort((a, b) => b.id - a.id));
  }),

  http.get(`${BASE}/jobs/:jid`, ({ request, params }) => {
    const ctx = requireProject(request, params.pid, 'project');
    if (ctx instanceof Response) return ctx;
    const job = state().jobs.find((j) => j.id === Number(params.jid) && j.projectId === ctx.project.id);
    return job ? json(jobOut(job, true)) : detail(404, `找不到匯入工作 ${params.jid}`);
  }),

  http.get(`${BASE}/studies`, ({ request, params }) => {
    const ctx = requireProject(request, params.pid, 'project');
    if (ctx instanceof Response) return ctx;
    const q = new URL(request.url).searchParams;
    let list = studiesOf(state(), ctx.project.id);
    const scopeId = q.get('scope_id');
    if (scopeId) {
      const scope = scopesOf(state(), ctx.project.id).find((x) => x.id === Number(scopeId));
      if (!scope) return detail(404, `找不到資料範圍 ${scopeId}`);
      const scoped = filterStudies(list, scope.filters);
      if (scoped instanceof Response) return scoped;
      list = scoped;
    }
    const filtered = filterStudies(list, Object.fromEntries(FILTER_KEYS.map((k) => [k, q.get(k) ?? ''])));
    if (filtered instanceof Response) return filtered;
    list = filtered;
    if (!q.has('limit')) return json(list); // 不帶 limit：完整陣列（既有行為）
    const limit = Number(q.get('limit'));
    const offset = Number(q.get('offset') ?? 0);
    if (!Number.isInteger(limit) || limit < 1 || limit > 500) return validation('limit', 'Input should be between 1 and 500', 'less_than_equal', q.get('limit'));
    if (!Number.isInteger(offset) || offset < 0) return validation('offset', 'Input should be >= 0', 'greater_than_equal', q.get('offset'));
    return json({ items: list.slice(offset, offset + limit), total: list.length, offset, limit });
  }),

  http.get(`${BASE}/scopes`, ({ request, params }) => {
    const ctx = requireProject(request, params.pid, 'project');
    if (ctx instanceof Response) return ctx;
    const s = state();
    return json(scopesOf(s, ctx.project.id).map((x) => scopeOut(s, x)));
  }),

  http.post(`${BASE}/scopes`, async ({ request, params }) => {
    const ctx = requireProject(request, params.pid, 'labeling');
    if (ctx instanceof Response) return ctx;
    const b = await jsonBody(request);
    const name = typeof b.name === 'string' ? b.name.trim() : '';
    if (!name) return validation('name', 'String should have at least 1 character', 'string_too_short', b.name ?? null);
    const s = state();
    if (scopesOf(s, ctx.project.id).some((x) => x.name === name)) return detail(409, `已有名為「${name}」的資料範圍`);
    s.nextScopeId ??= 1;
    const scope = { id: s.nextScopeId++, projectId: ctx.project.id, name, filters: cleanFilters(b.filters), created_by: ctx.user.username, created_at: isoNow() };
    s.scopes!.push(scope);
    return json(scopeOut(s, scope), 201);
  }),

  http.put(`${BASE}/scopes/:sid`, async ({ request, params }) => {
    const ctx = requireProject(request, params.pid, 'labeling');
    if (ctx instanceof Response) return ctx;
    const s = state();
    const scope = scopesOf(s, ctx.project.id).find((x) => x.id === Number(params.sid));
    if (!scope) return detail(404, `找不到資料範圍 ${params.sid}`);
    const b = await jsonBody(request);
    if (typeof b.name === 'string' && b.name.trim()) scope.name = b.name.trim();
    if (b.filters !== undefined) scope.filters = cleanFilters(b.filters);
    return json(scopeOut(s, scope));
  }),

  http.delete(`${BASE}/scopes/:sid`, ({ request, params }) => {
    const ctx = requireProject(request, params.pid, 'labeling');
    if (ctx instanceof Response) return ctx;
    const s = state();
    const scope = scopesOf(s, ctx.project.id).find((x) => x.id === Number(params.sid));
    if (!scope) return detail(404, `找不到資料範圍 ${params.sid}`);
    s.scopes = s.scopes!.filter((x) => x !== scope);
    return new Response(null, { status: 204 });
  }),

  // 刪除已匯入的影像（platform/api/app/imaging/deletion.py）：mock 沒有標註與訓練引用，只算筆數
  http.post(`${BASE}/delete/impact`, async ({ request, params }) => {
    const ctx = requireProject(request, params.pid, 'labeling');
    if (ctx instanceof Response) return ctx;
    const body = (await jsonBody(request)) as unknown as DeleteTarget;
    const found = deleteSelection(state(), ctx.project.id, body);
    return found instanceof Response ? found : json(found.impact);
  }),

  http.post(`${BASE}/delete`, async ({ request, params }) => {
    const ctx = requireProject(request, params.pid, 'labeling');
    if (ctx instanceof Response) return ctx;
    const body = (await jsonBody(request)) as unknown as DeleteTarget;
    const s = state();
    const found = deleteSelection(s, ctx.project.id, body);
    if (found instanceof Response) return found;
    s.instances = s.instances.filter((x) => !found.rows.includes(x));
    return json({ ...found.impact, annotations_deleted: 0, autolabel_cancelled: 0, makesense_unpaired: 0, pending_reviews_removed: 0,
      node: { deleted: found.rows.length, failed: 0, deferred: 0, kept_shared: 0 } });
  }),

  http.get(`${BASE}/studies/:uid/series/:series/instances`, ({ request, params }) => {
    const ctx = requireProject(request, params.pid, 'labeling');
    if (ctx instanceof Response) return ctx;
    const q = new URL(request.url).searchParams;
    const offset = Number(q.get('offset') ?? 0);
    const limit = Number(q.get('limit') ?? 100);
    const rows = state().instances.filter((x) => x.projectId === ctx.project.id && x.study === params.uid && x.series === params.series);
    if (!rows.length) return detail(404, `研究裡找不到序列 ${String(params.series)}`);
    return json({ total: rows.length, offset, limit,
      items: rows.slice(offset, offset + limit).map((r, n) => ({ sop_instance_uid: r.sop, source_path: r.sourcePath, position: offset + n + 1 })) });
  }),

  http.delete(`${BASE}/files/:fid`, ({ request, params }) => {
    const ctx = requireProject(request, params.pid, 'labeling');
    if (ctx instanceof Response) return ctx;
    const s = state();
    const f = s.files.find((x) => x.projectId === ctx.project.id && x.id === Number(params.fid));
    if (!f) return detail(404, `找不到檔案 ${String(params.fid)}`);
    s.files = s.files.filter((x) => x !== f);
    for (const label of s.files.filter((x) => x.pairedFileId === f.id)) {
      Object.assign(label, { pairedFileId: null, pairing: 'unpaired', pairing_note: '對應的影像已刪除' });
    }
    return json({ id: f.id, filename: f.filename, unpaired_labels: 0, object_deleted: true });
  }),

  http.get(`${BASE}/studies/:uid`, ({ request, params }) => {
    const ctx = requireProject(request, params.pid, 'project');
    if (ctx instanceof Response) return ctx;
    const study = studiesOf(state(), ctx.project.id).find((st) => st.study_instance_uid === params.uid);
    return study ? json(study) : detail(404, '找不到研究，或不在本專案的檢查編號（Accession）清單內');
  }),

  // DICOMweb 代理的序列縮圖（Gateway 的 .../series/{series}/thumbnail）：回一張合成的灰階圖
  http.get('*/dicomweb/projects/:pid/studies/:study/series/:series/thumbnail', ({ request, params }) => {
    const ctx = requireProject(request, params.pid, 'project');
    if (ctx instanceof Response) return ctx;
    const known = studiesOf(state(), ctx.project.id).some((st) => st.study_instance_uid === params.study);
    if (!known) return detail(403, '研究不在本專案，或不在檢查編號（Accession）清單內');
    return new HttpResponse(THUMBNAIL_SVG, { headers: { 'Content-Type': 'image/svg+xml' } });
  }),

  http.get(`${BASE}/accession-allowlist`, ({ request, params }) => {
    const ctx = requireProject(request, params.pid, 'project');
    if (ctx instanceof Response) return ctx;
    return json({ accession_numbers: [...allowed(state(), ctx.project.id)].sort() });
  }),

  http.put(`${BASE}/accession-allowlist`, async ({ request, params }) => {
    const ctx = requireProject(request, params.pid, 'project');
    if (ctx instanceof Response) return ctx;
    if (ctx.user.account_type !== 'admin') return detail(403, '需要 Admin 權限才能設定檢查編號（Accession）清單');
    const b = await jsonBody(request);
    if (!Array.isArray(b.accession_numbers) || b.accession_numbers.some((x) => typeof x !== 'string')) {
      return json({ detail: [{ type: 'list_type', loc: ['body', 'accession_numbers'], msg: 'Input should be a valid list', input: null }] }, 422);
    }
    const wanted = [...new Set(b.accession_numbers as string[])].sort();
    const bad = wanted.filter((a) => !/^[A-Za-z0-9._-]{1,16}$/.test(a));
    if (bad.length) return detail(422, `檢查編號（Accession）格式錯誤：${bad.slice(0, 5).join(', ')}`);
    const s = state();
    state().allowlists[ctx.project.id] = wanted;
    if (wanted.length) {
      for (const a of new Set(s.instances.filter((i) => i.projectId === ctx.project.id).map((i) => i.accession))) {
        if (a && !wanted.includes(a)) ensurePending(s, ctx.project.id, a, ctx.user.username);
      }
    }
    for (const r of s.reviews ?? []) {
      if (r.projectId !== ctx.project.id || r.status !== 'pending' || (wanted.length && !wanted.includes(r.accession_number))) continue;
      r.snapshot = reviewSummary(s, ctx.project.id, r.accession_number);
      Object.assign(r, { status: 'approved', reviewed_by: ctx.user.username, reviewed_at: isoNow() });
    }
    return json({ accession_numbers: wanted });
  }),

  http.post(`${BASE}/accession-allowlist/impact`, async ({ request, params }) => {
    const ctx = requireProject(request, params.pid, 'project');
    if (ctx instanceof Response) return ctx;
    if (ctx.user.account_type !== 'admin') return detail(403, '需要 Admin 權限才能設定檢查編號（Accession）清單');
    const b = await jsonBody(request);
    const wanted = [...new Set((b.accession_numbers as string[]) ?? [])];
    return json(allowlistImpact(state(), ctx.project.id, [...allowed(state(), ctx.project.id)], wanted));
  }),

  http.get(`${BASE}/accession-reviews`, ({ request, params }) => {
    const ctx = requireProject(request, params.pid, 'project');
    if (ctx instanceof Response) return ctx;
    const status = new URL(request.url).searchParams.get('status');
    if (status && !['pending', 'approved', 'rejected'].includes(status)) return detail(422, 'status 只能是 pending、approved、rejected');
    const s = state();
    const reviewer = isReviewer(ctx.user, ctx.project.id);
    const items = (s.reviews ?? [])
      .filter((r) => r.projectId === ctx.project.id && (reviewer || r.requested_by === ctx.user.username) && (!status || r.status === status))
      .sort((a, b) => b.id - a.id)
      .map((r) => reviewOut(s, r));
    return json({ can_review: reviewer, items });
  }),

  http.post(`${BASE}/accession-reviews/:rid/approve`, ({ request, params }) => {
    const found = pendingReview(request, params);
    if (found instanceof Response) return found;
    const { ctx, s, r } = found;
    r.snapshot = reviewSummary(s, ctx.project.id, r.accession_number);
    s.allowlists[ctx.project.id] = [...new Set([...(s.allowlists[ctx.project.id] ?? []), r.accession_number])].sort();
    Object.assign(r, { status: 'approved', reviewed_by: ctx.user.username, reviewed_at: isoNow() });
    return json(reviewOut(s, r));
  }),

  http.post(`${BASE}/accession-reviews/:rid/reject`, async ({ request, params }) => {
    const found = pendingReview(request, params);
    if (found instanceof Response) return found;
    const { ctx, s, r } = found;
    const note = String((await jsonBody(request)).note ?? '').trim();
    if (!note) return detail(422, '請填寫駁回原因');
    r.snapshot = reviewSummary(s, ctx.project.id, r.accession_number);
    s.instances = s.instances.filter((i) => !(i.projectId === ctx.project.id && i.accession === r.accession_number));
    Object.assign(r, { status: 'rejected', reviewed_by: ctx.user.username, reviewed_at: isoNow(), note: note.slice(0, 512) });
    return json(reviewOut(s, r));
  }),

  http.post(`${BASE}/pacs/query`, async ({ request, params }) => {
    const ctx = requireProject(request, params.pid, 'labeling');
    if (ctx instanceof Response) return ctx;
    const query = (await jsonBody(request)) as Record<string, string>;
    const unknown = Object.keys(query).filter((k) => !QUERY_KEYS.includes(k)).sort();
    if (unknown.length) return detail(422, `不支援的查詢欄位：${unknown.join(', ')}（可用 ${QUERY_KEYS.join(', ')}）`);
    const s = state();
    const list = allowed(s, ctx.project.id);
    return json(pacsFind(s, query).filter((a) => list.size === 0 || list.has(a.AccessionNumber ?? '')));
  }),

  http.post(`${BASE}/pacs/retrieve`, async ({ request, params }) => {
    const ctx = requireProject(request, params.pid, 'labeling');
    if (ctx instanceof Response) return ctx;
    const b = await jsonBody(request);
    const uid = typeof b.study_instance_uid === 'string' ? b.study_instance_uid : '';
    if (!/^[0-9]+(\.[0-9]+)*$/.test(uid) || uid.length > 64) return detail(422, 'Study Instance UID 格式錯誤');
    const s = state();
    const found = pacsFind(s, { StudyInstanceUID: uid });
    if (found.length === 0) return detail(404, `PACS 找不到研究 ${uid}`);
    const list = allowed(s, ctx.project.id);
    if (list.size > 0 && !list.has(found[0].AccessionNumber ?? '')) return detail(403, '此研究的 Accession 不在本專案清單內');
    const results = s.pacs
      .filter((d) => d.study === uid)
      .map((d, i) => indexDicom(s, ctx.project.id, d, `pacs/${uid}/${i + 1}`));
    return json(finishJob(s, ctx.project.id, 'pacs', ctx.user.username, results), 201);
  }),
];

/** Dashboard 模擬用：每個專案的影像研究數（以 Study Instance UID 去重）。 */
export function mockStudyCounts(): Map<number, number> {
  const seen = new Map<number, Set<string>>();
  for (const i of state().instances) {
    if (!seen.has(i.projectId)) seen.set(i.projectId, new Set());
    seen.get(i.projectId)!.add(i.study);
  }
  return new Map([...seen].map(([pid, set]) => [pid, set.size]));
}
