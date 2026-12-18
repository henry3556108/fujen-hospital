// WP7「LLM No-code 開發與應用」的 API 型別與呼叫。回應形狀與 platform/api/app/llm 相同。
import { ApiError, apiErrorFromResponse, networkError, type ApiClient } from '../../api/client';
import type { AuthAdapter } from '../../auth/adapter';

export interface GenerationParams {
  temperature: number;
  max_new_tokens: number;
  repetition_penalty: number;
  length_penalty: number;
  top_k: number;
  top_p: number;
  system_prompt: string;
}

export const PARAM_FIELDS: { key: keyof Omit<GenerationParams, 'system_prompt'>; label: string; hint: string; min: number; max: number; step: number }[] = [
  { key: 'temperature', label: 'Temperature', hint: '控制回答的變化，數值越高越多變。', min: 0, max: 2, step: 0.05 },
  { key: 'max_new_tokens', label: 'Max New Tokens', hint: '控制回答的長度上限。', min: 1, max: 8192, step: 1 },
  { key: 'repetition_penalty', label: 'Repetition Penalty', hint: '降低重複內容的機率。', min: 0.1, max: 2, step: 0.05 },
  { key: 'length_penalty', label: 'Length Penalty', hint: '調整回答長度的偏好。', min: -2, max: 2, step: 0.05 },
  { key: 'top_k', label: 'Top K', hint: '每次只從前 K 個候選詞挑選。', min: 1, max: 1000, step: 1 },
  { key: 'top_p', label: 'Top P', hint: '只從累積機率達 P 的候選詞挑選。', min: 0.01, max: 1, step: 0.01 },
];

export interface Source {
  document_id: number;
  filename: string;
  chunk_index: number;
  score: number;
  content?: string;
}

export interface ChatMessage {
  id: number;
  role: 'user' | 'assistant';
  content: string;
  sources: Source[];
  call_id: number | null;
}

export interface ChatReply {
  session_id: number;
  mode: 'free' | 'kb';
  model: string;
  message: ChatMessage;
  call_id: number;
  latency_ms: number;
  /** 模型停止的原因；length＝達到「最大長度」被截斷 */
  finish_reason?: string;
  truncated?: boolean;
}

/** 管理者指定的預設模型（LLM 模型管理）：Playground、Prompt、服務沒選模型時用它 */
export interface DefaultModelSetting {
  configured: string | null;
  effective: string | null;
  /** 設定的模型目前是否可用（被卸載時改用 effective） */
  available: boolean;
  models: string[];
  updated_by: string | null;
  updated_at: string | null;
}

/** 知識庫分段建議值：中文指引一條規定常超過 500 字，800 字＋前後重疊 200 字較不會把同一條規定切成兩半 */
export const KB_CHUNK_DEFAULTS = { chunk_size: 800, chunk_overlap: 200 } as const;
export const KB_CHUNK_LIMITS = { min: 200, max: 2000 } as const;

/** 可用來對話的模型：預設對話模型在第一個，後面是已載入的其他對話模型（不含向量模型），最後是已啟用的外部模型。 */
export interface AvailableModels {
  default: string;
  models: string[];
  configured: boolean;
  api: 'ollama' | 'openai' | null;
  embed_model: string;
  /** 外部模型（OpenAI 相容 API）：對話內容會送到 host */
  external?: { name: string; host: string; remote_model: string }[];
}

/** 外部模型（OpenAI 相容 API，招標八-1）：API Key 不會回傳，只看得到有沒有設定 */
export interface ExternalModel {
  name: string;
  base_url: string;
  host: string;
  remote_model: string;
  has_api_key: boolean;
  enabled: boolean;
  note: string;
  created_by: string;
  updated_by: string | null;
}

export interface ExternalModelIn {
  name?: string;
  base_url?: string;
  remote_model?: string;
  api_key?: string | null;
  clear_api_key?: boolean;
  enabled?: boolean;
  note?: string;
}

/** 選到外部模型時的說明：資料會送到哪台主機 */
export function externalHost(available: AvailableModels | null | undefined, model: string): string | null {
  return available?.external?.find((m) => m.name === model)?.host ?? null;
}

/** 對話模型下拉選單的文字 */
export function modelLabel(available: AvailableModels, model: string): string {
  if (model === available.default) return `${model}（預設）`;
  return externalHost(available, model) ? `${model}（外部服務）` : model;
}

