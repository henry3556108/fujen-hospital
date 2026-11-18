import { expect, type Locator, type Page } from '@playwright/test';

// 結構式資料主線（C1～C5）共用：專案、資料檔、資料集名稱與幾個定位小工具。前置見 tab-00-setup.spec.ts。
export const TAB_PROJECT = '手冊-臨床表格研究';
export const CSV = `${process.env.MANUAL_DATA || '/home/manager/fujen-prod/manual/資料'}/synth/tabular/cohort_01.csv`;
/** 預測新病人用（同格式的另一批病人） */
export const CSV_NEW = `${process.env.MANUAL_DATA || '/home/manager/fujen-prod/manual/資料'}/synth/tabular/cohort_02.csv`;
export const DS = '門診病人資料';
export const FEATURES = ['age', 'sex', 'bmi', 'sbp', 'dbp', 'glucose', 'smoker'];
export const COLS = ['patient_id', 'age', 'sex', 'bmi', 'sbp', 'dbp', 'glucose', 'smoker', 'diagnosis', 'time_to_event', 'event', 'study_accession'];

/** 下拉選單中「文字完全相同、找不到才用包含」的選項 value */
export async function optionValue(sel: Locator, text: string) {
  const exact = sel.locator('option', { hasText: new RegExp(`^\\s*${text}\\s*$`) });
  const option = (await exact.count()) ? exact.first() : sel.locator('option', { hasText: text }).first();
  return (await option.getAttribute('value')) ?? text;
}

/** 資料集分頁導覽 */
export const datasetTabs = (page: Page) => page.getByRole('navigation', { name: '資料集分頁' });

/** 鏡頭外直接開資料集的某個分頁（path：view、prepare、stats） */
export async function openDatasetOffCamera(page: Page, path: 'view' | 'prepare' | 'stats' = 'view') {
  await page.goto('/data/tabular');
  await page.waitForLoadState('networkidle').catch(() => undefined);
  const link = page.getByRole('table', { name: '資料集列表' }).getByRole('link', { name: DS, exact: true });
  await expect(link).toBeVisible({ timeout: 30_000 });
  const href = await link.getAttribute('href');
  await page.goto(`${href}/${path}`);
  await expect(page.getByRole('heading', { name: `資料集：${DS}` })).toBeVisible();
  await page.waitForLoadState('networkidle').catch(() => undefined);
}

/** 第二批病人（C2 示範套用前處理範本用，鏡頭外上傳） */
export const DS2 = '手冊-門診病人資料-第二批';
/** C2 存的前處理範本 */
export const RECIPE = '手冊-門診前處理';

/** 鏡頭外用網頁上傳一份 CSV 成資料集（同名已存在就取代）；呼叫前要在結構式資料清單頁 */
export async function uploadDatasetOffCamera(page: Page, file: string, name: string) {
  const form = page.getByRole('form', { name: '上傳 CSV' });
  await form.locator('#csv-file').setInputFiles(file).catch(async () => {
    const chooser = page.waitForEvent('filechooser');
    await form.getByRole('button', { name: '選擇檔案' }).first().click();
    await (await chooser).setFiles(file);
  });
  await expect(form.getByRole('table', { name: '欄位確認' })).toBeVisible({ timeout: 60_000 });
  await form.getByLabel('資料集名稱', { exact: true }).fill(name);
  const replace = form.getByRole('radio', { name: /^取代舊的/ });
  if (await replace.count()) await replace.check();
  await form.getByRole('button', { name: '上傳並驗證', exact: true }).click();
  await expect(page.getByRole('region', { name: `「${name}」的上傳結果` })).toBeVisible({ timeout: 180_000 });
}
