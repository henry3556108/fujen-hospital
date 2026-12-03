import { chromium, expect, test, type Browser } from '@playwright/test';
import { MANUAL } from './acc-common-A';
import { startScenario } from './kit';
import { login as kcLogin, useProject } from '../e2e-acceptance/helpers';

// 招標二-2：瀏覽器。以本機安裝的正式版 Google Chrome 與 Microsoft Edge（channel: chrome／msedge）各開一次平台，
// 記錄登入後的專案首頁與瀏覽器版本頁。
const BROWSERS = [
  { channel: 'chrome', name: 'Google Chrome', version: 'chrome://version' },
  { channel: 'msedge', name: 'Microsoft Edge', version: 'edge://version' },
] as const;

test('P02-02 瀏覽器版本與專案首頁', async () => {
  test.setTimeout(6 * 60_000);
  const launched: { name: string; version: string; b: Browser; real: Browser }[] = [];
  for (const x of BROWSERS) {
    const real = await chromium.launch({
      channel: x.channel,
      headless: true,
      args: ['--ignore-certificate-errors'],
      ...(process.env.PW_PROXY ? { proxy: { server: process.env.PW_PROXY } } : {}),
    });
    const b = Object.create(real) as Browser;
    b.newContext = (o) => real.newContext({ ...o, baseURL: process.env.WEB_URL, ignoreHTTPSErrors: true });
    launched.push({ name: x.name, version: x.version, b, real });
  }
  // 一個情境、兩個瀏覽器：startScenario 只呼叫一次 newContext，第二個瀏覽器另開分頁後換掉 s.page
  const s = await startScenario(launched[0].b, { id: 'P02-02', title: '以 Google Chrome 與 Microsoft Edge 開啟平台', role: 'pi01', manual: MANUAL, project: '驗收示範專案' });
  s.section('說明', `本次截圖使用本機安裝的 ${launched.map((l) => `${l.name} ${l.real.version()}`).join('、')}。`);
  for (const [i, l] of launched.entries()) {
    let p = s.page;
    if (i > 0) {
      const ctx = await l.b.newContext({ viewport: { width: 1440, height: 900 }, locale: 'zh-TW', timezoneId: 'Asia/Taipei' });
      p = await ctx.newPage();
      await kcLogin(p, 'pi01');
      await useProject(p, '驗收示範專案');
      (s as unknown as { page: typeof p }).page = p;
    }
    await p.goto('/');
    await p.waitForLoadState('networkidle').catch(() => undefined);
    await expect(p.locator('.topbar__username')).toHaveText('pi01');
    await s.note(`以 ${l.name} 開啟平台，登入後的專案首頁`);
    await p.goto(l.version);
    await p.waitForTimeout(1000);
    await s.note(`網址列輸入 ${l.version}`, { detail: '版本頁上方顯示瀏覽器名稱與版本號。' });
  }
  await s.finish();
  for (const l of launched) await l.real.close();
});
