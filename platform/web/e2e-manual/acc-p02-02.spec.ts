import { before } from './acc-common-A1R6';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, test, type BrowserContext, type Page } from '@playwright/test';
// 用 playwright-core 的 chromium：不套 playwright.manual.config.ts 的 use 預設（viewport、deviceScaleFactor、錄影、--no-sandbox）
import { chromium } from 'playwright-core';
import { login as kcLogin, useProject } from '../e2e-acceptance/helpers';
import { MANUAL } from './acc-common-A';
import { PRJ_DEMO } from './acc-common-A1R3';
import { ROOT, Scenario } from './kit';

// 招標二-2：瀏覽器。在主機桌面（DISPLAY :1）開真的 Google Chrome 與 Microsoft Edge 視窗（有頭、各用一個全新的暫時設定目錄），
// 截圖直接擷取瀏覽器視窗（含分頁列、網址列、視窗按鈕），不合成外框；版本頁截到「命令列」那一列之前（不塗白）。
// 錄影：acc-winrec-A1.py 逐格擷取同一個瀏覽器視窗（含網址列），存 輸出/影片/原始/P02-02.webm。
const BROWSERS = [
  { channel: 'chrome', bin: 'google-chrome', name: 'Google Chrome', version: 'chrome://version' },
  { channel: 'msedge', bin: 'microsoft-edge', name: 'Microsoft Edge', version: 'edge://version' },
] as const;
const DISPLAY = process.env.GRAB_DISPLAY || ':1';
const HERE = path.resolve('e2e-manual');
const GRAB = path.join(HERE, 'acc-grabwin-C.py'); // 組 C 的視窗擷取程式（只呼叫、不修改）
const REC = path.join(HERE, 'acc-winrec-A1.py');
const pyEnv = { ...process.env, DISPLAY };
const pad2 = (n: number) => String(n).padStart(2, '0');

/** 擷取瀏覽器視窗：有紅框（手冊圖）、無紅框（原圖）；cropAtPageY 給頁面內 y 時，裁到那條線（保留上方分頁列與網址列） */
async function winShot(s: Scenario, p: Page, cls: string, caption: string,
  o: { detail?: string; mark?: { x: number; y: number; w: number; h: number }; cropAtPageY?: number; measure?: () => Promise<{ mark: { x: number; y: number; w: number; h: number }; cropAtPageY: number }> } = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'zz-a1-grab-'));
  await p.bringToFront();
  await p.mouse.move(2, 400);
  await p.waitForTimeout(1200);
  if (o.measure) Object.assign(o, await o.measure()); // 版面穩定後才量紅框與裁切位置
  // 視窗擷取和頁面可視區比對；視窗還沒重畫（畫面和頁面對不上）就等一下再擷取
  for (let i = 0; ; i++) {
    execFileSync('python3', [GRAB, cls, `${tmp}/b.png`], { env: pyEnv });
    await p.screenshot({ path: `${tmp}/c.png` }); // 頁面可視區，用來找出它在視窗擷取圖中的位置
    const d = Number(execFileSync('python3', ['-c', `
import sys
from PIL import Image, ImageChops, ImageStat
B = Image.open(sys.argv[1]).convert('L'); C = Image.open(sys.argv[2]).convert('L')
w = min(B.width, C.width) - 20
ref = C.crop((0, 0, w, 260))
print(min(sum(ImageStat.Stat(ImageChops.difference(B.crop((0, o, w, o + 260)), ref)).mean) for o in range(40, 140)))
`, `${tmp}/b.png`, `${tmp}/c.png`], { encoding: 'utf8' }).trim());
    if (d < 6 || i >= 8) { if (d >= 6) console.warn(`[P02-02] 視窗擷取與頁面差異 ${d}`); break; }
    await p.mouse.move(10 + i, 420);
    await p.waitForTimeout(1500);
  }
  await s.note(caption, { detail: o.detail });
  const n = (s as unknown as { shots: number }).shots;
  const name = `P02-02-${pad2(n)}`;
  const img = path.join(ROOT, '手冊/img', MANUAL, `${name}.jpg`);
  const raw = path.join(ROOT, '手冊/raw', MANUAL, `${name}.png`);
  const inner = await p.evaluate(() => window.innerHeight);
  execFileSync('python3', ['-c', `
import sys
from PIL import Image
from PIL import ImageDraw
import json
from PIL import ImageChops, ImageStat
b, img, raw, inner, crop, mark, c = sys.argv[1:8]
B = Image.open(b).convert('RGB')
A = B.copy()
C = Image.open(c).convert('RGB')
w = min(B.width, C.width) - 20
ref = C.crop((0, 0, w, 260)).convert('L')
best = None
for off in range(40, 140):
    d = sum(ImageStat.Stat(ImageChops.difference(B.crop((0, off, w, off + 260)).convert('L'), ref)).mean)
    if best is None or d < best[0]:
        best = (d, off)
top = best[1]
if crop != '':
    # 在預估位置附近找一條整列空白（文字行之間的空隙），從那裡裁切，避免切到下一列的字
    est = top + int(float(crop))
    m = json.loads(mark) if mark else {'x': 0, 'w': B.width}
    x0, x1 = int(m['x']), int(m['x'] + m['w'])
    G = B.convert('L')
    def blank(y):
        return min(G.crop((x0, y, x1, y + 1)).getdata()) > 235
    runs, y = [], est - 10
    while y < est + 14:
        if blank(y):
            y0 = y
            while y < est + 30 and blank(y): y += 1
            runs.append((y0, y))
        y += 1
    if runs:
        y0, y1 = min(runs, key=lambda r: abs((r[0] + r[1]) / 2 - est))
        cut = (y0 + y1) // 2
    else:
        cut = est
    crop = str(cut - top)
if mark:
    m = json.loads(mark)
    bottom = top + int(crop) - 2 if crop != '' else top + m['y'] + m['h'] + 5
    ImageDraw.Draw(A).rounded_rectangle((m['x'] - 5, top + m['y'] - 5, m['x'] + m['w'] + 5, bottom), radius=8, outline=(229, 57, 53), width=3)
if crop != '':
    h = top + int(float(crop))
    A, B = A.crop((0, 0, A.width, h)), B.crop((0, 0, B.width, h))
A.save(img, quality=85)
if raw: B.save(raw)
print(img, A.size, 'top', top)
`, `${tmp}/b.png`, img, process.env.RAW_SHOTS ? raw : '', String(inner), o.cropAtPageY === undefined ? '' : String(o.cropAtPageY), o.mark ? JSON.stringify(o.mark) : '', `${tmp}/c.png`], { env: pyEnv, stdio: 'inherit' });
  fs.rmSync(tmp, { recursive: true, force: true });
}