/** 載入設定「GPU 類型」的選項：平台 GPU 群組（含型號）＋只用 CPU（招標八-4） */
export interface GpuOption {
  value: string;
  kind: 'gpu' | 'cpu';
  group: string | null;
  pool: string | null;
  mode: 'exclusive' | 'shared' | null;
  gpu_count: number;
  gpu_model: string;
  model_source: 'group' | 'node_label' | '';
  available: boolean;
  reason: string;
}

export function gpuOptionLabel(o: GpuOption): string {
  if (o.kind === 'cpu') return '只用 CPU';
  const mode = o.mode === 'shared' ? '共享' : '獨占';
  return `${o.value}（${mode}・${o.gpu_model || '型號未設定'}・${o.gpu_count} 張）`;
}

export interface KnowledgeBase {
  id: number;
  name: string;
  description: string;
  embed_model: string;
  documents: number;
  chunks: number;
  chunk_size?: number;
  chunk_overlap?: number;
}

export interface KbDocument {
  id: number;
  filename: string;
  format: string;
  chunks: number;
  size: number;
  uploaded_by: string;
  uploaded_at?: string | null;
}

export interface UploadResult {
  counts: { indexed: number; duplicate: number; failed: number };
  results: { filename: string; status: 'indexed' | 'duplicate' | 'failed'; reason: string }[];
}

/** 可見範圍：個人、專案內公開、全系統公開（任何登入的帳號都看得到；招標八-2） */
export type PromptVisibility = 'personal' | 'public' | 'global';

export const VISIBILITY_LABEL: Record<PromptVisibility, string> = { personal: '個人', public: '公開', global: '全系統公開' };

/** 下拉選單的 Prompt 名稱加上可見範圍；標題本身已經以「（公開）」等結尾時不再重複（B14「（公開）（公開）」） */
export function promptOptionLabel(p: { title: string; visibility: PromptVisibility }): string {
  const label = VISIBILITY_LABEL[p.visibility] ?? p.visibility;
  const title = p.title.trim();
  return title.endsWith(`（${label}）`) || title.endsWith(`(${label})`) ? title : `${title}（${label}）`;
}

export interface PromptTemplate {
  id: number;
  owner: string;
  visibility: PromptVisibility;
  title: string;
  content: string;
  tags: string[];
  /** 目前登入者可否修改／刪除（只有建立者與 Admin）；舊版 API 沒有這個欄位時由畫面依建立者判斷 */
  can_manage?: boolean;
}

export interface CatalogModel {
  name: string;
  source: string;
  repo: string;
  revision: string;
  sha256: string;
  license: string;
  requires_token: boolean;
  has_remote_code: boolean;
  installed: boolean;
  loaded: boolean;
  remote_code_approved: boolean;
  /** 目前使用者能否刪除這個已安裝的模型（下載的人或管理者）；舊版 API 沒有這個欄位 */
  can_manage?: boolean;
}

/** 管理者新增模型前，系統向來源查到的內容 */
export interface ModelInspection {
  source: string;
  repo: string;
  commit: string;
  sha256: string;
  has_remote_code: boolean;
  gated: boolean;
  files: string[];
  total_bytes: number;
}

/** 使用者自行輸入 Hugging Face 模型名稱申請新增模型（招標八-1）；Token 不存、不回傳 */
export interface ModelProposal {
  id: number;
  project_id: number | null;
  name: string;
  source: string;
  repo: string;
  revision: string;
  sha256: string;
  gated: boolean;
  has_remote_code: boolean;
  files: string[];
  total_bytes: number;
  note: string;
  status: 'pending' | 'approved' | 'rejected';
  user: string;
  requested_at: string | null;
  reviewer: string | null;
  reviewed_at: string | null;
  message: string;
  download_id: number | null;
}

export interface Download {
  id: number;
  name: string;
  status: 'pending' | 'approved' | 'rejected' | 'downloading' | 'completed' | 'failed';
  user: string;
  reviewer: string | null;
  commit: string | null;
  hash: string | null;
  time: string | null;
  mode: string | null;
  message: string;
  progress?: { done: number; total: number | null } | null;
}

/** 模型服務回報的實際載入狀態（Ollama：量化等級、執行緒數、在 GPU 或 CPU、顯示記憶體） */
export interface ModelRuntimeStatus {
  name: string;
  loaded: boolean;
  config: LoadConfig;
  runtime: {
    running: boolean;
    quantization_level?: string | null;
    quantization?: string;
    num_thread: number | null;
    processor: string | null;
    vram_bytes?: number | null;
    memory_bytes?: number | null;
    runtime: string;
  } | null;
}

