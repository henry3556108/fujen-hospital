import { expect, test } from '@playwright/test';
import { startScenario } from './kit';
import { FHIR_PROJECT, GW, MANUAL, curl, ensureFhirData, writeEvidence } from './acc-common-D';

// 十一-7 OAuth2／OpenID Connect：網頁登入被導向 Keycloak（OIDC 授權端點）；API 存取權杖申請畫面（權杖遮住）。
// 鏡頭外：用剛產生的權杖經 Gateway 讀 FHIR（evidence/11/p11-07_C2.txt，權杖以 *** 遮住），最後在畫面上刪除權杖。
// OIDC discovery 的指令輸出另存 evidence/11/p11-07_C1.txt。
const TOKEN_NAME = 'ZZ素材_FHIR唯讀';

test('P11-07 OAuth2／OpenID Connect 登入與 API 存取權杖', async ({ browser }) => {
  test.setTimeout(8 * 60_000);
  const pid = await ensureFhirData(browser);
  const s = await startScenario(browser, { id: 'P11-07', title: 'OAuth2／OpenID Connect 登入與 API 存取權杖', role: 'ra01', manual: MANUAL, login: false });
  const p = s.page;
  await p.goto('/');
  await p.waitForLoadState('networkidle').catch(() => undefined);
  await s.step('開啟平台網址，按「前往登入」', p.getByRole('button', { name: '登入' }), 'click');
  await expect(p.locator('#username')).toBeVisible({ timeout: 30_000 });
  const u = new URL(p.url());
  const params = ['response_type', 'client_id', 'scope', 'code_challenge_method'].map((k) => `${k}=${u.searchParams.get(k)}`).join('&');
  console.log(`[P11-07] 登入頁網址：${u.origin}${u.pathname}?${params}…`);
  await s.note('瀏覽器被導向身分驗證伺服器的登入頁', {
    detail: `登入頁網址為 ${u.origin}${u.pathname}（OpenID Connect 授權端點），參數含 ${params}（另有 state、nonce、code_challenge、redirect_uri）。截圖為無頭瀏覽器畫面，不含網址列。`,
  });
  await s.login();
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
  await s.step(`「專案」選 ${FHIR_PROJECT}`, form.getByLabel('專案'), { select: { label: FHIR_PROJECT } });
  await s.step(`「名稱」輸入 ${TOKEN_NAME}`, form.getByLabel('名稱（必填）'), { fill: TOKEN_NAME });
  await s.step('「有效期限」選 1 天', form.getByLabel('有效期限'), { select: '1' });
  await s.step('「權限範圍」維持「唯讀」', form.getByRole('group', { name: '權限範圍' }));
  await s.step('按「產生權杖」', form.getByRole('button', { name: '產生權杖' }), 'click');
  const block = p.getByRole('figure').filter({ hasText: /^\s*你的權杖/ });
  await expect(block).toBeVisible();
  const code = block.locator('.ui-code__text');
  const raw = (await code.innerText()).trim();
  expect(raw.startsWith('fjp_')).toBe(true);
  // 遮住權杖再截圖
  await code.evaluate((el) => {
    el.textContent = 'fjp_********************************';
  });
  await s.step('畫面顯示權杖（本圖已遮住）', block, undefined, { detail: '完整權杖只在產生時顯示一次，本手冊截圖以 * 遮住。' });
  await s.step('下方附上經 Gateway 呼叫的範例', p.getByRole('figure').filter({ hasText: '使用方式' }), undefined, { zoom: false });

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
  await s.step('「我的權杖」列出名稱、代號、到期日與最後使用', row);
  await s.step('示範完按「刪除」', row.getByRole('button', { name: `刪除權杖 ${TOKEN_NAME}` }), 'click');
  await s.step('按「刪除」確認', p.getByRole('dialog').getByRole('button', { name: '刪除' }), 'click');
  await expect(row).toHaveCount(0);
  await s.finish();
});
