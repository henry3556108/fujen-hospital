import { expect, test } from '@playwright/test';
import { sideNav } from '../e2e-acceptance/helpers';
import { MANUAL } from './acc-common-A';
import { startScenario } from './kit';

// 招標一-2：GUI 顯示伺服器與 GPU 資源。節點清單與 GPU Dashboard（在 acc-p02-04 送出的測試工作執行期間拍）。只看不改。
test('P01-02 節點與 GPU 資源', async ({ browser }) => {
  test.setTimeout(5 * 60_000);
  const s = await startScenario(browser, { id: 'P01-02', title: '以網頁查看伺服器與 GPU 資源', role: 'admin01', manual: MANUAL });
  const p = s.page;
  await p.goto('/admin');
  await p.waitForLoadState('networkidle').catch(() => undefined);
  s.section('說明', '本案目前只有一台主機（maies），同時負責網頁、資料處理與 GPU 運算。');
  await s.step('按左側選單「GPU／CPU 伺服器管理」', sideNav(p).getByRole('link', { name: 'GPU／CPU 伺服器管理', exact: true }), 'click');
  const tabs = p.getByRole('navigation', { name: 'GPU／CPU 伺服器管理分頁' });
  await s.step('按「節點」分頁', tabs.getByRole('link', { name: '節點', exact: true }), 'click');
  await expect(p.getByRole('table', { name: '叢集節點列表' })).toBeVisible();
  await s.step('「叢集摘要」顯示節點數、實體 GPU 與可排程 GPU 份數', p.getByRole('list', { name: '叢集摘要' }), undefined, { zoom: false });
  await s.step('「叢集節點」列出節點、節點池、用途、狀態與 GPU', p.getByRole('table', { name: '叢集節點列表' }), undefined, {
    zoom: false,
    detail: '節點清單直接讀取 Kubernetes 叢集，不需另外設定。',
  });
  await s.step('按「GPU Dashboard」分頁', tabs.getByRole('link', { name: 'GPU Dashboard' }), 'click');
  const running = p.getByRole('table', { name: '執行中的 GPU 工作' });
  await expect(running.locator('tbody tr').first()).toBeVisible();
  await s.note('GPU Dashboard 顯示 GPU 使用份數與執行中的工作');
  await s.finish();
});
