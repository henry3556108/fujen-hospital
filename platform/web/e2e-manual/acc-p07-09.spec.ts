import { expect, test } from '@playwright/test';
import { C_PROJECT, MANUAL, RUN_CLS, evidPath, flat, modelTabs, openModel } from './acc-common-C';
import { startScenario } from './kit';

// 七-9（pi01）：部署後的模型的推論服務歷史紀錄，看得到七-8 的線上推論與程式呼叫（方式「程式呼叫」），檢視一筆並下載。
test('P07-09 部署後的推論紀錄', async ({ browser }) => {
  const s = await startScenario(browser, { id: 'P07-09', title: '部署後的推論服務歷史紀錄', role: 'pi01', manual: MANUAL, project: C_PROJECT });
  const p = s.page;
  await openModel(s, RUN_CLS);
  await s.step('點「推論服務歷史紀錄」分頁', modelTabs(p).getByRole('link', { name: '推論服務歷史紀錄' }), 'click');
  const hist = p.getByRole('table', { name: '推論服務歷史紀錄' });
  await expect(hist.locator('tbody tr').first()).toBeVisible({ timeout: 30_000 });
  console.log(`[P07-09] 紀錄：${flat(await hist.innerText()).slice(0, 800)}`);
  const online = hist.locator('tbody tr').filter({ hasText: '程式呼叫' });
  await expect(online.first()).toBeVisible();
  await s.step('紀錄中「方式」為「程式呼叫」的是部署後的推論', hist, undefined, {
    zoom: false,
    detail: '七-8 的線上推論測試（pi01）與 RESTful 呼叫（user01）都記在這個模型的推論服務歷史紀錄，方式顯示「程式呼叫」，並列出使用者與時間。',
  });
  await s.step('按一筆「程式呼叫」的「檢視」', online.first().getByRole('button', { name: /^檢視 #\d+$/ }), 'click');
  const title = p.getByRole('heading', { name: /^預測結果 #\d+/ });
  await expect(title).toBeVisible({ timeout: 30_000 });
  console.log(`[P07-09] 檢視：${flat(await title.innerText())}`);
  await s.step('畫面顯示那一次呼叫的結果', p.locator('section').filter({ has: title }).first(), undefined, { zoom: false });
  await s.step('回到「推論服務歷史紀錄」分頁', modelTabs(p).getByRole('link', { name: '推論服務歷史紀錄' }), 'click');
  const dl = p.waitForEvent('download');
  await s.step('按這一筆的「下載」', hist.locator('tbody tr').filter({ hasText: '程式呼叫' }).first().getByRole('button', { name: /^下載 #\d+$/ }), 'click');
  const d = await dl;
  const file = evidPath('07', `p07-09_F1-${d.suggestedFilename()}`);
  await d.saveAs(file);
  console.log(`[P07-09] 下載：${file}`);
  await s.note('結果檔下載到電腦');
  await s.finish();
});
