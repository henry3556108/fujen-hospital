import { expect, test } from '@playwright/test';
import { SIDE, sideNav } from '../e2e-acceptance/helpers';
import { MANUAL, P_TAB, TAB_DS, flat } from './acc-common-B';
import { selectStep, checkStep } from './acc-common-A1R3';
import { before } from './acc-common-A1R6';
import { startScenario } from './kit';
import { optionValue } from './tab-common';

// 四-8（ra01）：資料視覺化：欄位描述性統計、分布直方圖、資料預覽逐頁瀏覽、隱藏欄位（接在 P04-05 之後）。
test('P04-08 視覺化結構式資料', async ({ browser }) => {
  const s = await startScenario(browser, { id: 'P04-08', title: '結構式資料的統計、分布、預覽與欄位顯示', role: 'ra01', manual: MANUAL, project: P_TAB });
  const p = s.page;
  before(s, [
    '以 **ra01** 登入；頂端「目前專案」選 **ZZ素材_結構式**（請改成自己的專案；角色要有 Project 權限）。',
    '事前準備：結構式資料集 **ZZ素材_代謝風險** 已在四-5 上傳到這個專案（若尚未上傳，先做四-5）。',
  ]);
  await s.step('按左側選單的「數據管理」', sideNav(p).getByRole('link', { name: SIDE.data, exact: true }), 'click');
  await s.step('點上方分頁「結構式資料」', p.getByRole('navigation', { name: '數據管理分頁' }).getByRole('link', { name: '結構式資料', exact: true }), 'click');
  const list = p.getByRole('table', { name: '資料集列表' });
  await s.step(`在「${TAB_DS}」按「資料視覺化」`, list.getByRole('link', { name: `資料視覺化 ${TAB_DS}`, exact: true }), 'click');
  const sections = p.getByRole('group', { name: '資料視覺化的段落' });
  await expect(sections).toBeVisible({ timeout: 60_000 });

  // 描述性統計
  await s.step('按「欄位描述性統計」', sections.getByRole('button', { name: '欄位描述性統計', exact: true }), 'click');
  const desc = p.getByRole('table', { name: '描述性統計' });
  await s.wait('等待統計載入', () => expect(desc).toBeVisible({ timeout: 60_000 }), { manual: false });
  await s.step('每一欄的筆數、缺值、平均、標準差、四分位數', desc, undefined, { zoom: false });

  // 分布直方圖
  const dist = p.locator('#dist-column');
  await dist.scrollIntoViewIfNeeded();
  await selectStep(s, '在「分布」的「欄位」選 age', dist, await optionValue(dist, 'age'));
  await p.getByRole('heading', { name: '分布', exact: true }).evaluate((e) => e.scrollIntoView({ block: 'start' }));
  await p.waitForTimeout(800);
  await s.note('「分布」以長條圖（直方圖）顯示 age 的分布');
  await selectStep(s, '改選 glucose', dist, await optionValue(dist, 'glucose'));
  await p.getByRole('heading', { name: '分布', exact: true }).evaluate((e) => e.scrollIntoView({ block: 'start' }));
  await p.waitForTimeout(800);
  await s.note('glucose 的直方圖');

  // 資料預覽、逐頁
  await s.step('按「資料預覽」', sections.getByRole('button', { name: '資料預覽', exact: true }), 'click');
  const table = p.getByRole('table', { name: '資料預覽' });
  await expect(table).toBeVisible({ timeout: 30_000 });
  const shown = p.getByRole('group', { name: '顯示欄位' });
  for (const c of ['region', 'record_id']) {
    const b = shown.getByRole('checkbox', { name: c, exact: true });
    if (!(await b.isChecked())) await b.check(); // 重跑時先恢復（鏡頭外）
  }
  await p.waitForLoadState('networkidle').catch(() => undefined);
  await s.step('「資料預覽」逐列列出資料', table, undefined, { zoom: false });
  const pager = p.getByRole('navigation', { name: '資料預覽分頁' });
  await table.evaluate((e) => e.scrollIntoView({ block: 'end' }));
  await s.step('按「下一頁」看後面的資料', pager.getByRole('button', { name: '下一頁' }), 'click');
  await p.waitForLoadState('networkidle').catch(() => undefined);
  await s.note('顯示第 2 頁的資料');

  // 隱藏欄位
  await shown.scrollIntoViewIfNeeded();
  await checkStep(s, '「顯示欄位」取消勾選 region', shown.getByRole('checkbox', { name: 'region', exact: true }));
  await checkStep(s, '再取消勾選 record_id', shown.getByRole('checkbox', { name: 'record_id', exact: true }));
  const hidden = p.getByText(/已隱藏 2 個/).first();
  await expect(hidden).toBeVisible();
  console.log(`[P04-08] ${flat(await hidden.innerText())}`);
  await s.step('上方寫出已隱藏的欄位', hidden, undefined, {
    detail: '隱藏只影響自己的檢視並自動儲存，不會刪除欄位；要恢復時重新勾選或按「全部顯示」。',
  });
  await p.evaluate(() => window.scrollTo(0, 0));
  await table.evaluate((e) => e.scrollIntoView({ block: 'start' }));
  await p.evaluate(() => window.scrollBy(0, -120));
  await p.waitForTimeout(500);
  await s.note('預覽表不再顯示 region、record_id');
  // 鏡頭外：恢復顯示
  for (const c of ['region', 'record_id']) await shown.getByRole('checkbox', { name: c, exact: true }).check();
  await s.finish();
});
