import fs from 'node:fs';
import { expect, test, type Page } from '@playwright/test';
import { SIDE, sideNav } from '../e2e-acceptance/helpers';
import { B, MANUAL, P_IMG, ensureProject, flat, hhmm, saveEvidence, uploadDicomB, withImporter } from './acc-common-B';
import { buildBatch, listTree } from './acc-common-A2';

/** 四-3 專用專案（與四-2 的「ZZ素材_影像匯入」分開，檔案數前後一致） */
const P_IMPORT = 'ZZ素材_影像配對';
import { before, sample, sampleRef } from './acc-common-A1R6';
import { startScenario, type Scenario } from './kit';
import { selectStep } from './acc-common-A1R3';
import { addStep, planAndStart } from './img-common';

// 四-3（ra01）：只匯入影像 → 只匯入標註（配到已存在的影像；makesense 依檔名配到已匯入 DICOM 的 SOP Instance UID）
// → 影像與標註同時匯入 → 批次匯入程式一次匯入影像＋標註並配對 → 匯入只進入指定專案。鏡頭外先重建 ZZ素材_影像配對，並上傳 3 個 DICOM 研究（makesense 配對用）。
const F = B.fmt;
const files = (dir: string, re: RegExp) => fs.readdirSync(`${F}/${dir}`).filter((n) => re.test(n)).sort().map((n) => `${F}/${dir}/${n}`);

let bundleRound = 0;
async function bundle(s: Scenario, p: Page, what: string, list: string[], caption: string, detail?: string) {
  const first = bundleRound++ === 0;
  const btn = p.getByRole('list', { name: '資料來源' }).getByRole('button', { name: /^從電腦上傳/ });
  if (first) {
    await s.step('按左側選單的「數據管理」', sideNav(p).getByRole('link', { name: SIDE.data, exact: true }), 'click');
    await s.step('按「匯入資料」', p.getByRole('link', { name: '匯入資料', exact: true }), 'click');
    if ((await btn.getAttribute('aria-pressed')) !== 'true') await s.step('資料來源選「從電腦上傳」', btn, 'click');
  } else {
    // 第 2 次起：同樣的操作不再各拍一張（畫面相同），寫在選檔步驟的說明裡
    await sideNav(p).getByRole('link', { name: SIDE.data, exact: true }).click();
    await p.getByRole('link', { name: '匯入資料', exact: true }).click();
    if ((await btn.getAttribute('aria-pressed')) !== 'true') await btn.click();
  }
  const form = p.getByRole('form', { name: '從電腦上傳' });
  await addStep(s, form, 'files', first ? `按「加入檔案」，${what}` : `同樣按「數據管理」→「匯入資料」→「從電腦上傳」，按「加入檔案」，${what}`, list, detail ? { detail } : undefined);
  await planAndStart(s, form, '確認預檢結果');
  const r = form.getByRole('region', { name: '影像與標註檔匯入結果' });
  console.log(`[P04-03] ${what}：${flat(await r.innerText()).slice(0, 160)}`);
  await s.step(caption, r.locator('dl.rd-import__stats').or(r).first(), undefined, { zoom: false });
  await s.step('按「看檔案與配對」', form.getByRole('link', { name: '看檔案與配對' }), 'click');
  const table = p.getByRole('table', { name: '檔案列表' });
  await expect(table.locator('tbody tr').first()).toBeVisible();
  await p.waitForLoadState('networkidle').catch(() => undefined);
  return table;
}

