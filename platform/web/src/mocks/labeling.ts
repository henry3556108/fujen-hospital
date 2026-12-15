// MSW：影像標註（/api/projects/:pid/labels/*）、合成的專案範圍 DICOMweb。
// 「建立訓練任務」呼叫的訓練 API 由 mocks/training.ts 處理（與建模管理共用）。
// 路徑、狀態碼、錯誤訊息照 platform/api/app/labeling。只在 dev server 與單元測試使用。
//
// 標註資料存在 sessionStorage：同一個分頁重新載入後仍在（用來驗證「重新載入差異 0」），關閉分頁就消失。
import { http, HttpResponse, type JsonBodyType } from 'msw';
import type { Permission } from '../api/types';
import type {
  Annotation,
  AnnotationKind,
  AutolabelBatch,
  AutolabelBatchItem,
  AutolabelModel,
  AutolabelRun,
  CsvRowResult,
  DetectionPayload,
  LabelDataset,
  LabelDatasetItem,
  LabelDatasetVersion,
  LabelSummary,
  SegmentationPayload,
} from '../pages/labeling/types';
import { meFor, seedDb, type MockDb } from './data';

// 帳號與專案資料由 mocks/handlers.ts 持有；以函式注入，避免兩個模組互相 import
let mockDb: () => MockDb = (() => {
  const db = seedDb();
  return () => db;
})();

const STORE_KEY = '__AI_PLATFORM_MOCK_LABELING__';
const ROOT = '1.2.826.0.1.3680043.10.9999.42';
export const MOCK_STUDY_COUNT = 10;
export const MOCK_SLICES = 3;
export const MOCK_SIZE = 64;

export interface MockStudy {
  study_instance_uid: string;
  series_instance_uid: string;
  sop_instance_uids: string[];
  accession_number: string;
  patient_id: string;
  study_date: string;
  study_description: string;
  modality: string;
}

export const MOCK_STUDIES: MockStudy[] = Array.from({ length: MOCK_STUDY_COUNT }, (_, i) => {
  const no = i + 1;
  const ct = no % 2 === 1;
  return {
    study_instance_uid: `${ROOT}.1.${no}`,
    series_instance_uid: `${ROOT}.2.${no}.1`,
    sop_instance_uids: Array.from({ length: MOCK_SLICES }, (_, s) => `${ROOT}.3.${no}.${s + 1}`),
    accession_number: `ACC${String(no).padStart(4, '0')}`,
    patient_id: `SYN-42-${String(no).padStart(4, '0')}`, // 與 HL7／FHIR 測試資料同格式
    study_date: `2024${String(1 + (no % 12)).padStart(2, '0')}15`,
    study_description: ct ? 'CT CHEST WO CONTRAST' : 'MR BRAIN WWO CONTRAST',
    modality: ct ? 'CT' : 'MR',
  };
});

interface MockBatch extends AutolabelBatch {
  items: AutolabelBatchItem[];
}

interface State {
  annotations: Annotation[];
  runs: AutolabelRun[];
  batches?: MockBatch[];
  nextAnnotationId: number;
  nextRunId: number;
  autolabelOffline: boolean;
  datasets: MockLabelDataset[];
  nextDatasetId: number;
}

const fresh = (): State => ({
  annotations: [],
  runs: [],
  nextAnnotationId: 1,
  nextRunId: 1,
  autolabelOffline: false,
  datasets: [],
  nextDatasetId: 1,
});

let state: State | null = null;
let owner: MockDb | null = null;

function storage(): Storage | null {
  try {
    return typeof window !== 'undefined' ? window.sessionStorage : null;
  } catch {
    return null;
  }
}

function load(): State {
  // 單元測試每次 resetMockDb() 都會換一個 db 物件，標註資料跟著重來
  const db = mockDb();
  if (state && owner === db) return state;
  const firstLoad = owner === null;
  owner = db;
  state = fresh();
  if (firstLoad) {
    try {
      const raw = storage()?.getItem(STORE_KEY);
      if (raw) state = { ...fresh(), ...(JSON.parse(raw) as State) };
    } catch {
      state = fresh();
    }
  } else {
    storage()?.removeItem(STORE_KEY);
  }
  return state;
}

function save(): void {
  try {
    if (state) storage()?.setItem(STORE_KEY, JSON.stringify(state));
  } catch {
    /* 儲存空間不可用時只留在記憶體 */
  }
}

/** 測試用：直接看或改模擬狀態。 */
export function labelingMock(): State {
  return load();
}

const json = (body: unknown, status = 200) => HttpResponse.json(body as JsonBodyType, { status });
const detail = (status: number, message: string) => json({ detail: message }, status);

interface Ctx {
  username: string;
  projectId: number;
  /** Admin 或本專案計畫主持人（可還原別人的已取代草稿） */
  canManage: boolean;
}

function authorize(request: Request, pid: string | readonly string[] | undefined, permission: Permission): Ctx | Response {
  const auth = request.headers.get('authorization') ?? '';
  const m = /^bearer test-token:(.+)$/i.exec(auth);
  if (!auth) return detail(401, '未登入');
  if (!m) return detail(401, '登入已失效，請重新登入');
  const me = meFor(mockDb(), m[1]);
  if (!me) return detail(401, '帳號不存在或已停用');
  const projectId = Number(pid);
  const project = me.projects.find((p) => p.id === projectId);
  if (!project || !project.permissions.includes(permission)) {
    if (me.account_type === 'admin' && !project) return detail(404, `找不到專案 ${projectId}`);
    return json({ detail: { code: 'forbidden', permission, message: `你沒有 ${permission} 權限` } }, 403);
  }
  return { username: m[1], projectId, canManage: me.account_type === 'admin' || project.role === 'principal_investigator' };
}

/** 模擬資料只有 P1（專案 1）有影像。 */
function studiesOf(projectId: number): MockStudy[] {
  return projectId === 1 ? MOCK_STUDIES : [];
}

function findStudy(projectId: number, uid: string): MockStudy | undefined {
  return studiesOf(projectId).find((s) => s.study_instance_uid === uid);
}

// ---------- 標註內容驗證（精簡版，規則同 app/labeling/payloads.py） ----------

const isInt = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v);

function validate(kind: AnnotationKind, payload: unknown): string | null {
  if (!payload || typeof payload !== 'object') return '標註內容必須是物件';
  const p = payload as Record<string, unknown>;
  if (kind === 'classification') {
    return typeof p.label === 'string' && p.label.trim() ? null : '標籤不可空白';
  }
  const shape = p.shape;
  if (!Array.isArray(shape) || shape.length !== 2 || !shape.every((v) => isInt(v) && v >= 1)) {
    return 'shape 必須是 [高, 寬]，各為 1 到 4096 的整數';
  }
  const [height, width] = shape as [number, number];
  if (kind === 'detection') {
    const boxes = p.boxes;
    if (!Array.isArray(boxes) || boxes.length === 0) return 'boxes 至少要有一個框';
    for (const b of boxes as DetectionPayload['boxes']) {
      if (typeof b.label !== 'string' || !b.label.trim()) return '標籤不可空白';
      if (!Array.isArray(b.box) || b.box.length !== 4 || !b.box.every(isInt)) return 'box 必須是 4 個整數 [x1, y1, x2, y2]';
      const [x1, y1, x2, y2] = b.box;
      if (!(0 <= x1 && x1 < x2 && x2 <= width && 0 <= y1 && y1 < y2 && y2 <= height)) {
        return `框 ${JSON.stringify(b.box)} 超出影像範圍或大小為 0`;
      }
    }
    return null;
  }
  const seg = p as unknown as SegmentationPayload;
  if (!seg.label_names || seg.label_names.background !== 0) return 'label_names 必須包含 background＝0';
  if (!Array.isArray(seg.rle)) return 'rle 必須是 [標籤值, 長度] 的清單';
  const allowed = new Set(Object.values(seg.label_names));
  let total = 0;
  for (const pair of seg.rle) {
    if (!Array.isArray(pair) || pair.length !== 2 || !pair.every(isInt) || pair[1] <= 0) return 'rle 的每一段必須是 [標籤值, 長度]';
    if (!allowed.has(pair[0])) return `rle 出現 label_names 沒有的標籤值 ${pair[0]}`;
    total += pair[1];
  }
  return total === height * width ? null : `rle 長度總和 ${total} 與影像大小 ${height}×${width} 不符`;
}

