import fs from 'node:fs';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { SIDE, sideNav } from '../e2e-acceptance/helpers';
import { B, MANUAL, P_IMPORT, ensureProject, flat, saveEvidence, withImporter } from './acc-common-B';
import { startScenario, type Scenario } from './kit';

// 四-2（ra01）：DICOM、NIfTI、ITK（.mha）、makesense JSON 各匯入 3 筆到 ZZ素材_影像匯入（鏡頭外先重建專案）。
// 網頁匯入後看「檔案與配對」，DICOM 在標註工作台開啟；最後鏡頭外用批次匯入程式匯入 NIfTI／ITK 資料夾（C1）。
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
async function result(s: Scenario, form: Locator, title: string, caption: string) {
  const r = form.getByRole('region', { name: title });
  await s.wait('等待匯入完成', () => expect(r).toContainText(/新增 \d+、重複 \d+、失敗 \d+/, { timeout: 5 * 60_000 }), { manual: false });
  console.log(`[P04-02] ${title}：${flat(await r.innerText()).slice(0, 200)}`);
  await s.step(caption, r, undefined, { zoom: false });
}

test('P04-02 匯入 DICOM、NIfTI、ITK、makesense', async ({ browser }) => {
  test.setTimeout(25 * 60_000);
  await ensureProject(browser, P_IMPORT, undefined, true);
  const s = await startScenario(browser, { id: 'P04-02', title: '匯入 DICOM、NIfTI、ITK 與 makesense 檔案', role: 'ra01', manual: MANUAL, project: P_IMPORT });
  const p = s.page;
  s.section('說明', '本節使用合成測試資料：DICOM 3 個研究（ZZB0401～ZZB0403，每個 4 張）、NIfTI 3 組（.nii.gz，影像＋標註）、ITK MetaImage 3 組（.mha，影像＋標註）、makesense 匯出的 JSON 3 份（方框標註，對應上述 3 個 DICOM 研究）。');

  // DICOM 資料夾
  await openImport(s, p);
  await source(s, p, '從電腦上傳');
  let form = p.getByRole('form', { name: '從電腦上傳' });
  await expect(form).toBeVisible();
  await s.step('勾選「選擇整個資料夾」', form.getByRole('checkbox', { name: '選擇整個資料夾（保留資料夾路徑）' }), 'click');
  await s.step('按「選擇資料夾」，選 DICOM 資料夾（3 個研究）', form.getByRole('button', { name: '選擇資料夾' }), { upload: `${F}/DICOM` });
  await s.step(`按「上傳到「${P_IMPORT}」」`, form.getByRole('button', { name: /^上傳到「/ }), 'click');
  await result(s, form, 'DICOM 匯入結果', 'DICOM：新增 12 張（3 個研究）');

  // NIfTI：同一個表單，取消資料夾模式，選檔
  await s.step('取消勾選「選擇整個資料夾」', form.getByRole('checkbox', { name: '選擇整個資料夾（保留資料夾路徑）' }), 'click');
  await s.step('按「選擇檔案」，選 3 組 NIfTI（.nii.gz）', form.getByRole('button', { name: '選擇檔案' }), { upload: files('NIfTI-甲', /\.nii\.gz$/) }, {
    detail: '檔名以 _image 結尾的是影像、_label 結尾的是標註，同名的一組會自動配對。',
  });
  await s.step(`按「上傳到「${P_IMPORT}」」`, form.getByRole('button', { name: /^上傳到「/ }), 'click');
  await result(s, form, '影像與標註檔匯入結果', 'NIfTI：新增 6 個檔案（3 組）');

  // ITK 與 makesense：「匯入影像與標註檔」
  await source(s, p, '匯入影像與標註檔');
  form = p.getByRole('form', { name: '匯入影像與標註檔' });
  await expect(form).toBeVisible();
  await s.step('按「選擇檔案」，選 3 組 ITK（.mha）', form.getByRole('button', { name: '選擇檔案' }), { upload: files('ITK-甲', /\.mha$/) });
  await s.step(`按「上傳到「${P_IMPORT}」」`, form.getByRole('button', { name: /^上傳到「/ }), 'click');
  await result(s, form, '影像與標註檔匯入結果', 'ITK：新增 6 個檔案（3 組）');
  await s.step('按「選擇檔案」，選 3 份 makesense JSON', form.getByRole('button', { name: '選擇檔案' }), { upload: files('makesense', /\.json$/) }, {
    detail: 'makesense 匯出的 JSON 記錄每張影像的檔名與方框；平台依檔名配到專案內已匯入的 DICOM 影像。',
  });
  await s.step(`按「上傳到「${P_IMPORT}」」`, form.getByRole('button', { name: /^上傳到「/ }), 'click');
  await result(s, form, '影像與標註檔匯入結果', 'makesense：新增 3 個檔案');
  await s.step('按「看檔案與配對」', form.getByRole('link', { name: '看檔案與配對' }), 'click');
  const table = p.getByRole('table', { name: '檔案列表' });
  await expect(table.locator('tbody tr').first()).toBeVisible();
  await expect(p.getByRole('status').filter({ hasText: /共 \d+ 個檔案/ })).toBeVisible();
  console.log(`[P04-02] 檔案與配對：${flat(await p.getByRole('status').filter({ hasText: /共 \d+ 個檔案/ }).innerText())}`);
  await s.step('「檔案與配對」列出 NIfTI、ITK、makesense 與配對', table, undefined, {
    zoom: false,
    detail: '「格式」欄分別是 NIfTI、ITK（.mha）、makesense；「內容」寫尺寸或標註筆數；「配對對象」寫標註配到哪個影像或哪個 DICOM 研究。',
  });
  await p.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
  await s.note('makesense 標註配到 ZZB0401～ZZB0403 的 DICOM');

  // DICOM 在工作台開啟
  await s.step('按左側選單的「數據管理」', sideNav(p).getByRole('link', { name: SIDE.data, exact: true }), 'click');
  const list = p.getByRole('table', { name: '影像清單' });
  await expect(list).toContainText('ZZB0401');
  await s.step('影像清單列出 3 個 DICOM 研究', list, undefined, { zoom: false });
  await s.step('點研究 ZZB0401', list.getByRole('link', { name: /ZZB0401/ }).first(), 'click');
  await p.waitForLoadState('networkidle').catch(() => undefined);
  await s.step('按「開始標註」在檢視器開啟', p.getByRole('link', { name: /開始標註/ }).or(p.getByRole('button', { name: /開始標註/ })).first(), 'click');
  const vp = p.getByTestId('viewport').first();
  await s.wait('等待影像載入', () => expect(vp).toHaveAttribute('data-ready', '1', { timeout: 60_000 }), { manual: false });
  await s.note('DICOM 影像在標註工作台的檢視器顯示');

  // 鏡頭外：批次匯入程式匯入 NIfTI／ITK 資料夾（C1）
  const log = await withImporter(s.ctx, (run) => {
    run(`upload --project ${P_IMPORT} ${F}/批次匯入程式`);
  });
  saveEvidence('04', 'p04-02_C1.txt', log);
  console.log(`[P04-02] importer：\n${log.map((c) => c.out).join('\n')}`);
  await p.goto('/data/imaging/files');
  await expect(table.locator('tbody tr').first()).toBeVisible();
  await p.waitForLoadState('networkidle').catch(() => undefined);
  await s.note('批次匯入程式匯入的 NIfTI、ITK 也列在「檔案與配對」', {
    detail: '用批次匯入程式匯入同樣支援這三種格式（指令與輸出見下方）；匯入後一樣自動配對。',
  });
  await s.finish();
});
