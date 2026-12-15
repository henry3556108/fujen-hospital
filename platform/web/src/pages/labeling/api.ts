// 影像標註的 API 呼叫。頁面只透過 useLabelingApi() 取用，不直接組路徑。
import { useMemo } from 'react';
import { taipeiParts } from '../../components/format';
import { apiErrorFromResponse, networkError, withQuery, type ApiClient } from '../../api/client';
import { useSession } from '../../auth/SessionContext';
import { createDicomwebClient, type DicomwebClient } from './dicomweb';
import type {
  Annotation,
  AnnotationKind,
  AnnotationPayload,
  AnnotationSource,
  AutolabelModel,
  AutolabelBatch,
  AutolabelBatchItem,
  AutolabelRun,
  CsvKey,
  CsvResult,
  LabelDataset,
  LabelDatasetItems,
  LabelDatasetVersion,
  LabelSummary,
  NewAnnotation,
  NewAutolabelBatch,
  NewLabelDataset,
  SegImportResult,
} from './types';
import { platformEnv } from '../../runtimeConfig';

export interface TrainingRequest {
  /** 訓練型態：影像分類、分割、物件偵測 */
  trainingType: AnnotationKind;
  labels: string[];
  resize: number;
  validationSplit: number;
  testSplit: number;
  seed: number;
}

export interface TrainingJob {
  id: number;
  project_id: number;
  status: string;
  kind: string;
}

/**
 * 標註後直接訓練（TC-B02-06）：走 WP5b 的訓練 API。
 * 先存一份訓練設定（資料來源＝本專案的標註），再以範本送出訓練；平台會凍結當下的標註與影像，
 * 之後改標註不影響這次訓練。回傳的是訓練（training run），進度在「建模管理」查看。
 */
export function trainingSetting(request: TrainingRequest, name: string) {
  const validation = request.validationSplit;
  const test = request.testSplit;
  return {
    name,
    config: {
      kind: `image_${request.trainingType}`,
      source: { type: 'dicom', studies: 'all', label_source: { provider: 'annotations' } },
      image: { resize: [request.resize, request.resize], labels: request.labels },
      // 以整數百分比計算，避免 0.7 + 0.2 + 0.1 這類浮點誤差讓伺服器判為總和不等於 1
      split: { train: (100 - Math.round(validation * 100) - Math.round(test * 100)) / 100, validation, test },
      seed: request.seed,
    },
  };
}

export async function createTrainingJob(api: ApiClient, projectId: number, request: TrainingRequest): Promise<TrainingJob> {
  const root = `/api/projects/${projectId}/training`;
  const p = taipeiParts(new Date());
  const stamp = `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}:${p.second}`;
  const name = `標註頁訓練 ${stamp} ${Math.random().toString(36).slice(2, 6)}`;
  const setting = await api.post<{ id: number }>(`${root}/settings`, trainingSetting(request, name));
  return api.post<TrainingJob>(`${root}/settings/${setting.id}/runs`, { executor: 'template' });
}

export interface AnnotationFilter {
  studyUid?: string;
  sopUid?: string;
  kind?: AnnotationKind;
  source?: AnnotationSource;
}

/** CSV 匯入診斷時寫到哪一份標註資料集：加入既有（datasetId）或建立新的（datasetName）。 */
export type CsvDatasetTarget = { datasetId: number } | { datasetName: string };
export type FhirDiagnosisType = 'Condition' | 'DiagnosticReport';

