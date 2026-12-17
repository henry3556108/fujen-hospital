import { expect, test } from '@playwright/test';
import { sideNav } from '../e2e-acceptance/helpers';
import { MANUAL, collapseSelect, expandSelect } from './acc-common-A';
import { before } from './acc-common-A1R6';
import { startScenario } from './kit';
import { selectStep } from './acc-common-A1R3';

// 招標三-2：帳號類型 Admin 與 User。只看不新增。
test('P03-02 兩種帳號類型', async ({ browser }) => {
  test.setTimeout(4 * 60_000);
  const s = await startScenario(browser, { id: 'P03-02', title: '帳號類型 Admin 與 User', role: 'admin01', manual: MANUAL });
  const p = s.page;
  before(s, [
    '以 **admin01** 登入，進入管理後台（登入後若停在某個專案的首頁，按左側選單下方「管理後台」）。',
    '本節只展示選項與篩選，不新增帳號。',
  ]);
  await p.goto('/admin');
  await p.waitForLoadState('networkidle').catch(() => undefined);
  await s.step('按左側選單「帳號管理」', sideNav(p).getByRole('link', { name: '帳號管理', exact: true }), 'click');
  await s.step('按右上角「新增帳號 ＋」', p.getByRole('button', { name: /新增帳號 ＋/ }), 'click', { detail: '從右側滑出「新增帳號」面板。' });
  const panel = p.getByRole('dialog', { name: '新增帳號' });
  const form = panel.getByRole('form', { name: '新增帳號' });
  const type = form.getByLabel('帳號類型');
  await expandSelect(type);
  await s.step('「帳號類型」有 Admin 與 User 兩個選項', type, undefined, { detail: '本步只展示選項，未新增帳號。' });
  await collapseSelect(type);
  await s.step('按面板右上「✕」關閉（不新增）', panel.getByRole('button', { name: '關閉', exact: true }), 'click');
  await expect(panel).toHaveCount(0);
  const table = p.getByRole('table', { name: '帳號列表' });
  await expect(table.getByRole('rowheader', { name: 'admin01', exact: true })).toBeVisible();
  await s.step('帳號列表同時有 Admin 與 User 帳號', table, undefined, { zoom: false });
  const ft = p.getByLabel('帳號類型篩選');
  await selectStep(s, '列表上方「全部類型」改選 Admin', ft, 'admin');
  await expect(table.getByRole('rowheader', { name: 'pi01', exact: true })).toHaveCount(0);
  await s.step('列表只剩 Admin 類型的帳號', table, undefined, { zoom: false });
  await selectStep(s, '改選 User', ft, 'user');
  await expect(table.getByRole('rowheader', { name: 'admin01', exact: true })).toHaveCount(0);
  await s.step('列表只剩 User 類型的帳號', table, undefined, { zoom: false });
  await s.finish();
});
