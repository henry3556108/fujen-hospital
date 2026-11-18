import fs from 'node:fs';
import { expect, request as pwRequest, test, type APIRequestContext, type Page } from '@playwright/test';
import { startScenario, type Scenario, type TermLine } from './kit';

// T1 API 存取權杖（教學影片，字幕與紅框直接燒進錄影）：
//   ① 研究助理 ra01 申請唯讀權杖、用 curl 經 Gateway 取資料、唯讀不能寫入
//   ② 計畫主持人 pi01 在「專案權杖管理」看到擁有人與最後使用，停用 → 程式立即 401 → 再啟用
//   ③ 系統管理者 admin01 把 ra01 移出專案 → 權杖立即失效 → 管理頁顯示「已失效」→ 刪除
// 終端機面板裡的輸出都是這支腳本真的呼叫 Gateway 的結果。結束時把 ra01 加回專案（恢復種子狀態）。
//
//   WEB_URL=http://localhost:9082 MANUAL_ROOT=<輸出> npx playwright test -c playwright.manual.config.ts t1-api-tokens
//   GATEWAY_URL：curl 打的位址（預設同 WEB_URL）；DEMO_PROJECT：專案名稱（預設 P1-lung-ct）
//   DEMO_CSV：有給就在鏡頭外用 ra01 上傳成結構式資料集，讓 curl 有資料可列（需要 Keycloak 允許帳密換 Token，只限本機）

const PROJECT = process.env.DEMO_PROJECT || 'P1-lung-ct';
const TOKEN_NAME = '每週統計腳本';
const PASSWORDS: Record<string, string> = { admin01: 'Admin01-dev!' };
for (const pair of (process.env.KIT_PASSWORDS ?? '').split(',').filter(Boolean)) {
  const [u, p] = pair.split('=');
  PASSWORDS[u] = p;
}
const pw = (u: string) => PASSWORDS[u] ?? 'Dev-Passw0rd!';

function shortToken(raw: string) {
  return `${raw.slice(0, 12)}…${raw.slice(-4)}`;
}

async function openTokensPage(s: Scenario, username: string) {
  const p = s.page;
  await s.step('按右上角的帳號', p.getByRole('button', { name: new RegExp(username) }), 'click');
  await s.step('選「API 存取權杖」', p.getByRole('link', { name: 'API 存取權杖' }), 'click');
  await expect(p.getByRole('heading', { level: 1, name: 'API 存取權杖' })).toBeVisible();
}

async function call(api: APIRequestContext, method: 'GET' | 'POST', url: string, token: string) {
  const res = await api.fetch(url, { method, headers: { Authorization: `Bearer ${token}` }, data: method === 'POST' ? {} : undefined });
  const text = await res.text();
  let body: unknown = text;
  try {
    body = JSON.parse(text);
  } catch {
    /* 非 JSON */
  }
  return { status: res.status(), body, text };
}

async function projectId(page: Page): Promise<number> {
  const me = await page.evaluate(async () => {
    // 網頁的 Token 由 oidc-client 存在 sessionStorage；這裡只拿專案清單的 id
    const key = Object.keys(sessionStorage).find((k) => k.startsWith('oidc.user:'));
    const tok = key ? JSON.parse(sessionStorage.getItem(key)!).access_token : null;
    const r = await fetch('/api/me', { headers: tok ? { Authorization: `Bearer ${tok}` } : {} });
    return r.json();
  });
  const found = (me.projects as { id: number; name: string }[]).find((x) => x.name === PROJECT);
  if (!found) throw new Error(`帳號不在專案 ${PROJECT}`);
  return found.id;
}

/** 鏡頭外：用 ra01 上傳一份結構式資料集（只在 DEMO_CSV 有給、而且 Keycloak 允許帳密換 Token 時） */
async function ensureDataset(gateway: string, oidc: string, pid: number) {
  const csv = process.env.DEMO_CSV;
  if (!csv || !fs.existsSync(csv)) return;
  const api = await pwRequest.newContext();
  const tok = await api.post(`${oidc}/protocol/openid-connect/token`, {
    form: { grant_type: 'password', client_id: 'ai-platform-importer', username: 'ra01', password: pw('ra01') },
  });
  if (!tok.ok()) return;
  const headers = { Authorization: `Bearer ${(await tok.json()).access_token}` };
  const base = `${gateway}/api/projects/${pid}/tabular`;
  const list = await (await api.get(`${base}/datasets`, { headers })).json();
  if (Array.isArray(list) && list.some((d: { name: string }) => d.name === '就診紀錄')) return;
  const file = { name: 'encounters.csv', mimeType: 'text/csv', buffer: fs.readFileSync(csv) };
  const inferred = await (await api.post(`${base}/schema/infer`, { headers, multipart: { file } })).json();
  await api.post(`${base}/datasets`, { headers, multipart: { file, schema: JSON.stringify(inferred.schema), name: '就診紀錄' } });
  await api.dispose();
}

