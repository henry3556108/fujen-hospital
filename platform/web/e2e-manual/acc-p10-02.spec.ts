import { expect, test } from '@playwright/test';
import { sideNav } from '../e2e-acceptance/helpers';
import { GRAFANA, GRAFANA_PW, MANUAL } from './acc-common-A';
import { startScenario } from './kit';

// 招標十-2：網頁式圖形介面即時監控 Kubernetes 資源：平台「系統監控」頁、Grafana「平台叢集總覽」。只看不改。
test('P10-02 系統監控與 Grafana 儀表板', async ({ browser }) => {
  test.setTimeout(6 * 60_000);
  expect(GRAFANA_PW, '請以環境變數 GRAFANA_PASSWORD 帶入 Grafana 密碼').not.toBe('');
  const s = await startScenario(browser, { id: 'P10-02', title: '以網頁監控叢集資源', role: 'admin01', manual: MANUAL });
  const p = s.page;
  await p.goto('/admin');
  await p.waitForLoadState('networkidle').catch(() => undefined);
  await s.step('按左側選單「系統監控」', sideNav(p).getByRole('link', { name: '系統監控', exact: true }), 'click');
  await expect(p.getByRole('heading', { level: 1, name: '系統監控' })).toBeVisible();
  await s.note('「系統監控」頁：叢集狀態與監控工具');
  const gLink = p.getByRole('list', { name: '監控工具' }).getByRole('link', { name: /^Grafana/ });
  await s.step('在「Grafana」按「開啟」', gLink, undefined, { detail: '在新分頁開啟 Grafana，以 Grafana 自己的帳號登入。' });
  await p.goto(`${GRAFANA}/login`);
  await p.waitForLoadState('load');
  await s.step('輸入 Grafana 帳號', p.locator('input[name="user"]'), { fill: 'admin' });
  await s.step('輸入 Grafana 密碼', p.locator('input[name="password"]'), { fill: GRAFANA_PW });
  await s.step('按「Log in」', p.getByRole('button', { name: /^Log in$/ }), 'click');
  await expect(p).not.toHaveURL(/\/login/, { timeout: 20_000 });
  await p.goto(`${GRAFANA}/dashboards`);
  await p.waitForTimeout(3000);
  await s.step('在 Dashboards 按資料夾「平台」', p.getByRole('link', { name: '平台', exact: true }).first(), 'click');
  await p.waitForTimeout(1500);
  await s.step('按「平台叢集總覽」', p.getByRole('link', { name: '平台叢集總覽' }).first(), 'click');
  await p.waitForTimeout(8000);
  await s.note('「平台叢集總覽」顯示 CPU、GPU、記憶體等即時曲線');
  await p.mouse.wheel(0, 700);
  await p.waitForTimeout(3000);
  await s.note('向下捲動查看其他圖表');
  await s.finish();
});
