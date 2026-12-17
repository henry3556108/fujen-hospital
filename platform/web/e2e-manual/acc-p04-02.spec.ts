import fs from 'node:fs';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { SIDE, sideNav } from '../e2e-acceptance/helpers';
import { B, MANUAL, P_IMPORT, ensureProject, flat, hhmm, saveEvidence, withImporter } from './acc-common-B';
import { buildBatch, listTree } from './acc-common-A2';
import { checkStep, selectStep } from './acc-common-A1R3';
import { addStep, planAndStart } from './img-common';
import { before, sample, sampleRef } from './acc-common-A1R6';
import { startScenario, type Scenario } from './kit';

// 四-2（ra01）：DICOM、NIfTI、ITK（.mha、.nrrd）、makesense JSON 匯入到 ZZ素材_影像匯入（鏡頭外先重建專案）。
// 網頁匯入後看「檔案與配對」，按「檢視」看影像與疊上的標註（NIfTI、ITK、NRRD 遮罩在第 3～6 張；makesense 方框在 ZZB0401 第 2、3 張），DICOM 在標註工作台開啟；最後鏡頭外用批次匯入程式匯入 NIfTI／ITK 資料夾（C1）。
const F = B.fmt;
const files = (dir: string, re: RegExp) => fs.readdirSync(`${F}/${dir}`).filter((n) => re.test(n)).sort().map((n) => `${F}/${dir}/${n}`);

async function openImport(s: Scenario, p: Page) {
  await s.step('按左側選單的「數據管理」', sideNav(p).getByRole('link', { name: SIDE.data, exact: true }), 'click');
  await s.step('按「匯入資料」', p.getByRole('link', { name: '匯入資料', exact: true }), 'click');
}
async function source(s: Scenario, p: Page, name: string) {
  const btn = p.getByRole('list', { name: '資料來源' }).getByRole('button', { name: new RegExp(`^${name}`) });
  if ((await btn.getAttribute('aria-pressed')) !== 'true') await s.step(`資料來源選「${name}」`, btn, 'click');
}
/** 在「檔案與配對」按某個影像檔的「檢視」，移到第 4 張（遮罩在第 3～6 張），看疊上的標註後回到檔案列表 */
async function viewVolume(s: Scenario, p: Page, file: string, kind: string) {
  const table = p.getByRole('table', { name: '檔案列表' });
  await s.step(`${kind}：按「檢視 ${file}」`, table.getByRole('link', { name: `檢視 ${file}` }), 'click');
  await expect(p.getByRole('heading', { name: '檢視影像與標註' })).toBeVisible();
  const vp = p.getByTestId('viewport').first();
  await expect(vp).toHaveAttribute('data-ready', '1', { timeout: 60_000 });
  const sel = p.getByLabel('疊上的標註');
  const chosen = flat(await sel.locator('option:checked').innerText());
  if (!/_label/.test(chosen)) {
    const opt = (await sel.locator('option').allInnerTexts()).find((o) => /_label/.test(o))!;
    await selectStep(s, `「疊上的標註」選 ${opt.trim()}`, sel, { label: opt.trim() });
  } else {
    await s.step(`「疊上的標註」是配對的 ${chosen}`, sel, undefined, { detail: '下拉可改選其他配對到這個影像的標註檔，或選「不疊標註」。' });
  }
  await expect(p.getByLabel('顯示標註')).toBeChecked();
  const slider = p.getByRole('slider', { name: '切面' });
  await s.step('用「切面」滑桿移到第 4 張', slider, undefined, { detail: '也可以按「上一張」「下一張」或鍵盤方向鍵逐張瀏覽；本例標註在第 3～6 張。' });
  await slider.fill('4');
  await expect(p.locator('.file-viewer__nav [role=status]')).toContainText('第 4 /');
  await expect(vp).toHaveAttribute('data-ready', '1', { timeout: 60_000 });
  await p.waitForTimeout(800);
  await s.note(`${kind} 影像第 4 張，標註半透明疊在上面`);
  await checkStep(s, '取消勾選「顯示標註」對照原圖', p.getByLabel('顯示標註'));
  await p.waitForTimeout(500);
  await s.note('只顯示影像');
  await p.getByRole('link', { name: '← 回檔案與配對' }).click();
  await expect(table.locator('tbody tr').first()).toBeVisible();
}

