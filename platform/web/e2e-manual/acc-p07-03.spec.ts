import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import { expect, test } from '@playwright/test';
import { C_CSV_NEW, C_PROJECT, MANUAL, RUN_TCLS, evidPath, flat, modelTabs, openModel } from './acc-common-C';
import { startScenario } from './kit';

// 七-3（ra01）：結構式分類模型上傳 CSV 推論，結果表與下載的 CSV 自動加上預測欄位（prediction…），原欄位保留。
test('P07-03 CSV 推論結果加預測欄位', async ({ browser }) => {
  test.setTimeout(20 * 60_000);
  const s = await startScenario(browser, { id: 'P07-03', title: 'CSV 推論結果自動新增預測欄位', role: 'ra01', manual: MANUAL, project: C_PROJECT });
  const p = s.page;
  await openModel(s, RUN_TCLS);
  await s.step('點「推論」分頁', modelTabs(p).getByRole('link', { name: '推論', exact: true }), 'click');
  const up = p.getByRole('form', { name: '上傳 CSV 推論' });
  await up.scrollIntoViewIfNeeded();
  await s.step('「上傳 CSV 推論」選 cohort_02.csv', up.getByRole('button', { name: '選擇檔案' }), { upload: C_CSV_NEW }, { detail: 'CSV 的欄位與訓練資料相同（100 位病人）。' });
  await s.step('按「上傳並推論」', up.getByRole('button', { name: '上傳並推論' }), 'click');
  const res = p.getByRole('region', { name: /^預測結果 #\d+（100 筆）/ });
  await s.wait('等待預測完成', () => expect(res).toBeVisible({ timeout: 180_000 }), { manual: false });
  await res.scrollIntoViewIfNeeded();
  const table = res.getByRole('table', { name: '預測結果' });
  console.log(`[P07-03] 表頭：${flat(await table.locator('thead').innerText())}`);
  await s.step('結果表多了預測結果與機率欄', table, undefined, { zoom: false, detail: '前面是預測結果、機率等新增欄位，原本輸入的欄位在右側，可左右捲動。' });
  const hint = res.getByText(/下載的 CSV 保留英文欄名/).first();
  if (await hint.count()) await s.step('說明下載的 CSV 欄名', hint, undefined);
  const dl = p.waitForEvent('download');
  await s.step('按「下載推論結果」', res.getByRole('button', { name: '下載推論結果' }), 'click');
  const d = await dl;
  const file = evidPath('07', `p07-03_F1-${d.suggestedFilename()}`);
  await d.saveAs(file);
  const head = execFileSync('head', ['-3', file], { encoding: 'utf8' });
  const out = `主機 ${os.hostname()}　時間 ${new Date().toLocaleString('zh-TW', { timeZone: 'Asia/Taipei' })}\n$ head -3 ${file.split('/').pop()}\n${head}`;
  fs.writeFileSync(evidPath('07', 'p07-03_C1.txt'), out);
  console.log(`[P07-03] ${out}`);
  await s.note('結果 CSV 下載到電腦');
  await s.finish();
});
