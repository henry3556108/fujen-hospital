import { expect, test } from '@playwright/test';
import { GRAFANA, MANUAL, PROM, ALERTMGR, bypassLocal, grafanaLogin, GRAFANA_PW } from './acc-common-A';
import { startScenario } from './kit';

// 招標十-4：告警機制：Grafana「Alert rules」、Prometheus 告警規則（含 category 分類）、過去觸發過的告警（ALERTS 序列）、
// Alertmanager 狀態頁（route、receivers、inhibit_rules）。Prometheus、Alertmanager 以 kubectl port-forward 在本機開啟（唯讀）。只看不改。
test('P10-04 告警機制', async ({ browser }) => {
  test.setTimeout(6 * 60_000);
  expect(GRAFANA_PW, '請以環境變數 GRAFANA_PASSWORD 帶入 Grafana 密碼').not.toBe('');
  const s = await startScenario(bypassLocal(browser), { id: 'P10-04', title: '告警規則、分類與發送設定', role: 'admin01', manual: MANUAL, login: false });
  const p = s.page;
  s.section('說明', 'Prometheus、Alertmanager 只在叢集內；本節以 `kubectl port-forward` 在主機本機開啟（Prometheus http://127.0.0.1:19090、Alertmanager http://127.0.0.1:19093）。');
  await grafanaLogin(p);
  await p.goto(`${GRAFANA}/alerting/list`);
  await p.waitForTimeout(5000);
  await s.note('Grafana「Alerting → Alert rules」列出告警規則');
  await p.goto(`${PROM}/alerts`);
  await p.waitForTimeout(3000);
  const grp = p.getByText('platform', { exact: false }).first();
  await s.note('Prometheus「Alerts」：平台告警規則與目前狀態', {
    detail: '規則 PlatformJobFailed（category=job-failure）、HighPodCpu（category=resource）、NodeNotReady（category=node）。',
  });
  void grp;
  await p.goto(`${PROM}/rules`);
  await p.waitForTimeout(3000);
  await s.note('Prometheus「Rules」：每條規則的條件與 category、severity 標籤');
  const q = encodeURIComponent('ALERTS{alertstate="firing"}');
  await p.goto(`${PROM}/query?g0.expr=${q}&g0.tab=graph&g0.range_input=3w&g0.res_type=fixed&g0.res_step=600`);
  await p.waitForTimeout(5000);
  await s.note('查詢 ALERTS{alertstate="firing"}：過去三週實際觸發過的告警', {
    detail: '每條線是一筆觸發中的告警，標籤含 alertname、category、pod、severity。',
  });
  await p.goto(`${ALERTMGR}/#/status`);
  await p.waitForTimeout(3000);
  await s.note('Alertmanager「Status」：route、receivers 與 inhibit_rules', {
    detail: 'route 依 category（job-failure、resource、node）分三條發送規則；repeat_interval 4h 處理重複告警；inhibit_rules 在 NodeNotReady 時抑制同節點的 warning；receiver ops-mail 以 email 發送。',
  });
  await p.goto(`${ALERTMGR}/#/alerts`);
  await p.waitForTimeout(3000);
  await s.note('Alertmanager「Alerts」：目前收到的告警');
  await s.finish();
});
