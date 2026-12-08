import { execFileSync } from 'node:child_process';
import { expect, type Locator, type Page } from '@playwright/test';
import { sideNav } from '../e2e-acceptance/helpers';
import type { Scenario } from './kit';

// 第三輪重拍 C 組（九、十、十一）自己的小工具（不改 kit.ts、其他組的 acc-common-*）。

export const MANUAL = '08-招標逐點';

/** 從管理後台 Dashboard 出發時的補充（Dashboard 的「失敗工作」含示範用的故意失敗工作） */
export const DASH_NOTE = '背景是管理後台 Dashboard；其中「失敗工作」含本手冊示範用的故意失敗工作（十-4 告警示範）。';

/** 先填好欄位再截圖：截圖看得到填入的值 */
export async function fillStep(s: Scenario, caption: string, loc: Locator, value: string, o?: Parameters<Scenario['step']>[3]) {
  await loc.first().fill(value);
  await loc.first().evaluate((el) => el.scrollIntoView({ block: 'center' }));
  await s.step(caption, loc, undefined, o);
}

/** 先選好下拉再截圖：截圖看得到選取後的值 */
export async function selectStep(s: Scenario, caption: string, loc: Locator, option: string | { label: string }, o?: Parameters<Scenario['step']>[3]) {
  await loc.first().selectOption(option);
  await loc.first().evaluate((el) => el.scrollIntoView({ block: 'center' }));
  await s.step(caption, loc, undefined, o);
}

/** 鏡頭前登入（帳號欄拍到已輸入的帳號、密碼欄拍到圓點）；密碼由 run.sh 的 KIT_PASSWORDS 帶入，不出現在畫面與檔案 */
export async function loginOnCamera(s: Scenario, role: string, o: { clickLogin?: boolean } = {}) {
  const env = Object.fromEntries((process.env.KIT_PASSWORDS ?? '').split(',').filter(Boolean).map((kv) => [kv.slice(0, kv.indexOf('=')), kv.slice(kv.indexOf('=') + 1)]));
  const pw = env[role];
  if (!pw) throw new Error(`沒有 ${role} 的密碼（請用 run.sh 執行）`);
  const p = s.page;
  if (o.clickLogin !== false && !/\/realms\//.test(p.url())) {
    await p.goto('/');
    await p.waitForLoadState('networkidle').catch(() => undefined);
    await s.step('按「前往登入」', p.getByRole('button', { name: '登入' }), 'click');
  }
  await expect(p.locator('#username')).toBeVisible({ timeout: 30_000 });
  await fillStep(s, `在「使用者名稱或電子郵件」輸入 ${role}`, p.locator('#username'), role);
  await p.locator('#password').fill(pw);
  await s.step('在「密碼」輸入密碼（以圓點顯示）', p.locator('#password'));
  await s.step('按「登入」', p.locator('#kc-login'), 'click');
  await expect(p.locator('.topbar__username')).toHaveText(role, { timeout: 20_000 });
}

/** 管理後台 → GPU／CPU 伺服器管理 → 分頁 */
export async function openCompute(s: Scenario, tab?: string) {
  const p = s.page;
  if (!/\/admin/.test(p.url())) {
    await p.goto('/admin');
    await p.waitForLoadState('networkidle').catch(() => undefined);
  }
  const onDash = /\/admin\/?$/.test(new URL(p.url()).pathname);
  await s.step('按左側選單「GPU／CPU 伺服器管理」', sideNav(p).getByRole('link', { name: 'GPU／CPU 伺服器管理', exact: true }), 'click', onDash ? { detail: DASH_NOTE } : undefined);
  if (tab) {
    const tabs = p.getByRole('navigation', { name: 'GPU／CPU 伺服器管理分頁' });
    await s.step(`按「${tab}」分頁`, tabs.getByRole('link', { name: tab, exact: true }), 'click');
    await p.waitForLoadState('networkidle').catch(() => undefined);
  }
}
export const computeTabs = (p: Page) => p.getByRole('navigation', { name: 'GPU／CPU 伺服器管理分頁' });

