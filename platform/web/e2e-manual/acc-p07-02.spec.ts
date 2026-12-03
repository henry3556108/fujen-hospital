import { expect, test } from '@playwright/test';
import { C_PROJECT, MANUAL, RUN_CLS, evidPath, flat, modelTabs, openModel } from './acc-common-C';
import { startScenario } from './kit';

// 七-2（md01）：模型的「推論服務歷史紀錄」：多筆紀錄、檢視一筆、下載結果檔。
test('P07-02 推論服務歷史紀錄', async ({ browser }) => {
  const s = await startScenario(browser, { id: 'P07-02', title: '推論服務歷史紀錄', role: 'md01', manual: MANUAL, project: C_PROJECT });
  const p = s.page;
  await openModel(s, RUN_CLS);
  await s.step('點「推論服務歷史紀錄」分頁', modelTabs(p).getByRole('link', { name: '推論服務歷史紀錄' }), 'click');
  const hist = p.getByRole('table', { name: '推論服務歷史紀錄' });
  await expect(hist.locator('tbody tr').nth(1)).toBeVisible({ timeout: 30_000 });
  console.log(`[P07-02] 紀錄：${flat(await hist.innerText()).slice(0, 500)}`);
  await s.step('這個模型的每次推論各留一筆', hist, undefined, { zoom: false, detail: '列出編號、方式（批次、上傳檔案、程式呼叫）、筆數、結果、使用者與時間；每個模型各有自己的紀錄。' });
  const last = hist.locator('tbody tr').last();
  await s.step('按較早一筆的「檢視」', last.getByRole('button', { name: /^檢視 #\d+$/ }), 'click');
  const title = p.getByRole('heading', { name: /^預測結果 #\d+/ });
  await expect(title).toBeVisible({ timeout: 30_000 });
  console.log(`[P07-02] 檢視：${flat(await title.innerText())}`);
  await s.step('畫面顯示那一次的預測結果', p.locator('section').filter({ has: title }).first(), undefined, { zoom: false });
  await s.step('回到「推論服務歷史紀錄」分頁', modelTabs(p).getByRole('link', { name: '推論服務歷史紀錄' }), 'click');
  const dl = p.waitForEvent('download');
  await s.step('按最上面一筆的「下載」', hist.locator('tbody tr').first().getByRole('button', { name: /^下載 #\d+$/ }), 'click');
  const d = await dl;
  const file = evidPath('07', `p07-02_F1-${d.suggestedFilename()}`);
  await d.saveAs(file);
  console.log(`[P07-02] 下載：${file}`);
  await s.note('結果檔下載到電腦');
  await s.finish();
});
