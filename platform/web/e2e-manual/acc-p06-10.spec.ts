import { expect, test } from '@playwright/test';
import { SIDE, sideNav } from '../e2e-acceptance/helpers';
import { C_PROJECT, MANUAL, RUN_TCLS, flat } from './acc-common-C';
import { startScenario } from './kit';

// 六-10（pi01）：訓練紀錄清單、單次訓練結果、歷次訓練結果比較（同一份設定「ZZ素材_結構式分類」訓練兩次）。
test('P06-10 訓練紀錄與比較', async ({ browser }) => {
  const s = await startScenario(browser, { id: 'P06-10', title: '訓練紀錄、單次結果與歷次比較', role: 'pi01', manual: MANUAL, project: C_PROJECT });
  const p = s.page;
  await s.step('按左側選單的「建模管理」', sideNav(p).getByRole('link', { name: SIDE.training, exact: true }), 'click');
  const table = p.getByRole('table', { name: '訓練清單' });
  await expect(table.locator('tbody tr').first()).toBeVisible({ timeout: 30_000 });
  console.log(`[P06-10] 訓練紀錄：${flat(await table.innerText()).slice(0, 800)}`);
  await s.step('「訓練紀錄」列出每次訓練', table, undefined, { zoom: false, detail: '每次送出的訓練都會留下一筆，列出名稱、任務、狀態、主要分數、建立者與時間，可依狀態、任務、建立者、日期篩選。' });
  const row = table.locator('tbody tr').filter({ has: p.getByRole('cell', { name: RUN_TCLS, exact: true }) }).first();
  await s.step(`按「${RUN_TCLS}」的「查看結果」`, row.getByRole('link', { name: /^查看結果 #\d+$/ }), 'click');
  await expect(p).toHaveURL(/\/training\/runs\/\d+$/);
  const runId = /\/training\/runs\/(\d+)/.exec(p.url())![1];
  const good = p.getByRole('region', { name: '模型好不好？' });
  await expect(good).toBeVisible();
  await s.step(`訓練 #${runId} 的結果`, good, undefined, { zoom: false });
  await s.step('按「前往模型部署與推論服務」', p.getByRole('link', { name: '前往模型部署與推論服務' }), 'click');
  const cmp = p.getByRole('region', { name: /^歷次訓練結果比較/ });
  await expect(cmp).toBeVisible({ timeout: 30_000 });
  await expect(p.getByRole('table', { name: '訓練比較' }).locator('tbody tr')).toHaveCount(2, { timeout: 30_000 });
  console.log(`[P06-10] 比較：${flat(await cmp.innerText())}`);
  await cmp.scrollIntoViewIfNeeded();
  await s.step('「歷次訓練結果比較」並列兩次訓練', cmp, undefined, { zoom: false, detail: '同一份訓練設定的每次訓練並排列出完成日期、資料版本、測試筆數與主要指標。' });
  await s.finish();
});
