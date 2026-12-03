import { expect, test } from '@playwright/test';
import { sideNav } from '../e2e-acceptance/helpers';
import { MANUAL, collapseSelect, expandSelect } from './acc-common-A';
import { startScenario } from './kit';

// 招標三-2：帳號類型 Admin 與 User。只看不新增。
test('P03-02 兩種帳號類型', async ({ browser }) => {
  test.setTimeout(4 * 60_000);
  const s = await startScenario(browser, { id: 'P03-02', title: '帳號類型 Admin 與 User', role: 'admin01', manual: MANUAL });
  const p = s.page;
  await p.goto('/admin');
  await p.waitForLoadState('networkidle').catch(() => undefined);
  await s.step('按左側選單「帳號管理」', sideNav(p).getByRole('link', { name: '帳號管理', exact: true }), 'click');
  await s.step('按右上角「新增帳號 ＋」', p.getByRole('button', { name: /新增帳號 ＋/ }), 'click');
  const form = p.getByRole('form', { name: '新增帳號' });
  const type = form.getByLabel('帳號類型');
  await expandSelect(type);
  await s.step('「帳號類型」有 Admin 與 User 兩個選項', type, undefined, { detail: '本步只展示選項，未新增帳號。' });
  await collapseSelect(type);
  const table = p.getByRole('table', { name: '帳號列表' });
  await expect(table.getByRole('rowheader', { name: 'admin01', exact: true })).toBeVisible();
  await s.step('帳號列表同時有 Admin（admin01）與 User 類型的帳號', table, undefined, { zoom: false });
  await s.finish();
});
