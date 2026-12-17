import fs from 'node:fs';
import path from 'node:path';
import { expect, type Browser, type Locator, type Page } from '@playwright/test';
import { SIDE, sideNav, useProject } from '../e2e-acceptance/helpers';
import type { Scenario } from './kit';
import { userPage } from '../e2e-acceptance/ops';

// 招標逐點素材 組 C（六、七）共用：自己的專案「ZZ素材_建模」、資料位置、小工具。
// 前置：acc-C-00-setup.spec.ts（建專案、成員、上傳影像與表格）。

export const C_PROJECT = 'ZZ素材_建模';
export const MANUAL = '08-招標逐點';
const DATA = process.env.MANUAL_DATA || '/home/manager/fujen-prod/manual/資料';
/** 胸部 DICOM 複本（20 個研究，每個 5 張；UID 已換 2.25.<UUID>，編號 ZZC0001～ZZC0020） */
export const C_DICOM = `${DATA}/zz素材/C建模/DICOM`;
/** 診斷結果（15 個研究：normal／abnormal） */
export const C_DIAG = `${DATA}/zz素材/C建模/診斷.csv`;
/** makesense（COCO）方框標註：study_0001～0003 */
export const C_MAKESENSE = [1, 2, 3].map((n) => `${DATA}/zz素材/C建模/makesense_00${n}.json`);
/** NIfTI 影像與遮罩（3 例） */
export const C_NIFTI = [1, 2, 3].flatMap((n) => [`${DATA}/synth/nifti/case_00${n}_image.nii.gz`, `${DATA}/synth/nifti/case_00${n}_label.nii.gz`]);
/** 結構式資料 */
export const C_CSV = `${DATA}/synth/tabular/cohort_01.csv`;
export const C_CSV_NEW = `${DATA}/synth/tabular/cohort_02.csv`;
export const C_DS = 'ZZ素材_門診資料';

/** 訓練設定名稱 */
export const RUN_CLS = 'ZZ素材_影像分類';
export const RUN_DET = 'ZZ素材_物件偵測';
export const RUN_SEG = 'ZZ素材_影像分割';
export const RUN_TCLS = 'ZZ素材_結構式分類';
export const RUN_TREG = 'ZZ素材_結構式迴歸';
export const DEPLOY_TITLE = 'ZZ素材_胸部影像分類';

export const EVID = '/home/manager/fujen-prod/manual/evidence';
export const flat = (s: string) => s.replace(/\s+/g, ' ').trim();
export const status = (page: Page, text: string | RegExp) => page.getByRole('status').filter({ hasText: text });

/** 下載的檔案存到 evidence/<小節>/ 下（名稱照素材規格） */
export function evidPath(section: string, name: string) {
  const dir = path.join(EVID, section);
  fs.mkdirSync(dir, { recursive: true });
  return path.join(dir, name);
}

/** 鏡頭外：開 user 的瀏覽器並切到組 C 專案 */
export async function cPage(browser: Browser, user: string) {
  const u = await userPage(browser, user);
  await useProject(u.page, C_PROJECT);
  return u;
}

/** 等一個訓練頁的狀態到終點，回傳狀態文字 */
export async function waitRun(page: Page, minutes = 40) {
  const st = page.getByTestId('run-status');
  await expect(st).toHaveText(/目前狀態：(已完成|失敗|已取消)/, { timeout: minutes * 60_000 });
  return flat(await st.innerText());
}

/** 鏡頭前：建模管理 →「訓練設定」→ 取消「只看我建立的」→ 在 name 按「套用」，回傳「確認並送出」表單 */
export async function applySetting(s: Scenario, name: string) {
  const p = s.page;
  await s.step('按左側選單的「建模管理」', sideNav(p).getByRole('link', { name: SIDE.training, exact: true }), 'click');
  await s.step('點「訓練設定」分頁', p.getByRole('navigation', { name: '建模管理分頁' }).getByRole('link', { name: '訓練設定' }), 'click');
  const mine = p.getByRole('checkbox', { name: '只看我建立的' });
  await mine.waitFor();
  if (await mine.isChecked()) await s.step('取消勾選「只看我建立的」', mine, 'click');
  await searchSetting(s, name);
  await s.step(`在「${name}」按「套用」`, p.getByRole('link', { name: `套用「${name}」`, exact: true }).first(), 'click');
  const form = p.getByRole('form', { name: '確認並送出' });
  await expect(form).toBeVisible();
  await expect(p.getByText(`已套用訓練設定「${name}」`)).toBeVisible();
  return form;
}

