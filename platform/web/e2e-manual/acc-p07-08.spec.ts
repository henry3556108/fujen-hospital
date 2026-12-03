import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { SIDE, sideNav } from '../e2e-acceptance/helpers';
import { userPage } from '../e2e-acceptance/ops';
import { C_DICOM, C_PROJECT, DEPLOY_TITLE, MANUAL, RUN_CLS, cPage, evidPath, flat, modelTabs, openModel } from './acc-common-C';
import { startScenario } from './kit';

// 七-8：pi01 部署影像分類模型並設定授權帳號（填入系統內全部 8 個帳號），線上推論測試；
// md01 看到「已授權給你」；user01（不是專案成員）用 RESTful API（curl）呼叫成功。
const ALL = ['admin01', 'pi01', 'md01', 'ra01', 'ca01', 'vw01', 'user01', 'user02'];
const FILE = path.join(C_DICOM, 'study_0019/series_001/IM0002.dcm');
const GATEWAY = process.env.GATEWAY || 'https://192.168.1.97';

async function tokenOf(page: Page) {
  return page.evaluate(() => {
    const key = Object.keys(sessionStorage).find((k) => k.startsWith('oidc.user:'));
    return key ? (JSON.parse(sessionStorage.getItem(key)!).access_token as string) : '';
  });
}

/** curl 呼叫：Token 經 stdin 設定檔傳入（不出現在指令列、不寫檔），記錄時以 *** 表示 */
function curl(token: string, args: string[]) {
  try {
    return execFileSync('curl', ['-sk', '-w', '\nHTTP %{http_code}\n', '-K', '-', ...args], { input: `header = "Authorization: Bearer ${token}"\n`, encoding: 'utf8' });
  } catch (e) {
    return String((e as { stdout?: string }).stdout ?? e);
  }
}

