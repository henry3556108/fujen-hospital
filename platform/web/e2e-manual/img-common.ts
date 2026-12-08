import { expect, type Browser, type Page } from '@playwright/test';
import { useProject } from '../e2e-acceptance/helpers';
import { userPage } from '../e2e-acceptance/ops';

// 影像 AI 主線（img-*.spec.ts）共用：示範專案、資料位置。
// 依序跑：A1 → B1 → B2 → B4 → B3 → B5 → B6 → B7 → B8 → B9 → B10 → D1 → D2（後面的情境用前面做出來的資料）。

/** 示範專案（A1 建立，每次 A1 重建） */
export const IMG_PROJECT = '手冊-胸部影像研究';
/** D1 匯入流程用的新專案 */
export const IMPORT_PROJECT = '手冊-流程匯入';

/** 合成 DICOM（sample-data M1 dicom 去掉 manifest.json）：20 個研究（ACC0001–ACC0020），每個 5 張影像 */
export const DICOM_DIR = `${process.env.MANUAL_DATA || '/home/manager/fujen-prod/manual/資料'}/胸部影像DICOM`;
/** 診斷結果 CSV（accession_number,diagnosis；與上面 20 個研究對應） */
export const DIAG_CSV = `${process.env.MANUAL_DATA || '/home/manager/fujen-prod/manual/資料'}/胸部影像診斷.csv`;
/**
 * B5 自動影像標注用的合成軀幹 CT 假體（ACC8001，60 張切面，資料夾旁的「自動標註CT-產生.py」產生）。
 * 正式機的 MONAI Label 要 3D 體積（至少 8 張切面），上面 5 張一組的示範影像會被拒絕（HTTP 422）。
 */
export const AUTOLABEL_CT_DIR = `${process.env.MANUAL_DATA || '/home/manager/fujen-prod/manual/資料'}/自動標註CT`;
export const AUTOLABEL_ACC = 'ACC8001';

/** 鏡頭外：user 把 DICOM 資料夾上傳到專案（已存在的影像會算「重複」略過，可重跑） */
export async function uploadDicom(browser: Browser, user: string, project: string, dir: string) {
  const u = await userPage(browser, user);
  await useProject(u.page, project);
  await u.page.goto('/data/imaging/import');
  await uploadPanel(u.page.getByRole('form', { name: '從電腦上傳' }), { folders: [dir] });
  await u.ctx.close();
}

export const status = (page: Page, text: string | RegExp) => page.getByRole('status').filter({ hasText: text });
export const flat = (s: string) => s.replace(/\s+/g, ' ').trim();

/** 「從電腦上傳」（2026-12-06 改版）：加入資料夾／檔案（可多次、累加）→ 等預檢 →「開始上傳（N 個檔案，分 M 批）」→ 等匯入結果。回傳結果文字。 */
export async function uploadPanel(form: import('@playwright/test').Locator, add: { folders?: string[]; files?: string[] }) {
  for (const d of add.folders ?? []) await form.locator('#upload-folder').setInputFiles(d);
  if (add.files?.length) await form.locator('#upload-files').setInputFiles(add.files);
  const start = form.getByRole('button', { name: /^開始上傳（/ });
  await expect(start).toBeVisible({ timeout: 5 * 60_000 });
  if (await start.isDisabled()) {
    // 全部已在專案（重跑）：不必再上傳
    const plan = flat(await form.getByRole('region', { name: '預檢結果' }).innerText().catch(() => ''));
    return `（全部已在專案，未上傳）${plan.slice(0, 200)}`;
  }
  await start.click();
  const result = form.getByRole('region', { name: /匯入結果$/ }).last();
  await expect(result).toContainText(/新增 \d+/, { timeout: 10 * 60_000 });
  await expect(form.getByRole('region', { name: '上傳進度' })).toHaveCount(0, { timeout: 10 * 60_000 });
  return flat((await form.innerText()).match(/匯入工作 \d+[^\n]*/g)?.join(' / ') ?? '');
}


/** B6 第 1 次訓練的設定名稱（B7 套用同一份設定再跑） */
export const RUN1 = '胸部CT分類-第1次';

/**
 * 鏡頭外準備（不錄影）：admin01 重建專案 name、加入成員；可選擇再由 uploader 把 DICOM 資料夾上傳進去、匯入診斷 CSV。
 * D1 匯入流程的目標專案用。
 */
