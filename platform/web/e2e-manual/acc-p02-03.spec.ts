import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { expect, test } from '@playwright/test';
import { login, sideNav, useProject } from '../e2e-acceptance/helpers';
import { ROOT, startScenario } from './kit';
import { MANUAL, expandSelect, collapseSelect, nowText } from './acc-common-A';

// 招標二-3：多人同時上線。pi01 與 md01 各用一個獨立的瀏覽器環境（等同兩個瀏覽器視窗）同時登入「驗收示範專案」，
// 同一時刻各截一張並排成一張圖（上方是系統時間）；再以 admin01 到「稽核與審核」查這兩個帳號。只看不改。
const PRJ = '驗收示範專案';

test('P02-03 多人同時上線', async ({ browser }) => {
  test.setTimeout(6 * 60_000);
  const s = await startScenario(browser, { id: 'P02-03', title: '兩個帳號同時登入同一專案', role: 'pi01', manual: MANUAL, project: PRJ });
  const p = s.page;
  await p.goto('/');
  await p.waitForLoadState('networkidle').catch(() => undefined);
  await s.step('第一個瀏覽器視窗以 pi01 登入，右上角顯示帳號與角色', p.locator('.topbar__username').locator('..'), undefined, {
    detail: `頂端「目前專案」為 ${PRJ}。`,
  });

  // 第二個瀏覽器環境（不共用 Cookie，等同另一個瀏覽器視窗）
  const ctx2 = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: 'zh-TW', timezoneId: 'Asia/Taipei' });
  const p2 = await ctx2.newPage();
  await login(p2, 'md01');
  await useProject(p2, PRJ);
  await p2.goto('/');
  await p2.waitForLoadState('networkidle').catch(() => undefined);
  await expect(p2.locator('.topbar__username')).toHaveText('md01');
  await expect(p.locator('.topbar__username')).toHaveText('pi01');

  // 同一時刻兩邊各截一張，並排
  const tmp = path.resolve(process.env.MANUAL_OUT || 'test-results/manual', 'p02-03');
  fs.mkdirSync(tmp, { recursive: true });
  const clock = nowText();
  await Promise.all([p.screenshot({ path: `${tmp}/pi01.png` }), p2.screenshot({ path: `${tmp}/md01.png` })]);
  const rawDir = path.join(ROOT, '手冊/raw', MANUAL);
  const imgDir = path.join(ROOT, '手冊/img', MANUAL);
  fs.mkdirSync(rawDir, { recursive: true });
  execFileSync('python3', [
    path.resolve('e2e-manual/acc-sbs-A.py'),
    `${tmp}/pi01.png`, '視窗 1：pi01（Principal Investigator）',
    `${tmp}/md01.png`, '視窗 2：md01（Medical Doctor）',
    clock, path.join(rawDir, 'P02-03-sbs.png'), path.join(imgDir, 'P02-03-sbs.jpg'),
  ]);
  s.section(
    '兩個視窗並排',
    `同一時刻（${clock}）兩個瀏覽器視窗的畫面：左邊 pi01、右邊 md01，都在專案「${PRJ}」。\n\n![](../../img/${MANUAL}/P02-03-sbs.jpg)`,
  );
  await p2.locator('main').getByRole('heading', { level: 1 }).first().waitFor();
  await s.note('第二個視窗 md01 同時在線（見上方並排圖）', { detail: '這張是第一個視窗 pi01 在 md01 登入後的畫面，仍維持登入、可正常操作。' });
  await ctx2.close();

  // 稽核紀錄
  await s.switchUser('admin01');
  await p.goto('/admin');
  await p.waitForLoadState('networkidle').catch(() => undefined);
  await s.step('admin01 按左側選單「稽核與審核」', sideNav(p).getByRole('link', { name: '稽核與審核', exact: true }), 'click');
  const filter = p.getByRole('form', { name: '篩選稽核紀錄' });
  const cat = filter.getByLabel('類別');
  await expandSelect(cat);
  await s.step('「類別」的選項', cat, undefined, {
    detail: '類別有帳號、角色、權限、專案、資料集、訓練、推論、資料交換；選項中沒有登入（login）類別。',
  });
  await collapseSelect(cat);
  const d = new Date();
  const today = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}T00:00`;
  const table = p.getByRole('table', { name: '稽核紀錄' });
  for (const who of ['pi01', 'md01']) {
    await s.step(`「操作者」輸入 ${who}`, filter.getByLabel('操作者'), { fill: who });
    await filter.getByLabel('開始時間').fill(today);
    await s.step('「開始時間」填今天 00:00 後按「查詢」', filter.getByRole('button', { name: '查詢' }), 'click');
    await p.waitForLoadState('networkidle').catch(() => undefined);
    await s.note(`${who} 今天的稽核紀錄`);
  }
  await s.finish();
});
