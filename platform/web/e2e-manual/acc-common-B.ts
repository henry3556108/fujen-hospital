import { expect, type Browser, type Page } from '@playwright/test';
import { useProject } from '../e2e-acceptance/helpers';
import { PROJECT_TABS, projectTab, userPage } from '../e2e-acceptance/ops';
import { uploadPanel } from './img-common';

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

/** 鏡頭外：admin01 確保專案存在（recreate 時先刪除重建；只處理 ZZ素材_ 開頭）並加入成員。
 *  2026-12-17：專案清單改成分頁、新增表單改成右側滑出面板，鏡頭外改走管理 API（與畫面上「新增專案」「專案成員」同一組 API）。 */
export async function ensureProject(browser: Browser, name: string, members = MEMBERS, recreate = false) {
  if (!name.startsWith('ZZ素材_')) throw new Error(`只能處理 ZZ素材_ 專案：${name}`);
  const { ctx, page } = await userPage(browser, 'admin01');
  await page.goto('/admin/projects');
  await page.waitForLoadState('networkidle').catch(() => undefined);
  const list = async () => ((await pageFetch(page, 'GET', '/api/admin/projects')).body ?? []) as { id: number; name: string }[];
  let proj = (await list()).find((x) => x.name === name);
  if (proj && recreate) {
    const r = await pageFetch(page, 'DELETE', `/api/admin/projects/${proj.id}`);
    console.log(`[B] 刪除專案 ${name}：HTTP ${r.status}`);
    expect(r.status).toBeLessThan(300);
    proj = undefined;
  }
  if (!proj) {
    const groups = ((await pageFetch(page, 'GET', '/api/admin/gpu-groups')).body ?? []) as { name: string; pool: string }[];
    const g = groups.find((x) => x.name.startsWith('gpu-shared')) ?? groups.find((x) => x.pool === 'gpu-shared');
    const r = await pageFetch(page, 'POST', '/api/admin/projects', {
      name, description: '招標逐點佐證用（合成資料）', gpu_group: g?.name ?? null, accession_numbers: [],
    });
    console.log(`[B] 新增專案 ${name}：HTTP ${r.status}`);
    expect(r.status, JSON.stringify(r.body)).toBeLessThan(300);
    proj = r.body as { id: number; name: string };
  }
  const users = ((await pageFetch(page, 'GET', '/api/admin/users')).body ?? []) as { id: number; username: string }[];
  const cur = ((await pageFetch(page, 'GET', `/api/admin/projects/${proj!.id}/members`)).body ?? []) as { username: string }[];
  for (const [user, role] of members) {
    if (cur.some((m) => m.username === user)) continue;
    const u = users.find((x) => x.username === user);
    if (!u) throw new Error(`找不到帳號 ${user}`);
    const r = await pageFetch(page, 'PUT', `/api/admin/projects/${proj!.id}/members/${u.id}`, { role: role.toLowerCase().replace(/ /g, '_') });
    console.log(`[B] ${name} 加入成員 ${user}（${role}）：HTTP ${r.status}`);
    expect(r.status, JSON.stringify(r.body)).toBeLessThan(300);
  }
  await ctx.close();
}

