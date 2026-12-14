// MSW：推論服務管理（/api/projects/:pid/models、/inference）。路徑、狀態碼、錯誤訊息照 platform/api/app/training。
// 每個專案有一個結構式資料分類模型與一個影像分類模型、一個物件偵測模型；結果由輸入決定（可重現）。只在 dev server 與測試使用。
// 批次推論是背景工作：POST 回 202（queued），之後每次 GET /inference/:iid 往前推一步：queued → running → succeeded。
import { http, HttpResponse, type JsonBodyType } from 'msw';
import type { Permission } from '../api/types';
import type { ImageResult, InferenceRecord, Model } from '../pages/inference/api';
import { meFor, seedDb, type MockDb } from './data';
import { modelTitles, sharedWith, trainedModels, trainingMock } from './training';

let mockDb: () => MockDb = (() => {
  const db = seedDb();
  return () => db;
})();

const API = '*/api/projects/:pid';
const json = (body: unknown, status = 200) => HttpResponse.json(body as JsonBodyType, { status });
const detail = (status: number, message: string) => json({ detail: message }, status);

// 4×4 灰階漸層 PNG
const PREVIEW =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAQAAAAECAAAAACMmsGiAAAAFklEQVR4nGNgYGD4z8DAwMDEwMDAAAAe+QMBxZ3a8AAAAABJRU5ErkJggg==';
// 4×4 RGBA，左上 2×2 半透明紅（分割疊圖）
const OVERLAY =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAQAAAAECAYAAACp8Z5+AAAAF0lEQVR4nGP47+DQ89/BoYcBCpgYSAYABYcEGToIaaUAAAAASUVORK5CYII=';
const r4 = (x: number) => Math.round(x * 10000) / 10000;
const FEATURES = ['age', 'bmi', 'glucose', 'sbp'];

/** 預載的 3 個模型，加上在建模管理訓練完成的模型（mocks/training.ts）。 */
/** 已刪除的模型編號（預載模型刪除後不再列出；resetInferenceMock 清空） */
const deletedModels = new Set<number>();

export function models(projectId: number): Model[] {
  return allModels(projectId).filter((m) => !deletedModels.has(m.id));
}

function allModels(projectId: number): Model[] {
  const base = { sha256: 'f'.repeat(64), created_by: 'pi01', created_at: '2026-09-29T01:00:00Z' };
  return [
    { ...base, id: projectId * 100 + 1, run_id: projectId * 100 + 1, name: 'diagnosis-rf-run1', kind: 'tabular_classification', format: 'pkl',
      filename: 'diagnosis-rf-run1.pkl', card: { target: 'diagnosis', features: FEATURES, classes: ['0', '1'] } },
    { ...base, id: projectId * 100 + 2, run_id: projectId * 100 + 2, name: 'modality-cnn-run2', kind: 'image_classification', format: 'h5',
      filename: 'modality-cnn-run2.h5', card: { label_names: ['CT', 'MR'], input: { resize: [32, 32] } } },
    { ...base, id: projectId * 100 + 3, run_id: projectId * 100 + 3, name: 'nodule-det-run3', kind: 'image_detection', format: 'h5',
      filename: 'nodule-det-run3.h5', card: { label_names: ['nodule'], input: { resize: [32, 32] } } },
    ...trainedModels(projectId),
  ];
}

interface Stored extends InferenceRecord {
  project_id: number;
  download: string;
  /** 批次推論完成後的結果（完成前 result 是 null） */
  final?: InferenceRecord['result'];
}
const records: Stored[] = [];

function authorize(request: Request, pid: string | readonly string[] | undefined, permission: Permission) {
  const auth = request.headers.get('authorization') ?? '';
  const m = /^bearer test-token:(.+)$/i.exec(auth);
  if (!auth) return detail(401, '未登入');
  if (!m) return detail(401, '登入已失效，請重新登入');
  const me = meFor(mockDb(), m[1]);
  if (!me) return detail(401, '帳號不存在或已停用');
  const project = me.projects.find((p) => p.id === Number(pid));
  if (!project || !project.permissions.includes(permission)) {
    return json({ detail: { code: 'forbidden', permission, message: `你沒有 ${permission} 權限` } }, 403);
  }
  return { username: me.username, projectId: project.id };
}

function hash(text: string): number {
  let h = 7;
  for (const ch of text) h = (h * 31 + ch.charCodeAt(0)) % 1000003;
  return h;
}

