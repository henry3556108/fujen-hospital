import path from 'node:path';
import { expect, test } from '@playwright/test';
import { SIDE, sideNav, useProject } from '../e2e-acceptance/helpers';
import { userPage } from '../e2e-acceptance/ops';
import { DICOM_DIR, IMG_PROJECT, flat } from './img-common';
import { startScenario } from './kit';

// B9（pi01）：把選定的胸部 CT 分類模型部署並授權給 md01（並加入自己以便線上推論測試），看程式呼叫端點，在網頁上測試呼叫一次。
const TITLE = '胸部 CT 正常異常判讀';
const FILE = path.join(DICOM_DIR, 'study_0004/series_001/IM0002.dcm');

/** 鏡頭外：重跑時先從網頁停止上次的同名部署（逐一看專案的模型） */
async function undeployOld(browser: Parameters<typeof userPage>[0]) {
  const { ctx, page } = await userPage(browser, 'pi01');
  await useProject(page, IMG_PROJECT);
  await page.goto('/models');
  const links = page.getByRole('table', { name: '模型清單' }).locator('tbody tr a[href^="/models/"]');
  await expect(links.first()).toBeVisible();
  const hrefs = [...new Set((await links.evaluateAll((as) => as.map((a) => a.getAttribute('href') ?? ''))).map((h) => /\/models\/(\d+)/.exec(h)?.[1]).filter(Boolean))];
  for (const id of hrefs) {
    await page.goto(`/models/${id}/share`);
    await page.waitForLoadState('networkidle').catch(() => undefined);
    const stop = page.getByRole('button', { name: `停止部署「${TITLE}」`, exact: true });
    if (await stop.count()) {
      await stop.first().click();
      await page.getByRole('dialog').getByRole('button', { name: '停止部署' }).click();
      await expect(page.getByText(`已停止部署「${TITLE}」`)).toBeVisible();
      console.log(`[B9] 鏡頭外：已停止模型 #${id} 上次的部署`);
    }
  }
  await ctx.close();
}

test('B9 把模型發布給其他人用', async ({ browser }) => {
  await undeployOld(browser);
  const s = await startScenario(browser, { id: 'B9', title: '部署模型與線上推論測試', role: 'pi01', manual: '02-計畫主持人', project: IMG_PROJECT });
  const p = s.page;
  s.section('目的', '把模型部署給院內同事使用（設定授權帳號），並提供程式呼叫端點給其他系統；部署後先在網頁上做一次線上推論測試。');
  s.section('開始前準備', '已選定要部署的模型（見「看結果、比較並選定模型」），並知道要授權給哪些同事的帳號。自己的帳號需要有這個專案的 Training 權限才能部署。');

  await s.step('按左側選單的「模型部署與推論服務」', sideNav(p).getByRole('link', { name: SIDE.models, exact: true }), 'click');
  const models = p.getByRole('table', { name: '模型清單' });
  await expect(models).toBeVisible();
  await s.step('點選定的模型名稱', models.locator('tbody tr').first().getByRole('link').first(), 'click');
  await s.step('點「模型部署」分頁', p.getByRole('navigation', { name: '模型分頁' }).getByRole('link', { name: '模型部署', exact: true }), 'click');
  const form = p.getByRole('form', { name: '部署並設定權限' });
  await expect(form).toBeVisible();
  await s.step(`「顯示名稱」輸入 ${TITLE}`, form.getByLabel('顯示名稱（同事看到的名稱，可用中文）'), { fill: TITLE });
  await s.step('「授權帳號」輸入 md01, pi01', form.getByLabel('授權帳號（以逗號分隔）'), { fill: 'md01, pi01' }, {
    detail: '輸入時會列出符合的帳號可以點選。把自己的帳號也加進去，才能在下方做「線上推論測試」；不在名單內的帳號呼叫會被拒絕（403）。',
  });
  await p.keyboard.press('Escape');
  await s.step('按「部署並設定權限」', form.getByRole('button', { name: '部署並設定權限' }), 'click');
  const ok = p.getByText(`已把「${TITLE}」授權給`);
  await expect(ok).toBeVisible();
  console.log(`[B9] ${flat(await ok.innerText())}`);
  await s.step('上方顯示已授權給哪些人', ok, undefined);
  const list = p.getByRole('table', { name: '已部署的模型' });
  await s.step('「已部署的模型」列出這個部署', list, undefined, { zoom: false });

  await s.step('展開「給資訊人員：程式呼叫方式」', p.locator('summary', { hasText: '給資訊人員：程式呼叫方式' }), 'click');
  const ep = p.getByRole('table', { name: '程式呼叫端點' });
  console.log(`[B9] 端點：${flat(await ep.innerText())}`);
  await s.step('列出呼叫端點與呼叫範例', ep, undefined);

  const call = p.getByRole('form', { name: '線上推論測試' });
  await s.step('在「線上推論測試」按「選擇檔案」選一張影像', call.getByRole('button', { name: '選擇檔案' }), { upload: FILE });
  await s.step('按「送出線上推論測試」', call.getByRole('button', { name: /^送出線上推論測試/ }), 'click');
  const reply = call.getByText(/^呼叫成功（推論紀錄 #\d+）。/);
  await s.wait('等待呼叫結果', () => expect(reply).toBeVisible({ timeout: 120_000 }), { manual: false });
  console.log(`[B9] ${flat(await reply.innerText())}；${flat(await call.getByLabel('線上推論測試的回應').innerText()).slice(0, 200)}`);
  await s.step('顯示「呼叫成功」與回應內容', call.getByLabel('線上推論測試的回應'), undefined);

  await s.step('點「呼叫說明」分頁', p.getByRole('navigation', { name: '模型部署分頁' }).getByRole('link', { name: '呼叫說明' }), 'click');
  await s.note('呼叫說明提供 curl 與 Python 範例');

  s.section('完成後的樣子', `「已部署的模型」列出「${TITLE}」與授權帳號；md01 登入後在「模型部署與推論服務」看到這個模型並標示「pi01 已授權給你」。資訊人員可依「呼叫說明」用程式呼叫，每次呼叫都記在「推論服務歷史紀錄」。`);
  s.section('常見問題', [
    '- 按「部署並設定權限」出現「請填要授權的帳號，例如 md01」：「授權帳號」不能空白。',
    '- 線上推論測試上方出現「你（帳號）不在「…」的授權帳號中，呼叫會被拒絕（403）」：按「修改授權帳號」把自己加入。',
    '- 不想再提供：按「停止部署」。專案成員仍可在「模型部署與推論服務」使用這個模型，但程式呼叫的端點會立即停止接受呼叫。',
  ].join('\n'));
  await s.finish();
});
