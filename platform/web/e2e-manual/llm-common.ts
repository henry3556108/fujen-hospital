import { execSync } from 'node:child_process';
import { expect, type Browser, type Locator, type Page } from '@playwright/test';
import { login, sideNav } from '../e2e-acceptance/helpers';
import { psql } from '../e2e-acceptance/ops';

// 大型語言模型（E1–E5）手冊情境共用：示範專案、文件、鏡頭外準備。
// 鏡頭外準備改用網頁身分：另開一個不錄影的瀏覽器登入，攔下網頁送出的 Authorization 呼叫平台 API
// （正式機關閉帳密換 token；token 只留在記憶體）。只動「手冊-院內知識問答」專案裡的資料與示範新增的模型。

export const PROJECT = '手冊-院內知識問答';
export const KB = '院內作業規範';
export const DOCS_DIR = process.env.N_DOCS_DIR || `${process.env.MANUAL_DATA || '/home/manager/fujen-prod/manual/資料'}/synth/documents`;
export const DOC_FILES = [
  'registration_flow.html',
  'hand_hygiene.txt',
  'outpatient_hours.pdf',
  'mri_preparation.docx',
  'department_extensions.csv',
  'lab_reference_ranges.json',
];
/** E1 示範從 Hugging Face 新增的小模型（2.7 億參數，4-bit 約 250 MB、8-bit 約 290 MB）；做完留在平台（已下載、未載入） */
export const DEMO_REPO = 'unsloth/gemma-3-270m-it-GGUF';
export const DEMO_MODEL = 'gemma-3-270m-it-GGUF';
export const DEMO_FILES = '*Q4_K_M.gguf *Q8_0.gguf';
export const PROMPT = '衛教-病人聽得懂';
export const SLUG = 'sop-qa';
export const SERVICE = '院內作業規範問答';
export const WIKI_PATH = 'sop/checkin';
export const FLOW = '報到問題自動答覆';

/** 專案成員（帳號、角色、權限）；研究助理預設沒有 coding，示範專案替他開啟 */
const MEMBERS: [string, string, string[]][] = [
  ['pi01', 'principal_investigator', ['project', 'training', 'labeling', 'coding', 'prediction']],
  ['md01', 'medical_doctor', ['project', 'labeling', 'prediction']],
  ['ra01', 'research_assistant', ['project', 'training', 'labeling', 'coding', 'prediction']],
  ['ca01', 'coder_assistant', ['project', 'training', 'coding', 'prediction']],
  ['vw01', 'viewer', ['project', 'prediction']],
];

/** 表格中列標題（th）＝ name 的那一列 */
export function rowOf(table: Locator, name: string) {
  return table.locator('tbody tr').filter({ has: table.page().getByRole('rowheader', { name, exact: true }) });
}

export const llmNav = (p: Page) => p.getByRole('navigation', { name: '大型語言模型分頁' });
export const llmTabLink = (p: Page, name: string) => llmNav(p).getByRole('link', { name, exact: true });
export const sideLink = (p: Page, name: string) => sideNav(p).getByRole('link', { name, exact: true });

/** 等最後一則模型回應出現，回傳該則回應。模型剛載入時第一則可能逾時，出現「模型沒有回應」就按「重試」（最多 3 次）。 */
export async function waitReply(p: Page, before: number) {
  const replies = p.getByRole('list', { name: '對話內容' }).locator('li[data-role="assistant"]');
  const failed = p.getByTestId('chat-failed');
  for (let i = 0; ; i++) {
    await expect
      .poll(async () => (await replies.count()) > before || (await failed.isVisible()), { timeout: 180_000, intervals: [500] })
      .toBe(true);
    if (!(await failed.isVisible())) return replies.last();
    const why = (await failed.innerText()).replace(/\s+/g, ' ');
    if (i >= 3) throw new Error(`模型沒有回應：${why}`);
    console.log(`[LLM] 模型沒有回應，按「重試」：${why}`);
    await failed.getByRole('button', { name: '重試', exact: true }).click();
  }
}

export const assistantCount = (p: Page) => p.getByRole('list', { name: '對話內容' }).locator('li[data-role="assistant"]').count();