/** 照推論服務：index 是第幾個上傳檔，dicom 是檔頭識別欄位（批次預測的影像都來自 DICOM，帶 Accession 與病歷號）。 */
function imageResult(model: Model, name: string, index: number, dicom?: ImageResult['dicom']): ImageResult {
  const h = hash(`${name}#${index}`);
  const names = model.card.label_names ?? ['a'];
  const base = { name, slice: 0, index, preview: PREVIEW, ...(dicom ? { dicom } : {}) };
  if (model.kind === 'image_detection') {
    return { ...base, boxes: [{ label: names[0], score: 0.5 + (h % 50) / 100, bbox: [4 + (h % 8), 6, 10, 12] }] };
  }
  if (model.kind === 'image_segmentation') {
    const share = r4((h % 20) / 100);
    return { ...base, mask: { background: r4(1 - share), [names[0]]: share }, ...(share > 0 ? { overlay: OVERLAY } : {}) };
  }
  const label = names[h % names.length];
  const top = 0.55 + (h % 40) / 100;
  return { ...base, label, scores: Object.fromEntries(names.map((n) => [n, n === label ? top : 1 - top])) };
}

/** 結構式推論結果：分類模型另加機率欄，二元分類再加陽性類別的機率欄（放在 prediction 前面），說明欄寫中文（照 service._tabular_result）。 */
function tabular(model: Model, rows: Record<string, string>[], columns: string[]) {
  const features = model.card.inputs?.map((i) => i.name) ?? model.card.features ?? FEATURES;
  const classify = model.kind === 'tabular_classification';
  const classes = model.card.classes ?? ['0', '1'];
  const positive = classify && classes.length === 2 ? classes[1] : null;
  const target = model.card.target ?? '結果';
  const impute = model.card.missing === 'impute';
  const out = rows.map((r) => {
    const gaps = features.filter((f) => (r[f] ?? '') === '');
    const missing = gaps.length > 0 && !impute;
    const filled = gaps.map((f) => `${f} 缺值，已用訓練集的中位數補上`).join('；');
    const h = hash(JSON.stringify(r));
    const prediction = missing ? '' : classify ? String(h % 2) : String(100 + (h % 50));
    const p = 0.5 + (h % 50) / 100;
    const probability = missing ? '' : String(p);
    const chance = missing || positive === null ? '' : String(prediction === positive ? p : Math.round((1 - p) * 10000) / 10000);
    const head = positive !== null ? `${target}＝${positive} 的機率 ${Math.round(Number(chance) * 100)}%` : `預測為「${prediction}」的機率 ${Math.round(p * 100)}%`;
    const note = missing ? '特徵含缺值，無法推論' : classify ? `${head}${filled ? `（${filled}）` : ''}` : filled;
    return [...columns.map((c) => r[c] ?? ''), ...(positive !== null ? [chance] : []), prediction, ...(classify ? [probability] : []), note];
  });
  return {
    columns: [...columns, ...(positive !== null ? ['prediction_positive_probability'] : []), 'prediction', ...(classify ? ['prediction_probability'] : []), 'prediction_note'],
    rows: out, prediction_column: 'prediction', ...(positive !== null ? { positive_label: positive } : {}),
  };
}

function parseCsv(text: string): { columns: string[]; rows: Record<string, string>[] } {
  const lines = text.replace(/^﻿/, '').trim().split(/\r?\n/);
  const columns = lines[0].split(',');
  return { columns, rows: lines.slice(1).map((l) => Object.fromEntries(l.split(',').map((v, i) => [columns[i], v]))) };
}

function store(ctx: { username: string; projectId: number }, model: Model, mode: 'batch' | 'upload', result: Stored['result']): Stored {
  const count = result && 'rows' in result ? result.rows.length : result && 'results' in result ? result.results.length : 0;
  const csv = result && 'rows' in result ? [result.columns, ...result.rows].map((r) => r.join(',')).join('\n') + '\n' : JSON.stringify(result);
  const id = records.length + 1;
  const common = {
    id, model_id: model.id, project_id: ctx.projectId, mode, user: ctx.username, count, message: '',
    result_format: result && 'rows' in result ? 'csv' : 'json', created_at: new Date().toISOString(), download: csv,
  } as const;
  const record: Stored =
    mode === 'batch'
      ? { ...common, status: 'queued', has_result: false, result: null, final: result, job_id: 500 + id, started_at: null, finished_at: null }
      : { ...common, status: 'succeeded', has_result: true, result, job_id: null, started_at: null, finished_at: null };
  records.push(record);
  return record;
}

/** 線上推論（部署端點）的紀錄：mode online、帶 deployment_id；結果存成 JSON。回傳紀錄編號。 */
export function storeOnline(projectId: number, model: Model, username: string, deploymentId: number, count: number, body: string): number {
  const id = records.length + 1;
  records.push({
    id, model_id: model.id, project_id: projectId, deployment_id: deploymentId, mode: 'online', user: username, count, message: '',
    result_format: 'json', created_at: new Date().toISOString(), download: body, status: 'succeeded', has_result: true,
    result: null, job_id: null, started_at: null, finished_at: null,
  });
  return id;
}