test('P04-03 影像與標註個別或同時匯入並配對', async ({ browser }) => {
  test.setTimeout(25 * 60_000);
  await ensureProject(browser, P_IMPORT, undefined, true);
  await uploadDicomB(browser, 'ra01', P_IMPORT, `${F}/DICOM`);
  const s = await startScenario(browser, { id: 'P04-03', title: '影像與標註個別或同時匯入、配對到指定專案', role: 'ra01', manual: MANUAL, project: P_IMPORT });
  const p = s.page;
  for (const d of ['DICOM', 'NIfTI-乙', 'ITK-乙', 'makesense']) sample('四-3', `${F}/${d}`, d);
  before(s, [
    `以 **ra01** 登入；頂端「目前專案」選 **${P_IMPORT}**（請改成自己要匯入的專案）。`,
    `事前準備：先把 3 個 DICOM 研究匯入這個專案——照四-2（「數據管理」→「匯入資料」→「從電腦上傳」→「加入資料夾」選 \`範例檔/四-3/DICOM\` → 確認預檢結果 →「開始上傳」），makesense 標註要配到這 3 個研究（ZZB0401～ZZB0403），上傳完成後按面板右上角「關閉」（或按 Esc）。`,
    `${sampleRef('四-3', '')}底下的 NIfTI-乙、ITK-乙、makesense（網頁匯入用）與「四-3批次匯入」資料夾（批次匯入程式用），全部是合成資料。`,
    '批次匯入程式（終端機部分）要先照四-1 安裝；登入方式見本節終端機步驟（API 存取權杖只對申請時選的專案有效）。',
  ]);
  s.section('說明', [
    `專案「${P_IMPORT}」已先匯入 3 個 DICOM 研究（ZZB0401～ZZB0403）。本節示範：只匯入影像、只匯入標註（配到已存在的影像）、影像與標註一起匯入（網頁與批次匯入程式），以及匯入只進入指定的專案。`,
    '配對規則（畫面說明）：NIfTI／ITK 檔名以 _image、_label 結尾者依同名配對；makesense 標註依檔名配到已匯入的 DICOM（找到該影像的 SOP Instance UID）。先匯入標註、後匯入影像也可以，每次匯入後會重新配對尚未配對的標註。',
  ].join('\n\n'));

  // 匯入時指定專案
  await s.step(`頂端「目前專案」是 ${P_IMPORT}`, p.locator('select#project-switcher'), undefined, {
    detail: '匯入的檔案只會進到目前專案；要匯入別的專案，先在這裡切換。',
  });

  // ① 只匯入影像
  let table = await bundle(s, p, '只選 3 個影像檔（_image.nii.gz）', files('NIfTI-乙', /_image\.nii\.gz$/), '只匯入影像：新增 3 個檔案', '選範例檔 `範例檔/四-3/NIfTI-乙` 內 3 個 _image.nii.gz 檔。');
  const st = p.getByRole('status').filter({ hasText: /共 \d+ 個檔案/ });
  await s.note(`「檔案與配對」列出 3 個影像（${flat(await st.innerText())}）`);

  // ② 只匯入標註（配到已存在的影像）
  table = await bundle(s, p, '只選 3 個標註檔（_label.nii.gz）', files('NIfTI-乙', /_label\.nii\.gz$/), '只匯入標註：新增 3 個檔案', '選範例檔 `範例檔/四-3/NIfTI-乙` 內 3 個 _label.nii.gz 檔。');
  await expect(table.getByRole('row').filter({ hasText: 'zzb_nb01_label' })).toContainText('已配對');
  await s.step('標註自動配到先前匯入的影像', table.getByRole('row').filter({ hasText: 'zzb_nb01_label' }), undefined, {
    detail: '「配對」顯示已配對，「配對對象」是同名的 _image 檔。',
  });
  table = await bundle(s, p, '只選 3 份 makesense JSON', files('makesense', /\.json$/), '只匯入 makesense 標註：新增 3 個檔案', '選範例檔 `範例檔/四-3/makesense` 內 3 個檔案。JSON 內每張影像的 file_name（例如 ZZB0401/IM_001.dcm）對應已匯入的 DICOM 檔。');
  const ms = table.getByRole('row').filter({ hasText: 'zzb_makesense_01' });
  await expect(ms).toContainText('已配對');
  await s.step('makesense 標註配到已匯入的 DICOM 研究', table.getByRole('row').filter({ hasText: 'makesense' }).first(), undefined, {
    detail: '「配對對象」寫出配到的研究（檢查編號、檢查描述與張數），配對依據是 DICOM 影像的 SOP Instance UID。',
  });

  // ③ 影像與標註同時匯入
  table = await bundle(s, p, '同時選 3 組影像＋標註（.mha）', files('ITK-乙', /\.mha$/), '同時匯入：新增 6 個檔案', '選範例檔 `範例檔/四-3/ITK-乙` 內全部 6 個檔案。');
  await expect(table.getByRole('row').filter({ hasText: 'zzb_mb03_label' })).toContainText('已配對');
  await p.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
  await s.step('同時匯入的影像與標註也已配對', table.getByRole('row').filter({ hasText: /zzb_mb0\d_label/ }).last(), undefined, { detail: '先完成下方「操作步驟（終端機：批次匯入程式同時匯入影像與標註並配對）」第 1～4 步，再回網頁做第 32 步。' });
  console.log(`[P04-03] ${flat(await st.innerText())}`);

  // ④ 批次匯入程式：同一個資料夾放影像與標註（DICOM＋makesense、NIfTI 影像＋標註），一次匯入、自動配對（鏡頭外執行，輸出存 C1）
  const acc = `ZZB0431-${hhmm()}`;
  const root = `${process.env.MANUAL_OUT || '/tmp'}/四-3批次匯入`;
  buildBatch(root, acc, 'zzb_makesense_31', [['NIfTI-甲', 'NIfTI']]);
  const tree = listTree(root);
  sample('四-3', root, '四-3批次匯入');
  const log = await withImporter(s.ctx, (run) => { run(`upload --project ${P_IMPORT} ${root}`); });
  log.splice(1, 0, { cmd: `find ${root} -type f | sort   # 批次匯入資料夾內容：影像與標註放在一起`, out: `${tree}\n`, code: 0 });
  for (const c of log) { c.cmd = c.cmd.split(root).join('四-3批次匯入'); c.out = c.out.split(root).join('四-3批次匯入'); }
  saveEvidence('04', 'p04-03_C1.txt', log);
  const up = log.find((c) => / upload --project /.test(c.cmd))!;
  console.log(`[P04-03] importer：\n${up.out}`);
  expect(up.out).toMatch(/匯入 \d+、重複 0、失敗 0/);
  await s.step('按左側選單的「數據管理」', sideNav(p).getByRole('link', { name: SIDE.data, exact: true }), 'click');
  await s.step('點「檔案與配對」分頁', p.getByRole('navigation', { name: '影像分頁' }).getByRole('link', { name: '檔案與配對' }), 'click');
  await expect(table.locator('tbody tr').first()).toBeVisible({ timeout: 30_000 });
  await p.waitForLoadState('networkidle').catch(() => undefined);
  await selectStep(s, '「每頁顯示」改成 50 筆', p.getByRole('combobox', { name: '每頁顯示' }), '50', {
    detail: '檔案列表每頁 20 筆；批次匯入的檔案排在後面，改成每頁 50 筆（或按下方頁碼翻到第 2 頁）才看得到。',
  });
  const naRow = table.getByRole('row').filter({ hasText: 'zzb_na01_label' });
  await expect(naRow).toContainText('已配對');
  await naRow.scrollIntoViewIfNeeded();
  await s.step('批次匯入的 NIfTI 標註配到同一批的影像', naRow, undefined, {
    detail: `批次匯入程式把資料夾內的影像與標註一起匯入（指令與輸出見下方），匯入後依檔名 _image／_label 自動配對。`,
  });
  const msRow = table.getByRole('row').filter({ hasText: 'zzb_makesense_31' });
  await expect(msRow).toContainText('已配對');
  await msRow.scrollIntoViewIfNeeded();
  await s.step(`批次匯入的 makesense 配到同一批的 ${acc}`, msRow, undefined, {
    detail: '批次匯入程式先匯入 DICOM、再匯入標註檔，makesense 依 file_name 配到這次匯入的 DICOM 影像。',
  });
  await p.evaluate(() => window.scrollTo(0, 0));
  console.log(`[P04-03] 批次後：${flat(await st.innerText())}`);
  await s.note(`專案內檔案總數：${flat(await st.innerText())}`);

  // 檢視：分開匯入的影像與標註疊在一起；makesense 方框疊在 DICOM 上
  await s.step('按「檢視 zzb_nb01_image.nii.gz」', table.getByRole('link', { name: '檢視 zzb_nb01_image.nii.gz' }), 'click');
  await expect(p.getByRole('heading', { name: '檢視影像與標註' })).toBeVisible();
  let vp = p.getByTestId('viewport').first();
  await expect(vp).toHaveAttribute('data-ready', '1', { timeout: 60_000 });
  const sel = p.getByLabel('疊上的標註');
  await expect(sel.locator('option:checked')).toContainText('zzb_nb01_label');
  await s.step('「疊上的標註」是另外匯入的 zzb_nb01_label', sel, undefined, { detail: '影像與標註分兩次匯入，配對後在這裡一起顯示。' });
  const slider = p.getByRole('slider', { name: '切面' });
  await s.step('用「切面」滑桿移到第 4 張', slider, undefined, { detail: '本例標註在第 3～6 張。' });
  await slider.fill('4');
  await expect(p.locator('.file-viewer__nav [role=status]')).toContainText('第 4 /');
  await expect(vp).toHaveAttribute('data-ready', '1', { timeout: 60_000 });
  await p.waitForTimeout(800);
  await s.note('標註疊在配對的影像上');
  await s.step('按「← 回檔案與配對」', p.getByRole('link', { name: '← 回檔案與配對' }), 'click');
  await expect(table.locator('tbody tr').first()).toBeVisible();
  await s.step('按「檢視 zzb_makesense_01.json」', table.getByRole('link', { name: '檢視 zzb_makesense_01.json' }), 'click');
  vp = p.getByTestId('viewport').first();
  await expect(vp).toHaveAttribute('data-ready', '1', { timeout: 60_000 });
  await p.waitForTimeout(800);
  console.log(`[P04-03] makesense：${flat(await p.locator('.file-viewer__facts').innerText())}`);
  await s.note('makesense 方框疊在 ZZB0401 第 2 張 DICOM 上', {
    detail: '先匯入的 DICOM、後匯入的 makesense 標註，依檔名對到 DICOM 影像（SOP Instance UID）後畫上方框。',
  });
  await s.step('按「下一張」', p.getByRole('button', { name: '下一張', exact: true }), 'click');
  await expect(vp).toHaveAttribute('data-ready', '1', { timeout: 60_000 });
  await p.waitForTimeout(800);
  await s.note('第 3 張也有方框');

  // ④ 只出現在指定專案
  await p.getByRole('link', { name: '← 回檔案與配對' }).click();
  await expect(table.locator('tbody tr').first()).toBeVisible();
  await selectStep(s, `頂端「目前專案」切到 ${P_IMG}`, p.locator('select#project-switcher'), { label: P_IMG });
  await expect(p.locator('select#project-switcher option:checked')).toHaveText(P_IMG);
  await s.step('按左側選單的「數據管理」', sideNav(p).getByRole('link', { name: SIDE.data, exact: true }), 'click');
  await s.step('點「檔案與配對」分頁', p.getByRole('navigation', { name: '影像分頁' }).getByRole('link', { name: '檔案與配對' }), 'click');
  await expect(table.getByText('這個專案還沒有 NIfTI、ITK 或 makesense 檔案')).toBeVisible({ timeout: 30_000 });
  await s.note(`「${P_IMG}」的「檔案與配對」沒有剛才的檔案`, {
    detail: `剛才匯入的檔案只在「${P_IMPORT}」；其他專案（例如「${P_IMG}」）看不到。`,
  });
  await s.finish();
});
