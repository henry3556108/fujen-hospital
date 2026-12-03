import { expect, test } from '@playwright/test';
import { sideNav } from '../e2e-acceptance/helpers';
import { MANUAL } from './acc-common-A';
import { startScenario } from './kit';

// 招標九-01：「節點」清單現況（只看不改）。
test('P09-01 節點清單', async ({ browser }) => {
  test.setTimeout(4 * 60_000);
  const s = await startScenario(browser, { id: 'P09-01', title: '管理中的伺服器節點', role: 'admin01', manual: MANUAL });
  const p = s.page;
  await p.goto('/admin');
  await p.waitForLoadState('networkidle').catch(() => undefined);
  s.section('說明', '本案目前只有一台主機（maies）。');
  await s.step('按左側選單「GPU／CPU 伺服器管理」', sideNav(p).getByRole('link', { name: 'GPU／CPU 伺服器管理', exact: true }), 'click');
  const tabs = p.getByRole('navigation', { name: 'GPU／CPU 伺服器管理分頁' });
  await s.step('按「節點」分頁', tabs.getByRole('link', { name: '節點', exact: true }), 'click');
  await expect(p.getByRole('table', { name: '叢集節點列表' })).toBeVisible();
  await s.step('「叢集節點」列出叢集中的伺服器', p.getByRole('table', { name: '叢集節點列表' }), undefined, {
    zoom: false,
    detail: '右上方註明「節點清單直接讀取叢集，不需另外設定」。',
  });
  await s.finish();
});
