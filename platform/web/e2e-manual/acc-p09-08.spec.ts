import { expect, test } from '@playwright/test';
import { sideNav } from '../e2e-acceptance/helpers';
import { MANUAL } from './acc-common-A';
import { startScenario } from './kit';

// 招標九-8：GPU Dashboard 顯示 Project ID、Training ID、使用者。有工作執行時拍。只看不改。
test('P09-08 GPU Dashboard 對應專案與工作', async ({ browser }) => {
  test.setTimeout(5 * 60_000);
  const s = await startScenario(browser, { id: 'P09-08', title: 'GPU Dashboard 顯示專案、訓練與使用者', role: 'admin01', manual: MANUAL });
  const p = s.page;
  await p.goto('/admin');
  await p.waitForLoadState('networkidle').catch(() => undefined);
  await s.step('按左側選單「GPU／CPU 伺服器管理」', sideNav(p).getByRole('link', { name: 'GPU／CPU 伺服器管理', exact: true }), 'click');
  const board = p.getByRole('list', { name: 'GPU Dashboard' });
  const running = p.getByRole('table', { name: '執行中的 GPU 工作' });
  await expect(running.locator('tbody tr').first()).toBeVisible();
  await s.step('每張 GPU 卡片列出各時間片正在執行的工作與使用者', board, undefined, { zoom: false });
  await s.step('表格列出 Project ID、Job ID、Training ID 與使用者', running, undefined, {
    zoom: false,
    detail: '每列一件執行中的 GPU 工作：節點、GPU 編號、時間片、專案、Project ID、Job ID、Training ID、使用者、Kubernetes Job 名稱與狀態。',
  });
  await s.finish();
});
