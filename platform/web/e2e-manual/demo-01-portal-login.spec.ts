import fs from 'node:fs';
import path from 'node:path';
import { expect, test } from '@playwright/test';
import { sideNav } from '../e2e-acceptance/helpers';
import { startScenario, type Scenario } from './kit';

// 演示影片 01　平台入口與登入（A-01、A-02）：admin01、pi01。
// 桌面「AI 平台入口」無法用 Playwright 點兩下，改用瀏覽器開同一個 HTML 檔（桌面捷徑 Exec＝xdg-open 這個檔）。
// 入口頁的「開啟」連結是 target=_blank（另開分頁）；錄影只跟一個分頁，所以點之前在鏡頭外拿掉 target，在同一分頁開啟。

export const SUBS = [
  { zh: '點兩下桌面的「AI 平台入口」，就能看到平台所有的服務入口。', en: 'Double-click "AI Platform Portal" on the desktop to see every entry point of the platform.' },
  { zh: '「平台網頁」是主要的操作介面。', en: 'The web app is the main interface.' },
  { zh: '「登入服務」是帳號登入與修改密碼的入口。', en: 'The sign-in service is where accounts sign in and change passwords.' },
  { zh: '「OHIF」用來檢視醫療影像。', en: 'OHIF is the medical image viewer.' },
  { zh: '「Grafana」用來監控系統。', en: 'Grafana is for system monitoring.' },
  { zh: '按「平台網頁」的「開啟」，進入平台。', en: 'Click "Open" next to the web app to enter the platform.' },
  { zh: '所有人都用院內帳號登入，', en: 'Everyone signs in with a hospital account,' },
  { zh: '帳號由平台管理員建立。', en: 'created by the platform administrator.' },
  { zh: '管理員一登入就能看到平台各項服務和 GPU 的狀態。', en: 'Administrators see the status of all services and GPUs right after signing in.' },
  { zh: '按「登出」，改用王醫師的帳號 pi01 登入。', en: 'Sign out, then sign in as Dr. Wang (pi01).' },
  { zh: '研究人員登入後，只會看到自己有權限的專案和功能。', en: 'Researchers only see the projects and features they are allowed to use.' },
  { zh: '介面支援 Chrome 和 Edge，畫面大小改變時版面會自動調整。', en: 'The interface supports Chrome and Edge and adapts to different screen sizes.' },
];
const C = SUBS.map((x) => x.zh);
// 研究專案名稱：正式錄影「肝癌 TACE 預後研究」；smoke 由 DEMO_PROJECT 指定（各鏈各用一個）
const PROJECT = process.env.DEMO_PROJECT || '肝癌 TACE 預後研究';
const SMOKE = process.env.DEMO_SMOKE === '1';

const PORTAL = fs.existsSync('/home/manager/Desktop/AI平台入口.html')
  ? '/home/manager/Desktop/AI平台入口.html'
  : path.resolve(process.cwd(), '../../docs/delivery/AI平台入口.html');

function pw(role: string) {
  const env = Object.fromEntries((process.env.KIT_PASSWORDS ?? '').split(',').filter(Boolean).map((kv) => [kv.slice(0, kv.indexOf('=')), kv.slice(kv.indexOf('=') + 1)]));
  return env[role] ?? (role === 'admin01' ? 'Admin01-dev!' : 'Dev-Passw0rd!');
}

/** 鏡頭前登入：「前往登入」→ 帳號 → 密碼（鏡頭外填）→「登入」 */
async function loginOnCamera(s: Scenario, role: string, capGo: string, capUser: string, capDone?: string) {
  const p = s.page;
  await s.step(capGo, p.getByRole('button', { name: /登入/ }).first(), 'click');
  await p.locator('#username').waitFor();
  await s.step(capUser, p.locator('#username'), { fill: role });
  await p.locator('#password').fill(pw(role));
  if (capDone) await s.step(capDone, p.locator('#kc-login'), 'click');
  else await p.locator('#kc-login').click();
  await expect(p.locator('.topbar__username')).toHaveText(role, { timeout: 20_000 });
  await p.waitForLoadState('networkidle').catch(() => undefined);
  s.opts.role = role;
}