function normalize(kind: AnnotationKind, payload: unknown): Annotation['payload'] {
  const p = payload as Record<string, unknown>;
  if (kind === 'classification') return { label: String(p.label).trim() };
  return JSON.parse(JSON.stringify(payload)) as Annotation['payload'];
}

function labelsOf(a: Annotation): string[] {
  if (a.kind === 'classification') return [(a.payload as { label: string }).label];
  if (a.kind === 'detection') return [...new Set((a.payload as DetectionPayload).boxes.map((b) => b.label))].sort();
  const seg = a.payload as SegmentationPayload;
  const used = new Set(seg.rle.map(([v]) => v));
  return Object.entries(seg.label_names)
    .filter(([, v]) => v !== 0 && used.has(v))
    .map(([k]) => k)
    .sort();
}

function summary(projectId: number): LabelSummary {
  const rows = load().annotations.filter((a) => a.project_id === projectId && a.status !== 'superseded');
  const kinds: AnnotationKind[] = ['classification', 'segmentation', 'detection'];
  const count = <K extends string>(keys: readonly K[], of: (a: Annotation) => string) =>
    Object.fromEntries(keys.map((k) => [k, rows.filter((a) => of(a) === k).length])) as Record<K, number>;
  const labels = Object.fromEntries(kinds.map((k) => [k, {} as Record<string, number>])) as LabelSummary['labels'];
  for (const a of rows) for (const l of labelsOf(a)) labels[a.kind][l] = (labels[a.kind][l] ?? 0) + 1;
  return {
    total: rows.length,
    rated: rows.filter((a) => a.rating !== null).length,
    by_kind: count(kinds, (a) => a.kind),
    by_source: count(['manual', 'csv', 'fhir', 'autolabel', 'dicom_seg'] as const, (a) => a.source),
    labels,
    pending:
      studiesOf(projectId).filter((s) => !rows.some((a) => a.study_instance_uid === s.study_instance_uid && a.status !== 'draft')).length +
      rows.filter((a) => a.status === 'draft').length,
    confirmed: studiesOf(projectId).filter((s) => rows.some((a) => a.study_instance_uid === s.study_instance_uid && a.status !== 'draft')).length,
    studies: studiesOf(projectId).map((s) => {
      const mine = rows.filter((a) => a.study_instance_uid === s.study_instance_uid);
      return {
        drafts: mine.filter((a) => a.status === 'draft').length,
        confirmed: mine.filter((a) => a.status !== 'draft').length,
        study_instance_uid: s.study_instance_uid,
        accession_number: s.accession_number,
        patient_id: s.patient_id,
        study_date: s.study_date,
        study_description: s.study_description,
        annotations: mine.length,
        by_kind: Object.fromEntries(kinds.map((k) => [k, mine.filter((a) => a.kind === k).length])) as Record<
          AnnotationKind,
          number
        >,
        classification_labels: [
          ...new Set(mine.filter((a) => a.kind === 'classification').map((a) => (a.payload as { label: string }).label)),
        ].sort(),
      };
    }),
  };
}

// ---------- 合成影像 ----------

function hash(text: string): number {
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 16777619);
  return h >>> 0;
}

/** 64×64、16 bit 的合成切面；存值＝HU + 1024（Rescale Intercept −1024）。 */
export function mockPixels(sop: string): Uint16Array {
  const n = MOCK_SIZE;
  const h = hash(sop);
  const cx = 32 + (h % 5) - 2;
  const cy = 32 + ((h >> 3) % 5) - 2;
  const out = new Uint16Array(n * n);
  for (let y = 0; y < n; y++) {
    for (let x = 0; x < n; x++) {
      const body = ((x - cx) / 26) ** 2 + ((y - cy) / 22) ** 2;
      const lungL = ((x - cx + 11) / 8) ** 2 + ((y - cy) / 13) ** 2;
      const lungR = ((x - cx - 11) / 8) ** 2 + ((y - cy) / 13) ** 2;
      const nodule = (x - cx - 11) ** 2 + (y - cy + 3) ** 2;
      let hu = -1000;
      if (body <= 1) hu = 40 + ((x * 7 + y * 3) % 20);
      if (body <= 1 && body > 0.82) hu = 700;
      if (lungL <= 1 || lungR <= 1) hu = -700 + ((x + y) % 30);
      if (nodule <= 9) hu = 60;
      out[y * n + x] = hu + 1024;
    }
  }
  return out;
}

function framesResponse(sop: string): Response {
  const pixels = mockPixels(sop);
  const data = new Uint8Array(pixels.buffer, pixels.byteOffset, pixels.byteLength);
  const boundary = 'mock-frame-boundary';
  const enc = new TextEncoder();
  const head = enc.encode(`--${boundary}\r\nContent-Type: application/octet-stream\r\n\r\n`);
  const tail = enc.encode(`\r\n--${boundary}--\r\n`);
  const body = new Uint8Array(head.length + data.length + tail.length);
  body.set(head);
  body.set(data, head.length);
  body.set(tail, head.length + data.length);
  return new HttpResponse(body.buffer, {
    status: 200,
    headers: {
      'Content-Type': `multipart/related; type="application/octet-stream; transfer-syntax=1.2.840.10008.1.2.1"; boundary=${boundary}`,
    },
  });
}

const value = (vr: string, ...v: unknown[]) => ({ vr, Value: v });

function instanceJson(s: MockStudy, index: number) {
  return {
    '00080018': value('UI', s.sop_instance_uids[index]),
    '0020000D': value('UI', s.study_instance_uid),
    '0020000E': value('UI', s.series_instance_uid),
    '00200013': value('IS', index + 1),
    '00080060': value('CS', s.modality),
    '00280002': value('US', 1),
    '00280004': value('CS', 'MONOCHROME2'),
    '00280010': value('US', MOCK_SIZE),
    '00280011': value('US', MOCK_SIZE),
    '00280100': value('US', 16),
    '00280103': value('US', 0),
    '00281052': value('DS', '-1024'),
    '00281053': value('DS', '1'),
  };
}

// ---------- 自動影像標注（結果只由模型與影像決定） ----------

export const MOCK_MODELS: AutolabelModel[] = [
  { name: 'fake_detection', type: 'detection', labels: ['lung', 'nodule'], dimension: 2, description: '模擬偵測模型' },
  { name: 'fake_segmentation', type: 'segmentation', labels: ['lung', 'nodule'], dimension: 2, description: '模擬分割模型' },
];

