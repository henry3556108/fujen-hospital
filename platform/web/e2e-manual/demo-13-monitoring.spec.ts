import fs from 'node:fs';
import path from 'node:path';
import { expect, test } from '@playwright/test';
import { sideNav } from '../e2e-acceptance/helpers';
import { GRAFANA, GRAFANA_PW } from './acc-common-A';
import { MAILPIT, mailpitSearch, monitorAuth } from './acc-common-D';
import { FAST, ROOT, startScenario } from './kit';

const SMOKE = process.env.DEMO_SMOKE === '1';

// 演示影片 13　系統監控與告警（C-02），admin01。
// 系統監控頁（節點、GPU、服務狀態）→ 監控工具開 Grafana（平台叢集總覽：第一屏 GPU 使用率／顯示記憶體／功耗，下面 GPU 區塊）
// → 發送測試告警 → 「目前的告警」列出 → Mailpit 收到通知信。
// 密碼：GRAFANA_PASSWORD（monitoring/grafana-admin）、MONITOR_UI_PASSWORD（monitoring/monitoring-ui-password），由執行者帶入，不落地。

export const SUBS: { zh: string; en: string }[] = [
  { zh: '資訊室從這裡掌握整個平台的運作狀況。', en: 'IT staff monitor the whole platform from here.' },
  { zh: '每項服務是否正常，一眼就看得到。', en: 'The health of every service is visible at a glance.' },
  { zh: 'Grafana 一打開就是 GPU 使用率、記憶體和功耗曲線。', en: 'Grafana opens with GPU utilization, memory and power charts.' },
  { zh: 'GPU 區塊的使用情形與平台頁面一致。', en: 'GPU block usage matches what the platform shows.' },
  { zh: '觸發中的告警也會列在系統監控頁。', en: 'Active alerts are also listed on the monitoring page.' },
  { zh: '異常時平台會發出告警並通知負責人。', en: 'The platform raises alerts and notifies the people in charge.' },
];

const OBS = path.join(ROOT, 'observations-13.md');
function obs(line: string) {
  fs.mkdirSync(path.dirname(OBS), { recursive: true });
  fs.appendFileSync(OBS, `- [${new Date().toLocaleTimeString('zh-TW', { hour12: false })}] ${line}\n`);
}

