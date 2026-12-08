import { expect, test } from '@playwright/test';
import { SIDE, sideNav } from '../e2e-acceptance/helpers';
import { MANUAL, P_TAB, TAB_DS, flat } from './acc-common-B';
import { selectStep } from './acc-common-A1R3';
import { before } from './acc-common-A1R6';
import { startScenario } from './kit';
import { optionValue } from './tab-common';

// 四-10（ra01）：Correlation Matrix 與 Scatter Chart（接在 P04-05 之後）。
test('P04-10 Correlation Matrix 與 Scatter Chart', async ({ browser }) => {
  const s = await startScenario(browser, { id: 'P04-10', title: '顯示 Correlation Matrix 與 Scatter Chart', role: 'ra01', manual: MANUAL, project: P_TAB });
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
  await s.step('按「Correlation Matrix 與 Scatter Chart」', sections.getByRole('button', { name: 'Correlation Matrix 與 Scatter Chart', exact: true }), 'click');
  await s.step('按「產生 Correlation Matrix」', p.getByRole('button', { name: '產生 Correlation Matrix' }), 'click');
  const m = p.getByText(/Correlation Matrix（pearson）/).first();
  await s.wait('等待 Correlation Matrix', () => expect(m).toBeVisible({ timeout: 60_000 }), { manual: false });
  await m.evaluate((e) => e.scrollIntoView({ block: 'start' }));
  await p.waitForTimeout(800);
  await s.note('Correlation Matrix：各數值欄位兩兩的相關係數', {
    detail: '顏色越深代表相關越強；方法可選 pearson、spearman、kendall。',
  });
  const form = p.getByRole('form', { name: 'Scatter Chart' });
  await form.scrollIntoViewIfNeeded();
  const x = form.locator('#scatter-x');
  const y = form.locator('#scatter-y');
  await selectStep(s, 'Scatter Chart「橫軸」選 age', x, await optionValue(x, 'age'));
  await selectStep(s, '「縱軸」選 sbp', y, await optionValue(y, 'sbp'));
  await s.step('按「產生 Scatter Chart」', form.getByRole('button', { name: '產生 Scatter Chart' }), 'click');
  const fig = form.getByRole('figure').or(form.locator('svg')).first();
  await s.wait('等待散佈圖', () => expect(fig).toBeVisible({ timeout: 60_000 }), { manual: false });
  await form.evaluate((e) => e.scrollIntoView({ block: 'start' }));
  await p.waitForTimeout(800);
  const r = p.getByTestId('scatter-r');
  if (await r.count()) console.log(`[P04-10] ${flat(await r.innerText())}`);
  await s.note('Scatter Chart：age 與 sbp 的散佈圖');
  await s.finish();
});