export interface LoadConfig {
  quantization: 'none' | '4bit' | '8bit';
  cpu: number;
  memory_gb: number;
  /** GPU 群組名稱或 cpu */
  gpu_type: string;
  gpu_count: number;
}

export interface PublishedService {
  id: number;
  slug: string;
  name: string;
  model: string;
  kb_id: number | null;
  prompt_id?: number | null;
  prompt_content?: string;
  enabled: boolean;
  grants: string[];
  endpoint: string;
}

export interface Workflow {
  id: number;
  name: string;
  description: string;
  definition: { state: Record<string, unknown>; entry: string; nodes: WorkflowNode[]; edges: string[][] };
  created_by?: string;
  updated_at?: string | null;
}

/** 節點定義；條件節點另有 key、operator、then、else */
export interface WorkflowNode {
  id: string;
  type: string;
  kb_id?: number;
  page_id?: number;
  then?: string;
  else?: string;
  [key: string]: unknown;
}

export interface NodeRecord {
  seq: number;
  node: string;
  type: string;
  status: string;
  state_out: Record<string, unknown>;
  error: string;
  context_source: string | null;
  llm_request: unknown;
  llm_response: unknown;
}

export interface WorkflowRun {
  id: number;
  /** running：背景執行中（網頁送出後輪詢到不是 running 為止） */
  status: 'running' | 'succeeded' | 'failed';
  error: string;
  final_state: Record<string, unknown> | null;
  nodes: NodeRecord[];
  input?: Record<string, unknown>;
  started_at?: string | null;
  finished_at?: string | null;
}

/** 執行紀錄清單（不含逐節點內容） */
export type WorkflowRunSummary = Omit<WorkflowRun, 'nodes'>;

export interface WikiPageSummary {
  id: number;
  path: string;
  title: string;
  updated_by?: string;
  updated_at?: string | null;
}

export interface WikiPage extends WikiPageSummary {
  content: string;
  description: string;
}

export interface WikiVersion {
  version_id: number;
  date: string;
  author: string;
  action: string;
}

export interface WikiAnswer {
  answer: string;
  context_source: string;
  pages: { page_id: number; title: string; path: string }[];
  call_id: number;
}

/** 平台對模型服務的逾時是 25 秒；網頁再設一道上限，保證 30 秒內一定出現重試提示。 */
export const CHAT_TIMEOUT_MS = 28_000;

export class ChatTimeout extends ApiError {
  constructor() {
    super(504, '模型回應逾時，請重試。可能原因：模型剛載入到 GPU（第一次比較慢）、同時有其他人在使用，或問題與參考資料太長。可以稍等再試，或縮短問題、減少參考資料。', [], 'llm_timeout');
  }
}

/** 逾時或模型服務中斷：可以直接重試。 */
export function isRetryable(error: unknown): boolean {
  return error instanceof ApiError && (error.code === 'llm_timeout' || error.code === 'llm_unavailable' || error.status === 0);
}

function withTimeout<T>(work: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new ChatTimeout()), ms);
    work.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (e) => {
        clearTimeout(timer);
        reject(e);
      },
    );
  });
}

