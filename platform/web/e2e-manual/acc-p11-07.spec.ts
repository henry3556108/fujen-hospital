import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { chromium, expect, test } from '@playwright/test';
import { ROOT, startScenario } from './kit';
import { chosen, filled } from './acc-common-C2';
import { FHIR_PROJECT, GW, curl, ensureFhirData, writeEvidence } from './acc-common-D';
import { MANUAL, loginOnCamera, maskRawTokens, shEnv, term } from './acc-common-CR3';
import { before } from './acc-common-CR6';

// 十一-7 OAuth2／OpenID Connect：網頁登入被導向 Keycloak（OIDC 授權端點）；API 存取權杖申請畫面（權杖遮住）。
// 鏡頭外：用剛產生的權杖經 Gateway 讀 FHIR（evidence/11/p11-07_C2.txt，權杖以 *** 遮住），最後在畫面上刪除權杖。
// OIDC discovery 的指令輸出另存 evidence/11/p11-07_C1.txt。
const TOKEN_NAME = 'ZZ素材_FHIR唯讀';
const GRAB = '/home/manager/fujen-dev/manual/platform/web/e2e-manual/acc-grabwin-C.py';

/** 以有畫面的 Google Chrome（主機桌面 DISPLAY）開平台、按「前往登入」，只擷取該瀏覽器視窗（含網址列），回傳 PNG 路徑與網址 */
async function grabLoginWithAddressBar(out: string) {
  const b = await chromium.launch({
    channel: 'chrome', headless: false, ignoreDefaultArgs: ['--enable-automation'],
    args: ['--class=ZZGRAB', '--window-position=0,0', '--window-size=1440,1000', '--lang=zh-TW', '--disable-features=Translate,TranslateUI'],
    env: { ...process.env, DISPLAY: process.env.GRAB_DISPLAY || ':1' },
  });
  try {
    const ctx = await b.newContext({ viewport: { width: 1440, height: 860 }, deviceScaleFactor: 1, ignoreHTTPSErrors: true, locale: 'zh-TW' });
    const p = await ctx.newPage();
    await p.goto('https://192.168.1.97/');
    await p.waitForLoadState('networkidle').catch(() => undefined);
    await p.getByRole('button', { name: '登入' }).click();
    await expect(p.locator('#username')).toBeVisible({ timeout: 30_000 });
    await p.mouse.move(5, 300);
    await p.waitForTimeout(1500);
    const url = p.url();
    console.log(execFileSync('python3', [GRAB, 'ZZGRAB', out], { encoding: 'utf8', env: { ...process.env, DISPLAY: process.env.GRAB_DISPLAY || ':1' } }).trim());
    return url;
  } finally {
    await b.close();
  }
}

