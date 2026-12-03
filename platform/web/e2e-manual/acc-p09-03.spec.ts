import { expect, test } from '@playwright/test';
import { sideNav } from '../e2e-acceptance/helpers';
import { MANUAL, PRJ_EXCL, PRJ_SHARED } from './acc-common-A';
import { startScenario } from './kit';

// 招標九-3：專案綁定 GPU 群組後，工作進入該群組的佇列與 GPU。acc-p02-04 的兩件測試工作執行期間拍。只看不改。
test('P09-03 專案依群組使用 GPU', async ({ browser }) => {
  test.setTimeout(5 * 60_000);
  const s = await startScenario(browser, { id: 'P09-03', title: '專案依綁定的 GPU 群組執行工作', role: 'admin01', manual: MANUAL });
  const p = s.page;
  await p.goto('/admin');
  await p.waitForLoadState('networkidle').catch(() => undefined);
  await s.step('按左側選單「專案管理」', sideNav(p).getByRole('link', { name: '專案管理', exact: true }), 'click');
  const projects = p.getByRole('table', { name: '專案列表' });
  await s.step(`${PRJ_EXCL} 綁 gpu-exclusive`, projects.getByRole('row', { name: new RegExp(PRJ_EXCL) }), undefined, { zoom: false });
  await s.step(`${PRJ_SHARED} 綁 gpu-shared`, projects.getByRole('row', { name: new RegExp(PRJ_SHARED) }), undefined, { zoom: false });
  await s.step('按左側選單「GPU／CPU 伺服器管理」', sideNav(p).getByRole('link', { name: 'GPU／CPU 伺服器管理', exact: true }), 'click');
  const tabs = p.getByRole('navigation', { name: 'GPU／CPU 伺服器管理分頁' });
  await s.step('按「GPU 群組」分頁', tabs.getByRole('link', { name: 'GPU 群組', exact: true }), 'click');
  await s.step('群組列表：GPU 池、模式、佇列', p.getByRole('table', { name: 'GPU 群組列表' }), undefined, { zoom: false });
  await s.step('按「GPU Dashboard」分頁', tabs.getByRole('link', { name: 'GPU Dashboard' }), 'click');
  const running = p.getByRole('table', { name: '執行中的 GPU 工作' });
  await expect(running.getByRole('cell', { name: PRJ_EXCL, exact: true })).toBeVisible();
  await s.step('兩個專案的工作各占 GPU 0 的一個時間片', running, undefined, { zoom: false });
  await s.step('按「佇列排程」分頁', tabs.getByRole('link', { name: '佇列排程' }), 'click');
  await p.waitForLoadState('networkidle').catch(() => undefined);
  await s.note('獨占池與共享池佇列各列出所屬專案的工作');
  await s.finish();
});