/** 批次推論往前推一步（每次查詢一步）。 */
function advance(r: Stored) {
  const now = new Date().toISOString();
  if (r.status === 'queued') Object.assign(r, { status: 'running', started_at: now });
  else if (r.status === 'running') Object.assign(r, { status: 'succeeded', has_result: true, result: r.final, finished_at: now });
}

const view = ({ download: _d, project_id: _p, final: _f, ...rest }: Stored): InferenceRecord => rest;
const find = (ctx: { projectId: number }, iid: unknown) => records.find((x) => x.id === Number(iid) && x.project_id === ctx.projectId);

export function createInferenceHandlers(getDb: () => MockDb) {
  mockDb = getDb;
  return inferenceHandlers;
}

const inferenceHandlers = [
  http.get(`${API}/models`, ({ request, params }) => {
    const ctx = authorize(request, params.pid, 'prediction');
    if (ctx instanceof Response) return ctx;
    const shared = sharedWith(ctx.projectId, ctx.username);
    const titles = modelTitles(ctx.projectId, ctx.username);
    const deployed = new Set(trainingMock().deployments.filter((d) => d.project_id === ctx.projectId).map((d) => d.model_id));
    return json(models(ctx.projectId).map((m) => ({ ...m, shared_with_me: shared.has(m.id), shared_by: shared.get(m.id) ?? null, title: titles.get(m.id) ?? null, deployed: deployed.has(m.id) })));
  }),
  // 刪除模型（照 router.delete_model）：Training；部署中或批次推論未結束 409；推論紀錄一併刪除
  http.delete(`${API}/models/:mid`, ({ request, params }) => {
    const ctx = authorize(request, params.pid, 'training');
    if (ctx instanceof Response) return ctx;
    const model = models(ctx.projectId).find((m) => m.id === Number(params.mid));
    if (!model) return detail(404, `找不到模型 ${String(params.mid)}`);
    const deps = trainingMock().deployments.filter((d) => d.project_id === ctx.projectId && d.model_id === model.id);
    if (deps.length) return detail(409, `模型「${model.name}」部署中（${deps.map((d) => d.name).join('、')}），請先到「模型部署」停止部署再刪除`);
    const busy = records.filter((r) => r.project_id === ctx.projectId && r.model_id === model.id && ['queued', 'running', 'held'].includes(r.status)).length;
    if (busy) return detail(409, `模型「${model.name}」還有 ${busy} 筆批次推論在排隊或執行，請等完成或取消後再刪除`);
    for (let i = records.length - 1; i >= 0; i--) if (records[i].project_id === ctx.projectId && records[i].model_id === model.id) records.splice(i, 1);
    deletedModels.add(model.id);
    return new HttpResponse(null, { status: 204 });
  }),
  http.get(`${API}/models/:mid/inference`, ({ request, params }) => {
    const ctx = authorize(request, params.pid, 'prediction');
    if (ctx instanceof Response) return ctx;
    const rows = records.filter((r) => r.project_id === ctx.projectId && r.model_id === Number(params.mid));
    return json(rows.map(({ result: _r, ...r }) => view({ ...r, result: undefined } as Stored)).reverse());
  }),
  http.post(`${API}/models/:mid/inference/batch`, ({ request, params }) => {
    const ctx = authorize(request, params.pid, 'prediction');
    if (ctx instanceof Response) return ctx;
    const model = models(ctx.projectId).find((m) => m.id === Number(params.mid));
    if (!model) return detail(404, `找不到模型 ${String(params.mid)}`);
    if (model.kind.startsWith('image_')) {
      const results = Array.from({ length: 20 }, (_, i) => {
        const n = String(i + 1).padStart(4, '0');
        // 照 batch._identify：資料集批次預測的影像名稱是 SOP UID，Accession／病歷號由平台影像索引補上
        const sop = `2.25.1000${n}`;
        return imageResult(model, sop, i, { accession_number: `ACC${n}`, patient_id: `P${n}`, modality: 'CT', sop_instance_uid: sop });
      });
      return json(view(store(ctx, model, 'batch', { results, label_names: model.card.label_names ?? [] })), 202);
    }
    // 結果保留實際值（照 batch._result：送進模型的輸入不含答案，結果把實際值放回原位置）
    const target = model.card.target;
    const rows = Array.from({ length: 20 }, (_, i) => ({ patient_id: `P${1000 + i}`, age: String(40 + i), bmi: '24.5', glucose: i === 3 ? '' : '101', sbp: '120',
      ...(target ? { [target]: String(hash(`P${1000 + i}`) % 2) } : {}) }));
    return json(view(store(ctx, model, 'batch', tabular(model, rows, ['patient_id', ...FEATURES, ...(target ? [target] : [])]))), 202);
  }),
  http.post(`${API}/models/:mid/inference/upload`, async ({ request, params }) => {
    const ctx = authorize(request, params.pid, 'prediction');
    if (ctx instanceof Response) return ctx;
    const model = models(ctx.projectId).find((m) => m.id === Number(params.mid));
    if (!model) return detail(404, `找不到模型 ${String(params.mid)}`);
    const form = await request.formData();
    const files = form.getAll('files').filter((f): f is File => typeof f !== 'string');
    if (files.length === 0) return detail(422, '請上傳至少一個檔案');
    if (model.kind.startsWith('image_')) {
      // 掃毒：檔名含 eicar 的檔案模擬被攔下，其餘照常推論
      const blocked = files.filter((f) => /eicar/i.test(f.name)).map((f) => ({ name: f.name, reason: '掃毒攔截：Eicar-Signature' }));
      const clean = files.filter((f) => !/eicar/i.test(f.name));
      if (clean.length === 0) return json({ detail: { code: 'all_files_blocked', message: '所有檔案都未通過掃毒，已拒絕', blocked } }, 422);
      const results = clean.map((f, i) => imageResult(model, f.name, i));
      return json(view(store(ctx, model, 'upload', { results, label_names: model.card.label_names ?? [], blocked })), 201);
    }
    const source = form.get('source');
    if (source !== null && source !== '' && source !== 'try') return detail(422, 'source 只能是 try（即時推論）或省略');
    const { columns, rows } = parseCsv(await files[0].text());
    const needed = model.card.inputs?.map((i) => i.name) ?? model.card.features ?? FEATURES;
    const missing = needed.filter((f) => !columns.includes(f));
    if (missing.length) return detail(422, `資料缺少 Feature 欄位：${missing.join('、')}`);
    const record = store(ctx, model, 'upload', tabular(model, rows, columns));
    record.input = { files: files.map((f) => ({ name: f.name, size: f.size })), ...(source === 'try' ? { source: 'try' } : {}) };
    return json(view(record), 201);
  }),
  // 招標七-9：一個部署的推論紀錄（照 router.deployment_inference；需要 Training，同部署清單）
  http.get(`${API}/deployments/:did/inference`, ({ request, params }) => {
    const ctx = authorize(request, params.pid, 'training');
    if (ctx instanceof Response) return ctx;
    const rows = records.filter((r) => r.project_id === ctx.projectId && r.deployment_id === Number(params.did));
    return json(rows.map(({ result: _r, ...r }) => view({ ...r, result: undefined } as Stored)).reverse());
  }),
  http.get(`${API}/inference/:iid`, ({ request, params }) => {
    const ctx = authorize(request, params.pid, 'prediction');
    if (ctx instanceof Response) return ctx;
    const r = find(ctx, params.iid);
    if (!r) return detail(404, `找不到推論紀錄 ${String(params.iid)}`);
    advance(r);
    return json(view(r));
  }),
  http.post(`${API}/inference/:iid/cancel`, ({ request, params }) => {
    const ctx = authorize(request, params.pid, 'prediction');
    if (ctx instanceof Response) return ctx;
    const r = find(ctx, params.iid);
    if (!r) return detail(404, `找不到推論紀錄 ${String(params.iid)}`);
    if (r.mode !== 'batch') return detail(409, `推論 ${r.id} 不是批次推論，無法取消`);
    if (r.status !== 'queued' && r.status !== 'running') return detail(409, `推論 ${r.id} 已結束（${r.status}），無法取消`);
    Object.assign(r, { status: 'cancelled', message: `由 ${ctx.username} 取消`, finished_at: new Date().toISOString() });
    const { result: _r, ...out } = view(r);
    return json(out);
  }),
  http.get(`${API}/inference/:iid/download`, ({ request, params }) => {
    const ctx = authorize(request, params.pid, 'prediction');
    if (ctx instanceof Response) return ctx;
    const r = find(ctx, params.iid);
    if (!r) return detail(404, `找不到推論紀錄 ${String(params.iid)}`);
    if (r.status === 'queued' || r.status === 'running') return detail(409, `推論 ${r.id} 尚未完成，請稍後再下載`);
    if (!r.has_result) return detail(404, `推論紀錄 ${r.id} 沒有結果（${r.message || r.status}）`);
    return new HttpResponse(r.download, {
      headers: {
        'Content-Type': r.result_format === 'csv' ? 'text/csv; charset=utf-8' : 'application/json',
        'Content-Disposition': `attachment; filename="inference-${r.id}.${r.result_format}"`,
      },
    });
  }),
];

/** 測試用：清掉推論紀錄 */
export function resetInferenceMock() {
  records.length = 0;
  deletedModels.clear();
}