test('demo-01 平台入口與登入', async ({ browser }) => {
  test.setTimeout(6 * 60_000);
  const s = await startScenario(browser, { id: 'demo-01', title: '平台入口與登入', role: 'admin01', manual: 'demo', login: false });
  const p = s.page;
  s.section('目的', '從桌面的「AI 平台入口」找到平台各項服務，並登入平台。');

  await p.goto(`file://${PORTAL}`);
  await expect(p.getByRole('heading', { level: 1, name: /AI 模型開發管理平台/ })).toBeVisible();
  await s.note(C[0], { hold: 1500 });
  const card = (name: RegExp) => p.locator('li.entry').filter({ has: p.getByRole('heading', { level: 3, name }) });
  await s.step(C[1], card(/^平台網頁/));
  await s.step(C[2], card(/Keycloak/));
  await s.step(C[3], card(/OHIF/));
  await s.step(C[4], card(/Grafana/));
  await p.evaluate(() => window.scrollTo(0, 0));

  // 鏡頭外：拿掉 target=_blank，讓平台網頁在同一個分頁開啟
  const open = card(/^平台網頁/).getByRole('link', { name: '開啟' });
  await open.evaluate((a) => a.removeAttribute('target'));
  await s.step(C[5], open, 'click');
  await p.waitForLoadState('networkidle').catch(() => undefined);
  await expect(p.getByRole('button', { name: '前往登入' })).toBeVisible({ timeout: 30_000 });

  await loginOnCamera(s, 'admin01', C[6], C[7]);
  if (!/\/admin/.test(p.url())) {
    // admin01 登入後不在管理後台時（例如停在研究區），由側欄進入
    await sideNav(p).getByRole('link', { name: '管理後台' }).click().catch(() => p.goto('/admin'));
  }
  const status = p.getByRole('region', { name: '系統狀態' });
  await expect(status).toBeVisible({ timeout: 30_000 });
  // 系統狀態列出運算伺服器、GPU 實體卡與區塊、API Gateway、平台服務，以及各服務的狀態（smoke G1-04）
  await expect(status.getByRole('list', { name: '服務狀態' })).toBeVisible({ timeout: 30_000 });
  await s.step(C[8], status, undefined, { settle: 1500 });

  await s.step(C[9], p.getByRole('button', { name: '登出' }), 'click');
  await expect(p.getByRole('button', { name: '前往登入' })).toBeVisible({ timeout: 30_000 });
  await p.getByRole('button', { name: '前往登入' }).click();
  await p.locator('#username').fill('pi01');
  await p.locator('#password').fill(pw('pi01'));
  await p.locator('#kc-login').click();
  await expect(p.locator('.topbar__username')).toHaveText('pi01', { timeout: 20_000 });
  await p.waitForLoadState('networkidle').catch(() => undefined);
  s.opts.role = 'pi01';
  // 鏡頭外：王醫師停在自己的肝癌研究專案（他還有別的測試專案；smoke G1-05）
  const switcher = p.locator('#project-switcher');
  if ((await switcher.count()) && (await switcher.locator('option').filter({ hasText: new RegExp(`^\\s*${PROJECT.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*$`) }).count())) {
    if ((await switcher.locator('option:checked').innerText()).trim() !== PROJECT) {
      await switcher.selectOption({ label: PROJECT });
      await p.waitForLoadState('networkidle').catch(() => undefined);
    }
  } else {
    console.log(`[demo-01] pi01 的專案清單沒有「${PROJECT}」，停在預設專案`);
  }
  await s.step(C[10], sideNav(p), undefined, { zoom: false, settle: 1500 });

  // 響應式：縮小寬度再還原
  await s.wait(C[11], async () => {
    for (const w of SMOKE ? [820] : [1280, 1100, 960, 820]) {
      await p.setViewportSize({ width: w, height: 900 });
      await p.waitForTimeout(SMOKE ? 200 : 700);
    }
    await p.waitForTimeout(SMOKE ? 200 : 1500);
  });
  await p.setViewportSize({ width: 1440, height: 900 });
  await p.waitForTimeout(800);

  s.section('完成後的樣子', '管理員看到管理後台的系統狀態；研究人員看到自己有權限的專案與功能。');
  await s.finish();
});
