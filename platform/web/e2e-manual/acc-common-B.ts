import { expect, type Browser, type Page } from '@playwright/test';
import { useProject } from '../e2e-acceptance/helpers';
import { PROJECT_TABS, projectTab, userPage } from '../e2e-acceptance/ops';

// 招標逐點佐證 組 B（四、五）共用：ZZ素材_ 專案、合成資料位置、鏡頭外準備。
// 資料由 資料/zz素材/產生-B.py 產生（全部合成，DICOM UID 一律 2.25.<UUID>）。

export const MANUAL = '08-招標逐點';
const DATA = `${process.env.MANUAL_DATA || '/home/manager/fujen-prod/manual/資料'}/zz素材/B`;
export const B = {
  /** 主專案影像：12 個研究 ZZB0001–ZZB0012（CT／MR、M／F、CHEST／ABDOMEN／BRAIN） */
  dicom: `${DATA}/dicom-影像`,
  /** 四-1 批次匯入程式用 */
  cli: `${DATA}/dicom-批次匯入`,
  /** 四-6 Accession 清單用：ZZB0301–ZZB0306，清單只放 ZZB0301–ZZB0304 */
  allowDicom: `${DATA}/dicom-清單`,
  allowList: `${DATA}/Accession清單.txt`,
  /** 四-2／四-3 */
  fmt: `${DATA}/匯入格式`,
  /** 五-6 診斷結果 */
  diagAcc: `${DATA}/診斷結果-影像編號.csv`,
  diagPid: `${DATA}/診斷結果-病歷號.csv`,
  /** 四-5、四-8～12、五-4 結構式資料 */
  csv: `${DATA}/結構式-代謝風險.csv`,
  autoCT: `${process.env.MANUAL_DATA || '/home/manager/fujen-prod/manual/資料'}/自動標註CT`,
};

export const P_IMG = 'ZZ素材_影像';
export const P_IMPORT = 'ZZ素材_影像匯入';
export const P_ALLOW = 'ZZ素材_影像清單';
export const P_TAB = 'ZZ素材_結構式';
export const TAB_DS = 'ZZ素材_代謝風險';

export const MEMBERS: [string, string][] = [
  ['pi01', 'Principal Investigator'],
  ['md01', 'Medical Doctor'],
  ['ra01', 'Research Assistant'],
];

export const flat = (s: string) => s.replace(/\s+/g, ' ').trim();
const status = (page: Page, text: string | RegExp) => page.getByRole('status').filter({ hasText: text });

/** 鏡頭外：admin01 確保專案存在（recreate 時先刪除重建；只處理 ZZ素材_ 開頭）並加入成員 */
export async function ensureProject(browser: Browser, name: string, members = MEMBERS, recreate = false) {
  if (!name.startsWith('ZZ素材_')) throw new Error(`只能處理 ZZ素材_ 專案：${name}`);
  const { ctx, page } = await userPage(browser, 'admin01');
  await page.goto('/admin/projects');
  await page.waitForLoadState('networkidle').catch(() => undefined);
  const table = page.getByRole('table', { name: '專案列表' });
  await expect(table).toBeVisible();
  let exists = (await table.getByRole('link', { name, exact: true }).count()) > 0;
  if (exists && recreate) {
    await page.getByRole('button', { name: `刪除 ${name}`, exact: true }).click();
    await page.getByRole('dialog').getByRole('button', { name: '確認刪除' }).click();
    await expect(status(page, `已刪除專案「${name}」`)).toBeVisible();
    exists = false;
  }
  if (!exists) {
    const form = page.getByRole('form', { name: '新增專案' });
    await form.getByLabel('專案名稱（必填）').fill(name);
    await form.getByLabel('說明', { exact: true }).fill('招標逐點佐證用（合成資料）');
    const group = form.getByLabel('GPU 群組');
    const option = (await group.locator('option').allInnerTexts()).map((t) => t.trim()).find((t) => t.startsWith('gpu-shared'));
    if (option) await group.selectOption({ label: option });
    await form.getByRole('button', { name: '新增專案' }).click();
    await expect(status(page, `已新增專案「${name}」`)).toBeVisible();
  }
  await projectTab(page, name, PROJECT_TABS.members);
  const list = page.getByRole('table', { name: '目前的專案成員' });
  await expect(list).toBeVisible();
  await page.waitForLoadState('networkidle').catch(() => undefined);
  for (const [user, role] of members) {
    await expect(list.getByRole('rowheader').first().or(list.getByText('這個專案還沒有成員。'))).toBeVisible();
    if (await list.getByRole('rowheader', { name: user, exact: true }).count()) continue;
    const f = page.getByRole('form', { name: '設定專案成員' });
    const sel = f.getByLabel('帳號', { exact: true });
    const label = (await sel.locator('option').allInnerTexts()).map((s) => s.trim()).find((t) => t === user || t.startsWith(`${user}（`));
    await sel.selectOption({ label: label! });
    await f.getByLabel('角色', { exact: true }).selectOption({ label: role });
    await f.getByRole('button', { name: '加入專案', exact: true }).click();
    await expect(status(page, `已將「${user}」設定為`)).toBeVisible();
  }
  await ctx.close();
}