test('P11-07 OAuth2／OpenID Connect 登入與 API 存取權杖', async ({ browser }) => {
  test.setTimeout(8 * 60_000);
  const pid = await ensureFhirData(browser);
  const grabPng = path.join(ROOT, '..', 'tmp', 'P11-07-login-grab.png');
  fs.mkdirSync(path.dirname(grabPng), { recursive: true });
  const grabUrl = await grabLoginWithAddressBar(grabPng);
  const s = await startScenario(browser, { id: 'P11-07', title: 'OAuth2／OpenID Connect 登入與 API 存取權杖', role: 'ra01', manual: MANUAL, login: false });
  const p = s.page;
  before(s, {
    user: 'ra01', project: FHIR_PROJECT,
    prep: [
      '本節從登出狀態開始：開啟 https://192.168.1.97 ，以 ra01 登入（第十一節的事前準備已把 ra01 加入 ZZ素材_FHIR，見十一-1「開始前」）。',
      '本節最後「給資訊人員」的終端機指令在平台主機或院內任何能連到平台的電腦執行，需要 curl 與 jq；不需要任何帳號密碼。',
    ],
  });
  await maskRawTokens(s.ctx);
  await p.goto('/');
  await p.waitForLoadState('networkidle').catch(() => undefined);
  await s.step('開啟平台網址，按「前往登入」', p.getByRole('button', { name: '登入' }), 'click');
  await expect(p.locator('#username')).toBeVisible({ timeout: 30_000 });
  const u = new URL(p.url());
  const params = ['response_type', 'client_id', 'scope', 'code_challenge_method'].map((k) => `${k}=${u.searchParams.get(k)}`).join('&');
  console.log(`[P11-07] 登入頁網址：${u.origin}${u.pathname}?${params}…`);
  await s.note('瀏覽器被導向身分驗證伺服器的登入頁', {
    detail: `網址列顯示 ${u.origin}${u.pathname}?client_id=${u.searchParams.get('client_id')}&redirect_uri=…（OpenID Connect 授權端點；網址很長，網址列只顯示到 redirect_uri）。完整網址的其他參數（網址列看不到，取自同一次登入）：${params.split('&').filter((x) => !x.startsWith('client_id=')).join('、')}，另有 ${['state', 'nonce', 'code_challenge'].filter((k) => u.searchParams.has(k)).map((k) => (k === 'code_challenge' ? 'code_challenge（PKCE）' : k)).join('、')}。本圖以 Google Chrome 視窗擷取，含網址列。`,
  });
  // 本步截圖換成有網址列的 Chrome 視窗擷取（同一個登入頁）
  {
    const g = new URL(grabUrl);
    expect(g.pathname).toBe(u.pathname);
    const img = path.join(ROOT, '手冊/img', MANUAL, 'P11-07-02.jpg');
    const raw = path.join(ROOT, '手冊/raw', MANUAL, 'P11-07-02.png');
    execFileSync('python3', ['-c', 'import sys;from PIL import Image;im=Image.open(sys.argv[1]).convert("RGB");im.save(sys.argv[2],quality=80);im.save(sys.argv[3]) if sys.argv[3] else None', grabPng, img, process.env.RAW_SHOTS ? raw : '']);
  }
  await loginOnCamera(s, 'ra01', { clickLogin: false });
  {
    const sw = p.locator('select#project-switcher');
    await expect(sw).toBeVisible({ timeout: 30_000 });
    await chosen(s, `頂端「目前專案」選 ${FHIR_PROJECT}`, sw, { label: FHIR_PROJECT }, '「API 存取權杖」頁上方的「目前專案」卡顯示的是這裡選的專案；先切到本節要用的專案，卡片上的專案 ID 與網址才對。');
    await p.waitForLoadState('networkidle').catch(() => undefined);
    await expect(sw.locator('option:checked')).toHaveText(FHIR_PROJECT);
  }
  await s.step('按右上角的帳號', p.getByRole('button', { name: /ra01/ }), 'click');
  await s.step('選「API 存取權杖」', p.getByRole('link', { name: 'API 存取權杖' }), 'click');
  await expect(p.getByRole('heading', { level: 1, name: 'API 存取權杖' })).toBeVisible();
  // 清掉上次留下的同名權杖（鏡頭外）
  await p.evaluate(async (name) => {
    const key = Object.keys(sessionStorage).find((k) => k.startsWith('oidc.user:'));
    const tok = key ? JSON.parse(sessionStorage.getItem(key)!).access_token : null;
    const h = { Authorization: `Bearer ${tok}` };
    const out = await (await fetch('/api/api-tokens', { headers: h })).json();
    for (const t of out.tokens ?? []) if (t.name === name) await fetch(`/api/api-tokens/${t.id}`, { method: 'DELETE', headers: h });
  }, TOKEN_NAME);
  await p.reload();
  const form = p.getByRole('form', { name: '申請新權杖' });
  await chosen(s, `「專案」選 ${FHIR_PROJECT}`, form.getByLabel('專案', { exact: true }), { label: FHIR_PROJECT });
  await filled(s, `「名稱」輸入 ${TOKEN_NAME}`, form.getByLabel('名稱（必填）'), TOKEN_NAME);
  await chosen(s, '「有效期限」選 1 天', form.getByLabel('有效期限'), '1');
  await s.step('「權限範圍」維持「唯讀」', form.getByRole('group', { name: '權限範圍' }));
  // 權杖原文從產生 API 的回應取得（畫面上已由 maskTokens 遮住，截圖與錄影都看不到原文）
  const resp = p.waitForResponse((r) => r.request().method() === 'POST' && /\/api\/me\/api-tokens$/.test(r.url()));
  await s.step('按「產生權杖」', form.getByRole('button', { name: '產生權杖' }), 'click');
  const raw = String(((await (await resp).json()) as { token: string }).token);
  expect(raw.startsWith('fjp_')).toBe(true);
  const block = p.getByRole('figure').filter({ hasText: /^\s*你的權杖/ });
  await expect(block).toBeVisible();
  await expect(block).not.toContainText(raw);
  await s.step('畫面顯示權杖（本圖已遮住）', block, undefined, { detail: '完整權杖只在產生時顯示一次，本手冊截圖與錄影以 fjp_**** 遮住權杖原文。' });
  const access = p.getByTestId('project-access');
  await expect(access).toContainText(`/fhir/projects/${pid}/`);
  const accessCard = p.locator('.ui-card').filter({ has: access }).first();
  await accessCard.scrollIntoViewIfNeeded();
  console.log(`[P11-07] 目前專案卡：${(await accessCard.innerText()).replace(/\s+/g, ' ')}`);
  await s.step('頁面上方「目前專案」卡列出專案 ID、DICOMweb 網址與 FHIR 網址', accessCard, undefined, { detail: `本例專案 ID ${pid}、FHIR 網址 https://192.168.1.97/fhir/projects/${pid}/（按「複製」即可）。外部程式帶這張權杖呼叫這些網址，查 FHIR 時在網址後面接資源類型，例如 Patient。同一頁下方可以下載院內 CA 憑證，curl 用 --cacert ca.crt 取代 -k。` });

  // 鏡頭外：以權杖經 Gateway 讀 FHIR（C2）
  const r = curl(['-sk', `${GW}/fhir/projects/${pid}/Patient?_count=1&_elements=id,identifier`, '-H', 'Accept: application/fhir+json', '-w', '\nHTTP %{http_code}\n'], `Authorization: Bearer ${raw}`);
  const w = curl(['-sk', '-X', 'DELETE', `${GW}/fhir/projects/${pid}/Patient/does-not-exist`, '-w', '\nHTTP %{http_code}\n'], `Authorization: Bearer ${raw}`);
  writeEvidence('11/p11-07_C2.txt', [
    { note: `ra01 申請的 API 存取權杖（專案 ${FHIR_PROJECT}、唯讀、1 天；以 *** 遮住）經 Gateway 讀取 FHIR`, cmd: r.display, out: r.out },
    { note: '同一張唯讀權杖不能寫入／刪除', cmd: w.display, out: w.out },
  ], [raw]);
  console.log(`[P11-07] 權杖讀取 ${r.out.slice(-9).trim()}、刪除 ${w.out.slice(-9).trim()}`);

  await s.step('按「我已複製，關閉」', p.getByRole('button', { name: '我已複製，關閉' }), 'click');
  const row = p.getByRole('table', { name: '我的權杖' }).getByRole('row').filter({ hasText: TOKEN_NAME });
  await expect(row).toBeVisible();
  await s.step('「我的權杖」列出名稱、代號、到期日與最後使用', row, undefined, { detail: '「代號」只顯示前綴 fjp_ 與 4 碼，用來辨識是哪一張權杖，不能拿來呼叫。' });
  await s.step('示範完按「刪除」', row.getByRole('button', { name: `刪除權杖 ${TOKEN_NAME}` }), 'click');
  await s.step('按「刪除」確認', p.getByRole('dialog').getByRole('button', { name: '刪除' }), 'click');
  await expect(row).toHaveCount(0);

  // 給資訊人員：身分驗證伺服器的授權方式設定（discovery 是伺服器支援的方式；各 client 實際拒絕密碼授權與隱含流程）。
  // 只用不存在的帳號與假密碼，不帶任何真實帳密。主機 IP 不是 .97 時經本機 proxy 連 .97（指令文字不變）。
  const kcEnv: Record<string, string> = process.env.PW_PROXY ? { https_proxy: process.env.PW_PROXY } : {};
  const KC = 'https://192.168.1.97:9443/realms/ai-platform';
  const k1 = `curl -sk ${KC}/.well-known/openid-configuration | jq -c '{grant_types_supported, response_types_supported}'`;
  const k2 = `for c in ai-platform-web ai-platform-importer ai-platform-ohif; do echo "== $c"; curl -sk ${KC}/protocol/openid-connect/token -d grant_type=password -d client_id=$c -d username=zz-no-such-user -d password=dummy -w '\\nHTTP %{http_code}\\n'; done`;
  const dec = `python3 -c 'import sys,urllib.parse;print(urllib.parse.unquote_plus(sys.stdin.read()))'`;
  const impl = (c: string, r: string) => `curl -sk -o /dev/null -w '%{http_code} %{redirect_url}' '${KC}/protocol/openid-connect/auth?client_id=${c}&response_type=token&redirect_uri=${encodeURIComponent(r)}&scope=openid&nonce=demo' | ${dec}`;
  const k3 = impl('ai-platform-web', 'https://192.168.1.97/');
  const k4 = impl('ai-platform-ohif', 'https://192.168.1.97:8443/');
  const o1 = shEnv(k1, kcEnv), o2 = shEnv(k2, kcEnv), o3 = shEnv(k3, kcEnv), o4 = shEnv(k4, kcEnv);
  expect(o2.match(/Client not allowed for direct access grants/g)?.length).toBe(3);
  expect(o3).toContain('Implicit flow is disabled for the client');
  expect(o4).toContain('Implicit flow is disabled for the client');
  console.log(`[P11-07] Keycloak：password 拒絕 3 個 client；implicit 拒絕 web、ohif`);
  await term(s, '給資訊人員：確認各用戶端不接受密碼授權與隱含流程', [{ cmd: k1, out: o1 }, { cmd: k2, out: o2 }, { cmd: k3, out: o3 }, { cmd: k4, out: o4 }], {
    hold: 6000,
    detail: '第 1 個指令查身分驗證伺服器（Keycloak，realm ai-platform）的 OpenID Connect discovery 文件：grant_types_supported 與 response_types_supported 列的是「伺服器軟體支援」的授權方式（含 password、implicit），不代表平台的用戶端有啟用。'
      + '第 2 個指令用不存在的帳號 zz-no-such-user 與假密碼，對平台的三個用戶端（網頁 ai-platform-web、批次匯入程式 ai-platform-importer、影像檢視器 ai-platform-ohif）送密碼授權（grant_type=password），三個都回「Client not allowed for direct access grants」（HTTP 400）：用戶端本身就不接受密碼授權，帳號是否存在都不會被檢查。'
      + '第 3、4 個指令對網頁與影像檢視器要求隱含流程（response_type=token），伺服器把瀏覽器導回平台並帶「Implicit flow is disabled for the client」錯誤，不發權杖。'
      + '平台實際使用的是授權碼流程加 PKCE（S256），批次匯入程式用裝置授權（device code）。示範不帶任何真實帳號密碼。',
  });
  await s.finish();
});