export interface LabelingApi {
  projectId: number;
  dicomweb: DicomwebClient;
  summary(): Promise<LabelSummary>;
  list(filter?: AnnotationFilter): Promise<Annotation[]>;
  get(id: number): Promise<Annotation>;
  create(body: NewAnnotation): Promise<Annotation>;
  update(id: number, payload: AnnotationPayload): Promise<Annotation>;
  rate(id: number, rating: number | null): Promise<Annotation>;
  remove(id: number): Promise<void>;
  classifyCsv(file: File, key: CsvKey, keyColumn?: string, labelColumn?: string, target?: CsvDatasetTarget): Promise<CsvResult>;
  /** 從平台整合的 FHIR Server 依病歷號取得診斷（Condition／DiagnosticReport），做研究層級分類標註 */
  classifyFhir(target?: CsvDatasetTarget, resourceTypes?: FhirDiagnosisType[]): Promise<CsvResult>;
  /** 匯入 DICOM-SEG（一或多個檔）為分割標註；mapping 例如「Mass=tumor」，onlyMapped 只匯入有對照的類別 */
  importDicomSeg(files: File[], mapping?: string, onlyMapped?: boolean): Promise<SegImportResult>;
  /** 把自動影像標注的草稿標成已確認 */
  confirm(id: number): Promise<Annotation>;
  datasets(): Promise<LabelDataset[]>;
  dataset(id: number): Promise<LabelDataset>;
  createDataset(body: NewLabelDataset): Promise<LabelDataset>;
  updateDataset(id: number, body: Partial<NewLabelDataset>): Promise<LabelDataset>;
  removeDataset(id: number): Promise<void>;
  datasetItems(id: number, offset: number, limit: number): Promise<LabelDatasetItems>;
  datasetVersions(id: number): Promise<LabelDatasetVersion[]>;
  models(): Promise<AutolabelModel[]>;
  runs(): Promise<AutolabelRun[]>;
  /** replace=false：同影像同模型已有的未修改草稿保留，另存一筆（預設取代） */
  autolabel(model: string, studyUid: string, sopUid: string, replace?: boolean): Promise<{ run: AutolabelRun; annotation: Annotation; replaced_annotation_ids?: number[] }>;
  /** 送出前提醒：這張影像已有的同模型、未修改的待確認草稿 */
  autolabelDrafts(model: string, sopUid: string): Promise<Annotation[]>;
  /** 已取代的草稿還原成待確認；other_draft_ids＝同影像同模型目前其他未修改的草稿 */
  restore(id: number): Promise<Annotation & { other_draft_ids: number[] }>;
  /** 批次自動影像標注：建立後立即回應，背景逐張處理 */
  createBatch(body: NewAutolabelBatch): Promise<AutolabelBatch>;
  batches(): Promise<AutolabelBatch[]>;
  batch(id: number): Promise<AutolabelBatch & { items: AutolabelBatchItem[] }>;
  cancelBatch(id: number): Promise<AutolabelBatch>;
  /** 這一批仍待確認的標註一次確認 */
  confirmBatch(id: number): Promise<{ confirmed: number[] }>;
  train(request: TrainingRequest): Promise<TrainingJob>;
}

const API_BASE: string = platformEnv().VITE_API_BASE ?? '';
export const OHIF_BASE: string = platformEnv().VITE_OHIF_BASE ?? 'http://localhost:9081';

export function ohifUrl(projectId: number, studyUid: string): string {
  return `${OHIF_BASE}/viewer?StudyInstanceUIDs=${encodeURIComponent(studyUid)}&project=${projectId}`;
}

/** 自己組 multipart/form-data：內容是位元組陣列，瀏覽器與測試環境的 fetch 都能送。 */
export function multipart(
  fields: [string, string][],
  fileField: string,
  filename: string,
  data: Uint8Array,
): { body: Uint8Array<ArrayBuffer>; contentType: string } {
  return multipartFiles(fields, [{ field: fileField, filename, data, type: 'text/csv' }]);
}