/** 鏡頭外：user 把 DICOM 資料夾上傳到專案（重複的略過） */
export async function uploadDicomB(browser: Browser, user: string, project: string, dir: string) {
  const u = await userPage(browser, user);
  await useProject(u.page, project);
  await u.page.goto('/data/imaging/import');
  const form = u.page.getByRole('form', { name: '從電腦上傳' });
  await form.getByRole('checkbox', { name: '選擇整個資料夾（保留資料夾路徑）' }).check();
  await form.locator('input[type=file]').setInputFiles(dir);
  await form.getByRole('button', { name: /^上傳到「/ }).click();
  const r = form.getByRole('region', { name: 'DICOM 匯入結果' });
  await expect(r).toContainText(/新增 \d+、重複 \d+、失敗 \d+/, { timeout: 5 * 60_000 });
  console.log(`[B] 上傳 ${dir} → ${project}：${flat(await r.innerText()).slice(0, 120)}`);
  await u.ctx.close();
}

// ---------- 批次匯入程式（platform/tools/importer）：本機終端機執行，輸出存成 evidence C 檔 ----------
import { execSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import type { BrowserContext } from '@playwright/test';

export const EVIDENCE = '/home/manager/fujen-prod/manual/evidence';
const IMPORTER = `${os.homedir()}/fujen-hospital/platform/tools/importer`;
const WORK = () => process.env.MANUAL_OUT || '/tmp';
const IENV = () => ({
  ...process.env,
  PATH: `${os.homedir()}/.local/bin:${process.env.PATH}`,
  PYTHONPATH: IMPORTER,
  PYTHONDONTWRITEBYTECODE: '1',
  PYTHONUNBUFFERED: '1',
  GATEWAY_URL: 'https://192.168.1.97',
  KEYCLOAK_URL: 'https://192.168.1.97:9443',
  HTTPS_PROXY: process.env.PW_PROXY || '',
  SSL_CERT_FILE: `${os.homedir()}/fujen-prod/tls/ai-platform-internal-ca.crt`,
  IMPORTER_TOKEN_FILE: `${WORK()}/importer-token.json`,
});
export const IMP = 'uv run -q --offline --no-project --with httpx python -m importer';
export const IMP_ENV_SHOWN = () => [
  `export PYTHONPATH=${IMPORTER}   # 匯入程式所在資料夾`,
  'export GATEWAY_URL=https://192.168.1.97 KEYCLOAK_URL=https://192.168.1.97:9443',
  'export SSL_CERT_FILE=~/fujen-prod/tls/ai-platform-internal-ca.crt   # 平台內部 CA',
  ...(process.env.PW_PROXY ? [`export HTTPS_PROXY=${process.env.PW_PROXY}   # 主機 IP 暫時不是 .97，經本機 proxy 連 .97`] : []),
  'export IMPORTER_TOKEN_FILE=<暫存資料夾>/importer-token.json',
];
export interface Cmd { cmd: string; out: string; code: number }
export const evHeader = () =>
  `# 主機 ${os.hostname()}（shell，帳號 ${os.userInfo().username}）  時間 ${new Date().toLocaleString('zh-TW', { timeZone: 'Asia/Taipei', hour12: false })}\n`;

export function sh(cmd: string, env: NodeJS.ProcessEnv = IENV()): Cmd {
  fs.mkdirSync(WORK(), { recursive: true });
  try {
    return { cmd, out: execSync(cmd, { cwd: WORK(), env, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'], shell: '/bin/bash' }), code: 0 };
  } catch (e) {
    const err = e as { stdout?: string; stderr?: string; status?: number };
    return { cmd, out: `${err.stdout ?? ''}${err.stderr ?? ''}`, code: err.status ?? 1 };
  }
}
export function saveEvidence(sec: string, file: string, cmds: Cmd[], pre: string[] = IMP_ENV_SHOWN()) {
  const dir = `${EVIDENCE}/${sec}`;
  fs.mkdirSync(dir, { recursive: true });
  const body = cmds.map((c) => `$ ${c.cmd}\n${c.out}${c.out.endsWith('\n') ? '' : '\n'}（結束碼 ${c.code}）\n`).join('\n');
  fs.writeFileSync(`${dir}/${file}`, `${evHeader()}${pre.join('\n')}${pre.length ? '\n\n' : ''}${body}`);
}

/** device-code 登入（在 ctx 已登入平台的瀏覽器核准），執行 fn，最後 logout。回傳完整紀錄（代碼遮成 ***）。 */
export async function withImporter(ctx: BrowserContext, fn: (run: (args: string) => Cmd) => Promise<void> | void): Promise<Cmd[]> {
  fs.mkdirSync(WORK(), { recursive: true });
  const env = IENV();
  const login = spawn('/bin/bash', ['-c', `${IMP} login`], { cwd: WORK(), env });
  let out = '';
  login.stdout.on('data', (d) => (out += d));
  login.stderr.on('data', (d) => (out += d));
  const exited = new Promise<number>((r) => login.on('exit', (c) => r(c ?? 1)));
  const re = /請用瀏覽器開啟 (\S+?)，輸入代碼 (\S+) /;
  for (let i = 0; i < 120 && !re.test(out); i++) await new Promise((r) => setTimeout(r, 500));
  const m = re.exec(out);
  if (!m) throw new Error(`importer login 沒有印出網址：${out}`);
  const page = await ctx.newPage();
  await page.goto(m[1]);
  await page.waitForLoadState('networkidle').catch(() => undefined);
  const yes = page.getByRole('button', { name: /^(Yes|是|同意|允許|確認|Grant)/i });
  if (await yes.count()) await yes.first().click();
  await page.waitForLoadState('networkidle').catch(() => undefined);
  await page.close();
  const code = await exited;
  const log: Cmd[] = [{
    cmd: `${IMP} login`,
    out: `${out.split(m[2]).join('***').replace(/user_code=[^\s，]+/g, 'user_code=***')}（在瀏覽器以平台帳號開啟上述網址並核准；代碼已遮成 ***）\n`,
    code,
  }];
  if (code !== 0) throw new Error(`importer login 失敗：${out}`);
  try {
    await fn((args) => {
      const c = sh(`${IMP} ${args}`, env);
      log.push(c);
      return c;
    });
  } finally {
    log.push(sh(`${IMP} logout`, env));
  }
  return log;
}

/** 從「數據管理」影像清單開啟某個研究的標註工作台（鏡頭前：兩步） */
export async function openWorkbench(s: import('./kit').Scenario, acc: string) {
  const p = s.page;
  const { SIDE: S, sideNav: nav } = await import('../e2e-acceptance/helpers');
  await s.step('按左側選單的「數據管理」', nav(p).getByRole('link', { name: S.data, exact: true }), 'click');
  const list = p.getByRole('table', { name: '影像清單' });
  await expect(list.locator('tbody tr').first()).toBeVisible({ timeout: 30_000 });
  const link = list.getByRole('link', { name: `開始標註 ${acc}` });
  if (!(await link.count())) {
    // 不在第一頁時：用 Study Description 以外的方式找不到，改直接搜尋影像編號所在列
    throw new Error(`影像清單找不到 ${acc}`);
  }
  await s.step(`在 ${acc} 這列按「開始標註」`, link, 'click');
  const vp = p.getByTestId('viewport').first();
  await s.wait('等待影像載入', () => expect(vp).toHaveAttribute('data-ready', '1', { timeout: 60_000 }), { manual: false });
  await p.waitForTimeout(500);
  return vp;
}
