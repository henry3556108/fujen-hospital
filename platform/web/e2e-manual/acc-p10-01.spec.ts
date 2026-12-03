import { expect, test } from '@playwright/test';
import { MANUAL, PROM, bypassLocal } from './acc-common-A';
import { startScenario } from './kit';

// 招標十-1：Prometheus 監控目標（服務發現 kubernetes_sd_configs 與靜態 static_configs）。
// Prometheus 只在叢集內：執行前由執行者 `kubectl -n monitoring port-forward svc/prometheus 19090:9090`（唯讀，結束後停止）。
test('P10-01 Prometheus 監控目標', async ({ browser }) => {
  test.setTimeout(4 * 60_000);
  const s = await startScenario(bypassLocal(browser), { id: 'P10-01', title: 'Prometheus 監控目標設定', role: 'admin01', manual: MANUAL, login: false });
  const p = s.page;
  s.section('說明', 'Prometheus 只在叢集內，沒有對外網址；本節以 `kubectl -n monitoring port-forward svc/prometheus 19090:9090` 在主機本機開啟（http://127.0.0.1:19090）。');
  await p.goto(`${PROM}/targets`);
  await p.waitForLoadState('networkidle').catch(() => undefined);
  await p.waitForTimeout(2000);
  await s.note('「Status → Target health」列出所有監控目標與狀態', { detail: '每個 scrape pool 顯示目標數與 UP 狀態。' });
  await p.goto(`${PROM}/service-discovery`);
  await p.waitForLoadState('networkidle').catch(() => undefined);
  await p.waitForTimeout(2000);
  await s.note('「Status → Service discovery」顯示服務發現找到的目標', {
    detail: 'ai-platform-pods、kubelet、cadvisor 以 Kubernetes 服務發現（kubernetes_sd_configs）自動找到；prometheus、alertmanager、grafana、kube-state-metrics、kueue-controller-manager 為靜態設定（static_configs）。',
  });
  await p.goto(`${PROM}/config`);
  await p.waitForLoadState('networkidle').catch(() => undefined);
  await p.waitForTimeout(1500);
  const sd = p.getByText('kubernetes_sd_configs').first();
  await expect(sd).toBeVisible();
  await s.step('「Status → Configuration」中的 kubernetes_sd_configs（服務發現）', sd, undefined);
  await s.finish();
});