test('P04-02 匯入 DICOM、NIfTI、ITK、makesense', async ({ browser }) => {
  test.setTimeout(25 * 60_000);
  await ensureProject(browser, P_IMPORT, undefined, true);
  const s = await startScenario(browser, { id: 'P04-02', title: '匯入 DICOM、NIfTI、ITK 與 makesense 檔案', role: 'ra01', manual: MANUAL, project: P_IMPORT });
  const p = s.page;
  for (const d of ['DICOM', 'NIfTI-甲', 'ITK-甲', 'NRRD', 'makesense']) sample('四-2', `${F}/${d}`, d);
  before(s, [
    `以 **ra01** 登入；頂端「目前專案」選 **${P_IMPORT}**（請改成自己要匯入的專案）。`,
    `${sampleRef('四-2', '')}底下的 DICOM、NIfTI-甲、ITK-甲、NRRD、makesense 五個資料夾（網頁匯入用）與「四-2批次匯入」資料夾（批次匯入程式用），全部是合成資料。`,
    '批次匯入程式（終端機部分）要先照四-1 安裝；登入方式見本節終端機步驟（API 存取權杖只對申請時選的專案有效）。',
  ]);
  s.section('說明', '本節使用合成測試資料：DICOM 3 個研究（ZZB0401～ZZB0403，每個 4 張）、NIfTI 3 組（.nii.gz，影像＋標註）、ITK MetaImage 3 組（.mha，影像＋標註）、NRRD 1 組（.nrrd，影像＋標註）、makesense 匯出的 JSON 3 份（方框標註，對應上述 3 個 DICOM 研究）。最後用批次匯入程式（四-1 下載安裝）把一個資料夾內的 DICOM、makesense JSON、NIfTI、ITK（.mha、.nrrd）一次匯入，指令與輸出見下方。');

  // 2026-12-06 改版：DICOM 資料夾與 NIfTI／ITK／NRRD／makesense 檔案一次加入、一次上傳
  await openImport(s, p);
  await source(s, p, '從電腦上傳');
  const form = p.getByRole('form', { name: '從電腦上傳' });
  await expect(form).toBeVisible();
  await addStep(s, form, 'folder', '按「加入資料夾」，選 DICOM 資料夾（3 個研究）', `${F}/DICOM`, {
    detail: '選範例檔 `範例檔/四-2/DICOM`（ZZB0401～ZZB0403 三個研究，各 4 張）。瀏覽器詢問是否上傳整個資料夾時按「上傳」。',
  });
  await addStep(s, form, 'files', '按「加入檔案」，選 3 組 NIfTI（.nii.gz）', files('NIfTI-甲', /\.nii\.gz$/), {
    detail: '選範例檔 `範例檔/四-2/NIfTI-甲` 內全部 6 個檔案（會累加在剛才的資料夾後面）。檔名以 _image 結尾的是影像、_label 結尾的是標註，同名的一組會自動配對。',
  });
  await addStep(s, form, 'files', '再按「加入檔案」，選 3 組 ITK（.mha）與 1 組 NRRD（.nrrd）', [...files('ITK-甲', /\.mha$/), ...files('NRRD', /\.nrrd$/)], {
    detail: '選範例檔 `範例檔/四-2/ITK-甲` 內 6 個檔案與 `範例檔/四-2/NRRD` 內 2 個檔案（可在檔案視窗切換資料夾後再按一次「加入檔案」）。NRRD 需為單一檔案（.nrrd，標頭與資料在同一檔）。',
  });
  await addStep(s, form, 'files', '再按「加入檔案」，選 3 份 makesense JSON', files('makesense', /\.json$/), {
    detail: '選範例檔 `範例檔/四-2/makesense` 內 3 個檔案。makesense 匯出的 JSON 記錄每張影像的檔名與方框；平台依檔名配到同一次上傳或專案內已匯入的 DICOM 影像。',
  });
  await planAndStart(s, form, '確認預檢結果：DICOM 3 個檢查 12 張；NIfTI 6、ITK 8、makesense 3', {
    detail: '預檢只讀檔頭、還沒上傳：DICOM 依病人／檢查／序列彙總，標註檔列出格式與數量，找不到對應影像的標註會提醒。',
  });
  const dicomRes = form.getByRole('region', { name: 'DICOM 匯入結果' });
  console.log(`[P04-02] DICOM 匯入結果：${flat(await dicomRes.innerText()).slice(0, 200)}`);
  await s.step('DICOM：新增 12 張（3 個研究）', dicomRes, undefined, { zoom: false });
  const fileRes = form.getByRole('region', { name: '影像與標註檔匯入結果' });
  console.log(`[P04-02] 影像與標註檔匯入結果：${flat(await fileRes.innerText()).slice(0, 200)}`);
  await s.step('影像與標註檔：新增 17 個檔案（NIfTI 6、ITK 8、makesense 3）', fileRes, undefined, {
    zoom: false, detail: 'DICOM 與標註檔分成兩筆匯入紀錄；同一次上傳不論分幾批，都只各有一筆。',
  });
  await s.step('按「看檔案與配對」', form.getByRole('link', { name: '看檔案與配對' }), 'click');
  const table = p.getByRole('table', { name: '檔案列表' });
  await expect(table.locator('tbody tr').first()).toBeVisible();
  await expect(p.getByRole('status').filter({ hasText: /共 \d+ 個檔案/ })).toBeVisible();
  console.log(`[P04-02] 檔案與配對：${flat(await p.getByRole('status').filter({ hasText: /共 \d+ 個檔案/ }).innerText())}`);
  await p.evaluate(() => window.scrollTo(0, 0));
  await s.note(`「檔案與配對」列出 NIfTI、ITK、makesense 與配對（${flat(await p.getByRole('status').filter({ hasText: /共 \d+ 個檔案/ }).innerText())}）`, {
    detail: '「格式」欄分別是 NIfTI、ITK（.mha／.nrrd）、makesense；「內容」寫尺寸或標註筆數；「配對對象」寫標註配到哪個影像或哪個 DICOM 研究。',
  });
  await p.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
  await s.note('makesense 標註配到 ZZB0401～ZZB0403 的 DICOM');

  // 檢視影像與疊上的標註
  await viewVolume(s, p, 'zzb_na01_image.nii.gz', 'NIfTI');
  await viewVolume(s, p, 'zzb_ma01_image.mha', 'ITK（.mha）');
  await viewVolume(s, p, 'zzb_nr01_image.nrrd', 'NRRD');
  await s.step('按「檢視 zzb_makesense_01.json」', table.getByRole('link', { name: '檢視 zzb_makesense_01.json' }), 'click');
  await expect(p.getByRole('heading', { name: '檢視影像與標註' })).toBeVisible();
  const vpm = p.getByTestId('viewport').first();
  await s.wait('等待影像載入', () => expect(vpm).toHaveAttribute('data-ready', '1', { timeout: 60_000 }), { manual: false });
  const posm = p.locator('.file-viewer__nav [role=status]');
  console.log(`[P04-02] makesense：${flat(await posm.innerText())}；${flat(await p.locator('.file-viewer__facts').innerText())}`);
  await p.waitForTimeout(800);
  await s.note('makesense 方框疊在 ZZB0401 第 2 張 DICOM 上', {
    detail: '上方列出影像檔名（ZZB0401/IM_002.dcm）、檢查編號（Accession）與這張的方框類別（nodule）；方框依 makesense JSON 的座標畫在配對的 DICOM 影像上。',
  });
  await s.step('按「下一張」', p.getByRole('button', { name: '下一張', exact: true }), 'click');
  await expect(vpm).toHaveAttribute('data-ready', '1', { timeout: 60_000 });
  await p.waitForTimeout(800);
  await s.note('第 3 張也有方框');
  await p.getByRole('link', { name: '← 回檔案與配對' }).click();
  await expect(table.locator('tbody tr').first()).toBeVisible();

  // DICOM 在工作台開啟
  await s.step('按左側選單的「數據管理」', sideNav(p).getByRole('link', { name: SIDE.data, exact: true }), 'click');
  const list = p.getByRole('table', { name: '影像清單' });
  await expect(list).toContainText('ZZB0401');
  await s.note('影像清單列出 3 個 DICOM 研究');
  await s.step('按 ZZB0401 這一列的「檢視」', list.getByRole('link', { name: /ZZB0401/ }).first(), 'click');
  await p.waitForLoadState('networkidle').catch(() => undefined);
  await s.step('按「開始標註」在檢視器開啟', p.getByRole('link', { name: /開始標註/ }).or(p.getByRole('button', { name: /開始標註/ })).first(), 'click');
  const vp = p.getByTestId('viewport').first();
  await s.wait('等待影像載入', () => expect(vp).toHaveAttribute('data-ready', '1', { timeout: 60_000 }), { manual: false });
  await s.note('DICOM 影像在標註工作台的檢視器顯示', { detail: '先完成下方「操作步驟（終端機：批次匯入程式一次匯入多種格式）」第 1～4 步，再回網頁做第 42 步。' });

  // 批次匯入程式：一個資料夾同時有 DICOM、makesense、NIfTI、ITK（.mha、.nrrd）（鏡頭外執行，輸出存 C1）
  const acc = `ZZB0421-${hhmm()}`;
  const root = `${process.env.MANUAL_OUT || '/tmp'}/四-2批次匯入`;
  buildBatch(root, acc, 'zzb_makesense_21', [['批次匯入程式/NIfTI', 'NIfTI'], ['批次匯入程式/ITK', 'ITK']], 'nr21');
  const tree = listTree(root);
  sample('四-2', root, '四-2批次匯入');
  const log = await withImporter(s.ctx, (run) => {
    run('--help');
    run('upload --help');
    run(`upload --project ${P_IMPORT} ${root}`);
  });
  log.splice(1, 0, { cmd: `find ${root} -type f | sort   # 批次匯入資料夾內容`, out: `${tree}\n`, code: 0 });
  for (const c of log) { c.cmd = c.cmd.split(root).join('四-2批次匯入'); c.out = c.out.split(root).join('四-2批次匯入'); }
  saveEvidence('04', 'p04-02_C1.txt', log);
  const up = log.find((c) => / upload --project /.test(c.cmd))!;
  console.log(`[P04-02] importer：\n${up.out}`);
  expect(up.out).toMatch(/匯入 \d+、重複 0、失敗 0/);
  const nFmt = new Set(tree.split('\n').map((l) => l.split('/')[0])).size;
  console.log(`[P04-02] 批次資料夾格式數 ${nFmt}`);

  await p.goto('/data/imaging');
  await s.step('按左側選單的「數據管理」', sideNav(p).getByRole('link', { name: SIDE.data, exact: true }), 'click');
  await s.step('點「匯入紀錄」分頁', p.getByRole('navigation', { name: '影像分頁' }).getByRole('link', { name: '匯入紀錄' }), 'click');
  const jobs = p.getByRole('table', { name: '匯入紀錄' });
  await expect(jobs.locator('tbody tr').first()).toBeVisible({ timeout: 30_000 });
  const batchRows = jobs.locator('tbody tr').filter({ hasText: '批次匯入程式' });
  await expect(batchRows.first()).toBeVisible();
  console.log(`[P04-02] 匯入紀錄：${flat(await batchRows.first().innerText())} / ${flat(await batchRows.nth(1).innerText())}`);
  await s.step('工作來源顯示「批次匯入程式（DICOM）」', batchRows.nth(1), undefined, {
    detail: `批次匯入程式先匯入資料夾內的 DICOM（研究 ${acc}，4 張），再匯入 NIfTI、ITK（.mha、.nrrd）與 makesense 檔，各成一筆匯入工作（上一列「批次匯入程式（NIfTI／ITK／makesense）」）。`,
  });
  await s.step('點「檔案與配對」分頁', p.getByRole('navigation', { name: '影像分頁' }).getByRole('link', { name: '檔案與配對' }), 'click');
  await expect(table.locator('tbody tr').first()).toBeVisible({ timeout: 30_000 });
  await p.waitForLoadState('networkidle').catch(() => undefined);
  await selectStep(s, '「每頁顯示」改成 50 筆', p.getByRole('combobox', { name: '每頁顯示' }), '50', {
    detail: '檔案列表每頁 20 筆；批次匯入的檔案排在後面，改成每頁 50 筆（或按下方頁碼翻到第 2 頁）才看得到。',
  });
  const msRow = table.getByRole('row').filter({ hasText: 'zzb_makesense_21' });
  await expect(msRow).toContainText('已配對');
  console.log(`[P04-02] makesense 列：${flat(await msRow.innerText())}`);
  await msRow.scrollIntoViewIfNeeded();
  await s.step(`批次匯入的 makesense 配到 ${acc}`, msRow, undefined, {
    detail: '配對依據是 JSON 內的 file_name（研究資料夾/檔名）對到同一次匯入的 DICOM 影像（SOP Instance UID）。',
  });
  const nrRow = table.getByRole('row').filter({ hasText: 'zzb_nr21_label' });
  await expect(nrRow).toContainText('已配對');
  await nrRow.scrollIntoViewIfNeeded();
  await s.step('批次匯入的 NRRD 標註也已配對', nrRow, undefined);
  await s.step('按這一列的「檢視」', msRow.getByRole('link', { name: /^檢視/ }), 'click');
  const vp2 = p.getByTestId('viewport').first();
  await s.wait('等待影像載入', () => expect(vp2).toHaveAttribute('data-ready', '1', { timeout: 60_000 }), { manual: false });
  await p.waitForTimeout(800);
  console.log(`[P04-02] 批次 makesense：${flat(await p.locator('.file-viewer__facts').innerText())}`);
  await s.note(`makesense 方框疊在 ${acc} 第 2 張 DICOM 上`, {
    detail: `批次匯入程式匯入的 makesense 標註，與同一資料夾的 DICOM 一起匯入後自動配對，方框畫在 ${acc}/IM_002.dcm 上。`,
  });
  await s.finish();
});