export function llmApi(api: ApiClient, projectId: number, options: { auth?: AuthAdapter; apiBase?: string } = {}) {
  const base = `/api/projects/${projectId}/llm`;
  return {
    // Playground
    chat: (body: { mode: 'free' | 'kb'; message: string; kb_id?: number | null; session_id?: number | null; prompt_id?: number | null; model?: string | null }, timeoutMs = CHAT_TIMEOUT_MS) =>
      withTimeout(api.post<ChatReply>(`${base}/chat`, body), timeoutMs),
    availableModels: () => api.get<AvailableModels>(`${base}/models/available`),
    getParams: () => api.get<GenerationParams>(`${base}/generation-params`),
    putParams: (p: GenerationParams) => api.put<GenerationParams>(`${base}/generation-params`, p),
    // 知識庫
    knowledgeBases: () => api.get<KnowledgeBase[]>(`${base}/knowledge-bases`),
    createKb: (name: string, description: string, chunk: { chunk_size: number; chunk_overlap: number } = KB_CHUNK_DEFAULTS) =>
      api.post<KnowledgeBase>(`${base}/knowledge-bases`, { name, description, ...chunk }),
    updateKb: (id: number, body: { description?: string; chunk_size?: number; chunk_overlap?: number }) =>
      api.patch<KnowledgeBase & { reindexed: { documents: number; chunks: number } | null }>(`${base}/knowledge-bases/${id}`, body),
    reindexKb: (id: number) => api.post<KnowledgeBase & { reindexed: { documents: number; chunks: number } }>(`${base}/knowledge-bases/${id}/reindex`, {}),
    deleteKb: (id: number) => api.delete(`${base}/knowledge-bases/${id}`),
    documents: (id: number) => api.get<KbDocument[]>(`${base}/knowledge-bases/${id}/documents`),
    deleteDocument: (id: number, documentId: number) => api.delete(`${base}/knowledge-bases/${id}/documents/${documentId}`),
    async upload(id: number, files: File[]): Promise<UploadResult> {
      // 多檔上傳用 multipart，不經 JSON 用的 ApiClient
      const form = new FormData();
      for (const f of files) form.append('files', f, f.name);
      const token = (await options.auth?.getUser())?.accessToken;
      const url = new URL(`${base}/knowledge-bases/${id}/documents`, options.apiBase || window.location.origin);
      let res: Response;
      try {
        res = await fetch(url, { method: 'POST', body: form, headers: token ? { Authorization: `Bearer ${token}` } : {} });
      } catch {
        throw networkError('POST');
      }
      if (!res.ok) throw await apiErrorFromResponse(res);
      return (await res.json()) as UploadResult;
    },
    // Prompt 範本
    prompts: (q = '', tag = '') => {
      const params = new URLSearchParams();
      if (q) params.set('q', q);
      if (tag) params.set('tag', tag);
      const qs = params.toString();
      return api.get<PromptTemplate[]>(`${base}/prompts${qs ? `?${qs}` : ''}`);
    },
    createPrompt: (p: Pick<PromptTemplate, 'title' | 'content' | 'tags' | 'visibility'>) => api.post<PromptTemplate>(`${base}/prompts`, p),
    deletePrompt: (id: number) => api.delete(`${base}/prompts/${id}`),
    // 模型
    catalog: () => api.get<CatalogModel[]>(`${base}/models/catalog`),
    downloads: () => api.get<Download[]>(`${base}/models/downloads`),
    requestDownload: (name: string) => api.post<Download>(`${base}/models/downloads`, { name }),
    executeDownload: (id: number, token: string) => api.post<Download>(`${base}/models/downloads/${id}/execute`, { token: token || null }),
    deleteModel: (name: string) => api.delete(`${base}/models/${name}`),
    getLoadConfig: (name: string) => api.get<LoadConfig>(`${base}/models/${name}/load-config`),
    // 只送設定欄位：GET 的回應另有 name、updated_by 等，API 不接受多餘欄位（422）
    putLoadConfig: (name: string, { quantization, cpu, memory_gb, gpu_type, gpu_count }: LoadConfig) =>
      api.put<LoadConfig>(`${base}/models/${name}/load-config`, { quantization, cpu, memory_gb, gpu_type, gpu_count }),
    loadModel: (name: string) => api.post<{ loaded: boolean; trust_remote_code: boolean }>(`${base}/models/${name}/load`),
    unloadModel: (name: string) => api.post(`${base}/models/${name}/unload`),
    modelRuntime: (name: string) => api.get<ModelRuntimeStatus>(`${base}/models/${name}/runtime`),
    gpuOptions: () => api.get<GpuOption[]>(`${base}/models/gpu-options`),
    externalModels: () => api.get<ExternalModel[]>(`${base}/models/external`),
    createExternal: (body: ExternalModelIn) => api.post<ExternalModel>('/api/admin/llm/external-models', body),
    updateExternal: (name: string, body: ExternalModelIn) => api.patch<ExternalModel>(`/api/admin/llm/external-models/${encodeURIComponent(name)}`, body),
    deleteExternal: (name: string) => api.delete(`/api/admin/llm/external-models/${encodeURIComponent(name)}`),
    testExternal: (name: string) =>
      api.post<{ ok: boolean; listed: boolean; message: string }>(`/api/admin/llm/external-models/${encodeURIComponent(name)}/test`),
    proposals: () => api.get<ModelProposal[]>(`${base}/models/proposals`),
    proposeModel: (repo: string, token: string, files: string[], note: string) =>
      api.post<ModelProposal>(`${base}/models/proposals`, { repo, token: token || null, files, note }),
    defaultModel: () => api.get<DefaultModelSetting>('/api/admin/llm/default-model'),
    setDefaultModel: (model: string) => api.put<DefaultModelSetting>('/api/admin/llm/default-model', { model }),
    clearDefaultModel: () => api.delete<DefaultModelSetting>('/api/admin/llm/default-model'),
    adminDownloads: () => api.get<Download[]>('/api/admin/llm/downloads'),
    review: (id: number, approve: boolean) => api.post<Download>(`/api/admin/llm/downloads/${id}/${approve ? 'approve' : 'reject'}`, {}),
    inspectModel: (repo: string, token: string, files: string[]) =>
      api.post<ModelInspection>('/api/admin/llm/whitelist/inspect', { repo, token: token || null, files }),
    addModel: (name: string, seen: ModelInspection, files: string[]) =>
      api.post('/api/admin/llm/whitelist', {
        name, source: seen.source, repo: seen.repo, revision: seen.commit, sha256: seen.sha256,
        requires_token: seen.gated, has_remote_code: seen.has_remote_code, files,
      }),
    /** 移出預載模型清單（白名單；只有 Admin）。已下載或下載中的回 409 */
    removeFromList: (name: string) => api.delete(`/api/admin/llm/whitelist/${encodeURIComponent(name)}`),
    approveRemoteCode: (name: string) => api.post(`/api/admin/llm/models/${name}/remote-code-approval`),
    // 發布 API
    services: () => api.get<PublishedService[]>(`${base}/services`),
    publish: (body: { slug: string; name: string; kb_id: number | null; grants: string[]; model?: string | null; prompt_id?: number | null }) =>
      api.post<PublishedService>(`${base}/services`, body),
    setGrants: (id: number, grants: string[]) => api.put<PublishedService>(`${base}/services/${id}/grants`, { grants }),
    setEnabled: (id: number, enabled: boolean) => api.patch<PublishedService>(`${base}/services/${id}`, { enabled }),
    unpublish: (id: number) => api.delete(`${base}/services/${id}`),
    // 工作流
    workflows: () => api.get<Workflow[]>(`${base}/workflows`),
    createWorkflow: (name: string, definition: unknown, description = '') => api.post<Workflow>(`${base}/workflows`, { name, description, definition }),
    updateWorkflow: (id: number, body: { name: string; description: string; definition: unknown }) => api.put<Workflow>(`${base}/workflows/${id}`, body),
    deleteWorkflow: (id: number) => api.delete(`${base}/workflows/${id}`),
    /** 背景執行（wait:false）：立即回「執行中」的紀錄，之後用 workflowRun 輪詢結果；長流程不會被閘道或瀏覽器中斷 */
    runWorkflow: (id: number, input: unknown) => api.post<WorkflowRun>(`${base}/workflows/${id}/runs`, { input, wait: false }),
    workflowRuns: (id: number) => api.get<WorkflowRunSummary[]>(`${base}/workflows/${id}/runs`),
    workflowRun: (id: number, runId: number) => api.get<WorkflowRun>(`${base}/workflows/${id}/runs/${runId}`),
    // Wiki
    wikiPages: () => api.get<WikiPageSummary[]>(`${base}/wiki/pages`),
    wikiPage: (id: number) => api.get<WikiPage>(`${base}/wiki/pages/${id}`),
    createWikiPage: (p: { path: string; title: string; content: string }) => api.post<WikiPage>(`${base}/wiki/pages`, p),
    updateWikiPage: (id: number, p: { title: string; content: string }) => api.put<WikiPage>(`${base}/wiki/pages/${id}`, p),
    deleteWikiPage: (id: number) => api.delete(`${base}/wiki/pages/${id}`),
    wikiHistory: (id: number) => api.get<WikiVersion[]>(`${base}/wiki/pages/${id}/history`),
    wikiVersion: (id: number, version: number) => api.get<{ content: string; title: string }>(`${base}/wiki/pages/${id}/history/${version}`),
    wikiSearch: (q: string) => api.get<WikiPageSummary[]>(`${base}/wiki/search?q=${encodeURIComponent(q)}`),
    wikiAsk: (question: string, pageId: number) => withTimeout(api.post<WikiAnswer>(`${base}/wiki/ask`, { question, page_id: pageId }), CHAT_TIMEOUT_MS),
  };
}

export type LlmApi = ReturnType<typeof llmApi>;
