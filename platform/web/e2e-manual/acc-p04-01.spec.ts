import { execSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import { expect, test } from '@playwright/test';
import { SIDE, sideNav } from '../e2e-acceptance/helpers';
import { B, MANUAL, P_IMG, flat } from './acc-common-B';
import { startScenario } from './kit';

// 四-1（ra01）：獨立的 DICOM 批次匯入程式（platform/tools/importer）。
// 鏡頭外在本機終端機執行：--help、device-code 登入（在 ra01 已登入的瀏覽器核准代碼）、upload 到 ZZ素材_影像、logout；
// 指令與完整輸出存成 evidence/04/p04-01_C*.txt（登入代碼遮成 ***，token 只存在暫存檔、logout 時刪除）。
// 鏡頭前：平台「數據管理」→「匯入紀錄」看到這批匯入與逐檔結果。
const EV = '/home/manager/fujen-prod/manual/evidence/04';
const IMPORTER = `${os.homedir()}/fujen-hospital/platform/tools/importer`;
const TOKEN_FILE = `${process.env.MANUAL_OUT || '/tmp'}/importer-token.json`;
const ENV = {
  ...process.env,
  PATH: `${os.homedir()}/.local/bin:${process.env.PATH}`,
  PYTHONPATH: IMPORTER,
  PYTHONDONTWRITEBYTECODE: '1',
  PYTHONUNBUFFERED: '1',
  GATEWAY_URL: 'https://192.168.1.97',
  KEYCLOAK_URL: 'https://192.168.1.97:9443',
  HTTPS_PROXY: process.env.PW_PROXY || '',
  SSL_CERT_FILE: `${os.homedir()}/fujen-prod/tls/ai-platform-internal-ca.crt`,
  IMPORTER_TOKEN_FILE: TOKEN_FILE,
};
const RUN = 'uv run -q --no-project --with httpx python -m importer';
const SHOWN_ENV = [
  `export PYTHONPATH=${IMPORTER}   # 匯入程式所在資料夾`,
  'export GATEWAY_URL=https://192.168.1.97 KEYCLOAK_URL=https://192.168.1.97:9443',
  `export SSL_CERT_FILE=~/fujen-prod/tls/ai-platform-internal-ca.crt   # 平台內部 CA`,
  ...(process.env.PW_PROXY ? [`export HTTPS_PROXY=${process.env.PW_PROXY}   # 主機 IP 暫時不是 .97，經本機 proxy 連 .97`] : []),
  'export IMPORTER_TOKEN_FILE=<暫存資料夾>/importer-token.json',
];
const header = () => `# 主機 ${os.hostname()}（shell，帳號 ${os.userInfo().username}）  時間 ${new Date().toLocaleString('zh-TW', { timeZone: 'Asia/Taipei', hour12: false })}\n`;

function run(cmd: string, cwd = process.env.MANUAL_OUT || '/tmp') {
  try {
    return { out: execSync(cmd, { cwd, env: ENV, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'], shell: '/bin/bash' }), code: 0 };
  } catch (e) {
    const err = e as { stdout?: string; stderr?: string; status?: number };
    return { out: `${err.stdout ?? ''}${err.stderr ?? ''}`, code: err.status ?? 1 };
  }
}
function save(file: string, cmds: { cmd: string; out: string; code: number }[]) {
  fs.mkdirSync(EV, { recursive: true });
  const body = cmds.map((c) => `$ ${c.cmd}\n${c.out}${c.out.endsWith('\n') ? '' : '\n'}（結束碼 ${c.code}）\n`).join('\n');
  fs.writeFileSync(`${EV}/${file}`, `${header()}${SHOWN_ENV.join('\n')}\n\n${body}`);
}

test('P04-01 DICOM 批次匯入程式', async ({ browser }) => {
  test.setTimeout(20 * 60_000);
  const s = await startScenario(browser, { id: 'P04-01', title: '用批次匯入程式匯入 DICOM 資料夾', role: 'ra01', manual: MANUAL, project: P_IMG });
  const p = s.page;
  fs.mkdirSync(process.env.MANUAL_OUT || '/tmp', { recursive: true });

  // ---- 鏡頭外：終端機 ----
  const help = [
    { cmd: `${RUN} --help`, ...run(`${RUN} --help`) },
    { cmd: `${RUN} upload --help`, ...run(`${RUN} upload --help`) },
    { cmd: `${RUN} login --help`, ...run(`${RUN} login --help`) },
  ];
  save('p04-01_C1.txt', help);

  // device-code 登入：程式印出網址與代碼，在 ra01 已登入的瀏覽器開啟網址核准
  const login = spawn('/bin/bash', ['-c', `${RUN} login`], { cwd: process.env.MANUAL_OUT || '/tmp', env: ENV });
  let loginOut = '';
  login.stdout.on('data', (d) => (loginOut += d));
  login.stderr.on('data', (d) => (loginOut += d));
  const exited = new Promise<number>((r) => login.on('exit', (c) => r(c ?? 1)));
  await expect.poll(() => /請用瀏覽器開啟 (\S+?)，輸入代碼 (\S+) /.test(loginOut), { timeout: 60_000 }).toBe(true);
  const [, url, code] = /請用瀏覽器開啟 (\S+?)，輸入代碼 (\S+) /.exec(loginOut)!;
  const approve = await s.ctx.newPage();
  await approve.goto(url);
  await approve.waitForLoadState('networkidle').catch(() => undefined);
  const yes = approve.getByRole('button', { name: /^(Yes|是|同意|允許|確認|Grant)/i }).or(approve.locator('input[type=submit][name=accept]'));
  if (await yes.count()) await yes.first().click();
  await approve.waitForLoadState('networkidle').catch(() => undefined);
  console.log(`[P04-01] 核准頁：${flat(await approve.locator('body').innerText()).slice(0, 200)}`);
  await approve.close();
  const loginCode = await exited;
  const mask = (t: string) => t.split(code).join('***').replace(/user_code=[^\s，]+/g, 'user_code=***');
  const upCmd = `${RUN} upload --project ${P_IMG} ${B.cli}`;
  const up = run(upCmd);
  console.log(`[P04-01] upload：\n${up.out}`);
  const out = run(`${RUN} logout`);
  save('p04-01_C2.txt', [
    { cmd: `${RUN} login`, out: `${mask(loginOut)}（在瀏覽器以 ra01 開啟上述網址並核准；代碼與網址參數已遮成 ***）\n`, code: loginCode },
    { cmd: `find ${B.cli} -type f | sort`, ...run(`find ${B.cli} -type f | sort`) },
    { cmd: upCmd, ...up },
    { cmd: `${RUN} logout`, ...out },
  ]);
  expect(loginCode).toBe(0);
  const jobId = /匯入工作 #(\d+)/.exec(up.out)?.[1];
  expect(jobId).toBeTruthy();

  // ---- 鏡頭前：平台上查得到這批匯入 ----
  s.section('說明', [
    '批次匯入程式是獨立的命令列程式（Python，存放於平台原始碼 `platform/tools/importer`，版本 0.1.0），在使用者自己的電腦執行，經平台 Gateway 把整個資料夾（含子資料夾）的 DICOM 匯入指定專案。',
    '登入用 device-code：執行 `python -m importer login` 後，程式印出網址與代碼，在瀏覽器開啟網址、以平台帳號核准即可；匯入用 `python -m importer upload --project <專案名稱或 ID> <資料夾>`。',
    '程式結束時列出每個檔案的結果，以及「匯入 N、重複 N、失敗 N」；同一批匯入也會出現在平台的「匯入紀錄」。',
  ].join('\n\n'));
  await s.step('按左側選單的「數據管理」', sideNav(p).getByRole('link', { name: SIDE.data, exact: true }), 'click');
  await s.step('點「匯入紀錄」分頁', p.getByRole('navigation', { name: '影像分頁' }).getByRole('link', { name: '匯入紀錄' }), 'click');
  const jobs = p.getByRole('table', { name: '匯入紀錄' });
  await expect(jobs.locator('tbody tr').first()).toBeVisible();
  const row = jobs.locator('tbody tr').filter({ has: p.getByRole('link', { name: `檢視匯入工作 ${jobId} 的逐檔結果` }) });
  console.log(`[P04-01] 紀錄：${flat(await row.innerText())}`);
  await s.step(`匯入工作 ${jobId} 是批次匯入程式這次的匯入`, row, undefined, {
    detail: '「匯入者」是在程式登入的帳號（ra01），檔案數與結果和終端機輸出一致。',
  });
  await s.step('按這一筆的「逐檔結果」', row.getByRole('link', { name: `檢視匯入工作 ${jobId} 的逐檔結果` }), 'click');
  await expect(p.getByRole('heading', { name: '匯入結果' })).toBeVisible();
  await p.waitForLoadState('networkidle').catch(() => undefined);
  await s.note('逐檔列出新增、重複、失敗與原因', { detail: '檔名保留資料夾路徑（例如 病人A/ZZB0101/IM_001.dcm）。' });
  await s.step('按左側選單的「數據管理」看影像清單', sideNav(p).getByRole('link', { name: SIDE.data, exact: true }), 'click');
  const table = p.getByRole('table', { name: '影像清單' });
  await expect(table).toContainText('ZZB0101');
  await s.step('影像清單出現 ZZB0101、ZZB0102', table.getByRole('row').filter({ hasText: /ZZB010[12]/ }).first(), undefined);
  await s.finish();
});