test('13 系統監控與告警', async ({ browser }) => {
  test.setTimeout(20 * 60_000);
  expect(GRAFANA_PW, '請以環境變數 GRAFANA_PASSWORD 帶入 Grafana 密碼').not.toBe('');
  fs.writeFileSync(OBS, `# 13 觀察紀錄（${new Date().toISOString()}）\n\n`);
  const s = await startScenario(browser, { id: 'demo-13', title: '系統監控與告警', role: 'admin01', manual: '演示影片' });
  const p = s.page;
  await monitorAuth(p);
  s.section('目的', '資訊室查看平台的節點、GPU 狀態與歷史曲線，並確認異常時會發出告警與通知。');

  // 1. 系統監控
  await p.goto('/admin');
  await p.waitForLoadState('networkidle').catch(() => undefined);
  await s.step('按左側選單的「系統監控」', sideNav(p).getByRole('link', { name: '系統監控', exact: true }), 'click');
  await expect(p.getByRole('heading', { level: 1, name: '系統監控' })).toBeVisible();
  const tiles = p.locator('main').getByRole('link', { name: /就緒節點/ }).locator('xpath=..');
  await expect(tiles).toBeVisible();
  obs(`監控頁狀態列：${(await tiles.innerText()).replace(/\s+/g, ' ')}`);
  await s.step(SUBS[0].zh, tiles, undefined, { zoom: false });
  const services = p.getByRole('list', { name: '服務狀態' });
  await expect(services).toBeVisible({ timeout: 20_000 });
  obs(`服務狀態：${(await services.innerText()).replace(/\s+/g, ' ')}`);
  await s.step(SUBS[1].zh, services, undefined, { zoom: false });

  // 2. Grafana
  const tools = p.getByRole('list', { name: '監控工具' });
  const gLink = tools.getByRole('link', { name: /^Grafana/ });
  await gLink.scrollIntoViewIfNeeded();
  const href = String(await gLink.getAttribute('href'));
  obs(`Grafana 連結：${href}`);
  await gLink.evaluate((a) => a.removeAttribute('target')); // 錄影維持同一分頁
  await s.step('「監控工具」的 Grafana 按「開啟」', gLink, 'click');
  await p.waitForLoadState('load');
  if (/\/login/.test(p.url())) {
    await s.step('輸入 Grafana 帳號', p.locator('input[name="user"]'), { fill: 'admin' });
    await p.locator('input[name="password"]').fill(GRAFANA_PW);
    await s.step('輸入密碼後按「Log in」', p.getByRole('button', { name: /^Log in$/ }), 'click');
    await p.getByRole('button', { name: /^Skip$/ }).click({ timeout: 3000 }).catch(() => undefined);
    await expect(p).not.toHaveURL(/\/login/, { timeout: 20_000 });
  }
  await p.waitForLoadState('networkidle').catch(() => undefined);
  // 監控頁「預設儀表板」：從平台頁面再點一次進入儀表板清單（Grafana 首頁沒有直接列出時）
  await p.goto(`${GRAFANA}/dashboards`);
  await p.waitForLoadState('networkidle').catch(() => undefined);
  const folder = p.getByRole('link', { name: '平台', exact: true }).first();
  if (await folder.isVisible().catch(() => false)) await s.step('在 Dashboards 按資料夾「平台」', folder, 'click');
  const dashLinks = await p.getByRole('link').allInnerTexts();
  obs(`Grafana 儀表板清單：${dashLinks.filter((t) => t.trim()).slice(0, 40).join(' | ')}`);
  await s.step('按「平台叢集總覽」', p.getByRole('link', { name: '平台叢集總覽' }).first(), 'click');
  await p.waitForTimeout(FAST ? 2000 : 6000);
  const panels = await p.locator('[data-testid*="Panel header"], [class*="panel-title"], h2').allInnerTexts();
  obs(`平台叢集總覽面板：${panels.map((x) => x.trim()).filter(Boolean).join(' | ')}`);
  if (!FAST) await p.screenshot({ path: path.join(ROOT, 'grafana-overview-full.png'), fullPage: true });
  // 第一屏：GPU 使用率、顯示記憶體、功耗三張曲線（smoke G5-06）；下面一列是 GPU 區塊（G5-05，取代舊的「GPU 份數」）
  const panel = (title: string) => p.getByTestId(`data-testid Panel header ${title}`).or(p.getByText(title, { exact: true })).first();
  await expect(panel('GPU 使用率（%）')).toBeVisible({ timeout: 20_000 });
  await s.step(SUBS[2].zh, panel('GPU 功耗（W）'), undefined, { zoom: false });
  if (await panel('獨佔區塊：使用中／總共').isVisible().catch(() => false)) {
    await s.step(SUBS[3].zh, panel('獨佔區塊：使用中／總共'), undefined, { zoom: false });
  } else {
    // 監控堆疊還沒套用新版儀表板（platform/deploy/production-monitoring/base/grafana.yaml）
    obs('注意：Grafana 還是舊版儀表板（沒有「獨佔區塊：使用中／總共」），請先套用新版 grafana-dashboards ConfigMap 並重啟 Grafana');
  }
  const gpuPanels = panels.filter((t) => /GPU|功耗|Power|記憶體|Memory|VRAM|區塊|共享池/i.test(t));
  obs(`GPU／記憶體／功耗／區塊相關面板：${gpuPanels.join(' | ') || '（沒有）'}`);

  // 3. 告警：發送測試告警 → Mailpit
  await p.goto('/admin');
  await p.waitForLoadState('networkidle').catch(() => undefined);
  await s.step('回到平台，按左側選單的「系統監控」', sideNav(p).getByRole('link', { name: '系統監控', exact: true }), 'click');
  const routing = p.getByRole('table', { name: '告警分類與發送管道' });
  await expect(routing.locator('tbody tr').first()).toBeVisible({ timeout: 20_000 });
  await s.step('「告警分類與發送管道」：每類告警送到哪裡', routing, undefined, { zoom: false });
  const tform = p.getByRole('form', { name: '發送測試告警' });
  await tform.scrollIntoViewIfNeeded();
  await tform.getByLabel('測試哪一類告警').selectOption('job-failure');
  const sentAt = Date.now();
  await s.step('按「發送測試告警」', tform.getByRole('button', { name: '發送測試告警', exact: true }), 'click');
  const ok = tform.getByText(/已送出測試告警/);
  await expect(ok).toBeVisible({ timeout: 20_000 });
  obs(`送出測試告警：${(await ok.innerText()).replace(/\s+/g, ' ')}`);
  // 「目前的告警」每 15 秒更新（讀 Alertmanager）
  const active = p.getByRole('table', { name: '目前的告警' });
  await s.wait('等「目前的告警」列出這則測試告警', () =>
    expect(active.getByText(/【測試告警】平台工作失敗/).first()).toBeVisible({ timeout: 40_000 }), { manual: false });
  await active.scrollIntoViewIfNeeded();
  obs(`目前的告警：${(await active.innerText()).replace(/\s+/g, ' ')}`);
  await s.step(SUBS[4].zh, active, undefined, { zoom: false });
  let subject = '';
  await s.wait('等 Alertmanager 寄出通知', async () => {
    for (let i = 0; i < 40 && !subject; i++) {
      const r = await mailpitSearch('PlatformTestAlert');
      const m = r.messages.find((x) => Date.parse(x.Created) >= sentAt - 5000);
      if (m) subject = m.Subject;
      else await p.waitForTimeout(SMOKE ? 3000 : 10_000);
    }
    expect(subject, '400 秒內沒有收到測試告警信').not.toBe('');
  }, { manual: false });
  obs(`Mailpit 收到：${subject}（送出後 ${((Date.now() - sentAt) / 1000).toFixed(0)} 秒內）`);
  const tl = p.getByRole('list', { name: '監控工具' });
  await tl.scrollIntoViewIfNeeded();
  const mlink = tl.getByRole('link', { name: /^Mailpit（開新分頁）/ });
  await mlink.evaluate((a) => a.removeAttribute('target'));
  await s.step('「監控工具」的 Mailpit 按「開啟」', mlink, 'click');
  await expect(p).toHaveURL(new RegExp(MAILPIT.replace(/[.:/]/g, '\\$&')));
  const mail = p.getByText(subject, { exact: false }).first();
  await expect(mail).toBeVisible({ timeout: 30_000 });
  await s.step(SUBS[5].zh, mail, 'click');
  await p.waitForTimeout(FAST ? 300 : 2500);
  await s.note('信件列出告警名稱、分類與說明');

  s.section('完成後的樣子', '系統監控頁看得到節點、GPU 區塊、各服務狀態與目前的告警；Grafana 第一屏是 GPU 曲線；測試告警寄到 Mailpit 收件匣。');
  await s.finish();
});