/** 鏡頭外：清掉上一輪留下的同名權杖、確保 ra01 在專案裡 */
async function cleanLeftovers(page: Page) {
  await page.evaluate(async (name) => {
    const key = Object.keys(sessionStorage).find((k) => k.startsWith('oidc.user:'));
    const tok = key ? JSON.parse(sessionStorage.getItem(key)!).access_token : null;
    const h = { Authorization: `Bearer ${tok}` };
    const out = await (await fetch('/api/api-tokens', { headers: h })).json();
    for (const t of out.tokens ?? []) if (t.name === name) await fetch(`/api/api-tokens/${t.id}`, { method: 'DELETE', headers: h });
  }, TOKEN_NAME);
}

async function adminFetch(page: Page, method: string, url: string, body?: unknown) {
  return page.evaluate(
    async ({ method, url, body }) => {
      const key = Object.keys(sessionStorage).find((k) => k.startsWith('oidc.user:'));
      const tok = key ? JSON.parse(sessionStorage.getItem(key)!).access_token : null;
      const r = await fetch(url, {
        method,
        headers: { Authorization: `Bearer ${tok}`, 'Content-Type': 'application/json' },
        body: body ? JSON.stringify(body) : undefined,
      });
      return { status: r.status, body: r.status === 204 ? null : await r.json().catch(() => null) };
    },
    { method, url, body },
  );
}

