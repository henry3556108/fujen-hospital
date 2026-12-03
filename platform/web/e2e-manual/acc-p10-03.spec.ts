import fs from 'node:fs';
import { expect, test } from '@playwright/test';
import { GRAFANA, GRAFANA_PW, G_DASH, MANUAL } from './acc-common-A';
import { startScenario } from './kit';

// 招標十-3：Grafana 自訂儀表板：新增圖表、選資料來源、選圖表類型、調整時間範圍與自動更新頻率。
// 在自己建立的 ZZ素材_A測試儀表板操作，最後刪除。Grafana 13.2.2。
test('P10-03 Grafana 自訂儀表板', async ({ browser }) => {
  test.setTimeout(8 * 60_000);
  expect(GRAFANA_PW, '請以環境變數 GRAFANA_PASSWORD 帶入 Grafana 密碼').not.toBe('');
  const s = await startScenario(browser, { id: 'P10-03', title: 'Grafana 建立自訂儀表板', role: 'admin01', manual: MANUAL, login: false });
  const p = s.page;
  // 鏡頭外：登入 Grafana、清掉上一輪的測試儀表板
  await p.goto(`${GRAFANA}/login`);
  await p.locator('input[name="user"]').fill('admin');
  await p.locator('input[name="password"]').fill(GRAFANA_PW);
  await p.getByRole('button', { name: /^Log in$/ }).click();
  await expect(p).not.toHaveURL(/\/login/, { timeout: 20_000 });
  const old = await p.evaluate(async (t) => (await (await fetch(`/api/search?query=${encodeURIComponent(t)}`)).json()) as { uid: string; title: string }[], G_DASH);
  for (const d of old.filter((x) => x.title === G_DASH)) await p.evaluate(async (u) => fetch(`/api/dashboards/uid/${u}`, { method: 'DELETE' }), d.uid);

  await p.goto(`${GRAFANA}/dashboard/new`);
  await p.waitForTimeout(3000);
  await s.step('Grafana 新增儀表板，按右側「Panel」新增圖表', p.getByRole('button', { name: 'Panel', exact: true }), 'click', {
    detail: '從 Grafana 左側選單「Dashboards」→ 右上角「New」→「New dashboard」進入。',
  });
  await p.waitForTimeout(1500);
  await s.step('按「Configure visualization」', p.getByRole('button', { name: 'Configure visualization' }), 'click');
  await p.waitForTimeout(2500);
  const ds = p.getByRole('combobox', { name: 'Select a data source' });
  await s.step('「Data source」按下拉選單', ds, 'click', { detail: '可依需求選擇監控資料來源。' });
  await p.waitForTimeout(1500);
  await s.note('列出可選的資料來源');
  await p.keyboard.press('Escape');
  await p.waitForTimeout(500);
  await s.step('查詢改用「Code」模式', p.getByRole('radio', { name: 'Code' }), 'click');
  await p.waitForTimeout(1000);
  const editor = p.locator('.monaco-editor').first();
  await s.step('輸入 PromQL：各 Pod 的 CPU 使用量', editor, 'click');
  await p.keyboard.type('sum by (pod) (rate(container_cpu_usage_seconds_total{namespace="ai-platform",container!=""}[5m]))');
  await p.keyboard.press('Escape');
  await s.step('按「Run queries」', p.getByRole('button', { name: 'Run queries' }), 'click');
  await p.waitForTimeout(3000);
  await s.note('上方預覽顯示查詢結果曲線');
  await s.step('右側按「All visualizations」', p.getByRole('tab', { name: 'All visualizations' }), 'click');
  await p.waitForTimeout(1500);
  await s.note('列出可選的圖表類型', { detail: '例如 Time series、Bar chart、Stat、Gauge、Table 等。' });
  await s.step('選擇「Gauge」', p.getByRole('button', { name: /^Gauge/ }).first(), 'click');
  await p.waitForTimeout(2500);
  await s.note('圖表改為儀表（Gauge）呈現');
  await s.step('按右上角時間範圍', p.getByRole('button', { name: /^Time range selected/ }), 'click');
  await p.waitForTimeout(1000);
  await s.note('可選擇快速時間範圍或自訂起訖時間');
  await s.step('選「Last 1 hour」', p.getByText('Last 1 hour', { exact: true }).first(), 'click');
  await p.waitForTimeout(1500);
  await s.step('按「Refresh」旁的下拉箭頭', p.getByRole('button', { name: /Auto refresh turned off/ }), 'click');
  await p.waitForTimeout(1000);
  await s.note('可選擇畫面自動更新頻率');
  await s.step('選「10s」', p.getByRole('menuitemradio', { name: '10s' }).or(p.getByText('10s', { exact: true })).first(), 'click');
  await p.waitForTimeout(1500);
  await s.step('按「Save」', p.getByRole('button', { name: 'Save', exact: true }), 'click');
  await p.waitForTimeout(1500);
  const title = p.getByRole('textbox', { name: 'Save dashboard title field' });
  await s.step(`「Title」輸入 ${G_DASH}`, title, { fill: G_DASH });
  await s.step('按「Save」儲存儀表板', p.getByRole('dialog').getByRole('button', { name: 'Save', exact: true }), 'click');
  await p.waitForTimeout(3000);
  await s.note('儀表板已儲存（Last 1 hour、每 10 秒更新）');
  // 鏡頭外：刪除測試儀表板（只刪 ZZ素材_A測試儀表板）
  const mine = await p.evaluate(async (t) => (await (await fetch(`/api/search?query=${encodeURIComponent(t)}`)).json()) as { uid: string; title: string }[], G_DASH);
  expect(mine.filter((x) => x.title === G_DASH).length, '儀表板應已儲存').toBeGreaterThan(0);
  for (const d of mine.filter((x) => x.title === G_DASH)) {
    const st = await p.evaluate(async (u) => (await fetch(`/api/dashboards/uid/${u}`, { method: 'DELETE' })).status, d.uid);
    console.log(`[P10-03] 已刪除測試儀表板 uid=${d.uid} HTTP ${st}`);
  }
  await s.finish();
});
