import fs from 'node:fs';
import { test } from '@playwright/test';
import { login as kcLogin } from '../e2e-acceptance/helpers';

// C 組第四輪：只看畫面（不錄影、不改資料），把頁面文字與截圖存到 PROBE_DIR。
const OUT = process.env.PROBE_DIR || '/tmp/probe';
const PAGES = (process.env.PROBE_PAGES || '/admin').split(',');
test('C4 probe', async ({ browser }) => {
  test.setTimeout(10 * 60_000);
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: 'zh-TW', timezoneId: 'Asia/Taipei' });
  const p = await ctx.newPage();
  await kcLogin(p, process.env.PROBE_ROLE || 'admin01');
  fs.mkdirSync(OUT, { recursive: true });
  let i = 0;
  for (const u of PAGES) {
    i++;
    await p.goto(u);
    await p.waitForLoadState('networkidle').catch(() => undefined);
    await p.waitForTimeout(2500);
    fs.writeFileSync(`${OUT}/${i}.txt`, `${p.url()}\n${await p.locator('body').innerText()}`);
    await p.screenshot({ path: `${OUT}/${i}.png`, fullPage: true });
  }
  await ctx.close();
});