test('T1 API 存取權杖', async ({ browser }) => {
  test.setTimeout(12 * 60_000);
  const web = process.env.WEB_URL || 'http://localhost:38982';
  const gateway = (process.env.GATEWAY_URL || web).replace(/\/$/, '');
  const oidc = process.env.OIDC_AUTHORITY || 'http://localhost:8080/realms/ai-platform';
  const api = await pwRequest.newContext();

  // 鏡頭外準備：admin01 清掉上一輪的權杖、確認 ra01 在專案
  {
    const prep = await startScenario(browser, { id: 'T1-prep', title: '準備', role: 'admin01', manual: '99-暫存', video: false });
    const pid = await projectId(prep.page);
    await cleanLeftovers(prep.page);
    const users = (await adminFetch(prep.page, 'GET', '/api/admin/users')).body as { id: number; username: string }[];
    const ra = users.find((u) => u.username === 'ra01')!;
    await adminFetch(prep.page, 'PUT', `/api/admin/projects/${pid}/members/${ra.id}`, { role: 'research_assistant' });
    await ensureDataset(gateway, oidc, pid);
    await prep.ctx.close();
  }

  const s = await startScenario(browser, {
    id: 'T1', title: 'API 存取權杖：申請、使用、管理與失效', role: 'ra01', manual: '02-研究人員', project: PROJECT, burnCaptions: true,
  });
  const p = s.page;
  const pid = await projectId(p);
  const listUrl = `${gateway}/api/projects/${pid}/tabular/datasets`;
  const curlList = `curl -s -H "Authorization: Bearer $TOKEN" ${listUrl}`;

  s.section('目的', '讓自己的程式（Python、R、curl）經 Gateway 取用專案資料；管理者可以查看、停用、刪除，成員移出專案時權杖自動失效。');
  await p.goto('/');
  await p.waitForLoadState('networkidle').catch(() => undefined);
  await s.card('API 存取權杖', [
    '讓你的程式經 Gateway 取用專案資料',
    '① 使用者申請與使用　② 管理者查看與停用　③ 移出專案自動失效',
  ], undefined, 4200);

  // ── ① 使用者申請與使用 ──
  await s.roleTag('研究助理 ra01');
  await openTokensPage(s, 'ra01');
  await s.point('權杖等同你本人，權限不超過你的角色', p.locator('.ui-page-header__subtitle'), { hold: 3000 });
  const form = p.getByRole('form', { name: '申請新權杖' });
  await s.step('選擇要存取的專案', form.getByLabel('專案'), { select: { label: PROJECT } }, { sub: '一張權杖只能用在一個專案' });
  await s.step('輸入名稱，方便日後辨認', form.getByLabel('名稱（必填）'), { fill: TOKEN_NAME });
  await s.step('選擇有效期限', form.getByLabel('有效期限'), { select: '30' }, { sub: '最長 90 天，到期自動失效；不提供永不過期' });
  await s.point('預設「唯讀」：只能讀取資料', form.getByRole('group', { name: '權限範圍' }), { sub: '要寫入或執行才選「同我在專案的角色」' });
  await s.step('按「產生權杖」', form.getByRole('button', { name: '產生權杖' }), 'click');

  const tokenBlock = p.getByRole('figure').filter({ hasText: /^\s*你的權杖/ });
  await expect(tokenBlock).toBeVisible();
  const raw = (await tokenBlock.locator('.ui-code__text').innerText()).trim();
  expect(raw.startsWith('fjp_')).toBe(true);
  await s.point('完整權杖只會顯示這一次', tokenBlock, { sub: '請立刻複製保存，不要分享給別人', hold: 3400 });
  await s.step('按「複製」', tokenBlock.getByRole('button', { name: '複製' }), 'click');
  await s.point('下方附上經 Gateway 呼叫的範例', p.getByRole('figure').filter({ hasText: '使用方式' }), { hold: 3000 });

  const ok = await call(api, 'GET', listUrl, raw);
  expect(ok.status).toBe(200);
  const rows = (ok.body as { id: number; name: string; valid_rows: number }[]).map((d) =>
    JSON.stringify({ id: d.id, name: d.name, valid_rows: d.valid_rows }),
  );
  const listLines: TermLine[] = [
    { cmd: `export TOKEN=${shortToken(raw)}` },
    { cmd: `${curlList} | jq -c '.[] | {id, name, valid_rows}'` },
    ...(rows.length ? rows.map((r, i) => ({ out: r, mark: i === 0 })) : [{ out: '（專案還沒有資料集，回傳空清單 []）', mark: true }]),
  ];
  await s.terminal('在終端機用權杖呼叫 Gateway', '終端機：研究助理的分析程式', listLines, {
    sub: '成功取得專案的資料集清單', hold: 4200,
  });

  const denied = await call(api, 'POST', `${gateway}/api/projects/${pid}/tabular/window-aggregate/preview`, raw);
  expect(denied.status).toBe(403);
  await s.terminal('唯讀權杖不能寫入或執行', '終端機：研究助理的分析程式', [
    { cmd: `curl -s -X POST -H "Authorization: Bearer $TOKEN" ${gateway}/api/projects/${pid}/tabular/window-aggregate/preview` },
    { out: denied.text, mark: true },
  ], { sub: `HTTP ${denied.status}：只能用 GET 讀取` });

  await s.step('按「我已複製，關閉」', p.getByRole('button', { name: '我已複製，關閉' }), 'click');
  await p.reload();
  await p.waitForLoadState('networkidle').catch(() => undefined);
  const myRow = p.getByRole('table', { name: '我的權杖' }).getByRole('row').filter({ hasText: TOKEN_NAME });
  await expect(myRow).toBeVisible();
  await s.point('列表只顯示代號，不再顯示完整權杖', myRow.locator('code'), { hold: 2600 });
  await s.point('看得到到期日、最後使用時間與來源', myRow, { hold: 3200 });

  // ── ② 計畫主持人管理 ──
  await s.card('② 計畫主持人管理權杖', [
    '計畫主持人（PI）看得到自己專案裡每個人的權杖',
    'Admin 看得到全部專案的權杖',
  ], () => s.switchUser('pi01', PROJECT));
  await s.roleTag('計畫主持人 pi01');
  await openTokensPage(s, 'pi01');
  await s.step('切到「專案權杖管理」', p.getByRole('tab', { name: '專案權杖管理' }), 'click');
  const mRow = p.getByRole('table', { name: '專案權杖' }).getByRole('row').filter({ hasText: TOKEN_NAME });
  await expect(mRow).toBeVisible();
  await s.point('看得到每張權杖是誰的', mRow.locator('td').first(), { sub: '擁有人：ra01' });
  await s.point('最後使用時間與來源 IP', mRow.locator('td').nth(5), { sub: '發現異常使用可以立刻處理' });
  await s.step('按「停用」', mRow.getByRole('button', { name: `停用權杖 ${TOKEN_NAME}` }), 'click', { sub: '停用立即生效，之後可以再啟用' });
  await expect(mRow.getByText('已停用')).toBeVisible();
  await s.point('狀態變成「已停用」', mRow.locator('td').nth(6), { sub: '並記下是誰停用的' });

  const off = await call(api, 'GET', listUrl, raw);
  expect(off.status).toBe(401);
  await s.terminal('使用者的程式馬上無法呼叫', '終端機：研究助理的分析程式', [
    { cmd: curlList },
    { out: off.text, mark: true },
  ], { sub: `HTTP ${off.status}：API 權杖已被停用` });

  await s.step('確認沒問題，按「啟用」恢復', mRow.getByRole('button', { name: `啟用權杖 ${TOKEN_NAME}` }), 'click');
  await expect(mRow.getByText('使用中')).toBeVisible();
  const back = await call(api, 'GET', listUrl, raw);
  expect(back.status).toBe(200);
  await s.terminal('啟用後，同一張權杖又能用了', '終端機：研究助理的分析程式', [
    { cmd: `curl -s -o /dev/null -w "HTTP %{http_code}\\n" -H "Authorization: Bearer $TOKEN" ${listUrl}` },
    { out: `HTTP ${back.status}`, mark: true },
  ], { hold: 2600 });

  // ── ③ 移出專案 ──
  await s.card('③ 移出專案，權杖自動失效', [
    'Admin 把成員移出專案後，他在這個專案的權杖立即失效',
    '重新加入專案也不會恢復，必須重新申請',
  ], () => s.switchUser('admin01'));
  await s.roleTag('系統管理者 admin01');
  await p.goto(`/admin/projects/${pid}/members`);
  await p.waitForLoadState('networkidle').catch(() => undefined);
  const members = p.getByRole('table', { name: '目前的專案成員' });
  await expect(members).toBeVisible();
  await s.step('在「成員與權限」按 ra01 的「移除」', members.getByRole('button', { name: '移除 ra01' }), 'click');
  const dialog = p.getByRole('dialog');
  await s.point('確認視窗提醒：權杖會一併失效', dialog, { hold: 3200 });
  await s.step('按「確認移除」', dialog.getByRole('button', { name: '確認移除' }), 'click');
  await expect(p.getByText(/已將「ra01」移出/)).toBeVisible();

  const gone = await call(api, 'GET', listUrl, raw);
  expect(gone.status).toBe(401);
  await s.terminal('被移出的成員，權杖立即失效', '終端機：研究助理的分析程式', [
    { cmd: curlList },
    { out: gone.text, mark: true },
  ], { sub: `HTTP ${gone.status}：擁有人已不是專案成員` });

  await p.goto('/api-tokens');
  await p.waitForLoadState('networkidle').catch(() => undefined);
  await s.step('到「API 存取權杖」的「專案權杖管理」', p.getByRole('tab', { name: '專案權杖管理' }), 'click');
  const aRow = p.getByRole('table', { name: '專案權杖' }).getByRole('row').filter({ hasText: TOKEN_NAME });
  await expect(aRow.getByText('已失效（移出專案）')).toBeVisible();
  await s.point('狀態顯示「已失效（移出專案）」', aRow.locator('td').nth(6), { sub: '這種權杖不能再啟用' });
  await s.step('不需要的權杖按「刪除」', aRow.getByRole('button', { name: `刪除權杖 ${TOKEN_NAME}` }), 'click');
  await s.step('按「刪除」確認', p.getByRole('dialog').getByRole('button', { name: '刪除' }), 'click');
  await expect(aRow).toHaveCount(0);

  await s.card('重點整理', [
    '1. 右上角帳號選單 →「API 存取權杖」自己申請',
    '2. 完整權杖只顯示一次；預設唯讀、最長 90 天',
    '3. 計畫主持人與 Admin 可以查看擁有人、停用、刪除',
    '4. 停用、到期、移出專案 → 程式立即無法使用',
  ], undefined, 6500);

  // 鏡頭外：把 ra01 加回專案
  const users = (await adminFetch(p, 'GET', '/api/admin/users')).body as { id: number; username: string }[];
  const ra = users.find((u) => u.username === 'ra01')!;
  await adminFetch(p, 'PUT', `/api/admin/projects/${pid}/members/${ra.id}`, { role: 'research_assistant' });
  await api.dispose();
  await s.finish();
});