export interface Api {
  page: Page;
  call<T = unknown>(method: string, url: string, data?: unknown): Promise<{ status: number; body: T }>;
  get<T = unknown>(url: string): Promise<T>;
  close(): Promise<void>;
}

/** 另開一個不錄影的瀏覽器以 user 登入，攔下網頁送出的 Authorization 呼叫 API（token 只在記憶體，不印出） */
export async function apiAs(browser: Browser, user: string): Promise<Api> {
  const ctx = await browser.newContext({ ignoreHTTPSErrors: true, locale: 'zh-TW' });
  const page = await ctx.newPage();
  let auth = '';
  page.on('request', (r) => {
    const h = r.headers()['authorization'];
    if (h && /\/api\//.test(r.url())) auth = h;
  });
  await login(page, user);
  await expect.poll(() => auth, { timeout: 30_000 }).not.toBe('');
  const call = async <T>(method: string, url: string, data?: unknown) => {
    const res = await page.request.fetch(url, {
      method,
      headers: { Authorization: auth, ...(data === undefined ? {} : { 'Content-Type': 'application/json' }) },
      data: data === undefined ? undefined : JSON.stringify(data),
      failOnStatusCode: false,
      timeout: 180_000,
    });
    const text = await res.text();
    let body: unknown = text;
    try {
      body = JSON.parse(text);
    } catch {
      /* 非 JSON */
    }
    return { status: res.status(), body: body as T };
  };
  return {
    page,
    call,
    async get<T>(url: string) {
      const r = await call<T>('GET', url);
      if (r.status >= 300) throw new Error(`GET ${url} → HTTP ${r.status}`);
      return r.body;
    },
    close: () => ctx.close(),
  };
}

const must = (r: { status: number; body: unknown }, what: string) => {
  if (r.status >= 300) throw new Error(`${what}失敗：HTTP ${r.status} ${JSON.stringify(r.body).slice(0, 200)}`);
};

export const projectId = () => Number(psql(`select id from projects where name='${PROJECT}'`)) || 0;
export const llmBase = () => `/api/projects/${projectId()}/llm`;

/** 確保示範專案存在、成員與權限正確（admin01 身分） */
export async function ensureProject(admin: Api) {
  if (!projectId()) {
    must(await admin.call('POST', '/api/admin/projects', { name: PROJECT, description: '操作手冊：院內作業規範的知識問答示範' }), '建立示範專案');
  }
  const pid = projectId();
  if (!pid) throw new Error('建立示範專案失敗');
  for (const [user, role, permissions] of MEMBERS) {
    const uid = Number(psql(`select id from users where username='${user}'`));
    if (!uid) throw new Error(`找不到帳號 ${user}`);
    must(await admin.call('PUT', `/api/admin/projects/${pid}/members/${uid}`, { role, permissions }), `設定成員 ${user}`);
  }
  return pid;
}

type Named = { id: number; name?: string; title?: string; slug?: string; path?: string; status?: string; kb_id?: number | null };

/**
 * 鏡頭外準備（admin01 身分），各情境開拍前呼叫：確保示範專案與成員，再清掉上次留下的資料。
 * e1 示範模型回到「不在白名單」；e2 刪掉文件集；e3 刪掉問答範本；e4 取消發布；e5 刪掉 Wiki 頁與工作流程。
 */
export async function prep(browser: Browser, step: 'e1' | 'e2' | 'e3' | 'e4' | 'e5') {
  const admin = await apiAs(browser, 'admin01');
  const log: string[] = [];
  try {
    const pid = await ensureProject(admin);
    const base = `/api/projects/${pid}/llm`;
    const del = async (url: string, what: string) => {
      must(await admin.call('DELETE', url), what);
      log.push(what);
    };
    if (step === 'e1') {
      const cat = await admin.get<{ name: string; installed: boolean }[]>(`${base}/models/catalog`);
      const m = cat.find((x) => x.name === DEMO_MODEL);
      if (m?.installed) await del(`${base}/models/${DEMO_MODEL}`, `刪除模型 ${DEMO_MODEL}`);
      const mine = (await admin.get<Named[]>('/api/admin/llm/downloads')).filter((d) => d.name === DEMO_MODEL);
      for (const d of mine.filter((x) => x.status === 'pending')) {
        must(await admin.call('POST', `/api/admin/llm/downloads/${d.id}/reject`, {}), '駁回舊申請');
        log.push(`駁回申請 #${d.id}`);
      }
      if (mine.some((x) => x.status === 'approved' || x.status === 'downloading')) {
        throw new Error(`${DEMO_MODEL} 還有已核准未下載的申請，請先在網頁按「下載」完成後再重跑`);
      }
      if (m) await del(`/api/admin/llm/whitelist/${DEMO_MODEL}`, `移出白名單 ${DEMO_MODEL}`);
    }
    if (step === 'e2') {
      for (const k of (await admin.get<Named[]>(`${base}/knowledge-bases`)).filter((x) => x.name === KB)) {
        for (const s of (await admin.get<Named[]>(`${base}/services`)).filter((x) => x.kb_id === k.id)) {
          await del(`${base}/services/${s.id}`, `取消發布 ${s.slug}`);
        }
        await del(`${base}/knowledge-bases/${k.id}`, `刪除文件集 ${KB}`);
      }
    } else if (step !== 'e1') {
      const kbs = await admin.get<Named[]>(`${base}/knowledge-bases`);
      if (!kbs.some((k) => k.name === KB)) throw new Error(`找不到 RAG 知識庫「${KB}」，請先跑 E2`);
    }
    if (step === 'e3') {
      for (const p of (await admin.get<Named[]>(`${base}/prompts`)).filter((x) => x.title === PROMPT)) {
        await del(`${base}/prompts/${p.id}`, `刪除範本 ${PROMPT}`);
      }
    }
    if (step === 'e4') {
      for (const s of (await admin.get<Named[]>(`${base}/services`)).filter((x) => x.slug === SLUG)) {
        await del(`${base}/services/${s.id}`, `取消發布 ${SLUG}`);
      }
    }
    if (step === 'e5') {
      for (const w of (await admin.get<Named[]>(`${base}/workflows`)).filter((x) => x.name === FLOW)) {
        await del(`${base}/workflows/${w.id}`, `刪除工作流程 ${FLOW}`);
      }
      for (const w of (await admin.get<Named[]>(`${base}/wiki/pages`)).filter((x) => x.path === WIKI_PATH)) {
        await del(`${base}/wiki/pages/${w.id}`, `刪除 Wiki 頁 ${WIKI_PATH}`);
      }
    }
    console.log(`[prep ${step}] 專案 #${pid}：${log.join('、') || '不需清理'}`);
    return pid;
  } finally {
    await admin.close();
  }
}

const ollamaPs = () => execSync('kubectl -n ai-platform exec deploy/ollama -- ollama ps', { encoding: 'utf8' });

/**
 * 平台問題的鏡頭外補救：「套用並重新載入」換量化後，舊量化版本的執行程序仍常駐在 GPU（ollama ps 看得到兩個同名模型），
 * 「卸載」只卸掉新的那個。這裡用平台 API 重新載入→停掉新的→再卸載，讓平台把殘留的那個也卸掉，GPU0 回到只剩預設模型。
 * 只處理示範模型 DEMO_MODEL。
 */
export async function releaseDemoModel(browser: Browser) {
  if (!ollamaPs().includes(DEMO_MODEL)) return;
  const admin = await apiAs(browser, 'admin01');
  try {
    const base = llmBase();
    for (let i = 0; i < 3 && ollamaPs().includes(DEMO_MODEL); i++) {
      must(await admin.call('POST', `${base}/models/${DEMO_MODEL}/load`), '重新載入示範模型');
      execSync(`kubectl -n ai-platform exec deploy/ollama -- ollama stop ${DEMO_MODEL}`, { stdio: 'ignore' });
      await new Promise((r) => setTimeout(r, 5000));
      must(await admin.call('POST', `${base}/models/${DEMO_MODEL}/unload`), '卸載示範模型');
      await new Promise((r) => setTimeout(r, 10000));
    }
    console.log(`[E1] 釋放殘留的示範模型後 ollama ps：${ollamaPs().includes(DEMO_MODEL) ? '仍有殘留' : '已清除'}`);
  } finally {
    await admin.close();
  }
}
