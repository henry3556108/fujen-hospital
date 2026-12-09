import { expect, test } from '@playwright/test';
import { SIDE, sideNav } from '../e2e-acceptance/helpers';
import { MANUAL, P_TAB, TAB_DS, flat } from './acc-common-B';
import { before } from './acc-common-A1R6';
import { startScenario } from './kit';

// 四-12（ra01）：資料集清單與資料集頁顯示資料筆數與欄位數（接在 P04-05 之後）。
test('P04-12 顯示欄位數與資料筆數', async ({ browser }) => {
  const s = await startScenario(browser, { id: 'P04-12', title: '查看結構式資料的欄位數與資料筆數', role: 'ra01', manual: MANUAL, project: P_TAB });
  const p = s.page;
  before(s, [
    '以 **ra01** 登入；頂端「目前專案」選 **ZZ素材_結構式**（請改成自己的專案；角色要有 Project 權限）。',
    '事前準備：結構式資料集 **ZZ素材_代謝風險** 已在四-5 上傳到這個專案（若尚未上傳，先做四-5）。',
  ]);
  await s.step('按左側選單的「數據管理」', sideNav(p).getByRole('link', { name: SIDE.data, exact: true }), 'click');
  await s.step('點上方分頁「結構式資料」', p.getByRole('navigation', { name: '數據管理分頁' }).getByRole('link', { name: '結構式資料', exact: true }), 'click');
  const list = p.getByRole('table', { name: '資料集列表' });
  const row = list.getByRole('row').filter({ has: p.getByRole('link', { name: TAB_DS, exact: true }) });
  await expect(row).toBeVisible({ timeout: 30_000 });
  await s.step('清單列出總列數、有效列與拒絕列', row, undefined);
  await s.step(`點資料集名稱「${TAB_DS}」`, list.getByRole('link', { name: TAB_DS, exact: true }), 'click');
  const size = p.getByTestId('dataset-size');
  await expect(size).toBeVisible({ timeout: 60_000 });
  const sizeFull = flat(await size.innerText());
  const sizeText = /^\d+ 筆・\d+ 個欄位(（[^）]*）)?/.exec(sizeFull)?.[0] ?? sizeFull;
  console.log(`[P04-12] ${sizeFull}`);
  await s.step(`名稱下方寫出「${sizeText}」`, size, undefined, {
    detail: '這一行在資料集的每個分頁（資料視覺化、資料清洗、醫學統計分析）上方都會顯示。',
  });
  const sections = p.getByRole('group', { name: '資料視覺化的段落' });
  await s.step('按「資料預覽」', sections.getByRole('button', { name: '資料預覽', exact: true }), 'click');
  const total = p.getByText(/^共 \d+ 筆資料・\d+ 個欄位/).first();
  await expect(total).toBeVisible({ timeout: 30_000 });
  const totalText = flat(await total.innerText());
  console.log(`[P04-12] ${totalText}`);
  await s.step(`預覽上方也寫出「${totalText}」`, total, undefined);
  await s.finish();
});
