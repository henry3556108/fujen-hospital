import { before } from './acc-common-A1R6';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { expect, test } from '@playwright/test';
import { login, sideNav, useProject } from '../e2e-acceptance/helpers';
import { ROOT, startScenario } from './kit';
import { MANUAL, nowText } from './acc-common-A';
import { maskSessions } from './acc-common-A-frame';
import { fillStep, selectStep } from './acc-common-A1R3';

// 招標二-3：多人同時上線（附件冊 A-02-2：3 個帳號）。pi01、md01、ra01 各用一個獨立的瀏覽器環境（等同三個瀏覽器視窗）同時登入 ZZ素材_建模，
// 同一時刻各截一張排成一張圖（上方是系統時間）；再以 admin01 到「稽核與審核」以類別「登入（login）」查到三個帳號的登入紀錄。只看不改。
const PRJ = 'ZZ素材_建模';

test('P02-03 多人同時上線', async ({ browser }) => {
  test.setTimeout(6 * 60_000);
  const s = await startScenario(browser, { id: 'P02-03', title: '三個帳號同時登入同一專案', role: 'pi01', manual: MANUAL, project: PRJ });
  const p = s.page;
  before(s, [
    '準備三個互不共用登入狀態的瀏覽器視窗（例如 Google Chrome 一般視窗、Microsoft Edge、Google Chrome 無痕視窗，或三台電腦）。',
    '第 1～6 步：三個視窗分別以 **pi01**、**md01**、**ra01** 登入；頂端「目前專案」都選 **ZZ素材_建模**（三個帳號共同參加的專案）。',
    '第 7 步起以 **admin01** 登入（另一個視窗），進入管理後台查稽核紀錄。「開始時間」填三個帳號登入之前的時間。',
  ]);
  s.section('說明', '依附件冊 A-02-2，三個帳號（pi01、md01、ra01）各用一個獨立的瀏覽器視窗（不共用登入狀態）同時登入同一專案；之後由 admin01 在稽核紀錄查到三個帳號的登入。稽核紀錄「目標」欄的 session 識別碼於截圖中以色塊遮蔽。稽核紀錄的「來源」：本節三個視窗都在平台主機本機開啟，經叢集內部轉送，來源記成叢集內部位址 10.42.0.x；從院內其他電腦連線時，記錄的是該電腦的實際 IP。');
  // 查詢起點：本情境開始前 2 分鐘（台北時間，datetime-local 格式）
  const since = new Date(Date.now() - 2 * 60_000);
  const tp = (o: Intl.DateTimeFormatOptions) => since.toLocaleString('sv-SE', { timeZone: 'Asia/Taipei', ...o });
  const sinceLocal = tp({}).replace(' ', 'T').slice(0, 16);
  const sinceText = sinceLocal.replace('T', ' ');
  await p.goto('/');
  await p.waitForLoadState('networkidle').catch(() => undefined);
  await s.step('第一個瀏覽器視窗以 pi01 登入，右上角顯示帳號與角色', p.locator('.topbar__username').locator('..'), undefined, {
    detail: `頂端「目前專案」為 ${PRJ}。`,
  });

  // 第二、三個瀏覽器環境（不共用 Cookie，等同另外兩個瀏覽器視窗）
  const others: { u: string; label: string; ctx: import('@playwright/test').BrowserContext; pg: import('@playwright/test').Page }[] = [];
  for (const [u, label] of [['md01', 'Medical Doctor'], ['ra01', 'Research Assistant']] as const) {
    const c = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: 'zh-TW', timezoneId: 'Asia/Taipei' });
    const pg = await c.newPage();
    await login(pg, u);
    await useProject(pg, PRJ);
    await pg.goto('/');
    await pg.waitForLoadState('networkidle').catch(() => undefined);
    await expect(pg.locator('.topbar__username')).toHaveText(u);
    others.push({ u, label, ctx: c, pg });
  }
  await expect(p.locator('.topbar__username')).toHaveText('pi01');

  // 同一時刻三邊各截一張，排成一張
  const tmp = path.resolve(process.env.MANUAL_OUT || 'test-results/manual', 'p02-03');
  fs.mkdirSync(tmp, { recursive: true });
  const clock = nowText();
  await Promise.all([p.screenshot({ path: `${tmp}/pi01.png` }), ...others.map((o) => o.pg.screenshot({ path: `${tmp}/${o.u}.png` }))]);
  const rawDir = path.join(ROOT, '手冊/raw', MANUAL);
  const imgDir = path.join(ROOT, '手冊/img', MANUAL);
  fs.mkdirSync(rawDir, { recursive: true });
  execFileSync('python3', [
    path.resolve('e2e-manual/acc-sbs-A1R4.py'), clock, path.join(rawDir, 'P02-03-sbs.png'), path.join(imgDir, 'P02-03-sbs.jpg'),
    `${tmp}/pi01.png`, '視窗 1：pi01（Principal Investigator）',
    ...others.flatMap((o, k) => [`${tmp}/${o.u}.png`, `視窗 ${k + 2}：${o.u}（${o.label}）`]),
  ]);
  for (const o of others) {
    await o.pg.locator('main').getByRole('heading', { level: 1 }).first().waitFor();
    (s as unknown as { page: typeof p }).page = o.pg;
    await s.step(`另一個瀏覽器視窗以 ${o.u} 登入，右上角顯示帳號與角色`, o.pg.locator('.topbar__username').locator('..'), undefined, {
      detail: `前面視窗的帳號都沒有登出，${o.u} 同時在專案「${PRJ}」中。`,
    });
  }
  // 排列圖：放進一個只顯示圖片的分頁後截圖，成為手冊的一步
  const sbs = fs.readFileSync(path.join(rawDir, 'P02-03-sbs.png')).toString('base64');
  const ip = await s.ctx.newPage();
  await ip.setViewportSize({ width: 1440, height: 900 });
  await ip.setContent(`<!doctype html><body style="margin:0;background:#1e293b;display:flex;align-items:center;justify-content:center;height:900px"><img id="sbs" style="max-width:1440px;max-height:900px;display:block" src="data:image/png;base64,${sbs}"></body>`);
  (s as unknown as { page: typeof p }).page = ip;
  await s.note('同一時刻三個視窗：pi01、md01、ra01', {
    detail: `三個瀏覽器視窗在同一時刻（${clock}，上方時間列）各截一張排在一起：pi01、md01、ra01 都在專案「${PRJ}」、都是登入狀態。`,
  });
  await ip.close();
  (s as unknown as { page: typeof p }).page = p;
  await p.reload();
  await p.waitForLoadState('networkidle').catch(() => undefined);
  await expect(p.locator('.topbar__username')).toHaveText('pi01');
  await s.step('回到第一個視窗按重新整理後，按左側選單「數據管理」', sideNav(p).getByRole('link', { name: '數據管理', exact: true }), 'click');
  await expect(p.getByRole('heading', { level: 1, name: '數據管理' })).toBeVisible();
  await p.waitForLoadState('networkidle').catch(() => undefined);
  await s.step('pi01 仍維持登入、可正常操作（右上角仍是 pi01）', p.locator('.topbar__username').locator('..'), undefined, {
    detail: 'md01、ra01 登入後，pi01 重新整理畫面仍是登入狀態，並可切換到「數據管理」頁。',
  });
  for (const o of others) await o.ctx.close();

  // 稽核紀錄：平台在登入、登出時自動記錄（類別「登入（login）」）
  await s.switchUser('admin01');
  await p.goto('/admin');
  await p.waitForLoadState('networkidle').catch(() => undefined);
  await s.step('admin01 按左側選單「稽核與審核」', sideNav(p).getByRole('link', { name: '稽核與審核', exact: true }), 'click');
  await maskSessions(p);
  const filter = p.getByRole('form', { name: '篩選稽核紀錄' });
  const cat = filter.getByLabel('類別');
  await selectStep(s, '「類別」選「登入（login）」', cat, { label: '登入（login）' }, {
    detail: '平台在使用者登入、登出時自動寫入稽核紀錄（動作 auth.login／auth.logout）。',
  });
  await filter.getByLabel('開始時間').fill(sinceLocal);
  await s.step(`「開始時間」填 ${sinceText}`, filter.getByLabel('開始時間'));
  await s.step('按「查詢」', filter.getByRole('button', { name: '查詢' }), 'click');
  const table = p.getByRole('table', { name: '稽核紀錄' });
  await expect(table.getByRole('rowheader', { name: 'pi01', exact: true }).first()).toBeVisible();
  await expect(table.getByRole('rowheader', { name: 'md01', exact: true }).first()).toBeVisible();
  await expect(table.getByRole('rowheader', { name: 'ra01', exact: true }).first()).toBeVisible();
  await s.step('清單列出 pi01、md01、ra01 的登入紀錄', table, undefined, {
    zoom: false,
    detail: `pi01、md01、ra01 各有登入時間在排列圖的時間（${clock}）之前的紀錄，表示當時三個帳號都已登入、同一時段都在線上；時間在之後的紀錄是之後的另一次登入（例如 admin01 本身）。「來源」為連線的 IP（本機開啟時為叢集內部位址，見本節說明），「內容」為瀏覽器。`,
  });
  const md = table.getByRole('row').filter({ has: p.getByRole('rowheader', { name: 'md01', exact: true }) }).first();
  await s.step('點 md01 那一列', md, 'click');
  const panel = p.getByRole('dialog', { name: '操作詳情' });
  await expect(panel.getByText('瀏覽器', { exact: true }).first()).toBeVisible();
  await p.waitForTimeout(500);
  await s.step('右側滑出「操作詳情」，顯示時間、操作者、瀏覽器與來源', panel, undefined, { zoom: false });
  await s.step('按面板右上「✕」關閉', panel.getByRole('button', { name: '關閉', exact: true }), 'click', {
    detail: '面板開著時後面的清單與篩選欄點不到，要先關閉。',
  });
  await expect(panel).toHaveCount(0);
  await fillStep(s, '「操作者」輸入 pi01', filter.getByLabel('操作者'), 'pi01');
  await s.step('按「查詢」', filter.getByRole('button', { name: '查詢' }), 'click');
  await p.waitForLoadState('networkidle').catch(() => undefined);
  await s.note('只列出 pi01 的登入紀錄');
  await s.finish();
});
