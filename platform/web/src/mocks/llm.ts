// WP7 LLM API 的 MSW 模擬（回應形狀照 platform/api/app/llm）。
// 故障注入給瀏覽器測試用：POST /api/__mock/llm-fault {mode: 'none' | 'down' | 'hang' | 'truncate'}（truncate＝回答因長度上限被截斷）。
import { delay, http, HttpResponse, type JsonBodyType } from 'msw';

type Fault = 'none' | 'down' | 'hang' | 'truncate';

interface LlmMock {
  fault: Fault;
  params: Record<string, unknown>;
  kbs: { id: number; name: string; description: string; embed_model: string; documents: number; chunks: number; chunk_size: number; chunk_overlap: number }[];
  docs: { id: number; kb_id: number; filename: string; format: string; chunks: number; size: number; uploaded_by: string; uploaded_at: string }[];
  prompts: { id: number; owner: string; visibility: string; title: string; content: string; tags: string[] }[];
  services: { id: number; slug: string; name: string; model: string; kb_id: number | null; prompt_id?: number | null; prompt_content?: string; enabled: boolean; grants: string[]; endpoint: string }[];
  workflows: { id: number; name: string; description: string; definition: Record<string, unknown> }[];
  runs: Record<string, unknown>[];
  chatLoaded: boolean;
  loadConfig: { quantization: string; cpu: number; memory_gb: number; gpu_type: string; gpu_count: number };
  pages: { id: number; path: string; title: string; content: string; description: string; versions: string[] }[];
  sessions: number;
  next: number;
  defaultModel: { configured: string | null; updated_by: string | null; updated_at: string | null };
  proposals: Record<string, unknown>[];
  externals: { name: string; base_url: string; host: string; remote_model: string; has_api_key: boolean; enabled: boolean; note: string; created_by: string; updated_by: string | null }[];
}

const DEFAULT_PARAMS = {
  temperature: 0.7, max_new_tokens: 2048, repetition_penalty: 1, length_penalty: 1, top_k: 50, top_p: 0.9, system_prompt: '',
};

function seed(): LlmMock {
  return {
    fault: 'none',
    params: { ...DEFAULT_PARAMS },
    kbs: [{ id: 1, name: '院內作業規範', description: '', embed_model: 'fake-embed-small', documents: 6, chunks: 6, chunk_size: 800, chunk_overlap: 200 }],
    defaultModel: { configured: null, updated_by: null, updated_at: null },
    docs: [],
    prompts: [{ id: 1, owner: 'ca01', visibility: 'public', title: '出院摘要', content: '請整理成出院摘要：{input}', tags: ['摘要'] }],
    services: [],
    workflows: [],
    runs: [],
    chatLoaded: true,
    loadConfig: { quantization: '4bit', cpu: 4, memory_gb: 16, gpu_type: 'gpu-shared', gpu_count: 1 },
    pages: [],
    sessions: 0,
    next: 100,
    proposals: [],
    externals: [],
  };
}

let db = seed();

/** 可對話的模型：部署預設在第一個，管理者指定的預設模型（可用時）移到第一個 */
function availableModels(ordered = true): string[] {
  const base = ['fake-llm-small', ...(db.chatLoaded ? ['fake-llm-chat'] : []), ...db.externals.filter((m) => m.enabled).map((m) => m.name)];
  const chosen = db.defaultModel.configured;
  if (!ordered || !chosen || !base.includes(chosen)) return base;
  return [chosen, ...base.filter((m) => m !== chosen)];
}

function defaultModelOut() {
  const models = availableModels();
  const { configured } = db.defaultModel;
  return { ...db.defaultModel, effective: models[0] ?? null, available: !configured || models.includes(configured), models };
}
export function resetLlmMock(): void {
  db = seed();
}

const json = (body: unknown, status = 200) => HttpResponse.json(body as JsonBodyType, { status });
const P = '*/api/projects/:pid/llm';

async function body(request: Request): Promise<Record<string, unknown>> {
  try {
    return (await request.json()) as Record<string, unknown>;
  } catch {
    return {};
  }
}

