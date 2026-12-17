import fs from 'node:fs';
import { expect, test } from '@playwright/test';
import { SIDE, sideNav } from '../e2e-acceptance/helpers';
import {
  MANUAL, P_IMG, dockerImp, flat, genDicom, hhmm, maskNewToken, pageFetch, saveEvidence, sh, type Cmd,
} from './acc-common-B';
import { fillStep, selectStep, checkStep } from './acc-common-A1R3';
import { before, sample, sampleRef } from './acc-common-A1R6';
import { startScenario } from './kit';

// 四-1（ra01）：批次匯入程式。鏡頭前：「數據管理 → 匯入資料」最下方「批次匯入程式」下載；「API 存取權杖」產生專案權杖（畫面上遮蔽）；
// 鏡頭外：解壓、用 docker python:3.12-slim 執行 install.sh、importer --version、權杖經 stdin 登入、upload 合成 DICOM（新 UID）、logout，
// 存成 evidence/04/p04-01_C1.txt（下載與安裝）、p04-01_C2.txt（登入與匯入）。最後回「匯入紀錄」看來源與逐檔結果。
// 鏡頭外結束時刪除這把 API 權杖。
const CA = `${process.env.HOME}/fujen-prod/tls/ai-platform-internal-ca.crt`;

test('P04-01 DICOM 批次匯入程式', async ({ browser }) => {
  test.setTimeout(25 * 60_000);
  const WORK = `${process.env.MANUAL_OUT || '/tmp'}/四-1`;
  const PKG = `${WORK}/下載`;
  const DATA = `${WORK}/影像資料夾`;
  fs.rmSync(WORK, { recursive: true, force: true });
  fs.mkdirSync(PKG, { recursive: true });
  fs.mkdirSync(`${WORK}/home`, { recursive: true });
  fs.copyFileSync(CA, `${WORK}/ca.crt`);
  const t = hhmm();
  const A1 = `ZZB0111-${t}`;
  const A2 = `ZZB0112-${t}`;
  const gen = [genDicom(`${DATA}/病人A/${A1}`, A1, 3), genDicom(`${DATA}/病人B/${A2}`, A2, 3, 'ABDOMEN CT')];
  for (const g of gen) if (g.code) throw new Error(g.out);
  fs.writeFileSync(`${DATA}/病人B/損壞的檔案.dcm`, 'this is not a DICOM file\n'.repeat(4));

  // 2026-12 起批次匯入程式移到右上角帳號選單「資訊人員工具」（只給 Admin 或專案的程式開發助理）；下載由 ca01 做，匯入由 ra01 以 API 權杖執行
  const s = await startScenario(browser, { id: 'P04-01', title: '下載批次匯入程式並匯入 DICOM 資料夾', role: 'ca01', manual: MANUAL, project: 'ZZ素材_建模' });
  const p = s.page;
  before(s, [
    '第 1～8 步（下載）：以 **ca01** 登入。「資訊人員工具」只開放給資訊人員：Admin，或在任一專案擔任程式開發助理（Coder Assistant）的帳號；其他帳號的帳號選單看不到這一項。',
    '第 9 步起（API 存取權杖與匯入紀錄）：以 **ra01** 登入；頂端「目前專案」選 **ZZ素材_影像**（請改成自己要匯入的專案；你在該專案的角色要能匯入影像，例如 Research Assistant）。',
    `${sampleRef('四-1', '影像資料夾')}（2 個合成研究各 3 張，另有 1 個故意損壞的檔案）。`,
    '終端機部分在要執行匯入的電腦上做：Windows 先到 python.org 安裝 Python 3.12 以上（勾選「Add python.exe to PATH」）；Ubuntu 需 Python 3.12 以上，另執行 `sudo apt install python3-venv`（已裝 uv 的電腦可省略，安裝時會顯示改用 uv）。',
  ]);
  s.section('說明', [
    '批次匯入程式是平台另外提供的命令列程式（Python，Windows 與 Linux 皆可執行），給資訊人員自動化或排程匯入用，從右上角帳號選單「資訊人員工具」下載。一般使用者在「數據管理 → 匯入資料」用網頁上傳即可（可整個資料夾、自動分批）。',
    '本節以合成 DICOM（2 個研究各 3 張，另放 1 個損壞檔，UID 皆為新產生的 2.25.<UUID>）示範：資訊人員下載 → 安裝 → 研究助理以「API 存取權杖」登入 → 匯入到專案 → 在「匯入紀錄」確認。',
  ].join('\n\n'));

  // ① 下載（ca01：資訊人員工具）
  await s.step('按右上角的帳號', p.getByRole('button', { name: /ca01/ }).first(), 'click');
  await s.step('選「資訊人員工具」', p.getByRole('link', { name: '資訊人員工具' }), 'click');
  await expect(p.getByRole('heading', { level: 1, name: '資訊人員工具' })).toBeVisible({ timeout: 30_000 });
  const box = p.getByRole('region', { name: '批次匯入程式', exact: true });
  await expect(box.getByRole('button', { name: /下載批次匯入程式/ })).toBeVisible({ timeout: 30_000 });
  const boxText = flat(await box.innerText());
  console.log(`[P04-01] 下載區：${boxText.slice(0, 300)}`);
  const ver = /版本 ([\d.]+)/.exec(boxText)?.[1] ?? '';
  const fname = /（(ai-platform-importer[^，]+\.zip)/.exec(boxText)?.[1] ?? 'ai-platform-importer.zip';
  await s.step('「批次匯入程式」卡片', box, undefined, {
    zoom: false,
    detail: `列出安裝前要準備的 Python 版本與院內 CA 憑證，顯示版本 ${ver}、檔名 ${fname}、檔案大小與 SHA-256（下載後可用來核對檔案是否完整）。`,
  });
  await s.step('按「使用說明」展開', box.locator('summary', { hasText: '使用說明' }), 'click');
  await s.step('使用說明：安裝、連線設定、登入、匯入', box.locator('details'), undefined, {
    zoom: false,
    detail: '列出安裝（Windows 按兩下 install.bat；Linux 執行 sh install.sh）、設定平台網址、登入與匯入指令。完整 README 在同一頁最下方「批次匯入程式使用說明（README）」。',
  });
  const dl = p.waitForEvent('download', { timeout: 120_000 });
  await s.step('按「下載批次匯入程式」', box.getByRole('button', { name: /下載批次匯入程式/ }), 'click', {
    detail: `瀏覽器下載 ${fname}。`,
  });
  const download = await dl;
  const zipName = download.suggestedFilename();
  const zip = `${PKG}/${zipName}`;
  await download.saveAs(zip);
  // 院內 CA 憑證：同一頁的「院內 CA 憑證」卡片（批次匯入程式用 SSL_CERT_FILE 指向它）
  const caBox = p.getByRole('group', { name: '院內 CA 憑證' });
  const caBtn = caBox.getByRole('link', { name: /下載院內 CA 憑證/ }).or(caBox.getByRole('button', { name: /下載院內 CA 憑證/ })).first();
  const dlCa = p.waitForEvent('download', { timeout: 60_000 });
  await s.step('按「下載院內 CA 憑證（ca.crt）」', caBtn, 'click', {
    detail: '批次匯入程式連平台時用這個憑證驗證平台身分。卡片上寫有 SHA-256 指紋，下載後可在終端機核對（見終端機步驟 1）。把 ca.crt 和批次匯入程式的 zip 放在同一個資料夾。',
  });
  await (await dlCa).saveAs(`${WORK}/ca.crt`);
  const readme = p.getByRole('region', { name: '批次匯入程式使用說明（README）' });
  if (await readme.count()) {
    await s.step('最下方「批次匯入程式使用說明（README）」', readme, undefined, {
      zoom: false, detail: '與 zip 裡的 README.md 相同，內容包含所有指令與參數。',
    });
  }

  // 鏡頭外：解壓、安裝、版本（C1）
  const IMP_RUN = `${dockerImp(WORK, DATA)} /w/home/.local/bin/importer`;
  const shown = (c: Cmd, display: string) => ({ ...c, cmd: display });
  const c1: Cmd[] = [];
  c1.push(shown(sh(`cd '${PKG}' && ls -l '${zipName}'`, process.env), `ls -l ${zipName}`));
  c1.push(shown(sh(`cd '${WORK}' && openssl x509 -in ca.crt -noout -subject -fingerprint -sha256`, process.env), 'openssl x509 -in ca.crt -noout -subject -fingerprint -sha256'));
  c1.push(shown(sh(`cd '${PKG}' && sha256sum '${zipName}'`, process.env), `sha256sum ${zipName}`));
  c1.push(shown(sh(`cd '${PKG}' && unzip -o -q '${zip}' && find . -maxdepth 2 | sort`, process.env), `unzip ${zipName} && find . -maxdepth 2 | sort`));
  const inst = sh(`cd '${PKG}' && find . -name install.sh | head -1`, process.env).out.trim();
  if (!inst) throw new Error('zip 裡沒有 install.sh');
  const instDir = inst.replace(/\/?install\.sh$/, '').replace(/^\.\/?/, '');
  const rel = `下載${instDir ? `/${instDir}` : ''}`;
  c1.push(shown(
    sh(`${dockerImp(WORK)} sh -c 'cd "/w/${rel}" && python3 --version && sh install.sh'`, process.env),
    `$DOCKER sh -c 'cd /w/${rel} && python3 --version && sh install.sh'`,
  ));
  c1.push(shown(sh(`${IMP_RUN} --version`, process.env), 'importer --version'));
  c1.push(shown(sh(`${IMP_RUN} --help`, process.env), 'importer --help'));
  c1.push(shown(sh(`${IMP_RUN} login --help`, process.env), 'importer login --help'));
  c1.push(shown(sh(`${IMP_RUN} upload --help`, process.env), 'importer upload --help'));
  const pre = [
    '# 在本機另開暫存資料夾，解壓縮下載的 zip；用 docker 的 python:3.12-slim 當作「一台裝有 Python 3.12 的乾淨電腦」執行安裝與匯入。',
    `DOCKER="${dockerImp('<暫存資料夾>', '<影像資料夾>')}"`,
    '# 容器內 HOME=/w/home，install.sh 安裝到 ~/.local/share/ai-platform-importer，指令為 ~/.local/bin/importer；以下 importer 即 $DOCKER /w/home/.local/bin/importer',
    '# 連線設定（容器環境變數）：GATEWAY_URL=https://192.168.1.97、KEYCLOAK_URL=https://192.168.1.97:9443、SSL_CERT_FILE＝平台內部 CA 憑證',
  ];
  saveEvidence('04', 'p04-01_C1.txt', c1, pre);
  console.log(`[P04-01] C1：\n${c1.map((c) => `$ ${c.cmd}\n${c.out.slice(0, 400)}`).join('\n')}`);
  expect(c1[4].code, c1[4].out).toBe(0);
  expect(c1[5].code, c1[5].out).toBe(0);

  // ② API 存取權杖（完整權杖不上畫面）
  const tokenName = `ZZ素材_批次匯入_${t}`;
  await s.card('改用研究助理 ra01', ['在專案 ZZ素材_影像 申請 API 存取權杖'], () => s.switchUser('ra01', P_IMG));
  await p.waitForLoadState('networkidle').catch(() => undefined);
  const tokenOf = await maskNewToken(p);
  await p.waitForLoadState('networkidle').catch(() => undefined);
  // 鏡頭外：刪掉先前失敗留下的同前綴權杖
  const mine = await pageFetch(p, 'GET', '/api/me/api-tokens');
  for (const tk of (mine.body?.tokens ?? []) as { id: number; name: string }[]) {
    if (tk.name.startsWith('ZZ素材_批次匯入_')) console.log(`[P04-01] 刪除舊權杖 ${tk.name}：HTTP ${(await pageFetch(p, 'DELETE', `/api/api-tokens/${tk.id}`)).status}`);
  }
  await s.step('（ra01）按右上角的帳號', p.getByRole('button', { name: /ra01/ }).first(), 'click');
  await s.step('選「API 存取權杖」', p.getByRole('link', { name: 'API 存取權杖' }), 'click');
  const form = p.getByRole('form', { name: '申請新權杖' });
  await expect(form).toBeVisible({ timeout: 30_000 });
  await selectStep(s, `「專案」選 ${P_IMG}`, form.getByLabel('專案'), { label: P_IMG });
  await fillStep(s, `「名稱」輸入 ${tokenName}`, form.getByLabel('名稱（必填）'), tokenName);
  await selectStep(s, '「有效期限」選 1 天', form.getByLabel('有效期限'), '1');
  await checkStep(s, '「權限範圍」選「同我在專案的角色」', form.getByRole('radio', { name: /同我在專案的角色/ }), {
    detail: '匯入需要寫入，所以不選「唯讀」。程式能做的事不超過這個帳號在專案裡的角色。',
  });
  await s.step('按「產生權杖」', form.getByRole('button', { name: '產生權杖' }), 'click');
  const notice = p.getByRole('region', { name: '新權杖', exact: true });
  await expect(notice).toBeVisible({ timeout: 30_000 });
  const { raw, id: tokenId } = tokenOf();
  expect(raw?.startsWith('fjp_')).toBe(true);
  await s.step('畫面顯示新權杖（手冊截圖已遮蔽）', notice, undefined, {
    zoom: false,
    detail: '完整權杖只顯示這一次；複製後在終端機以標準輸入交給批次匯入程式，不寫在指令或檔案裡。',
  });
  await s.step('按「我已複製，關閉」', notice.getByRole('button', { name: '我已複製，關閉' }), 'click', {
    detail: '接著到終端機完成下方「操作步驟（終端機）」第 1～7 步（核對、安裝、登入、匯入），再回到網頁做下一步。',
  });
  await p.unroute('**/api/me/api-tokens');

  // 鏡頭外：登入、匯入、登出（C2）
  const env = { ...process.env, API_TOKEN: raw! };
  const c2: Cmd[] = [];
  c2.push(shown(sh(`cd '${DATA}' && find . -type f | sort`, env), 'find <影像資料夾> -type f | sort'));
  c2.push(shown(
    sh(`printf '%s\\n' "$API_TOKEN" | ${IMP_RUN} login --api-token --password-stdin`, env),
    `printf '%s\\n' "$API_TOKEN" | importer login --api-token --password-stdin   # 權杖只經標準輸入傳入`,
  ));
  const up = sh(`${IMP_RUN} upload --project ${P_IMG} /data`, env);
  c2.push(shown(up, `importer upload --project ${P_IMG} /data   # /data＝<影像資料夾>`));
  c2.push(shown(sh(`${IMP_RUN} logout`, env), 'importer logout'));
  for (const c of c2) c.out = c.out.split(raw!).join('***');
  saveEvidence('04', 'p04-01_C2.txt', c2, pre.slice(1, 4));
  console.log(`[P04-01] C2：\n${c2.map((c) => `$ ${c.cmd}\n${c.out.slice(0, 800)}`).join('\n')}`);
  const del = await pageFetch(p, 'DELETE', `/api/api-tokens/${tokenId}`);
  console.log(`[P04-01] 刪除權杖 ${tokenId}：HTTP ${del.status}`);
  // 有 1 個損壞檔，importer 以結束碼 1 表示「有檔案失敗」
  const jobId = /匯入工作 #(\d+)/.exec(up.out)?.[1];
  expect(jobId).toBeTruthy();

  // ③ 平台上的匯入紀錄
  await s.step('按左側選單的「數據管理」', sideNav(p).getByRole('link', { name: SIDE.data, exact: true }), 'click');
  await s.step('點「匯入紀錄」分頁', p.getByRole('navigation', { name: '影像分頁' }).getByRole('link', { name: '匯入紀錄' }), 'click');
  const jobs = p.getByRole('table', { name: '匯入紀錄' });
  const row = jobs.locator('tbody tr').filter({ has: p.getByRole('link', { name: `檢視匯入工作 ${jobId} 的逐檔結果` }) });
  await expect(row).toBeVisible({ timeout: 30_000 });
  console.log(`[P04-01] 紀錄：${flat(await row.innerText())}`);
  await expect(row).toContainText('批次匯入程式（DICOM）');
  await s.step(`工作 ${jobId}：來源「批次匯入程式（DICOM）」`, row, undefined, {
    detail: '「建立者」是程式登入的帳號（權杖擁有人 ra01），檔案數與結果和終端機輸出一致；網頁上傳的工作來源顯示「從電腦上傳（DICOM）」。',
  });
  await s.step('按這一筆的「逐檔結果」', row.getByRole('link', { name: `檢視匯入工作 ${jobId} 的逐檔結果` }), 'click');
  await expect(p.getByRole('heading', { name: '匯入結果' })).toBeVisible();
  await p.waitForLoadState('networkidle').catch(() => undefined);
  const src = p.locator('dt', { hasText: '資料來源' }).locator('xpath=..');
  await expect(src).toContainText('批次匯入程式（DICOM）');
  await s.step('「資料來源」也是「批次匯入程式（DICOM）」', src, undefined);
  await p.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
  await s.note('逐檔列出新增、重複、失敗與原因', { detail: '檔名保留資料夾路徑；損壞的檔案列為失敗並寫出原因。' });
  await s.step('按左側選單的「數據管理」回到影像清單', sideNav(p).getByRole('link', { name: SIDE.data, exact: true }), 'click');
  const table = p.getByRole('table', { name: '影像清單' });
  await expect(table.locator('tbody tr').first()).toBeVisible({ timeout: 30_000 });
  await fillStep(s, `「檢查編號（Accession）」輸入 -${t}`, p.locator('#f-accession'), `-${t}`);
  await s.step('按「套用篩選」', p.getByRole('button', { name: /套用篩選/ }), 'click');
  await expect(table).toContainText(A1, { timeout: 30_000 });
  await s.step(`影像清單出現 ${A1}、${A2}`, table, undefined, { zoom: false });
  sample('四-1', DATA, '影像資料夾');
  await s.finish();
});
