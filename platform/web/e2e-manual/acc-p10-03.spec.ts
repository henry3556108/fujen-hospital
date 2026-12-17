import './acc-env-G5'; // 先帶入 Grafana 密碼（acc-common-A 載入時就讀）
import fs from 'node:fs';
import { expect, test } from '@playwright/test';
import { GRAFANA, GRAFANA_PW, G_DASH } from './acc-common-A';
import { MANUAL, fillStep } from './acc-common-CR3';
import { startScenario } from './kit';

// 招標十-3：Grafana 自訂儀表板：新增圖表、選資料來源、選圖表類型、調整時間範圍與自動更新頻率。
// 在自己建立的 ZZ素材_A測試儀表板操作，最後刪除。Grafana 13.2.2。
const PANEL = '各 Pod CPU 使用量';

test('P10-03 Grafana 自訂儀表板', async ({ browser }) => {
  test.setTimeout(8 * 60_000);
  expect(GRAFANA_PW, '請以環境變數 GRAFANA_PASSWORD 帶入 Grafana 密碼').not.toBe('');
  const s = await startScenario(browser, { id: 'P10-03', title: 'Grafana 建立自訂儀表板', role: 'admin01', manual: MANUAL, login: false });
  const p = s.page;
  s.section('開始前', ['- 以 Grafana 管理帳號登入 Grafana：依十-2 第 1、5～9 步從平台「系統監控」開啟 Grafana 並登入（帳密取得方式見十-2「開始前」）。', '- 本節建立的儀表板名稱用 ZZ素材_A測試儀表板；示範後刪除：在 Grafana「Dashboards」只勾選 ZZ素材_A測試儀表板那一列（不要勾「平台」資料夾），按「Delete」，在確認框輸入 Delete 後按「Delete」。'].join('\n'));
  // 鏡頭外：登入 Grafana、清掉上一輪的測試儀表板
  await p.goto(`${GRAFANA}/login`);
  await p.locator('input[name="user"]').fill('admin');
  await p.locator('input[name="password"]').fill(GRAFANA_PW);
  await p.getByRole('button', { name: /^Log in$/ }).click();
  await expect(p).not.toHaveURL(/\/login/, { timeout: 20_000 });
  const old = await p.evaluate(async (t) => (await (await fetch(`/api/search?query=${encodeURIComponent(t)}`)).json()) as { uid: string; title: string }[], G_DASH);
  for (const d of old.filter((x) => x.title === G_DASH)) await p.evaluate(async (u) => fetch(`/api/dashboards/uid/${u}`, { method: 'DELETE' }), d.uid);

  await p.goto(`${GRAFANA}/dashboards`);
  await p.waitForTimeout(3000);
  await s.note('Grafana「Dashboards」頁（從平台「系統監控」→「預設儀表板」進入）');
  await s.step('按右上角「＋」', p.getByRole('button', { name: /^New$/ }).first(), 'click');
  await p.waitForTimeout(800);
  await s.step('選「New dashboard」', p.getByRole('menuitem', { name: /New dashboard/ }).or(p.getByRole('link', { name: /New dashboard/ })).first(), 'click');
  await p.waitForTimeout(3000);
  await s.step('在右側「Add」面板，按「Panel」（Drag or click to add a panel）下方的圖卡', p.getByRole('button', { name: 'Panel', exact: true }), 'click', { detail: '按下後出現「New panel」與「Configure visualization」。' });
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
  await editor.click();
  await p.keyboard.type('sum by (pod) (rate(container_cpu_usage_seconds_total{namespace="ai-platform",container!=""}[5m]))');
  await p.keyboard.press('Escape');
  await s.step('輸入 PromQL：各 Pod 的 CPU 使用量', editor, undefined, { detail: '查詢內容：sum by (pod) (rate(container_cpu_usage_seconds_total{namespace="ai-platform",container!=""}[5m]))' });
  await s.step('按「Run queries」', p.getByRole('button', { name: 'Run queries' }), 'click');
  await p.waitForTimeout(3000);
  await s.note('上方預覽顯示查詢結果曲線');
  await s.step('右側按「All visualizations」', p.getByRole('tab', { name: 'All visualizations' }), 'click');
  await p.waitForTimeout(1500);
  await s.note('列出可選的圖表類型', { detail: '例如 Time series、Bar chart、Stat、Gauge、Table 等。' });
  await s.step('選擇「Gauge」', p.getByRole('button', { name: /^Gauge/ }).first(), 'click');
  await p.waitForTimeout(2500);
  await s.note('圖表改為儀表（Gauge）呈現');
  const ptitle = p.getByRole('textbox', { name: 'Title', exact: true }).first();
  await ptitle.scrollIntoViewIfNeeded();
  await ptitle.fill(PANEL);
  await p.waitForTimeout(800);
  await s.step(`右側「Panel options」的「Title」輸入「${PANEL}」`, ptitle);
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
  await fillStep(s, `「Title」輸入 ${G_DASH}`, title, G_DASH);
  await s.step('按「Save」儲存儀表板', p.getByRole('dialog').getByRole('button', { name: 'Save', exact: true }), 'click');
  await p.waitForTimeout(3000);
  const back = p.getByRole('button', { name: /^Back( to dashboard)?$/ }).first();
  await expect(back).toBeVisible();
  await s.step('按右上角「Back」回到儀表板', back, 'click');
  await p.waitForTimeout(1500);
  const exit = p.getByRole('button', { name: /^Exit edit/ }).first();
  await expect(exit).toBeVisible();
  await s.step('按「Exit edit」結束編輯', exit, 'click');
  await p.waitForTimeout(2500);
  expect(p.url()).not.toContain('editPanel');
  await expect(p.getByText(PANEL).first()).toBeVisible();
  await s.note(`儀表板「${G_DASH}」已儲存：圖表「${PANEL}」、時間範圍 Last 1 hour、每 10 秒更新`);
  await p.reload();
  await p.waitForLoadState('load').catch(() => undefined);
  await p.waitForTimeout(5000);
  await expect(p.getByText(PANEL).first()).toBeVisible({ timeout: 20_000 });
  expect(p.url()).toContain('refresh=10s');
  await s.note('按瀏覽器的重新整理（F5）後，圖表、時間範圍（Last 1 hour）與更新頻率（10s）都保持不變', {
    detail: `網址列參數 ${new URL(p.url()).search.replace(/^\?/, '')}；設定已存進 Grafana，不是只留在畫面上。`,
  });
  // 鏡頭外：刪除測試儀表板（只刪 ZZ素材_A測試儀表板）
  const mine = await p.evaluate(async (t) => (await (await fetch(`/api/search?query=${encodeURIComponent(t)}`)).json()) as { uid: string; title: string }[], G_DASH);
  expect(mine.filter((x) => x.title === G_DASH).length, '儀表板應已儲存').toBeGreaterThan(0);
  for (const d of mine.filter((x) => x.title === G_DASH)) {
    const st = await p.evaluate(async (u) => (await fetch(`/api/dashboards/uid/${u}`, { method: 'DELETE' })).status, d.uid);
    console.log(`[P10-03] 已刪除測試儀表板 uid=${d.uid} HTTP ${st}`);
  }
  await s.finish();
});