/** 同 multipart，可以放多個檔案（測試環境的 FormData 會把檔名換成 blob，所以不用 FormData）。 */
export function multipartFiles(
  fields: [string, string][],
  files: { field: string; filename: string; data: Uint8Array; type: string }[],
): { body: Uint8Array<ArrayBuffer>; contentType: string } {
  const boundary = `----ai-platform-${Math.random().toString(36).slice(2)}${Date.now().toString(36)}`;
  const enc = new TextEncoder();
  const safe = (text: string) => text.replace(/[\r\n]/g, ' ').replace(/"/g, '%22');
  const chunks: Uint8Array[] = fields.map(([name, value]) =>
    enc.encode(`--${boundary}\r\nContent-Disposition: form-data; name="${safe(name)}"\r\n\r\n${value.replace(/[\r\n]/g, ' ')}\r\n`),
  );
  for (const f of files) {
    chunks.push(
      enc.encode(
        `--${boundary}\r\nContent-Disposition: form-data; name="${safe(f.field)}"; filename="${safe(f.filename)}"\r\n` +
          `Content-Type: ${f.type}\r\n\r\n`,
      ),
      f.data,
      enc.encode('\r\n'),
    );
  }
  chunks.push(enc.encode(`--${boundary}--\r\n`));
  const body = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
  let at = 0;
  for (const c of chunks) {
    body.set(c, at);
    at += c.length;
  }
  return { body, contentType: `multipart/form-data; boundary=${boundary}` };
}

function query(filter: AnnotationFilter): string {
  const q = new URLSearchParams();
  if (filter.studyUid) q.set('study_uid', filter.studyUid);
  if (filter.sopUid) q.set('sop_uid', filter.sopUid);
  if (filter.kind) q.set('kind', filter.kind);
  if (filter.source) q.set('source', filter.source);
  const text = q.toString();
  return text ? `?${text}` : '';
}

export function createLabelingApi(
  api: ApiClient,
  projectId: number,
  getToken: () => Promise<string | null>,
  base: string = API_BASE,
): LabelingApi {
  const root = `/api/projects/${projectId}/labels`;
  return {
    projectId,
    dicomweb: createDicomwebClient({ base, projectId, getToken }),
    summary: () => api.get(`${root}/summary`),
    list: (filter = {}) => api.get(`${root}/annotations${query(filter)}`),
    get: (id) => api.get(`${root}/annotations/${id}`),
    create: (body) => api.post(`${root}/annotations`, body),
    update: (id, payload) => api.put(`${root}/annotations/${id}`, { payload }),
    rate: (id, rating) => api.put(`${root}/annotations/${id}/rating`, { rating }),
    remove: (id) => api.delete(`${root}/annotations/${id}`),
    models: () => api.get(`${root}/autolabel/models`),
    runs: () => api.get(`${root}/autolabel/runs`),
    autolabel: (model, studyUid, sopUid, replace = true) =>
      api.post(`${root}/autolabel`, { model, study_instance_uid: studyUid, sop_instance_uid: sopUid, replace }),
    autolabelDrafts: (model, sopUid) =>
      api.get(`${root}/autolabel/drafts?${new URLSearchParams({ sop_instance_uid: sopUid, model })}`),
    restore: (id) => api.post(`${root}/annotations/${id}/restore`, {}),
    createBatch: (body) => api.post(`${root}/autolabel/batches`, body),
    batches: () => api.get(`${root}/autolabel/batches`),
    batch: (id) => api.get(`${root}/autolabel/batches/${id}`),
    cancelBatch: (id) => api.post(`${root}/autolabel/batches/${id}/cancel`, {}),
    confirmBatch: (id) => api.post(`${root}/autolabel/batches/${id}/confirm`, {}),
    train: (request) => createTrainingJob(api, projectId, request),
    confirm: (id) => api.post(`${root}/annotations/${id}/confirm`, {}),
    datasets: () => api.get(`${root}/datasets`),
    dataset: (id) => api.get(`${root}/datasets/${id}`),
    createDataset: (body) => api.post(`${root}/datasets`, body),
    updateDataset: (id, body) => api.put(`${root}/datasets/${id}`, body),
    removeDataset: (id) => api.delete(`${root}/datasets/${id}`),
    datasetItems: (id, offset, limit) => api.get(withQuery(`${root}/datasets/${id}/items`, { offset, limit })),
    datasetVersions: (id) => api.get(`${root}/datasets/${id}/versions`),
    classifyFhir: (target, resourceTypes) =>
      api.post(`${root}/classification-fhir`, {
        ...(target && 'datasetId' in target ? { dataset_id: target.datasetId } : {}),
        ...(target && 'datasetName' in target ? { dataset_name: target.datasetName } : {}),
        ...(resourceTypes ? { resource_types: resourceTypes } : {}),
      }),
    async classifyCsv(file, key, keyColumn, labelColumn, target) {
      // 檔案上傳用 multipart，共用的 ApiClient 只送 JSON，所以這裡自己組請求
      const fields: [string, string][] = [['key', key]];
      if (keyColumn) fields.push(['key_column', keyColumn]);
      if (labelColumn) fields.push(['label_column', labelColumn]);
      if (target && 'datasetId' in target) fields.push(['dataset_id', String(target.datasetId)]);
      if (target && 'datasetName' in target) fields.push(['dataset_name', target.datasetName]);
      const { body, contentType } = multipart(fields, 'file', file.name, new Uint8Array(await file.arrayBuffer()));
      const token = await getToken();
      let res: Response;
      try {
        res = await fetch(new URL(`${root}/classification-csv`, base || window.location.origin), {
          method: 'POST',
          headers: {
            Accept: 'application/json',
            'Content-Type': contentType,
            ...(token ? { Authorization: `Bearer ${token}` } : {}),
          },
          body,
        });
      } catch {
        throw networkError('POST');
      }
      if (!res.ok) throw await apiErrorFromResponse(res);
      return (await res.json()) as CsvResult;
    },
    async importDicomSeg(files, mapping, onlyMapped) {
      const fields: [string, string][] = [];
      if (mapping) fields.push(['mapping', mapping]);
      if (onlyMapped) fields.push(['only_mapped', 'true']);
      const parts = await Promise.all(
        files.map(async (f) => ({ field: 'files', filename: f.name, data: new Uint8Array(await f.arrayBuffer()), type: 'application/dicom' })),
      );
      const { body, contentType } = multipartFiles(fields, parts);
      const token = await getToken();
      let res: Response;
      try {
        res = await fetch(new URL(`${root}/import/dicom-seg`, base || window.location.origin), {
          method: 'POST',
          headers: {
            Accept: 'application/json',
            'Content-Type': contentType,
            ...(token ? { Authorization: `Bearer ${token}` } : {}),
          },
          body,
        });
      } catch {
        throw networkError('POST');
      }
      if (!res.ok) throw await apiErrorFromResponse(res);
      return (await res.json()) as SegImportResult;
    },
  };
}

/** 目前選取專案的標註 API；尚未選取專案時回 null。 */
export function useLabelingApi(): LabelingApi | null {
  const { api, auth, project } = useSession();
  const projectId = project?.id ?? null;
  return useMemo(
    () =>
      projectId === null
        ? null
        : createLabelingApi(api, projectId, async () => (await auth.getUser())?.accessToken ?? null),
    [api, auth, projectId],
  );
}