/** 本機指令（經 bash），回傳輸出；失敗也回傳輸出。只用於唯讀查詢 */
export function sh(cmd: string, o: { cwd?: string; input?: string } = {}) {
  try {
    return execFileSync('bash', ['-c', cmd], { cwd: o.cwd, input: o.input, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'], maxBuffer: 64 << 20 });
  } catch (e) {
    const x = e as { stdout?: string; stderr?: string };
    return `${x.stdout ?? ''}${x.stderr ?? ''}`;
  }
}

/** 截取前 n 行，多的以「…（以下省略 N 行）」標示 */
export function head(text: string, n: number) {
  const lines = text.replace(/\s+$/, '').split('\n');
  return lines.length <= n ? lines.join('\n') : `${lines.slice(0, n).join('\n')}\n…（以下省略 ${lines.length - n} 行）`;
}

/** 鏡頭前：在「測試工作」分頁送出一件示範工作（不是真的訓練；GPU 工作只占一個時間片、執行指定秒數後結束），回傳工作列 */
export async function submitTestJob(s: Scenario, project: string, kind: '訓練（GPU）' | '資料清洗（CPU）', secs: number, o: { fail?: boolean; detail?: string } = {}) {
  const p = s.page;
  await selectStep(s, `「送出到專案」選 ${project}`, p.locator('#jobs-project'), { label: project });
  const form = p.getByRole('form', { name: '送出工作' });
  await selectStep(s, `「工作種類」選「${kind}」`, form.getByLabel('工作種類'), { label: kind });
  await fillStep(s, `「執行秒數」填 ${secs}`, form.getByLabel('執行秒數（1–3600）'), String(secs));
  if (o.fail) await s.step('勾選「讓這件工作以失敗結束」', form.getByRole('checkbox'), 'click');
  const jobs = p.getByRole('table', { name: '工作列表' });
  const before = Number((await jobs.locator('tbody tr').first().locator('td, th').first().innerText().catch(() => '0')).trim()) || 0;
  await s.step('按「送出工作」', form.getByRole('button', { name: '送出工作' }), 'click', { detail: o.detail });
  const row = jobs.locator('tbody tr').first();
  await expect.poll(async () => Number((await row.locator('td, th').first().innerText()).trim()), { timeout: 20_000 }).toBeGreaterThan(before);
  const id = Number((await row.locator('td, th').first().innerText()).trim());
  console.log(`[${s.opts.id}] 送出測試工作 #${id}（${project}、${kind}、${secs} 秒）`);
  return { id, row: jobs.locator('tbody tr').filter({ has: p.getByRole('cell', { name: String(id), exact: true }).or(p.getByRole('rowheader', { name: String(id), exact: true })) }) };
}

/** 畫面上的文字替換（截圖與錄影當下就生效；換頁、重新整理後仍會處理） */
export async function maskText(ctx: import('@playwright/test').BrowserContext, from: string, to: string) {
  const script = ([a, b]: [string, string]) => {
    const fixIn = (root: Node) => {
      if (root.nodeType === Node.TEXT_NODE) {
        if (root.textContent && root.textContent.includes(a)) root.textContent = root.textContent.split(a).join(b);
        return;
      }
      if (!(root as Element).querySelectorAll && root !== document) return;
      if (!(root.textContent ?? '').includes(a)) return;
      const w = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
      for (let n = w.nextNode(); n; n = w.nextNode()) if (n.textContent && n.textContent.includes(a)) n.textContent = n.textContent.split(a).join(b);
    };
    const start = () => {
      fixIn(document.body);
      const mo = new MutationObserver((recs) => {
        mo.disconnect();
        for (const r of recs) {
          if (r.type === 'characterData') fixIn(r.target);
          else r.addedNodes.forEach((n) => fixIn(n));
        }
        mo.observe(document.body, { childList: true, subtree: true, characterData: true });
      });
      mo.observe(document.body, { childList: true, subtree: true, characterData: true });
    };
    if (document.body) start();
    else document.addEventListener('DOMContentLoaded', start);
  };
  await ctx.addInitScript(script, [from, to] as [string, string]);
  for (const pg of ctx.pages()) await pg.evaluate(script, [from, to] as [string, string]).catch(() => undefined);
}

/** 權杖代號／原文（fji_…、fjp_…）在畫面上一律以 fji_****／fjp_**** 顯示（截圖與錄影當下；換頁後仍有效） */
export async function maskTokens(ctx: import('@playwright/test').BrowserContext) {
  const script = () => {
    const re = /\b(fj[ip]_)[A-Za-z0-9_-]{4,}/g;
    const fixIn = (root: Node) => {
      if (root.nodeType === Node.TEXT_NODE) {
        if (root.textContent && /fj[ip]_[A-Za-z0-9_-]{4,}/.test(root.textContent)) root.textContent = root.textContent.replace(re, '$1****');
        return;
      }
      if (!/fj[ip]_/.test(root.textContent ?? '')) return;
      const w = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
      for (let n = w.nextNode(); n; n = w.nextNode()) if (n.textContent && /fj[ip]_[A-Za-z0-9_-]{4,}/.test(n.textContent)) n.textContent = n.textContent.replace(re, '$1****');
    };
    const start = () => {
      fixIn(document.body);
      const mo = new MutationObserver((recs) => {
        mo.disconnect();
        for (const r of recs) {
          if (r.type === 'characterData') fixIn(r.target);
          else r.addedNodes.forEach((n) => fixIn(n));
        }
        mo.observe(document.body, { childList: true, subtree: true, characterData: true });
      });
      mo.observe(document.body, { childList: true, subtree: true, characterData: true });
    };
    if (document.body) start();
    else document.addEventListener('DOMContentLoaded', start);
  };
  await ctx.addInitScript(script);
  for (const pg of ctx.pages()) await pg.evaluate(script).catch(() => undefined);
}

const escH = (x: string) => x.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
/**
 * 終端機畫面（同 acc-common-C2 的 termShot，多一個 hold：錄影停留毫秒，讓觀眾看得清楚）。
 * 把「實際執行過」的指令與輸出排成終端機視窗後截圖（輸出不改寫，只遮住機密）。
 */
export async function term(s: Scenario, caption: string, blocks: { cmd: string; out: string }[], o: { detail?: string; back?: string; cwd?: string; hold?: number } = {}) {
  const p = s.page;
  const prompt = `<span class="u">manager@maies</span>:<span class="d">${escH(o.cwd ?? '~')}</span>$ `;
  const body = blocks.map((b) => `${prompt}<span class="c">${escH(b.cmd)}</span>\n${escH(b.out.replace(/\s+$/, ''))}`).join('\n');
  const html = `<!doctype html><html><head><meta charset="utf-8"><title>終端機</title><style>
    body{margin:0;background:#300a24;color:#eee;font:15px/1.5 'DejaVu Sans Mono','Noto Sans Mono CJK TC','Noto Sans CJK TC',monospace}
    .bar{background:#2c2c2c;color:#ddd;padding:7px 14px;font:14px 'Noto Sans CJK TC',sans-serif;display:flex;gap:8px;align-items:center}
    .bar i{width:12px;height:12px;border-radius:50%;background:#e95420;display:inline-block}.bar i+i{background:#888}.bar i+i+i{background:#888}
    .bar b{font-weight:normal;margin-left:10px}
    pre{margin:0;padding:12px 16px;white-space:pre-wrap;word-break:break-all;font:inherit}
    .u{color:#8ae234;font-weight:bold}.d{color:#729fcf;font-weight:bold}.c{color:#fff}
  </style></head><body><div class="bar"><i></i><i></i><i></i><b>終端機：manager@maies（平台主機 192.168.1.97）</b></div><pre>${body}\n${prompt}</pre></body></html>`;
  await p.setContent(html);
  await s.note(caption, { detail: o.detail, hold: o.hold ?? 3500 });
  if (o.back) {
    await p.goto(o.back);
    await p.waitForLoadState('networkidle').catch(() => undefined);
  }
}

/** 管理後台 → HL7 FHIR 醫療資料交換 → 選租戶 ZZ素材_FHIR（截圖拍選取後的狀態）→（可選）分頁 */
export async function openFhir(s: Scenario, p: Page, tab?: string, tenantName = 'ZZ素材_FHIR') {
  await p.goto('/admin');
  await p.waitForLoadState('networkidle').catch(() => undefined);
  await s.step('按左側選單的「HL7 FHIR 醫療資料交換」', sideNav(p).getByRole('link', { name: 'HL7 FHIR 醫療資料交換', exact: true }), 'click', { detail: DASH_NOTE });
  const tenant = p.locator('#fhir-tenant');
  await expect(tenant).toBeVisible();
  if ((await tenant.locator('option:checked').innerText()).trim() !== tenantName) {
    await selectStep(s, `「租戶專案」選 ${tenantName}`, tenant, { label: tenantName }, { detail: '每個專案是一個獨立的 FHIR 租戶。' });
  }
  await expect(p.getByText(`目前租戶：${tenantName}`)).toBeVisible();
  if (tab) await s.step(`按「${tab}」分頁`, p.getByRole('navigation', { name: 'FHIR 分頁' }).getByRole('link', { name: tab, exact: true }), 'click');
}

// ---------------------------------------------------------------- 第四輪（20261203f）新增

/** 本機指令，另帶環境變數（例如 TOKEN，不出現在指令文字與輸出）；回傳輸出（失敗也回傳） */
export function shEnv(cmd: string, env: Record<string, string>, o: { cwd?: string } = {}) {
  try {
    return execFileSync('bash', ['-c', cmd], { cwd: o.cwd, env: { ...process.env, ...env }, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'], maxBuffer: 64 << 20 });
  } catch (e) {
    const x = e as { stdout?: string; stderr?: string; status?: number };
    return `${x.stdout ?? ''}${x.stderr ?? ''}${x.status ? `（結束碼 ${x.status}）` : ''}`;
  }
}

/** 只遮權杖原文（fjp_／fji_ 後面 10 碼以上）；清單上的「代號」（前綴＋4 碼…）照常顯示 */
export async function maskRawTokens(ctx: import('@playwright/test').BrowserContext) {
  const script = () => {
    const re = /\b(fj[ip]_)[A-Za-z0-9_-]{10,}/g;
    const test = /fj[ip]_[A-Za-z0-9_-]{10,}/;
    const fixIn = (root: Node) => {
      if (root.nodeType === Node.TEXT_NODE) {
        if (root.textContent && test.test(root.textContent)) root.textContent = root.textContent.replace(re, '$1****');
        return;
      }
      if (!test.test(root.textContent ?? '')) return;
      const w = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
      for (let n = w.nextNode(); n; n = w.nextNode()) if (n.textContent && test.test(n.textContent)) n.textContent = n.textContent.replace(re, '$1****');
    };
    const start = () => {
      fixIn(document.body);
      const mo = new MutationObserver((recs) => {
        mo.disconnect();
        for (const r of recs) {
          if (r.type === 'characterData') fixIn(r.target);
          else r.addedNodes.forEach((n) => fixIn(n));
        }
        mo.observe(document.body, { childList: true, subtree: true, characterData: true });
      });
      mo.observe(document.body, { childList: true, subtree: true, characterData: true });
    };
    if (document.body) start();
    else document.addEventListener('DOMContentLoaded', start);
  };
  await ctx.addInitScript(script);
  for (const pg of ctx.pages()) await pg.evaluate(script).catch(() => undefined);
}

/** 鏡頭前登出目前帳號，改用另一個帳號登入 */
export async function switchUser(s: Scenario, role: string) {
  const p = s.page;
  await s.step('按右上角「登出」', p.getByRole('button', { name: '登出' }).or(p.getByRole('link', { name: '登出' })).first(), 'click');
  await p.waitForLoadState('networkidle').catch(() => undefined);
  await loginOnCamera(s, role);
}

/**
 * 鏡頭前：右上角帳號 →「API 存取權杖」→「申請新權杖」→「產生權杖」，回傳權杖原文（畫面上已遮住）。
 * 同名的舊權杖先在鏡頭外刪掉。scope：read＝唯讀、full＝同我在專案的角色、invoke＝服務呼叫。
 */
export async function requestWebToken(s: Scenario, role: string, o: { project?: string; name: string; scope: 'read' | 'full' | 'invoke'; days?: string; detail?: string }) {
  const p = s.page;
  await s.step('按右上角的帳號', p.getByRole('button', { name: new RegExp(role) }), 'click');
  await s.step('選「API 存取權杖」', p.getByRole('link', { name: 'API 存取權杖' }), 'click');
  await expect(p.getByRole('heading', { level: 1, name: 'API 存取權杖' })).toBeVisible();
  await p.evaluate(async (name) => {
    const key = Object.keys(sessionStorage).find((k) => k.startsWith('oidc.user:'));
    const tok = key ? JSON.parse(sessionStorage.getItem(key)!).access_token : null;
    const h = { Authorization: `Bearer ${tok}` };
    const out = await (await fetch('/api/me/api-tokens', { headers: h })).json().catch(() => ({}));
    const list = (out.tokens ?? out.mine ?? out) as { id: number; name: string }[];
    if (Array.isArray(list)) for (const t of list) if (t.name === name) await fetch(`/api/api-tokens/${t.id}`, { method: "DELETE", headers: h });
  }, o.name);
  await p.reload();
  await p.waitForLoadState('networkidle').catch(() => undefined);
  const form = p.getByRole('form', { name: '申請新權杖' });
  await expect(form).toBeVisible();
  const scopeLabel = { read: '唯讀（只能讀取資料，建議）', full: '同我在專案的角色（可以寫入、執行）', invoke: '服務呼叫（不綁專案，只能呼叫已授權給我的模型推論與 LLM 內部服務）' }[o.scope];
  if (o.scope !== 'read') {
    await form.getByRole('radio', { name: scopeLabel }).check();
    await s.step(`「權限範圍」選「${scopeLabel.replace(/（.*$/, '')}」`, form.getByRole('group', { name: '權限範圍' }), undefined, { detail: o.detail });
  }
  if (o.project) await selectStep(s, `「專案」選 ${o.project}`, form.getByLabel('專案', { exact: true }), { label: o.project });
  await fillStep(s, `「名稱」輸入 ${o.name}`, form.getByLabel('名稱（必填）'), o.name);
  if (o.days) await selectStep(s, `「有效期限」選 ${o.days} 天`, form.getByLabel('有效期限'), o.days);
  if (o.scope === 'read') await s.step('「權限範圍」維持「唯讀」', form.getByRole('group', { name: '權限範圍' }), undefined, { detail: o.detail });
  const resp = p.waitForResponse((r) => r.request().method() === 'POST' && /\/api\/me\/api-tokens$/.test(r.url()));
  await s.step('按「產生權杖」', form.getByRole('button', { name: '產生權杖' }), 'click');
  const raw = String(((await (await resp).json()) as { token: string }).token);
  expect(raw.startsWith('fjp_')).toBe(true);
  const block = p.getByRole('figure').filter({ hasText: /^\s*你的權杖/ });
  await expect(block).toBeVisible();
  await expect(block).not.toContainText(raw);
  await s.step('畫面顯示權杖，按旁邊的複製鈕複製（本圖已遮住）', block, undefined, { detail: '完整權杖只在產生時顯示一次，本手冊截圖與錄影以 fjp_**** 遮住；在終端機以 export TOKEN=<權杖> 帶入。' });
  await s.step('按「我已複製，關閉」', p.getByRole('button', { name: '我已複製，關閉' }), 'click');
  const row = p.getByRole('table', { name: '我的權杖' }).getByRole('row').filter({ hasText: o.name });
  await expect(row).toBeVisible();
  await s.step('「我的權杖」列出這張權杖（代號只顯示前綴與 4 碼）', row, undefined, { zoom: false });
  return raw;
}

/** 鏡頭外刪除自己的同名權杖（示範完清理） */
export async function deleteWebToken(p: Page, name: string) {
  await p.evaluate(async (n) => {
    const key = Object.keys(sessionStorage).find((k) => k.startsWith('oidc.user:'));
    const tok = key ? JSON.parse(sessionStorage.getItem(key)!).access_token : null;
    const h = { Authorization: `Bearer ${tok}` };
    const out = await (await fetch('/api/me/api-tokens', { headers: h })).json().catch(() => ({}));
    const list = (out.tokens ?? out.mine ?? out) as { id: number; name: string }[];
    if (Array.isArray(list)) for (const t of list) if (t.name === n) await fetch(`/api/api-tokens/${t.id}`, { method: "DELETE", headers: h });
  }, name);
}