export async function prepareProject(
  browser: Browser,
  name: string,
  members: [string, string][],
  data?: { uploader: string; dicom: string; csv?: string },
) {
  const { ctx, page } = await userPage(browser, 'admin01');
  await page.goto('/admin/projects');
  await page.waitForLoadState('networkidle').catch(() => undefined);
  const del = page.getByRole('button', { name: `刪除 ${name}`, exact: true });
  if (await del.count()) {
    await del.click();
    await page.getByRole('dialog').getByRole('button', { name: '確認刪除' }).click();
    await expect(status(page, `已刪除專案「${name}」`)).toBeVisible();
  }
  const form = page.getByRole('form', { name: '新增專案' });
  await form.getByLabel('專案名稱（必填）').fill(name);
  const group = form.getByLabel('GPU 群組');
  const option = (await group.locator('option').allInnerTexts()).find((t) => t.startsWith('gpu-shared'));
  await group.selectOption({ label: option! });
  await form.getByRole('button', { name: '新增專案' }).click();
  await expect(status(page, `已新增專案「${name}」`)).toBeVisible();
  await page.getByRole('table', { name: '專案列表' }).getByRole('link', { name, exact: true }).click();
  await expect(page).toHaveURL(/\/admin\/projects\/\d+/);
  await expect(page.getByRole('heading', { level: 1, name: `專案：${name}` })).toBeVisible();
  await page.locator('main').getByRole('link', { name: '成員與權限', exact: true }).click();
  const f = page.getByRole('form', { name: '設定專案成員' });
  for (const [user, role] of members) {
    await f.getByLabel('帳號').selectOption({ label: user });
    await f.getByLabel('角色').selectOption({ label: role });
    await f.getByRole('button', { name: '加入專案' }).click();
    await expect(status(page, `已將「${user}」設定為`)).toBeVisible();
  }
  await ctx.close();
  if (!data) return;
  const u = await userPage(browser, data.uploader);
  await useProject(u.page, name);
  await u.page.goto('/data/imaging/import');
  await uploadPanel(u.page.getByRole('form', { name: '從電腦上傳' }), { folders: [data.dicom] });
  if (data.csv) {
    await u.page.goto('/labeling/datasets');
    const c = u.page.getByRole('form', { name: '匯入診斷結果' });
    await c.locator('input[type=file]').setInputFiles(data.csv);
    await c.getByLabel('用哪一種編號對照影像').selectOption('accession_number');
    await expect(c.getByTestId('csv-preview')).toBeVisible();
    await c.getByRole('button', { name: '匯入', exact: true }).click();
    await expect(u.page.getByTestId('csv-result')).toBeVisible({ timeout: 60_000 });
  }
  await u.ctx.close();
}

// ---------- 2026-12-06 上傳改版：鏡頭前的「加入檔案／加入資料夾 → 預檢 → 開始上傳」步驟 ----------
type Sc = import('./kit').Scenario;
type StepOpt = Parameters<Sc['step']>[3];
/** 按「加入資料夾」或「加入檔案」選取；截「已加入 N 個檔案」那一行與按鈕區 */
export async function addStep(s: Sc, form: import('@playwright/test').Locator, kind: 'folder' | 'files', caption: string, paths: string | string[], o?: StepOpt) {
  const p = s.page;
  const ch = p.waitForEvent('filechooser');
  await form.getByRole('button', { name: kind === 'folder' ? '加入資料夾' : '加入檔案', exact: true }).click();
  await (await ch).setFiles(paths);
  await expect(form.getByRole('status').filter({ hasText: /已加入 \d+ 個檔案/ })).toBeVisible();
  await p.waitForTimeout(500);
  await s.step(caption, form.locator('.rd-upload-pickers'), undefined, o);
}
/** 等預檢完成、截預檢結果，再按「開始上傳（N 個檔案，分 M 批）」並等結果；回傳結果文字 */
export async function planAndStart(s: Sc, form: import('@playwright/test').Locator, planCaption: string, o?: StepOpt) {
  const start = form.getByRole('button', { name: /^開始上傳（/ });
  await expect(start).toBeVisible({ timeout: 5 * 60_000 });
  const plan = form.getByRole('region', { name: '預檢結果' });
  if (await start.isDisabled()) {
    // 重拍時影像已在專案：勾「已在專案的檔案也送出」，結果會是「重複」（不會再存一份）
    console.log('[upload] 全部已在專案，勾選「已在專案的檔案也送出」');
    await plan.getByRole('checkbox').first().check();
    await expect(start).toBeEnabled();
  }
  console.log(`[upload] 預檢：${flat(await plan.innerText()).slice(0, 300)}`);
  await s.step(planCaption, plan, undefined, o ?? {
    detail: '預檢只讀每個檔案的開頭，還沒有上傳。列出病人、檢查、序列與張數；已在專案的影像預設不再上傳；不是影像的雜檔（例如 Thumbs.db、.txt）會略過、不算失敗。',
  });
  const label = await start.innerText();
  await s.step(`按「${flat(label)}」`, start, 'click', {
    detail: '檔案多時會自動分批送出，畫面顯示進度；同一次上傳的所有批次合成一筆匯入紀錄（DICOM 與標註檔各一筆）。上傳完成前請不要關閉頁面。',
  });
  const result = form.getByRole('region', { name: /匯入結果$/ }).last();
  await s.wait('等待上傳與匯入完成', () => expect(result).toContainText(/新增 \d+/, { timeout: 10 * 60_000 }));
  await expect(form.getByRole('region', { name: '上傳進度' })).toHaveCount(0, { timeout: 10 * 60_000 });
  const text = flat((await form.innerText()).match(/匯入工作 \d+[^\n]*/g)?.join(' / ') ?? '');
  console.log(`[upload] 結果：${text}`);
  return text;
}