export const llmHandlers = [
  http.post('*/api/__mock/llm-fault', async ({ request }) => {
    db.fault = ((await body(request)).mode as Fault) ?? 'none';
    return json({ fault: db.fault });
  }),

  // ---- Playground
  http.post(`${P}/chat`, async ({ request }) => {
    const b = await body(request);
    if (db.fault === 'down') return json({ detail: { code: 'llm_unavailable', message: '模型服務中斷，請稍後重試', retry: true } }, 503);
    if (db.fault === 'hang') await delay('infinite');
    if (b.mode === 'kb' && !b.kb_id) return json({ detail: 'Chat with Knowledge Base 需要指定知識庫' }, 422);
    const session = (b.session_id as number | null) ?? ++db.sessions;
    const sources = b.mode === 'kb' ? [{ document_id: 1, filename: 'outpatient_hours.pdf', chunk_index: 0, score: 0.8 }] : [];
    return json({
      session_id: session,
      mode: b.mode,
      model: (b.model as string | null) || 'fake-llm-small',
      message: { id: ++db.next, role: 'assistant', content: `[fake-llm] echo: ${b.message}`, sources, call_id: db.next },
      call_id: db.next,
      latency_ms: 5,
      finish_reason: db.fault === 'truncate' ? 'length' : 'stop',
      truncated: db.fault === 'truncate',
    });
  }),
  http.get(`${P}/generation-params`, () => json(db.params)),
  http.put(`${P}/generation-params`, async ({ request }) => {
    db.params = await body(request);
    return json(db.params);
  }),

  // ---- 知識庫
  http.get(`${P}/knowledge-bases`, () => json(db.kbs)),
  http.post(`${P}/knowledge-bases`, async ({ request }) => {
    const b = await body(request);
    if (!b.name) return json({ detail: [{ type: 'string_too_short', loc: ['body', 'name'], msg: 'x' }] }, 422);
    if (db.kbs.some((k) => k.name === b.name)) return json({ detail: `專案內已有知識庫「${b.name}」` }, 409);
    const size = Number(b.chunk_size ?? 800);
    const overlap = Number(b.chunk_overlap ?? 200);
    if (size < 200 || size > 2000 || overlap < 0 || overlap >= Math.floor(size / 2)) return json({ detail: '前後重疊需小於分段長度的一半' }, 422);
    const kb = { id: ++db.next, name: String(b.name), description: String(b.description ?? ''), embed_model: 'fake-embed-small', documents: 0, chunks: 0, chunk_size: size, chunk_overlap: overlap };
    db.kbs.push(kb);
    return json(kb, 201);
  }),
  http.patch(`${P}/knowledge-bases/:id`, async ({ request, params }) => {
    const b = await body(request);
    const kb = db.kbs.find((k) => k.id === Number(params.id));
    if (!kb) return json({ detail: '找不到知識庫' }, 404);
    const size = Number(b.chunk_size ?? kb.chunk_size);
    const overlap = Number(b.chunk_overlap ?? kb.chunk_overlap);
    if (size < 200 || size > 2000 || overlap < 0 || overlap >= Math.floor(size / 2)) return json({ detail: '前後重疊需小於分段長度的一半' }, 422);
    const changed = size !== kb.chunk_size || overlap !== kb.chunk_overlap;
    Object.assign(kb, { chunk_size: size, chunk_overlap: overlap });
    return json({ ...kb, reindexed: changed && kb.documents > 0 ? { documents: kb.documents, chunks: kb.chunks } : null });
  }),
  http.post(`${P}/knowledge-bases/:id/reindex`, ({ params }) => {
    const kb = db.kbs.find((k) => k.id === Number(params.id));
    if (!kb) return json({ detail: '找不到知識庫' }, 404);
    return json({ ...kb, reindexed: { documents: kb.documents, chunks: kb.chunks } });
  }),
  http.delete(`${P}/knowledge-bases/:id`, ({ params }) => {
    db.kbs = db.kbs.filter((k) => k.id !== Number(params.id));
    return new HttpResponse(null, { status: 204 });
  }),
  http.get(`${P}/knowledge-bases/:id/documents`, ({ params }) => json(db.docs.filter((d) => d.kb_id === Number(params.id)))),
  http.post(`${P}/knowledge-bases/:id/documents`, async ({ request, params }) => {
    const form = await request.formData();
    const kb = db.kbs.find((k) => k.id === Number(params.id))!;
    const results = form.getAll('files').map((f) => {
      const file = f as File;
      const ext = file.name.split('.').pop()?.toLowerCase() ?? '';
      if (!['pdf', 'docx', 'txt', 'csv', 'json', 'html'].includes(ext)) {
        return { filename: file.name, status: 'failed', reason: '不支援的檔案格式', document: null };
      }
      const doc = { id: ++db.next, kb_id: kb.id, filename: file.name, format: ext, chunks: 1, size: file.size, uploaded_by: 'ca01', uploaded_at: new Date().toISOString() };
      db.docs.push(doc);
      kb.documents++;
      kb.chunks++;
      return { filename: file.name, status: 'indexed', reason: '', document: doc };
    });
    const count = (s: string) => results.filter((r) => r.status === s).length;
    return json({ kb_id: kb.id, counts: { indexed: count('indexed'), duplicate: 0, failed: count('failed') }, results }, 201);
  }),
  http.delete(`${P}/knowledge-bases/:id/documents/:doc`, ({ params }) => {
    const doc = db.docs.find((d) => d.id === Number(params.doc) && d.kb_id === Number(params.id));
    if (!doc) return json({ detail: '找不到文件' }, 404);
    db.docs = db.docs.filter((d) => d !== doc);
    const kb = db.kbs.find((k) => k.id === doc.kb_id);
    if (kb) {
      kb.documents--;
      kb.chunks -= doc.chunks;
    }
    return new HttpResponse(null, { status: 204 });
  }),

  // ---- Prompt
  http.get(`${P}/prompts`, ({ request }) => {
    const q = new URL(request.url).searchParams.get('q') ?? '';
    return json(db.prompts.filter((p) => !q || p.title.includes(q) || p.content.includes(q) || p.tags.some((t) => t.includes(q))));
  }),
  http.post(`${P}/prompts`, async ({ request }) => {
    const b = await body(request);
    const p = { id: ++db.next, owner: 'me', visibility: String(b.visibility), title: String(b.title), content: String(b.content), tags: (b.tags as string[]) ?? [] };
    db.prompts.push(p);
    return json(p, 201);
  }),
  http.delete(`${P}/prompts/:id`, ({ params }) => {
    db.prompts = db.prompts.filter((p) => p.id !== Number(params.id));
    return new HttpResponse(null, { status: 204 });
  }),

  // ---- 模型
  http.get(`${P}/models/catalog`, () =>
    json([
      { name: 'fake-llm-small', source: 'models.test.invalid', repo: 'fake-org/fake-llm-small', revision: 'a'.repeat(40), sha256: 'f'.repeat(64),
        license: 'apache-2.0', requires_token: false, has_remote_code: false, installed: false, loaded: false, remote_code_approved: false },
      { name: 'fake-llm-chat', source: 'models.test.invalid', repo: 'fake-org/fake-llm-chat', revision: 'b'.repeat(40), sha256: 'e'.repeat(64),
        license: 'apache-2.0', requires_token: false, has_remote_code: false, installed: true, loaded: db.chatLoaded, remote_code_approved: false },
    ]),
  ),
  // 可對話的模型：預設在第一個，後面是已載入的其他對話模型
  http.get(`${P}/models/available`, () => {
    const remote = db.externals.filter((m) => m.enabled);
    const models = availableModels();
    return json({ default: models[0], models, configured: true, api: 'openai',
      embed_model: 'fake-embed-small', external: remote.map(({ name, host, remote_model }) => ({ name, host, remote_model })) });
  }),
  // GPU 類型：平台 GPU 群組（含型號）＋只用 CPU（招標八-4）
  http.get(`${P}/models/gpu-options`, () =>
    json([
      { value: 'gpu-exclusive', kind: 'gpu', group: 'gpu-exclusive', pool: 'gpu-exclusive', mode: 'exclusive', gpu_count: 2, gpu_model: '', model_source: '', available: false, reason: '模型服務在 GPU 池 gpu-shared，不在這個群組' },
      { value: 'gpu-shared', kind: 'gpu', group: 'gpu-shared', pool: 'gpu-shared', mode: 'shared', gpu_count: 1, gpu_model: 'NVIDIA-RTX-PRO-6000-Blackwell-Workstation-Edition', model_source: 'node_label', available: true, reason: '' },
      { value: 'cpu', kind: 'cpu', group: null, pool: null, mode: null, gpu_count: 0, gpu_model: '', model_source: '', available: true, reason: '' },
    ]),
  ),
  // 外部模型（OpenAI 相容 API，招標八-1）：API Key 不回傳
  http.get(`${P}/models/external`, () => json(db.externals)),
  http.get('*/api/admin/llm/external-models', () => json(db.externals)),
  // 管理者指定的預設模型
  http.get('*/api/admin/llm/default-model', () => json(defaultModelOut())),
  http.put('*/api/admin/llm/default-model', async ({ request }) => {
    const model = String((await body(request)).model ?? '');
    if (!availableModels(false).includes(model)) return json({ detail: `模型 ${model} 目前不能使用；請先載入模型` }, 422);
    db.defaultModel = { configured: model, updated_by: 'admin01', updated_at: new Date().toISOString() };
    return json(defaultModelOut());
  }),
  http.delete('*/api/admin/llm/default-model', () => {
    db.defaultModel = { configured: null, updated_by: null, updated_at: null };
    return json(defaultModelOut());
  }),
  http.post('*/api/admin/llm/external-models', async ({ request }) => {
    const b = await body(request);
    const url = String(b.base_url ?? '');
    if (!/^https?:\/\/[^/]+/.test(url)) return json({ detail: '服務網址要以 http:// 或 https:// 開頭，例：https://api.openai.com/v1' }, 422);
    const m = { name: String(b.name), base_url: url.replace(/\/$/, ''), host: new URL(url).hostname, remote_model: String(b.remote_model ?? ''),
      has_api_key: !!b.api_key, enabled: !!b.enabled, note: String(b.note ?? ''), created_by: 'admin01', updated_by: null };
    db.externals.push(m);
    return json(m, 201);
  }),
  http.patch('*/api/admin/llm/external-models/:name', async ({ request, params }) => {
    const m = db.externals.find((x) => x.name === params.name);
    if (!m) return json({ detail: '找不到外部模型' }, 404);
    const b = await body(request);
    if (typeof b.enabled === 'boolean') m.enabled = b.enabled;
    if (typeof b.base_url === 'string') Object.assign(m, { base_url: b.base_url, host: new URL(b.base_url).hostname });
    if (typeof b.remote_model === 'string') m.remote_model = b.remote_model;
    if (b.api_key) m.has_api_key = true;
    if (b.clear_api_key) m.has_api_key = false;
    return json(m);
  }),
  http.delete('*/api/admin/llm/external-models/:name', ({ params }) => {
    db.externals = db.externals.filter((x) => x.name !== params.name);
    return new HttpResponse(null, { status: 204 });
  }),
  http.post('*/api/admin/llm/external-models/:name/test', ({ params }) => json({ name: params.name, ok: true, listed: true, message: '連線成功，服務上有這個模型' })),
  // 已下載的 fake-llm-chat：載入設定、載入／卸載、執行狀態
  http.get(`${P}/models/:name/load-config`, ({ params }) => json({ name: params.name, ...db.loadConfig })),
  http.put(`${P}/models/:name/load-config`, async ({ request }) => {
    db.loadConfig = (await body(request)) as typeof db.loadConfig;
    return json(db.loadConfig);
  }),
  http.post(`${P}/models/:name/load`, () => {
    db.chatLoaded = true;
    return json({ loaded: true, trust_remote_code: false });
  }),
  http.post(`${P}/models/:name/unload`, () => {
    db.chatLoaded = false;
    return json({ loaded: false });
  }),
  http.get(`${P}/models/:name/runtime`, ({ params }) =>
    json({ name: params.name, loaded: db.chatLoaded, config: db.loadConfig,
      runtime: db.chatLoaded ? { running: true, quantization_level: db.loadConfig.quantization === '8bit' ? 'Q8_0' : 'Q4_K_M', num_thread: db.loadConfig.cpu, processor: 'gpu', vram_bytes: 0, runtime: 'mock' } : null }),
  ),
  http.get(`${P}/models/downloads`, () => json([])),
  http.get('*/api/admin/llm/downloads', () => json([])),
  // 使用者申請新增模型（招標八-1）：Token 不存、不回傳
  http.get(`${P}/models/proposals`, () => json(db.proposals as JsonBodyType)),
  http.post(`${P}/models/proposals`, async ({ request, params }) => {
    const b = await body(request);
    const repo = String(b.repo ?? '').trim();
    if (!/^[A-Za-z0-9][\w.-]*\/[A-Za-z0-9][\w.-]*$/.test(repo))
      return json({ detail: { code: 'invalid', message: 'Hugging Face 模型名稱格式是「組織/模型」，例如 ggml-org/gemma-3-4b-it-GGUF' } }, 422);
    const name = repo.split('/').pop()!;
    const open = db.proposals.find((x) => x.name === name && x.status === 'pending');
    if (open) return json({ detail: `已有待審核的申請（#${open.id}），請等管理者審核` }, 409);
    const p = {
      id: ++db.next, project_id: Number(params.pid), name, source: 'huggingface.co', repo, revision: 'e'.repeat(40), sha256: 'f'.repeat(64),
      gated: !!b.token, has_remote_code: false, files: (b.files as string[]) ?? [], total_bytes: 2_500_000_000, note: String(b.note ?? ''),
      status: 'pending', user: 'ca01', requested_at: new Date().toISOString(), reviewer: null, reviewed_at: null, message: '', download_id: null,
    };
    db.proposals.unshift(p);
    return json(p, 201);
  }),
  http.get('*/api/admin/llm/proposals', () => json(db.proposals as JsonBodyType)),
  http.post('*/api/admin/llm/proposals/:id/:action', ({ params }) => {
    const p = db.proposals.find((x) => x.id === Number(params.id));
    if (!p) return json({ detail: '找不到新增模型申請' }, 404);
    if (p.status !== 'pending') return json({ detail: `新增模型申請 ${p.id} 目前是 ${p.status}，不能再審核` }, 409);
    Object.assign(p, { status: params.action === 'approve' ? 'approved' : 'rejected', reviewer: 'admin01', reviewed_at: new Date().toISOString() });
    return json(p as JsonBodyType);
  }),

  // ---- 發布 API
  http.get(`${P}/services`, () => json(db.services)),
  http.post(`${P}/services`, async ({ request }) => {
    const b = await body(request);
    const prompt = db.prompts.find((p) => p.id === (b.prompt_id as number));
    const s = { id: ++db.next, slug: String(b.slug), name: String(b.name), model: (b.model as string | null) || 'fake-llm-small', kb_id: (b.kb_id as number) ?? null,
      prompt_id: prompt?.id ?? null, prompt_content: prompt?.content ?? '',
      enabled: true, grants: (b.grants as string[]) ?? [], endpoint: `/api/llm-services/${b.slug}/invoke` };
    db.services.push(s);
    return json(s, 201);
  }),

  // ---- 工作流
  http.get(`${P}/workflows`, () => json(db.workflows)),
  http.post(`${P}/workflows`, async ({ request }) => {
    const b = await body(request);
    const w = { id: ++db.next, name: String(b.name), description: String(b.description ?? ''), definition: b.definition as Record<string, unknown> };
    db.workflows.push(w);
    return json(w, 201);
  }),
  http.put(`${P}/workflows/:id`, async ({ request, params }) => {
    const w = db.workflows.find((x) => x.id === Number(params.id));
    if (!w) return json({ detail: '找不到工作流' }, 404);
    const b = await body(request);
    Object.assign(w, { name: String(b.name), description: String(b.description ?? ''), definition: b.definition as Record<string, unknown> });
    return json(w);
  }),
  http.delete(`${P}/workflows/:id`, ({ params }) => {
    db.workflows = db.workflows.filter((w) => w.id !== Number(params.id));
    return new HttpResponse(null, { status: 204 });
  }),
  http.post(`${P}/workflows/:id/runs`, async ({ request, params }) => {
    const b = await body(request);
    const run = { id: ++db.next, workflow_id: Number(params.id), status: 'succeeded', error: '', input: b.input ?? {},
      final_state: { answer: '答覆：…' }, started_at: '2026-10-23T03:12:00Z', finished_at: '2026-10-23T03:12:02Z',
      nodes: ['retrieve', 'draft', 'final'].map((node, i) => ({ seq: i + 1, node, type: node === 'draft' ? 'llm' : 'template', status: 'succeeded',
        state_out: {}, error: '', context_source: node === 'draft' ? 'vector' : null, llm_request: null, llm_response: null })) };
    db.runs.push(run);
    // wait:false（網頁）：立即回「執行中」，結果由 GET runs/{id} 輪詢（mock 已經跑完）
    if (b.wait === false) return json({ ...run, status: 'running', final_state: null, finished_at: null, nodes: [] }, 202);
    return json(run, 201);
  }),
  http.get(`${P}/workflows/:id/runs`, ({ params }) =>
    json(db.runs.filter((r) => r.workflow_id === Number(params.id)).map(({ nodes: _nodes, ...rest }) => rest)),
  ),
  http.get(`${P}/workflows/:id/runs/:run`, ({ params }) => {
    const run = db.runs.find((r) => r.id === Number(params.run));
    return run ? json(run) : json({ detail: '找不到執行紀錄' }, 404);
  }),

  // ---- Wiki
  http.get(`${P}/wiki/pages`, () => json(db.pages.map(({ id, path, title }) => ({ id, path, title })))),
  http.post(`${P}/wiki/pages`, async ({ request }) => {
    const b = await body(request);
    const page = { id: ++db.next, path: String(b.path), title: String(b.title), content: String(b.content), description: '', versions: [] as string[] };
    db.pages.push(page);
    return json(page, 201);
  }),
  http.get(`${P}/wiki/pages/:id`, ({ params }) => {
    const page = db.pages.find((p) => p.id === Number(params.id));
    return page ? json(page) : json({ detail: '找不到 Wiki 頁面' }, 404);
  }),
  http.put(`${P}/wiki/pages/:id`, async ({ request, params }) => {
    const page = db.pages.find((p) => p.id === Number(params.id))!;
    const b = await body(request);
    page.versions.push(page.content);
    page.title = String(b.title);
    page.content = String(b.content);
    return json(page);
  }),
  http.get(`${P}/wiki/pages/:id/history`, ({ params }) => {
    const page = db.pages.find((p) => p.id === Number(params.id))!;
    return json(page.versions.map((_, i) => ({ version_id: i + 1, date: '2026-09-29T00:00:00Z', author: 'platform', action: i ? 'edit' : 'initial' })));
  }),
  http.get(`${P}/wiki/pages/:id/history/:v`, ({ params }) => {
    const page = db.pages.find((p) => p.id === Number(params.id))!;
    return json({ title: page.title, content: page.versions[Number(params.v) - 1] });
  }),
  http.get(`${P}/wiki/search`, ({ request }) => {
    const q = new URL(request.url).searchParams.get('q') ?? '';
    return json(db.pages.filter((p) => p.content.includes(q) || p.title.includes(q)).map(({ id, path, title }) => ({ id, path, title })));
  }),
  http.post(`${P}/wiki/ask`, async ({ request }) => {
    const b = await body(request);
    const page = db.pages.find((p) => p.id === b.page_id)!;
    return json({ answer: `[fake-llm] context: ${page.content.slice(0, 20)} | echo: ${b.question}`, context_source: 'wiki_api',
      pages: [{ page_id: page.id, title: page.title, path: page.path }], call_id: ++db.next });
  }),
];