/** 鏡頭外：user 把 DICOM 資料夾上傳到專案（重複的略過） */
export async function uploadDicomB(browser: Browser, user: string, project: string, dir: string) {
  const u = await userPage(browser, user);
  await useProject(u.page, project);
  await u.page.goto('/data/imaging/import');
  const r = await uploadPanel(u.page.getByRole('form', { name: '從電腦上傳' }), { folders: [dir] });
  console.log(`[B] 上傳 ${dir} → ${project}：${r.slice(0, 120)}`);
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
  // 20261204c 起網址單獨一行（「請用瀏覽器開啟下列網址：」換行、網址、換行「輸入代碼 X 完成登入。」）；舊格式同一行用全形逗號隔開
  const re = /請用瀏覽器開啟(?:下列網址：)?\s*(\S+?)[，\s]+輸入代碼 (\S+) /;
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

// ---------- 2026-12-03 重拍用：瀏覽器內呼叫 API、API 存取權杖（不落地）、新 UID 合成 DICOM、docker 執行批次匯入程式 ----------
import type { Page as PPage } from '@playwright/test';

/** 用網頁目前登入者的身分呼叫平台 API（權杖留在瀏覽器裡，不印出） */
export async function pageFetch(page: PPage, method: string, url: string, body?: unknown) {
  return page.evaluate(
    async ({ method, url, body }) => {
      const key = Object.keys(sessionStorage).find((k) => k.startsWith('oidc.user:'));
      const tok = key ? JSON.parse(sessionStorage.getItem(key)!).access_token : null;
      const r = await fetch(url, {
        method,
        headers: { Authorization: `Bearer ${tok}`, 'Content-Type': 'application/json' },
        body: body ? JSON.stringify(body) : undefined,
      });
      const text = await r.text();
      let parsed: unknown = text;
      try { parsed = JSON.parse(text); } catch { /* 非 JSON */ }
      return { status: r.status, body: parsed as any };
    },
    { method, url, body },
  );
}
/** 網頁登入者的存取權杖（只交給子程序環境變數，不寫檔、不印） */
export async function pageBearer(page: PPage): Promise<string> {
  return page.evaluate(() => {
    const key = Object.keys(sessionStorage).find((k) => k.startsWith('oidc.user:'));
    return key ? JSON.parse(sessionStorage.getItem(key)!).access_token : '';
  });
}
export async function projectIdOf(page: PPage, name: string): Promise<number> {
  const me = await pageFetch(page, 'GET', '/api/me');
  const hit = (me.body.projects as { id: number; name: string }[]).find((x) => x.name === name);
  if (!hit) throw new Error(`帳號不在專案 ${name}`);
  return hit.id;
}

/**
 * 「API 存取權杖」頁按「產生權杖」時，攔下 API 回應：完整權杖只留在記憶體，畫面上改顯示遮蔽字樣（截圖、錄影都不會出現權杖）。
 * 回傳取值函式：{ raw, id }。
 */
export async function maskNewToken(page: PPage) {
  const got: { raw?: string; id?: number } = {};
  await page.route('**/api/me/api-tokens', async (route) => {
    if (route.request().method() !== 'POST') return route.fallback();
    const res = await route.fetch();
    const json = await res.json();
    if (json?.token) {
      got.raw = json.token;
      got.id = json.api_token?.id;
      json.token = 'fjp_********（手冊截圖已遮蔽）';
    }
    await route.fulfill({ response: res, json });
  });
  return () => got;
}

export const GEN_B2 = '/home/manager/fujen-prod/manual/資料/zz素材/產生-B2.py';
/** 產生新 UID（2.25.<uuid4>）的合成 DICOM 研究 */
export function genDicom(out: string, acc: string, n: number, desc = 'CHEST CT', date = '20261203', pid = ''): Cmd {
  return sh(`uv run -q --no-project --with pydicom --with numpy python ${GEN_B2} dicom '${out}' ${acc} ${n} '${desc}' ${date} ${pid}`, process.env);
}
/** HHMMSS（台北時間），用在合成 Accession Number 後綴，重跑不撞號 */
export const hhmm = () => new Date().toLocaleString('sv-SE', { timeZone: 'Asia/Taipei' }).slice(11, 19).replace(/:/g, '');

/** 用 docker python:3.12-slim 執行批次匯入程式（工作資料夾掛在 /w，HOME=/w/home；資料夾唯讀掛在 /data） */
export function dockerImp(work: string, data?: string) {
  const uid = `${os.userInfo().uid}:${os.userInfo().gid}`;
  return [
    `docker run --rm -i --network host -u ${uid} -e HOME=/w/home`,
    '-e GATEWAY_URL=https://192.168.1.97 -e KEYCLOAK_URL=https://192.168.1.97:9443 -e SSL_CERT_FILE=/w/ca.crt',
    `-v ${work}:/w${data ? ` -v ${data}:/data:ro` : ''} python:3.12-slim`,
  ].join(' ');
}