function autolabelPayload(model: AutolabelModel, sop: string): Annotation['payload'] {
  const h = hash(`${model.name}/${sop}`);
  const n = MOCK_SIZE;
  if (model.type === 'detection') {
    const x = 8 + (h % 20);
    const y = 8 + ((h >> 5) % 20);
    return {
      shape: [n, n],
      box_format: 'xyxy',
      boxes: [
        { label: 'nodule', box: [x, y, x + 8, y + 8], score: 0.87 },
        { label: 'lung', box: [6, 10, 58, 54], score: 0.93 },
      ],
    };
  }
  const mask = new Uint8Array(n * n);
  const cx = 28 + (h % 8);
  const cy = 28 + ((h >> 4) % 8);
  for (let y = 0; y < n; y++) {
    for (let x = 0; x < n; x++) {
      if ((x - cx) ** 2 + (y - cy) ** 2 <= 9) mask[y * n + x] = 2;
      else if (((x - cx) / 14) ** 2 + ((y - cy) / 18) ** 2 <= 1) mask[y * n + x] = 1;
    }
  }
  const rle: [number, number][] = [];
  for (const v of mask) {
    const last = rle[rle.length - 1];
    if (last && last[0] === v) last[1] += 1;
    else rle.push([v, 1]);
  }
  return { shape: [n, n], encoding: 'rle', rle, label_names: { background: 0, lung: 1, nodule: 2 } };
}

// ---------- CSV ----------

function parseCsv(text: string): string[][] {
  return text
    .replace(/^﻿/, '')
    .split(/\r?\n/)
    .filter((l) => l.trim() !== '')
    .map((l) => l.split(',').map((c) => c.trim()));
}

const KEY_ALIASES: Record<string, string[]> = {
  patient_id: ['patient_id', 'patientid', '病歷號', '病歷號碼', 'chart_no', 'mrn'],
  accession_number: ['accession_number', 'accessionnumber', 'accession', '影像編號', '檢查單號', '檢查編號'],
};
const LABEL_ALIASES = ['diagnosis', 'label', '診斷', '診斷結果'];

// ---------- 標註資料集（內容是「篩選標註的條件」，版本是快照） ----------

interface MockVersion extends LabelDatasetVersion {
  /** 納入的標註 id 與當時的版本 */
  members: [number, number][];
}

interface MockLabelDataset extends Omit<LabelDataset, 'current' | 'latest_version' | 'pinned'> {
  project_id: number;
  /** 固定成員（診斷結果匯入時建立的資料集）；沒有＝依條件篩選 */
  pinned_ids?: number[] | null;
  versions: MockVersion[];
}

const TASK_NAMES: Record<AnnotationKind, string> = { classification: '分類標註', detection: '偵測標註', segmentation: '分割標註' };

/** 資料集目前涵蓋的標註（含草稿；草稿不計入訓練）。資料範圍在模擬裡不另外篩。 */
function untouchedDrafts(s: State, projectId: number, sop: string, model: string): Annotation[] {
  return s.annotations.filter(
    (a) =>
      a.project_id === projectId &&
      a.sop_instance_uid === sop &&
      a.source === 'autolabel' &&
      a.status === 'draft' &&
      a.version === 1 &&
      s.runs.find((r) => r.id === a.autolabel_run_id)?.model === model,
  );
}

function runOut(s: State, r: AutolabelRun): AutolabelRun {
  return {
    ...r,
    superseded_annotation_ids: s.annotations.filter((a) => a.status === 'superseded' && a.superseded_by === r.annotation_id).map((a) => a.id),
    annotation_status: s.annotations.find((a) => a.id === r.annotation_id)?.status ?? null,
  };
}

function datasetRows(d: MockLabelDataset): Annotation[] {
  return load().annotations.filter(
    (a) =>
      a.project_id === d.project_id &&
      a.kind === d.task &&
      a.status !== 'superseded' &&
      (d.pinned_ids == null || d.pinned_ids.includes(a.id)) &&
      (d.classes.length === 0 || labelsOf(a).some((l) => d.classes.includes(l))),
  );
}

function countClasses(rows: Annotation[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const a of rows) for (const l of labelsOf(a)) out[l] = (out[l] ?? 0) + 1;
  return out;
}

function datasetJson(d: MockLabelDataset): LabelDataset {
  const rows = datasetRows(d);
  const confirmed = rows.filter((a) => a.status !== 'draft');
  const latest = d.versions[d.versions.length - 1];
  return {
    id: d.id,
    name: d.name,
    task: d.task,
    scope_id: d.scope_id,
    classes: d.classes,
    pinned: d.pinned_ids != null,
    created_by: d.created_by,
    created_at: d.created_at,
    current: {
      annotations: confirmed.length,
      studies: new Set(confirmed.map((a) => a.study_instance_uid)).size,
      by_class: countClasses(confirmed),
      by_source: {
        manual: confirmed.filter((a) => a.source === 'manual').length,
        csv: confirmed.filter((a) => a.source === 'csv').length,
        fhir: confirmed.filter((a) => a.source === 'fhir').length,
        dicom_seg: confirmed.filter((a) => a.source === 'dicom_seg').length,
        autolabel: confirmed.filter((a) => a.source === 'autolabel').length,
      },
      drafts_excluded: rows.length - confirmed.length,
    },
    latest_version: latest
      ? { version: latest.version, created_at: latest.created_at, created_by: latest.created_by, annotations: latest.annotations, by_class: latest.by_class }
      : null,
  };
}

function projectName(projectId: number): string {
  return mockDb().projects.find((p) => p.id === projectId)?.name ?? `專案 ${projectId}`;
}

/** 專案第一次有某任務的標註時，自動建「（專案名）分類標註」等資料集。 */
function ensureDefaultDatasets(projectId: number, username: string): void {
  const s = load();
  const kinds = new Set(s.annotations.filter((a) => a.project_id === projectId).map((a) => a.kind));
  for (const kind of kinds) {
    if (s.datasets.some((d) => d.project_id === projectId && d.task === kind)) continue;
    s.datasets.push({
      id: s.nextDatasetId++,
      project_id: projectId,
      name: `${projectName(projectId)}${TASK_NAMES[kind]}`,
      task: kind,
      scope_id: null,
      classes: [],
      created_by: username,
      created_at: now(),
      versions: [],
    });
  }
}

/** 建立訓練任務時對資料集建版：內容與最新版相同就沿用（created: false）。 */
export function snapshotDataset(id: number, username = 'system'): { version: LabelDatasetVersion; created: boolean } | null {
  const d = load().datasets.find((x) => x.id === id);
  if (!d) return null;
  const confirmed = datasetRows(d).filter((a) => a.status !== 'draft');
  const members = confirmed.map((a) => [a.id, a.version] as [number, number]);
  const latest = d.versions[d.versions.length - 1];
  if (latest && JSON.stringify(latest.members) === JSON.stringify(members)) return { version: latest, created: false };
  const v: MockVersion = {
    version: (latest?.version ?? 0) + 1,
    created_at: now(),
    created_by: username,
    annotations: members.length,
    by_class: countClasses(confirmed),
    members,
  };
  d.versions.push(v);
  save();
  return { version: v, created: true };
}

function getDataset(ctx: Ctx, id: string | readonly string[] | undefined): MockLabelDataset | Response {
  const d = load().datasets.find((x) => x.id === Number(id) && x.project_id === ctx.projectId);
  return d ?? detail(404, `找不到標註資料集 ${String(id)}`);
}