test('P07-08 部署、所有帳號可用、線上推論', async ({ browser }) => {
  test.setTimeout(20 * 60_000);
  // 鏡頭外：重跑時先停止上次的同名部署
  {
    const { ctx, page } = await cPage(browser, 'pi01');
    await page.goto('/models');
    const links = page.getByRole('table', { name: '模型清單' }).locator('tbody tr a[href^="/models/"]');
    await expect(links.first()).toBeVisible();
    const ids = [...new Set((await links.evaluateAll((as) => as.map((a) => a.getAttribute('href') ?? ''))).map((h) => /\/models\/(\d+)/.exec(h)?.[1]).filter(Boolean))];
    for (const id of ids) {
      await page.goto(`/models/${id}/share`);
      await page.waitForLoadState('networkidle').catch(() => undefined);
      const stop = page.getByRole('button', { name: `停止部署「${DEPLOY_TITLE}」`, exact: true });
      if (await stop.count()) {
        await stop.first().click();
        await page.getByRole('dialog').getByRole('button', { name: '停止部署' }).click();
        await expect(page.getByText(`已停止部署「${DEPLOY_TITLE}」`)).toBeVisible();
      }
    }
    await ctx.close();
  }

  const s = await startScenario(browser, { id: 'P07-08', title: '部署模型、開放所有帳號、線上推論', role: 'pi01', manual: MANUAL, project: C_PROJECT });
  const p = s.page;
  await openModel(s, RUN_CLS);
  await s.step('點「模型部署」分頁', modelTabs(p).getByRole('link', { name: '模型部署', exact: true }), 'click');
  const form = p.getByRole('form', { name: '部署並設定權限' });
  await expect(form).toBeVisible();
  console.log(`[P07-08] 部署表單：${flat(await form.innerText())}`);
  await s.step(`「顯示名稱」輸入 ${DEPLOY_TITLE}`, form.getByLabel('顯示名稱（同事看到的名稱，可用中文）'), { fill: DEPLOY_TITLE });
  const users = form.getByLabel('授權帳號（以逗號分隔）');
  await s.step('「授權帳號」輸入系統內全部帳號', users, { fill: ALL.join(', ') }, {
    detail: `本例輸入系統目前的全部 ${ALL.length} 個帳號：${ALL.join('、')}。授權方式是逐一列出帳號（以逗號分隔），畫面上沒有「所有帳號」的選項。`,
  });
  await p.keyboard.press('Escape');
  await s.step('部署表單：顯示名稱與授權帳號', form, undefined, { zoom: false });
  await s.step('按「部署並設定權限」', form.getByRole('button', { name: '部署並設定權限' }), 'click');
  const ok = p.getByText(`已把「${DEPLOY_TITLE}」授權給`);
  await expect(ok).toBeVisible();
  console.log(`[P07-08] ${flat(await ok.innerText())}`);
  await s.step('上方顯示已授權給哪些帳號', ok, undefined);
  const list = p.getByRole('table', { name: '已部署的模型' });
  console.log(`[P07-08] 已部署：${flat(await list.innerText())}`);
  await s.step('「已部署的模型」列出這個部署與授權帳號', list, undefined, { zoom: false });
  await s.step('展開「給資訊人員：程式呼叫方式」', p.locator('summary', { hasText: '給資訊人員：程式呼叫方式' }), 'click');
  const ep = p.getByRole('table', { name: '程式呼叫端點' });
  const epText = flat(await ep.innerText());
  console.log(`[P07-08] 端點：${epText}`);
  await s.step('列出 RESTful 呼叫端點', ep, undefined, { detail: '端點是 HTTPS 的 RESTful API（POST），經平台 Gateway 呼叫，以授權帳號登入取得的 Token 驗證。' });
  const call = p.getByRole('form', { name: '線上推論測試' });
  await s.step('「線上推論測試」選一張影像', call.getByRole('button', { name: '選擇檔案' }), { upload: FILE });
  await s.step('按「送出線上推論測試」', call.getByRole('button', { name: /^送出線上推論測試/ }), 'click');
  const reply = call.getByText(/^呼叫成功（推論紀錄 #\d+）。/);
  await s.wait('等待呼叫結果', () => expect(reply).toBeVisible({ timeout: 120_000 }), { manual: false });
  console.log(`[P07-08] ${flat(await reply.innerText())}；${flat(await call.getByLabel('線上推論測試的回應').innerText()).slice(0, 300)}`);
  await s.step('顯示「呼叫成功」與回應內容', call, undefined, { zoom: false });
  const endpoint = /\/api\/inference\/[^\s/]+\/predict/.exec(epText)?.[0];
  if (!endpoint) throw new Error(`找不到端點：${epText}`);
  await s.finish();

  // 另一個帳號：md01 在模型清單看到已授權
  const s2 = await startScenario(browser, { id: 'P07-08b', title: '其他帳號看到並使用部署的模型', role: 'md01', manual: MANUAL, project: C_PROJECT });
  const q = s2.page;
  await s2.step('按左側選單的「模型部署與推論服務」', sideNav(q).getByRole('link', { name: SIDE.models, exact: true }), 'click');
  const models = q.getByRole('table', { name: '模型清單' });
  const row = models.locator('tbody tr').filter({ hasText: DEPLOY_TITLE }).first();
  await expect(row).toBeVisible({ timeout: 30_000 });
  console.log(`[P07-08] md01 看到：${flat(await row.innerText())}`);
  await s2.step('md01 的模型清單出現這個模型並標示已授權', row, undefined);
  await s2.finish();

  // RESTful：user01（不是本專案成員）以自己的帳號登入取得 Token 後用 curl 呼叫
  const u = await userPage(browser, 'user01');
  const token = await tokenOf(u.page);
  await u.ctx.close();
  expect(token.length).toBeGreaterThan(20);
  const url = `${GATEWAY}${endpoint}`;
  const now = () => new Date().toLocaleString('zh-TW', { timeZone: 'Asia/Taipei' });
  const out1 = curl(token, ['-X', 'POST', url, '-F', `files=@${FILE}`]);
  const body = [
    `主機 ${os.hostname()}　時間 ${now()}`,
    '# 呼叫者 user01（系統帳號，不是專案「ZZ素材_建模」的成員；已列在授權帳號中）。Token 由 user01 從平台網頁登入取得，以 *** 表示。',
    `# 主機目前 IP 為 192.168.1.90（平台網址 https://192.168.1.97），因此直接呼叫 ${GATEWAY}。`,
    `$ curl -sk -w '\\nHTTP %{http_code}\\n' -H "Authorization: Bearer ***" -X POST ${url} -F "files=@${path.basename(FILE)}"`,
    out1,
  ].join('\n');
  fs.writeFileSync(evidPath('07', 'p07-08_C1.txt'), body);
  console.log(`[P07-08] curl：${body.slice(0, 1500)}`);
});