/** 鏡頭前：建模管理 →「訓練紀錄」→ name 那一列「查看結果」，回傳訓練編號 */
export async function openRun(s: Scenario, name: string) {
  const p = s.page;
  await s.step('按左側選單的「建模管理」', sideNav(p).getByRole('link', { name: SIDE.training, exact: true }), 'click');
  const table = p.getByRole('table', { name: '訓練清單' });
  const row = table.locator('tbody tr').filter({ has: p.getByRole('cell', { name, exact: true }) }).first();
  await expect(row).toBeVisible({ timeout: 30_000 });
  await s.step(`「訓練紀錄」找到「${name}」`, row);
  await s.step('按這一列的「查看結果」', row.getByRole('link', { name: /^查看結果 #\d+$/ }), 'click');
  await expect(p).toHaveURL(/\/training\/runs\/\d+$/);
  return Number(/\/training\/runs\/(\d+)/.exec(p.url())![1]);
}

/** 填數字欄位：被收在「進階設定（一般不需要調整）」裡時先展開 */
export async function revealIn(s: Scenario, scope: Locator, target: Locator, inner: Locator) {
  if (await target.isVisible()) return;
  const details = scope.locator('details:not([open])').filter({ has: inner }).last();
  await s.step('展開「進階設定（一般不需要調整）」', details.locator('> summary'), 'click');
}

/** 鏡頭前：模型部署與推論服務 → 點名稱為 name 的模型（同名取最上面＝最新） */
export async function openModel(s: Scenario, name: string) {
  const p = s.page;
  await s.step('按左側選單的「模型部署與推論服務」', sideNav(p).getByRole('link', { name: SIDE.models, exact: true }), 'click');
  const models = p.getByRole('table', { name: '模型清單' });
  await expect(models).toBeVisible();
  const row = models.locator('tbody tr').filter({ hasText: name }).first();
  await expect(row).toBeVisible({ timeout: 30_000 });
  console.log(`[${s.opts.id}] 模型列：${flat(await row.innerText())}`);
  await s.step(`點模型「${name}」`, row.getByRole('link').first(), 'click');
  await expect(p).toHaveURL(/\/models\/\d+/);
  return Number(/\/models\/(\d+)/.exec(p.url())![1]);
}
export const modelTabs = (p: Page) => p.getByRole('navigation', { name: '模型分頁' });

/** 鏡頭前：模型 →「模型部署」→「模型下載」 */
export async function openDownload(s: Scenario, name: string) {
  const p = s.page;
  await openModel(s, name);
  await s.step('點「模型部署」分頁', modelTabs(p).getByRole('link', { name: '模型部署', exact: true }), 'click');
  await s.step('點「模型下載」', p.getByRole('navigation', { name: '模型部署分頁' }).getByRole('link', { name: '模型下載' }), 'click');
  await expect(p.getByRole('region', { name: '下載模型檔' })).toBeVisible();
}

/** 按「下載模型」並把檔案存到 evidence/<section>/<prefix>-<原檔名>，回傳路徑 */
export async function downloadModel(s: Scenario, section: string, prefix: string, caption: string) {
  const p = s.page;
  const dl = p.waitForEvent('download', { timeout: 180_000 });
  await s.step(caption, p.getByRole('button', { name: /^下載模型「/ }), 'click');
  const d = await dl;
  const file = evidPath(section, `${prefix}-${d.suggestedFilename()}`);
  await d.saveAs(file);
  console.log(`[${s.opts.id}] 下載：${file}（${fs.statSync(file).size} bytes）`);
  return file;
}

/** 鏡頭前：「訓練設定」清單每頁 20 筆，ZZ素材_ 的設定不一定在第 1 頁：在「搜尋設定」輸入名稱，清單只列符合的設定 */
export async function searchSetting(s: Scenario, name: string, detail = '清單每頁 20 筆；輸入名稱（或名稱的一部分）可直接找到要的設定，不必翻頁。') {
  const p = s.page;
  const box = p.getByRole('searchbox', { name: '搜尋設定' });
  await box.fill(name);
  await expect(p.getByRole('table', { name: '訓練設定清單' }).locator('tbody tr').first()).toBeVisible({ timeout: 30_000 });
  await s.step(`「搜尋設定」輸入 ${name}`, box, undefined, detail ? { detail } : {});
}

/**
 * 鏡頭前（建立訓練任務第 3 步）：按表單最下面的「確認設定」→ 右側滑出「送出前確認」→ 填「設定名稱」。
 * 回傳面板；呼叫端再按面板裡的「開始訓練」（dialog.getByRole('button', { name: '開始訓練', exact: true })）。
 */
export async function confirmSettings(s: Scenario, form: Locator, name: string, o: { nameCaption?: string; nameDetail?: string; summaryDetail?: string } = {}) {
  const p = s.page;
  const btn = form.getByRole('button', { name: '確認設定', exact: true });
  await btn.scrollIntoViewIfNeeded();
  await s.step('按表單最下面的「確認設定」', btn, 'click');
  const dlg = p.getByRole('dialog', { name: '送出前確認' });
  await expect(dlg).toBeVisible({ timeout: 30_000 });
  await p.waitForTimeout(400); // 滑入動畫
  console.log(`[${s.opts.id}] 送出前確認：${flat(await dlg.innerText()).slice(0, 600)}`);
  await s.step('右側滑出「送出前確認」，上方列出設定摘要', dlg, undefined, {
    zoom: false,
    detail: o.summaryDetail ?? '摘要列出這次訓練的資料、任務與主要設定；要修改時按面板下方「返回修改」。',
  });
  const input = dlg.getByLabel('設定名稱', { exact: true });
  await input.fill(name);
  await s.step(o.nameCaption ?? `「設定名稱」輸入 ${name}`, input, undefined, o.nameDetail ? { detail: o.nameDetail } : {});
  return dlg;
}