const TASKS: AnnotationKind[] = ['classification', 'segmentation', 'detection'];

// ---------- handlers ----------

const API = '*/api/projects/:pid';
const LABELS = `${API}/labels`;
const WADO = '*/dicomweb/projects/:pid/studies/:study';
const now = () => new Date().toISOString().replace(/\.\d+Z$/, 'Z');

async function bodyOf(request: Request): Promise<Record<string, unknown>> {
  try {
    return (await request.json()) as Record<string, unknown>;
  } catch {
    return {};
  }
}

function getAnnotation(ctx: Ctx, id: string | readonly string[] | undefined): Annotation | Response {
  const a = load().annotations.find((x) => x.id === Number(id) && x.project_id === ctx.projectId);
  return a ?? detail(404, `找不到標註 ${String(id)}`);
}

export function createLabelingHandlers(getDb: () => MockDb) {
  mockDb = getDb;
  return labelingHandlers;
}

/** 模擬的 FHIR Server 診斷（病歷號 → 診斷；空陣列＝有病人沒診斷；沒有鍵＝查無病人）。測試可直接改。 */
export const mockFhirDiagnoses: { offline: boolean; byPatient: Record<string, string[]> } = { offline: false, byPatient: {} };

/** 診斷結果（CSV 或 FHIR）逐列對到研究、寫成研究層級分類標註，並寫進指定的資料集。 */
function classifyRows(
  ctx: Ctx,
  rows: { row: number; key: string; label: string; reason?: string }[],
  key: string,
  source: 'csv' | 'fhir',
  wantedId: string,
  wantedName: string,
): Response {
  const perKey = new Map<string, Set<string>>();
  for (const r of rows) if (r.key && r.label) perKey.set(r.key, (perKey.get(r.key) ?? new Set()).add(r.label));
  const s = load();
  const counts = { created: 0, updated: 0, unchanged: 0 };
  const written = new Map<string, number[]>();
  const results: CsvRowResult[] = rows.map((r) => {
    const item: CsvRowResult = { row: r.row, key: r.key, label: r.label, status: 'matched', reason: '', study_instance_uids: [], annotation_ids: [] };
    const matches = studiesOf(ctx.projectId).filter((st) => (key === 'patient_id' ? st.patient_id : st.accession_number) === r.key);
    if (r.key && !r.label && source === 'fhir') return { ...item, status: 'unmatched', reason: r.reason ?? '缺少診斷結果' };
    if (!r.key || !r.label) return { ...item, status: 'invalid', reason: r.key ? '缺少診斷結果' : '缺少鍵值' };
    if ((perKey.get(r.key)?.size ?? 0) > 1) {
      return { ...item, status: 'conflict', reason: `同一個鍵有不同的診斷結果：${[...perKey.get(r.key)!].sort().join('、')}` };
    }
    if (matches.length === 0) return { ...item, status: 'unmatched', reason: '專案內找不到對應的研究（或不在檢查編號（Accession）清單內）' };
    if (!written.has(r.key)) {
      written.set(
        r.key,
        matches.map((st) => {
          let a = s.annotations.find(
            (x) =>
              x.project_id === ctx.projectId &&
              x.study_instance_uid === st.study_instance_uid &&
              x.source === source &&
              x.kind === 'classification' &&
              x.sop_instance_uid === null,
          );
          if (!a) {
            a = {
              id: s.nextAnnotationId++,
              project_id: ctx.projectId,
              study_instance_uid: st.study_instance_uid,
              series_instance_uid: null,
              sop_instance_uid: null,
              kind: 'classification',
              payload: { label: r.label },
              source,
              status: 'confirmed',
              confirmed_by: ctx.username,
              confirmed_at: now(),
              rating: null,
              version: 1,
              autolabel_run_id: null,
              created_by: ctx.username,
              updated_by: ctx.username,
              created_at: now(),
              updated_at: now(),
            };
            s.annotations.push(a);
            counts.created++;
          } else if ((a.payload as { label: string }).label !== r.label) {
            a.payload = { label: r.label };
            a.version += 1;
            a.updated_by = ctx.username;
            a.updated_at = now();
            counts.updated++;
          } else counts.unchanged++;
          return a.id;
        }),
      );
    }
    return { ...item, study_instance_uids: matches.map((m) => m.study_instance_uid), annotation_ids: written.get(r.key)! };
  });
  ensureDefaultDatasets(ctx.projectId, ctx.username);
  // 寫進指定的資料集：加入既有（dataset_id）或用名稱建立新的（dataset_name）
  let datasetId: number | null = null;
  const csvLabels = [...new Set(results.filter((r) => r.status === 'matched').map((r) => r.label))].sort();
  const importedIds = [...new Set([...written.values()].flat())];
  if (wantedId) {
    const d = s.datasets.find((x) => x.id === Number(wantedId) && x.project_id === ctx.projectId);
    if (!d) return detail(404, `找不到標註資料集 ${wantedId}`);
    if (d.classes.length) d.classes = [...new Set([...d.classes, ...csvLabels])].sort();
    if (d.pinned_ids != null) d.pinned_ids = [...new Set([...d.pinned_ids, ...importedIds])].sort((x, y) => x - y);
    datasetId = d.id;
  } else if (wantedName) {
    const d: MockLabelDataset = {
      id: s.nextDatasetId++,
      project_id: ctx.projectId,
      name: wantedName,
      task: 'classification',
      scope_id: null,
      classes: csvLabels,
      created_by: ctx.username,
      created_at: now(),
      versions: [],
      pinned_ids: importedIds,
    };
    s.datasets.push(d);
    datasetId = d.id;
  }
  save();
  const tally = (st: string) => results.filter((r) => r.status === st).length;
  return json(
    {
      key,
      rows: rows.length,
      matched: tally('matched'),
      unmatched: tally('unmatched'),
      conflict: tally('conflict'),
      invalid: tally('invalid'),
      ...counts,
      annotated_studies: new Set([...written.values()].flat()).size,
      results,
      dataset_id: datasetId,
    },
    201,
  );
}

