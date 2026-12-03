import { expect, test } from '@playwright/test';
import { sideNav } from '../e2e-acceptance/helpers';
import { MANUAL, collapseSelect, expandSelect } from './acc-common-A';
import { startScenario } from './kit';

// 招標九-2：GPU 群組設定與清單（只看，不新增）。
test('P09-02 GPU 群組', async ({ browser }) => {
  test.setTimeout(4 * 60_000);
  const s = await startScenario(browser, { id: 'P09-02', title: 'GPU 群組設定', role: 'admin01', manual: MANUAL });
  const p = s.page;
  await p.goto('/admin');
  await p.waitForLoadState('networkidle').catch(() => undefined);
  await s.step('按左側選單「GPU／CPU 伺服器管理」', sideNav(p).getByRole('link', { name: 'GPU／CPU 伺服器管理', exact: true }), 'click');
  const tabs = p.getByRole('navigation', { name: 'GPU／CPU 伺服器管理分頁' });
  await s.step('按「GPU 群組」分頁', tabs.getByRole('link', { name: 'GPU 群組', exact: true }), 'click');
  const groups = p.getByRole('table', { name: 'GPU 群組列表' });
  await expect(groups.getByRole('rowheader', { name: 'gpu-shared', exact: true })).toBeVisible();
  await s.step('「GPU 群組列表」：群組名稱、GPU 池、模式、GPU 數量、佇列', groups, undefined, { zoom: false });
  const form = p.getByRole('form', { name: '新增 GPU 群組' });
  const pool = form.getByLabel('GPU 池');
  await expandSelect(pool);
  await s.step('右側「新增 GPU 群組」的「GPU 池」選項', pool, undefined, {
    detail: '新增群組時選擇獨占池或共享池；模式跟著 GPU 池決定。本步只展開選單，未新增群組。',
  });
  await collapseSelect(pool);
  await s.finish();
});
