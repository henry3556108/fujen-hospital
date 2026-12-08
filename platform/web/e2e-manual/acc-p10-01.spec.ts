import { expect, test } from '@playwright/test';
import { PROM, bypassLocal } from './acc-common-A';
import { MANUAL, maskText } from './acc-common-CR3';
import { startScenario } from './kit';

// 招標十-1：Prometheus 監控目標（服務發現 kubernetes_sd_configs 與靜態 static_configs）。
// Prometheus 只在叢集內：執行前由執行者 `kubectl -n monitoring port-forward svc/prometheus 19090:9090`（唯讀，結束後停止）。
// 節點的叢集內部位址（kubelet 註冊的 InternalIP）在畫面上遮住（截圖與錄影當下）。
const NODE_IP = '192.168.1.90';

test('P10-01 Prometheus 監控目標', async ({ browser }) => {
  test.setTimeout(4 * 60_000);
  const s = await startScenario(bypassLocal(browser), { id: 'P10-01', title: 'Prometheus 監控目標設定', role: 'admin01', manual: MANUAL, login: false });
  const p = s.page;
  s.section('開始前', ['- 本節是資訊人員在平台主機上的操作，不登入平台。', '- 先在平台主機終端機執行 `kubectl -n monitoring port-forward svc/prometheus 19090:9090`（保持執行，用完按 Ctrl+C），再用主機上的瀏覽器開 http://127.0.0.1:19090 。'].join('\n'));
  await maskText(s.ctx, NODE_IP, '（節點位址）');
  s.section('說明', '本節由資訊人員在平台主機上操作；一般使用者從平台「系統監控」與 Grafana 查看監控結果（見十-2）。Prometheus 只在叢集內，沒有對外網址；本節以 `kubectl -n monitoring port-forward svc/prometheus 19090:9090` 在主機本機開啟（http://127.0.0.1:19090）。畫面中節點的叢集內部位址以「（節點位址）」遮住。');
  await p.goto(`${PROM}/query`);
  await p.waitForLoadState('load').catch(() => undefined);
  const status = p.getByRole('banner').locator('a, button').filter({ hasText: /^Status/ }).first();
  await s.step('按上方選單「Status」', status, 'click');
  await s.step('選「Target health」', p.getByRole('menuitem', { name: /Target health/ }), 'click');
  await p.waitForLoadState('load').catch(() => undefined);
  await p.waitForTimeout(2500);
  await s.note('「Target health」列出所有監控目標與狀態', { detail: '列出 9 個 scrape pool（ai-platform-pods、alertmanager、cadvisor、dcgm-exporter、grafana、kubelet、kube-state-metrics、kueue-controller-manager、prometheus），每個顯示目標數與 UP 狀態。' });
  await s.step('按上方選單「Status」', status, 'click');
  await s.step('選「Service discovery」', p.getByRole('menuitem', { name: /Service discovery/ }), 'click');
  await p.waitForLoadState('load').catch(() => undefined);
  await p.waitForTimeout(2500);
  await s.note('「Service discovery」顯示服務發現找到的目標', {
    detail: 'ai-platform-pods、kubelet、cadvisor、dcgm-exporter（GPU 指標）以 Kubernetes 服務發現（kubernetes_sd_configs）自動找到；prometheus、alertmanager、grafana、kube-state-metrics、kueue-controller-manager 為靜態設定（static_configs）。',
  });
  await s.step('按上方選單「Status」', status, 'click');
  await s.step('選「Configuration」', p.getByRole('menuitem', { name: /Configuration/ }), 'click');
  await p.waitForLoadState('load').catch(() => undefined);
  await p.waitForTimeout(1500);
  // 第 1 個 static_configs 是 alerting.alertmanagers（告警送往哪裡），第 2 個起才是 scrape_configs 的抓取目標（job prometheus）
  const st = p.getByText('static_configs').nth(1);
  await expect(st).toBeVisible();
  await st.evaluate((el) => el.scrollIntoView({ block: 'center' }));
  await s.step('「Configuration」中 scrape_configs 的 static_configs（靜態配置，例如 job prometheus）', st, undefined, { detail: '靜態配置的 job：prometheus、alertmanager、grafana、kube-state-metrics、kueue-controller-manager。' });
  const sd = p.getByText('kubernetes_sd_configs').first();
  await expect(sd).toBeVisible();
  await s.step('「Configuration」中的 kubernetes_sd_configs（服務發現）', sd, undefined, { detail: '服務發現的 job：ai-platform-pods、kubelet、cadvisor、dcgm-exporter。共 9 個 job，與「Target health」一致。' });
  expect(await p.locator('body').innerText()).not.toContain(NODE_IP);
  await s.finish();
});