test('P02-02 以 Google Chrome 與 Microsoft Edge 開啟平台', async () => {
  test.setTimeout(8 * 60_000);
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'zz-a1-p0202-'));
  const stop = path.join(work, 'stop');
  const video = path.join(ROOT, '影片/原始/P02-02.webm');
  fs.mkdirSync(path.dirname(video), { recursive: true });
  const versions = BROWSERS.map((b) => execFileSync(b.bin, ['--version'], { encoding: 'utf8' }).trim());
  const rec = spawn('python3', [REC, video, stop, ...BROWSERS.map((b) => `ZZA1${b.channel}`)], { env: pyEnv, stdio: 'inherit' });
  const recDone = new Promise((r) => rec.on('exit', r));
  let s: Scenario | null = null;
  const ctxs: BrowserContext[] = [];
  try {
    for (const x of BROWSERS) {
      const cls = `ZZA1${x.channel}`;
      // 每個瀏覽器一個全新的暫時設定目錄（不沿用主機使用者的設定與登入狀態）
      const ud = fs.mkdtempSync(path.join(work, `${x.channel}-`));
      fs.mkdirSync(path.join(ud, 'Default'), { recursive: true });
      fs.writeFileSync(path.join(ud, 'Default', 'Preferences'), JSON.stringify({ credentials_enable_service: false, profile: { password_manager_enabled: false } }));
      const ctx = await chromium.launchPersistentContext(ud, {
        channel: x.channel,
        headless: false,
        chromiumSandbox: true,
        ignoreDefaultArgs: ['--enable-automation'],
        args: [`--class=${cls}`, '--window-position=0,0', '--window-size=1440,1000', '--disable-features=Translate,TranslateUI', '--no-first-run', '--no-default-browser-check'],
        viewport: null,
        deviceScaleFactor: undefined, // 覆蓋 config 的預設（viewport: null 時不可設）
        isMobile: undefined,
        hasTouch: undefined,
        ignoreHTTPSErrors: true,
        locale: 'zh-TW',
        timezoneId: 'Asia/Taipei',
        baseURL: process.env.WEB_URL,
        env: { ...process.env, DISPLAY, LANGUAGE: 'zh_TW:zh', LANG: 'zh_TW.UTF-8' },
      });
      ctxs.push(ctx);
      const p = ctx.pages()[0] ?? (await ctx.newPage());
      fs.rmSync(`${stop}.ctl`, { force: true }); // 錄影回到即時畫面
      for (const extra of ctx.pages()) if (extra !== p) await extra.close();
      if (!s) {
        s = new Scenario(ctx, p, { id: 'P02-02', title: '以 Google Chrome 與 Microsoft Edge 開啟平台', role: 'pi01', manual: MANUAL, video: false });
        s.markVideoStart();
        before(s, [
          '使用 Windows 版 Google Chrome 或 Microsoft Edge（目前穩定版）；兩種瀏覽器各做一次。',
          '以 **pi01** 登入（登入方式見前面「登入平台」）；頂端「目前專案」選 **ZZ素材_建模**。',
        ]);
        s.section('說明', [
          `截圖與錄影是在平台主機（Ubuntu 24.04）桌面上開啟的 ${versions.join('、')} 視窗，各用一個全新的暫時設定目錄（不沿用既有設定與登入狀態），以平台網址 https://192.168.1.97 開啟；截圖直接擷取瀏覽器視窗，含分頁列與網址列。`,
          '依契約附件冊第 3 節，驗收使用 Windows 版 Google Chrome 與 Windows 版 Microsoft Edge（當時穩定版）；本頁截圖環境為主機的 Linux 版。',
          '網址列標示「不安全」：目前平台使用自簽憑證，截圖用的暫時設定目錄沒有匯入該憑證。',
        ].join('\n\n'));
      } else {
        (s as unknown as { page: Page }).page = p;
      }
      // 1) 開平台網址
      await p.goto('/');
      await p.waitForLoadState('networkidle').catch(() => undefined);
      await expect(p.getByRole('button', { name: '登入' })).toBeVisible();
      await winShot(s, p, cls, `以 ${x.name} 開啟平台網址 https://192.168.1.97`, {
        detail: `${x.name} 視窗：平台登入頁。`,
      });
      // 2) 登入（錄影中看得到；密碼欄為遮蔽）並切到示範專案
      await kcLogin(p, 'pi01');
      await useProject(p, PRJ_DEMO);
      await p.goto('/');
      await p.waitForLoadState('networkidle').catch(() => undefined);
      await expect(p.locator('.topbar__username')).toHaveText('pi01');
      await p.waitForTimeout(1500);
      // 平台頁面沒有橫向捲軸（頁面寬度不超過視窗可視寬度）
      const sw = await p.evaluate(() => ({ inner: window.innerWidth, client: document.documentElement.clientWidth, scroll: document.documentElement.scrollWidth }));
      console.log(`[P02-02] ${x.name} 寬度`, JSON.stringify(sw));
      expect(sw.scroll).toBeLessThanOrEqual(sw.client);
      await winShot(s, p, cls, `${x.name}：pi01 登入後的專案首頁`, {
        detail: `網址列為 https://192.168.1.97/，頂端「目前專案」為 ${PRJ_DEMO}，右上角為帳號與角色；視窗寬約 ${sw.inner} px，頁面沒有橫向捲軸。`,
      });
      // 3) 版本頁：紅框框住上半部，截到「命令列」那一列之前。錄影在版本頁期間停在上一格，截好後改放裁切後的版本圖（不錄到命令列與暫存路徑）
      fs.writeFileSync(`${stop}.ctl`, 'freeze');
      await p.waitForTimeout(400);
      await p.goto(x.version);
      await p.waitForTimeout(1500);
      const ver = (await p.locator('#version').innerText().catch(() => '')).trim();
      const measure = async () => { const geo = await p.evaluate(() => {
        // 上半部＝第一列到「使用者代理程式」那一列（含）；其下的命令列、路徑不截
        const rows = Array.from(document.querySelectorAll('#inner tr, table tr')) as HTMLElement[];
        const ua = (document.querySelector('#useragent')?.closest('tr') as HTMLElement | null) ?? rows.find((r) => /User Agent|使用者代理程式/.test(r.innerText) && r.querySelectorAll('tr').length === 0) ?? null;
        const first = (document.querySelector('#version')?.closest('tr') as HTMLElement | null) ?? rows[0];
        const f = first.getBoundingClientRect();
        const u = ua ? ua.getBoundingClientRect() : { bottom: f.bottom + 100 };
        return { top: f.top, cut: u.bottom, left: f.left, width: f.width };
      });
      console.log(`[P02-02] ${x.name}`, JSON.stringify(geo));
      return {
        mark: { x: Math.max(8, geo.left - 4), y: Math.max(6, geo.top - 4), w: Math.min(1380, geo.width + 8), h: geo.cut - geo.top },
        cropAtPageY: Math.round(geo.cut),
      }; };
      console.log(`[P02-02] ${x.name} ${ver}`);
      await winShot(s, p, cls, `網址列輸入 ${x.version} 查看 ${x.name} 版本`, {
        detail: `版本頁上半部：瀏覽器名稱與版本（${ver}）、作業系統、JavaScript 引擎與使用者代理程式。截圖只取到「命令列」那一列之前（以下為執行環境的路徑資訊）。`,
        measure,
      });
      const n = (s as unknown as { shots: number }).shots;
      fs.writeFileSync(`${stop}.ctl`, path.join(ROOT, '手冊/img', MANUAL, `P02-02-${pad2(n)}.jpg`));
      await p.waitForTimeout(4000);
      if (x !== BROWSERS[BROWSERS.length - 1]) await ctx.close();
    }
    await s!.finish();
  } finally {
    for (const c of ctxs) await c.close().catch(() => undefined);
    fs.writeFileSync(stop, '1');
    await recDone;
    fs.rmSync(work, { recursive: true, force: true });
  }
});