const labelingHandlers = [
  http.get(`${LABELS}/summary`, ({ request, params }) => {
    const ctx = authorize(request, params.pid, 'project');
    if (ctx instanceof Response) return ctx;
    return json(summary(ctx.projectId));
  }),

  http.get(`${LABELS}/annotations`, ({ request, params }) => {
    const ctx = authorize(request, params.pid, 'project');
    if (ctx instanceof Response) return ctx;
    const q = new URL(request.url).searchParams;
    const rows = load().annotations.filter(
      (a) =>
        a.project_id === ctx.projectId &&
        (!q.get('study_uid') || a.study_instance_uid === q.get('study_uid')) &&
        (!q.get('sop_uid') || a.sop_instance_uid === q.get('sop_uid')) &&
        (!q.get('kind') || a.kind === q.get('kind')) &&
        (!q.get('source') || a.source === q.get('source')) &&
        (q.get('include_superseded') === 'true' || a.status !== 'superseded'),
    );
    return json(rows);
  }),

  http.post(`${LABELS}/annotations`, async ({ request, params }) => {
    const ctx = authorize(request, params.pid, 'labeling');
    if (ctx instanceof Response) return ctx;
    const b = await bodyOf(request);
    const kind = b.kind as AnnotationKind;
    if (!['classification', 'segmentation', 'detection'].includes(kind)) {
      return json({ detail: [{ type: 'literal_error', loc: ['body', 'kind'], msg: 'Input should be a valid kind' }] }, 422);
    }
    const problem = validate(kind, b.payload);
    if (problem) return detail(422, problem);
    const sop = typeof b.sop_instance_uid === 'string' ? b.sop_instance_uid : null;
    if (kind !== 'classification' && !sop) return detail(422, '分割與偵測標註必須指定影像（sop_instance_uid）');
    const study = findStudy(ctx.projectId, String(b.study_instance_uid));
    if (!study) return detail(404, '找不到研究，或不在本專案的檢查編號（Accession）清單內');
    if (sop && !study.sop_instance_uids.includes(sop)) return detail(404, '找不到影像，或影像不屬於這個研究與序列');
    const s = load();
    const a: Annotation = {
      id: s.nextAnnotationId++,
      project_id: ctx.projectId,
      study_instance_uid: study.study_instance_uid,
      series_instance_uid: sop ? study.series_instance_uid : null,
      sop_instance_uid: sop,
      kind,
      payload: normalize(kind, b.payload),
      source: 'manual',
      status: 'confirmed',
      confirmed_by: ctx.username,
      confirmed_at: now(),
      rating: null,
      version: 1,
      autolabel_run_id: null,
      created_by: ctx.username,
      updated_by: ctx.username,
      created_at: now(),
      updated_at: now(),
    };
    s.annotations.push(a);
    ensureDefaultDatasets(ctx.projectId, ctx.username);
    save();
    return json(a, 201);
  }),

  http.get(`${LABELS}/annotations/:id`, ({ request, params }) => {
    const ctx = authorize(request, params.pid, 'project');
    if (ctx instanceof Response) return ctx;
    const a = getAnnotation(ctx, params.id);
    return a instanceof Response ? a : json(a);
  }),

  http.put(`${LABELS}/annotations/:id`, async ({ request, params }) => {
    const ctx = authorize(request, params.pid, 'labeling');
    if (ctx instanceof Response) return ctx;
    const a = getAnnotation(ctx, params.id);
    if (a instanceof Response) return a;
    if (a.status === 'superseded') return detail(409, `標註 #${a.id} 已被較新的自動影像標注結果取代，要先還原才能修改或確認`);
    const b = await bodyOf(request);
    const problem = validate(a.kind, b.payload);
    if (problem) return detail(422, problem);
    a.payload = normalize(a.kind, b.payload);
    a.version += 1;
    // 草稿被修改就算確認
    if (a.status === 'draft') Object.assign(a, { status: 'confirmed', confirmed_by: ctx.username, confirmed_at: now() });
    a.updated_by = ctx.username;
    a.updated_at = now();
    save();
    return json(a);
  }),

  http.put(`${LABELS}/annotations/:id/rating`, async ({ request, params }) => {
    const ctx = authorize(request, params.pid, 'labeling');
    if (ctx instanceof Response) return ctx;
    const a = getAnnotation(ctx, params.id);
    if (a instanceof Response) return a;
    if (a.status === 'superseded') return detail(409, `標註 #${a.id} 已被較新的自動影像標注結果取代，要先還原才能修改或確認`);
    const { rating } = await bodyOf(request);
    if (rating !== null && !(isInt(rating) && rating >= 1 && rating <= 5)) {
      return json({ detail: [{ type: 'int_type', loc: ['body', 'rating'], msg: '評分必須是 1 到 5 的整數' }] }, 422);
    }
    a.rating = rating as number | null;
    a.updated_by = ctx.username;
    a.updated_at = now();
    save();
    return json(a);
  }),

  http.delete(`${LABELS}/annotations/:id`, ({ request, params }) => {
    const ctx = authorize(request, params.pid, 'labeling');
    if (ctx instanceof Response) return ctx;
    const a = getAnnotation(ctx, params.id);
    if (a instanceof Response) return a;
    const s = load();
    s.annotations = s.annotations.filter((x) => x !== a);
    save();
    return new HttpResponse(null, { status: 204 });
  }),

  http.post(`${LABELS}/classification-csv`, async ({ request, params }) => {
    const ctx = authorize(request, params.pid, 'labeling');
    if (ctx instanceof Response) return ctx;
    const form = await request.formData();
    const key = String(form.get('key') ?? '');
    if (!(key in KEY_ALIASES)) return detail(422, 'key 必須是 patient_id（病歷號）或 accession_number（檢查編號）');
    const file = form.get('file');
    // 不用 instanceof：測試環境裡 fetch 產生的 File 與全域的 Blob 來自不同實作
    const text = file && typeof file === 'object' && 'text' in file ? await (file as Blob).text() : '';
    const lines = parseCsv(text);
    if (lines.length === 0) return detail(422, 'CSV 是空的');
    const header = lines[0].map((h) => h.toLowerCase());
    const keyAt = header.findIndex((h) => KEY_ALIASES[key].includes(h));
    const labelAt = header.findIndex((h) => LABEL_ALIASES.includes(h));
    if (keyAt < 0) return detail(422, `CSV 找不到鍵欄位（${KEY_ALIASES[key].join('、')}）；目前的欄位：${lines[0].join('、')}`);
    if (labelAt < 0) return detail(422, `CSV 找不到診斷欄位（${LABEL_ALIASES.join('、')}）；目前的欄位：${lines[0].join('、')}`);
    if (lines.length === 1) return detail(422, 'CSV 沒有資料列');
    const rows = lines.slice(1).map((l, i) => ({ row: i + 2, key: l[keyAt] ?? '', label: l[labelAt] ?? '' }));
    return classifyRows(ctx, rows, key, 'csv', String(form.get('dataset_id') ?? '').trim(), String(form.get('dataset_name') ?? '').trim());
  }),

  // 匯入 DICOM-SEG：模擬環境不解析 DICOM。每個檔對到下一個研究的中間那張，畫一塊「Mass」（mapping 可改名）；
  // 檔名含 bad 視為不是 DICOM-SEG。同一張影像已有 dicom_seg 標註時算「略過」。
  http.post(`${LABELS}/import/dicom-seg`, async ({ request, params }) => {
    const ctx = authorize(request, params.pid, 'labeling');
    if (ctx instanceof Response) return ctx;
    const form = await request.formData();
    const files = form.getAll('files').filter((f): f is File => typeof f === 'object' && f !== null && 'name' in f);
    if (files.length === 0) return detail(422, '請選擇 DICOM-SEG 檔');
    const mapping: Record<string, string> = {};
    for (const part of String(form.get('mapping') ?? '').split(/[,，\n]/).filter((x) => x.trim())) {
      const [src, dst] = part.split('=');
      if (!dst?.trim()) return detail(422, `類別對照「${part.trim()}」格式不對，請寫成「原類別=新類別」，例如 Mass=tumor`);
      mapping[src.trim().toLowerCase()] = dst.trim();
    }
    const label = mapping.mass ?? 'Mass';
    const s = load();
    const studies = studiesOf(ctx.projectId);
    const result = { files: files.length, files_ok: 0, failed: 0, frames: 0, frames_used: 0, images: 0, created: 0, updated: 0,
      skipped: 0, unmatched: 0, labels: [] as string[], annotation_ids: [] as number[], errors: [] as { file: string; reason: string }[] };
    files.forEach((f, i) => {
      if (/bad/i.test(f.name)) {
        result.failed++;
        result.errors.push({ file: f.name, reason: `${f.name}：不是 DICOM-SEG（Modality 是 CT）` });
        return;
      }
      result.files_ok++;
      result.frames++;
      result.frames_used++;
      result.images++;
      const study = studies[i % studies.length];
      const sop = study.sop_instance_uids[Math.floor(study.sop_instance_uids.length / 2)];
      const fg = 8 * MOCK_SIZE;
      const payload = normalize('segmentation', { shape: [MOCK_SIZE, MOCK_SIZE], encoding: 'rle', label_names: { background: 0, [label]: 1 },
        rle: [[0, MOCK_SIZE * MOCK_SIZE - fg], [1, fg]] });
      const old = s.annotations.find((a) => a.project_id === ctx.projectId && a.source === 'dicom_seg' && a.sop_instance_uid === sop);
      if (old && JSON.stringify(old.payload) === JSON.stringify(payload)) {
        result.skipped++;
        result.annotation_ids.push(old.id);
      } else if (old) {
        Object.assign(old, { payload, version: old.version + 1, updated_by: ctx.username, updated_at: now() });
        result.updated++;
        result.annotation_ids.push(old.id);
      } else {
        const a: Annotation = { id: s.nextAnnotationId++, project_id: ctx.projectId, study_instance_uid: study.study_instance_uid,
          series_instance_uid: study.series_instance_uid, sop_instance_uid: sop, kind: 'segmentation', payload, source: 'dicom_seg',
          status: 'confirmed', confirmed_by: ctx.username, confirmed_at: now(), rating: null, version: 1, autolabel_run_id: null,
          created_by: ctx.username, updated_by: ctx.username, created_at: now(), updated_at: now() };
        s.annotations.push(a);
        result.created++;
        result.annotation_ids.push(a.id);
      }
      if (!result.labels.includes(label)) result.labels.push(label);
    });
    ensureDefaultDatasets(ctx.projectId, ctx.username);
    save();
    return json(result, 201);
  }),

  http.post(`${LABELS}/classification-fhir`, async ({ request, params }) => {
    const ctx = authorize(request, params.pid, 'labeling');
    if (ctx instanceof Response) return ctx;
    if (mockFhirDiagnoses.offline) return detail(503, 'FHIR Server 目前無法連線：FHIR 服務無法連線');
    const body = ((await request.json().catch(() => ({}))) ?? {}) as { dataset_id?: number; dataset_name?: string };
    const patients = [...new Set(studiesOf(ctx.projectId).map((st) => st.patient_id).filter(Boolean))].sort();
    let line = 0;
    const rows: { row: number; key: string; label: string; reason?: string }[] = [];
    for (const pid of patients) {
      const found = mockFhirDiagnoses.byPatient[pid];
      if (!found || found.length === 0) {
        rows.push({ row: ++line, key: pid, label: '', reason: found ? 'FHIR Server 這位病人沒有診斷紀錄（Condition、DiagnosticReport）' : 'FHIR Server 查無此病歷號的病人' });
      } else for (const label of found) rows.push({ row: ++line, key: pid, label });
    }
    return classifyRows(ctx, rows, 'patient_id', 'fhir', body.dataset_id ? String(body.dataset_id) : '', (body.dataset_name ?? '').trim());
  }),

  http.get(`${LABELS}/autolabel/models`, ({ request, params }) => {
    const ctx = authorize(request, params.pid, 'project');
    if (ctx instanceof Response) return ctx;
    if (load().autolabelOffline) return detail(503, '自動影像標注服務目前無法連線，請稍後再試');
    return json(MOCK_MODELS);
  }),

  http.get(`${LABELS}/autolabel/runs`, ({ request, params }) => {
    const ctx = authorize(request, params.pid, 'project');
    if (ctx instanceof Response) return ctx;
    const s = load();
    return json([...s.runs].filter((r) => r.project_id === ctx.projectId).reverse().map((r) => runOut(s, r)));
  }),

  http.get(`${LABELS}/autolabel/drafts`, ({ request, params }) => {
    const ctx = authorize(request, params.pid, 'labeling');
    if (ctx instanceof Response) return ctx;
    const q = new URL(request.url).searchParams;
    return json(untouchedDrafts(load(), ctx.projectId, q.get('sop_instance_uid') ?? '', q.get('model') ?? ''));
  }),

  http.post(`${LABELS}/annotations/:id/restore`, ({ request, params }) => {
    const ctx = authorize(request, params.pid, 'labeling');
    if (ctx instanceof Response) return ctx;
    const a = getAnnotation(ctx, params.id);
    if (a instanceof Response) return a;
    if (!ctx.canManage && a.created_by !== ctx.username) return detail(403, '只有計畫主持人、管理者或當初執行的人可以還原');
    if (a.status !== 'superseded') return detail(409, `標註 #${a.id} 沒有被取代，不需要還原`);
    Object.assign(a, { status: 'draft', superseded_by: null, superseded_at: null, updated_by: ctx.username, updated_at: now() });
    const s = load();
    const model = s.runs.find((r) => r.id === a.autolabel_run_id)?.model ?? '';
    const others = untouchedDrafts(s, ctx.projectId, a.sop_instance_uid ?? '', model).filter((d) => d.id !== a.id).map((d) => d.id);
    save();
    return json({ ...a, other_draft_ids: others });
  }),

  http.post(`${LABELS}/autolabel`, async ({ request, params }) => {
    const ctx = authorize(request, params.pid, 'labeling');
    if (ctx instanceof Response) return ctx;
    const b = await bodyOf(request);
    const study = findStudy(ctx.projectId, String(b.study_instance_uid));
    if (!study) return detail(404, '找不到研究，或不在本專案的檢查編號（Accession）清單內');
    const sop = String(b.sop_instance_uid ?? '');
    if (!study.sop_instance_uids.includes(sop)) return detail(404, '找不到影像，或影像不屬於這個研究與序列');
    const s = load();
    if (s.autolabelOffline) return detail(503, '自動影像標注服務目前無法連線，請稍後再試');
    const model = MOCK_MODELS.find((m) => m.name === b.model);
    if (!model) return detail(404, `自動影像標注服務沒有模型 ${String(b.model)}`);
    const run: AutolabelRun = {
      id: s.nextRunId++,
      project_id: ctx.projectId,
      model: model.name,
      model_type: model.type,
      study_instance_uid: study.study_instance_uid,
      sop_instance_uid: sop,
      annotation_id: s.nextAnnotationId,
      duration_ms: 12,
      created_by: ctx.username,
      created_at: now(),
    };
    const annotation: Annotation = {
      id: s.nextAnnotationId++,
      project_id: ctx.projectId,
      study_instance_uid: study.study_instance_uid,
      series_instance_uid: study.series_instance_uid,
      sop_instance_uid: sop,
      kind: model.type,
      payload: autolabelPayload(model, sop),
      source: 'autolabel',
      status: 'draft',
      confirmed_by: null,
      confirmed_at: null,
      rating: null,
      version: 1,
      autolabel_run_id: run.id,
      created_by: ctx.username,
      updated_by: ctx.username,
      created_at: now(),
      updated_at: now(),
    };
    // 與 service.submit_autolabel 同規則：同影像同模型、沒人改過的草稿標成已取代（replace=false 時保留）
    const replaced = b.replace === false ? [] : untouchedDrafts(s, ctx.projectId, sop, model.name);
    for (const old of replaced) Object.assign(old, { status: 'superseded', superseded_by: annotation.id, superseded_at: now() });
    s.runs.push(run);
    s.annotations.push(annotation);
    ensureDefaultDatasets(ctx.projectId, ctx.username);
    save();
    return json({ run: runOut(s, run), annotation, replaced_annotation_ids: replaced.map((a) => a.id) }, 201);
  }),

  // ---- 批次自動影像標注（模擬：建立當下就處理完） ----
  http.post(`${LABELS}/autolabel/batches`, async ({ request, params }) => {
    const ctx = authorize(request, params.pid, 'labeling');
    if (ctx instanceof Response) return ctx;
    const b = await bodyOf(request);
    const items = (Array.isArray(b.items) ? b.items : []) as { study_instance_uid: string; sop_instance_uid: string; label?: string }[];
    if (!items.length) return detail(422, '請至少選一張影像');
    if (items.length > 5000) return detail(422, `一次最多 5000 張，這次選了 ${items.length} 張；請縮小範圍或分批送出`);
    for (const it of items) {
      const study = findStudy(ctx.projectId, String(it.study_instance_uid));
      if (!study || !study.sop_instance_uids.includes(String(it.sop_instance_uid))) return detail(404, '找不到影像，或影像不屬於這個研究與序列');
    }
    const s = load();
    if (s.autolabelOffline) return detail(503, '自動影像標注服務目前無法連線，請稍後再試');
    const model = MOCK_MODELS.find((m) => m.name === b.model);
    if (!model) return detail(404, `自動影像標注服務沒有模型 ${String(b.model)}`);
    s.batches ??= [];
    const id = s.batches.length + 1;
    const created = now();
    const out: AutolabelBatchItem[] = items.map((it, n) => {
      const study = findStudy(ctx.projectId, it.study_instance_uid)!;
      const replaced = b.replace === false ? [] : untouchedDrafts(s, ctx.projectId, it.sop_instance_uid, model.name);
      const run: AutolabelRun = {
        id: s.nextRunId++, project_id: ctx.projectId, model: model.name, model_type: model.type,
        study_instance_uid: study.study_instance_uid, sop_instance_uid: it.sop_instance_uid, annotation_id: s.nextAnnotationId,
        duration_ms: 12, created_by: ctx.username, created_at: created,
      };
      const annotation: Annotation = {
        id: s.nextAnnotationId++, project_id: ctx.projectId, study_instance_uid: study.study_instance_uid,
        series_instance_uid: study.series_instance_uid, sop_instance_uid: it.sop_instance_uid, kind: model.type,
        payload: autolabelPayload(model, it.sop_instance_uid), source: 'autolabel', status: 'draft', confirmed_by: null,
        confirmed_at: null, rating: null, version: 1, autolabel_run_id: run.id, created_by: ctx.username,
        updated_by: ctx.username, created_at: created, updated_at: created,
      };
      for (const old of replaced) Object.assign(old, { status: 'superseded', superseded_by: annotation.id, superseded_at: created });
      s.runs.push(run);
      s.annotations.push(annotation);
      return {
        id: n + 1, position: n + 1, study_instance_uid: it.study_instance_uid, sop_instance_uid: it.sop_instance_uid,
        label: it.label ?? '', status: 'succeeded', reason: replaced.length ? `取代舊草稿 #${replaced.map((a) => a.id).join('、#')}` : '',
        run_id: run.id, annotation_id: annotation.id, annotation_status: 'draft', duration_ms: 12,
      };
    });
    const batch: MockBatch = {
      id, project_id: ctx.projectId, model: model.name, replace: b.replace !== false, scope: String(b.scope ?? ''),
      status: 'done', total: out.length, processed: out.length, succeeded: out.length, skipped: 0, failed: 0,
      created_by: ctx.username, created_at: created, updated_at: created, finished_at: created, cancelled_by: null, items: out,
    };
    s.batches.push(batch);
    ensureDefaultDatasets(ctx.projectId, ctx.username);
    save();
    const { items: _items, ...head } = batch;
    void _items;
    return json(head, 201);
  }),

  http.get(`${LABELS}/autolabel/batches`, ({ request, params }) => {
    const ctx = authorize(request, params.pid, 'project');
    if (ctx instanceof Response) return ctx;
    return json((load().batches ?? []).filter((x) => x.project_id === ctx.projectId).reverse().map(({ items: _i, ...head }) => (void _i, head)));
  }),

  http.get(`${LABELS}/autolabel/batches/:id`, ({ request, params }) => {
    const ctx = authorize(request, params.pid, 'project');
    if (ctx instanceof Response) return ctx;
    const s = load();
    const batch = (s.batches ?? []).find((x) => x.id === Number(params.id) && x.project_id === ctx.projectId);
    if (!batch) return detail(404, '找不到這個批次');
    const status = (id: number | null) => s.annotations.find((a) => a.id === id)?.status ?? null;
    return json({ ...batch, items: batch.items.map((i) => ({ ...i, annotation_status: status(i.annotation_id) })) });
  }),

  http.post(`${LABELS}/autolabel/batches/:id/cancel`, ({ request, params }) => {
    const ctx = authorize(request, params.pid, 'labeling');
    if (ctx instanceof Response) return ctx;
    const batch = (load().batches ?? []).find((x) => x.id === Number(params.id) && x.project_id === ctx.projectId);
    if (!batch) return detail(404, '找不到這個批次');
    if (batch.status !== 'queued' && batch.status !== 'running') return detail(409, '這個批次已經結束，不能取消');
    Object.assign(batch, { status: 'cancelled', cancelled_by: ctx.username, finished_at: now() });
    save();
    const { items: _items, ...head } = batch;
    void _items;
    return json(head);
  }),

  http.post(`${LABELS}/autolabel/batches/:id/confirm`, ({ request, params }) => {
    const ctx = authorize(request, params.pid, 'labeling');
    if (ctx instanceof Response) return ctx;
    const s = load();
    const batch = (s.batches ?? []).find((x) => x.id === Number(params.id) && x.project_id === ctx.projectId);
    if (!batch) return detail(404, '找不到這個批次');
    const confirmed: number[] = [];
    for (const i of batch.items) {
      const a = s.annotations.find((x) => x.id === i.annotation_id);
      if (a && a.status === 'draft') {
        Object.assign(a, { status: 'confirmed', confirmed_by: ctx.username, confirmed_at: now() });
        confirmed.push(a.id);
      }
    }
    save();
    return json({ confirmed });
  }),

  http.post(`${LABELS}/annotations/:id/confirm`, ({ request, params }) => {
    const ctx = authorize(request, params.pid, 'labeling');
    if (ctx instanceof Response) return ctx;
    const a = getAnnotation(ctx, params.id);
    if (a instanceof Response) return a;
    if (a.status === 'superseded') return detail(409, `標註 #${a.id} 已被較新的自動影像標注結果取代，要先還原才能修改或確認`);
    if (a.status === 'draft') Object.assign(a, { status: 'confirmed', confirmed_by: ctx.username, confirmed_at: now() });
    save();
    return json(a);
  }),

  // ---- 標註資料集 ----
  http.get(`${LABELS}/datasets`, ({ request, params }) => {
    const ctx = authorize(request, params.pid, 'project');
    if (ctx instanceof Response) return ctx;
    return json(load().datasets.filter((d) => d.project_id === ctx.projectId).map(datasetJson));
  }),

  http.post(`${LABELS}/datasets`, async ({ request, params }) => {
    const ctx = authorize(request, params.pid, 'labeling');
    if (ctx instanceof Response) return ctx;
    const b = await bodyOf(request);
    const name = String(b.name ?? '').trim();
    if (!name) return detail(422, '請輸入資料集名稱');
    if (!TASKS.includes(b.task as AnnotationKind)) return detail(422, 'task 必須是 classification、detection 或 segmentation');
    const s = load();
    if (s.datasets.some((d) => d.project_id === ctx.projectId && d.name === name)) return detail(409, `已經有名為「${name}」的資料集`);
    const d: MockLabelDataset = {
      id: s.nextDatasetId++,
      project_id: ctx.projectId,
      name,
      task: b.task as AnnotationKind,
      scope_id: typeof b.scope_id === 'number' ? b.scope_id : null,
      classes: Array.isArray(b.classes) ? (b.classes as unknown[]).map(String).filter(Boolean) : [],
      created_by: ctx.username,
      created_at: now(),
      versions: [],
    };
    s.datasets.push(d);
    save();
    return json(datasetJson(d), 201);
  }),

  http.get(`${LABELS}/datasets/:id`, ({ request, params }) => {
    const ctx = authorize(request, params.pid, 'project');
    if (ctx instanceof Response) return ctx;
    const d = getDataset(ctx, params.id);
    return d instanceof Response ? d : json(datasetJson(d));
  }),

  http.put(`${LABELS}/datasets/:id`, async ({ request, params }) => {
    const ctx = authorize(request, params.pid, 'labeling');
    if (ctx instanceof Response) return ctx;
    const d = getDataset(ctx, params.id);
    if (d instanceof Response) return d;
    const b = await bodyOf(request);
    if (typeof b.name === 'string' && b.name.trim()) d.name = b.name.trim();
    if (Array.isArray(b.classes)) d.classes = (b.classes as unknown[]).map(String).filter(Boolean);
    if ('scope_id' in b) d.scope_id = typeof b.scope_id === 'number' ? b.scope_id : null;
    save();
    return json(datasetJson(d));
  }),

  http.delete(`${LABELS}/datasets/:id`, ({ request, params }) => {
    const ctx = authorize(request, params.pid, 'labeling');
    if (ctx instanceof Response) return ctx;
    const d = getDataset(ctx, params.id);
    if (d instanceof Response) return d;
    const s = load();
    s.datasets = s.datasets.filter((x) => x !== d);
    save();
    return new HttpResponse(null, { status: 204 });
  }),

  http.get(`${LABELS}/datasets/:id/items`, ({ request, params }) => {
    const ctx = authorize(request, params.pid, 'project');
    if (ctx instanceof Response) return ctx;
    const d = getDataset(ctx, params.id);
    if (d instanceof Response) return d;
    const q = new URL(request.url).searchParams;
    const offset = Math.max(0, Number(q.get('offset')) || 0);
    const limit = Math.max(1, Number(q.get('limit')) || 50);
    const rows = datasetRows(d);
    const items: LabelDatasetItem[] = rows.slice(offset, offset + limit).map((a) => ({
      annotation_id: a.id,
      study_instance_uid: a.study_instance_uid,
      accession_number: findStudy(ctx.projectId, a.study_instance_uid)?.accession_number ?? '',
      sop_instance_uid: a.sop_instance_uid,
      label: labelsOf(a).join('、'),
      source: a.source,
      status: a.status ?? 'confirmed',
      updated_by: a.updated_by,
      updated_at: a.updated_at,
    }));
    return json({ total: rows.length, items });
  }),

  http.get(`${LABELS}/datasets/:id/studies`, ({ request, params }) => {
    const ctx = authorize(request, params.pid, 'project');
    if (ctx instanceof Response) return ctx;
    const d = getDataset(ctx, params.id);
    if (d instanceof Response) return d;
    const uids = [...new Set(datasetRows(d).filter((a) => (a.status ?? 'confirmed') !== 'draft').map((a) => a.study_instance_uid))];
    const out = uids.map((uid) => ({ study_instance_uid: uid, accession_number: findStudy(ctx.projectId, uid)?.accession_number ?? '' }));
    out.sort((x, y) => x.accession_number.localeCompare(y.accession_number, undefined, { numeric: true }));
    return json(out);
  }),

  http.get(`${LABELS}/datasets/:id/versions`, ({ request, params }) => {
    const ctx = authorize(request, params.pid, 'project');
    if (ctx instanceof Response) return ctx;
    const d = getDataset(ctx, params.id);
    if (d instanceof Response) return d;
    return json(d.versions.map(({ members: _m, ...v }) => v).reverse());
  }),

  http.post(`${LABELS}/datasets/:id/versions`, ({ request, params }) => {
    const ctx = authorize(request, params.pid, 'training');
    if (ctx instanceof Response) return ctx;
    const d = getDataset(ctx, params.id);
    if (d instanceof Response) return d;
    const r = snapshotDataset(d.id, ctx.username)!;
    const { members: _m, ...v } = r.version as MockVersion;
    return json({ ...v, created: r.created }, r.created ? 201 : 200);
  }),

  // ---- 合成的專案範圍 DICOMweb ----
  http.get(`${WADO}/series`, ({ request, params }) => {
    const ctx = authorize(request, params.pid, 'project');
    if (ctx instanceof Response) return ctx;
    const s = findStudy(ctx.projectId, String(params.study));
    if (!s) return detail(403, '研究不在本專案，或不在檢查編號（Accession）清單內');
    return json([
      {
        '0020000D': value('UI', s.study_instance_uid),
        '0020000E': value('UI', s.series_instance_uid),
        '00080060': value('CS', s.modality),
        '0008103E': value('LO', s.modality === 'CT' ? 'AXIAL 5MM SOFT TISSUE' : 'AX T1'),
      },
    ]);
  }),
  http.get(`${WADO}/series/:series/metadata`, ({ request, params }) => {
    const ctx = authorize(request, params.pid, 'project');
    if (ctx instanceof Response) return ctx;
    const s = findStudy(ctx.projectId, String(params.study));
    if (!s || s.series_instance_uid !== params.series) return detail(403, '研究不在本專案，或不在檢查編號（Accession）清單內');
    return json(s.sop_instance_uids.map((_, i) => instanceJson(s, i)));
  }),
  http.get(`${WADO}/series/:series/instances/:sop/frames/1`, ({ request, params }) => {
    const ctx = authorize(request, params.pid, 'project');
    if (ctx instanceof Response) return ctx;
    const s = findStudy(ctx.projectId, String(params.study));
    if (!s || !s.sop_instance_uids.includes(String(params.sop))) return detail(403, '研究不在本專案，或不在檢查編號（Accession）清單內');
    return framesResponse(String(params.sop));
  }),
  // 工作台切片條的單張縮圖：合成一張灰階示意圖
  http.get(`${WADO}/series/:series/instances/:sop/thumbnail`, ({ request, params }) => {
    const ctx = authorize(request, params.pid, 'project');
    if (ctx instanceof Response) return ctx;
    const s = findStudy(ctx.projectId, String(params.study));
    const at = s ? s.sop_instance_uids.indexOf(String(params.sop)) : -1;
    if (!s || at < 0) return detail(403, '研究不在本專案，或不在檢查編號（Accession）清單內');
    const r = 18 + ((at * 7) % 12);
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64"><rect width="64" height="64" fill="black"/><circle cx="32" cy="32" r="${r}" fill="gray"/><circle cx="26" cy="30" r="6" fill="dimgray"/><circle cx="38" cy="30" r="6" fill="dimgray"/></svg>`;
    return new HttpResponse(svg, { headers: { 'Content-Type': 'image/svg+xml' } });
  }),
];
