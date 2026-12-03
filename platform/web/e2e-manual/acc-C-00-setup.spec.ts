import { expect, test } from '@playwright/test';
import { useProject } from '../e2e-acceptance/helpers';
import { PROJECT_TABS, adminTab, projectTab, userPage } from '../e2e-acceptance/ops';
import { uploadDatasetOffCamera } from './tab-common';
import { C_CSV, C_DIAG, C_DICOM, C_DS, C_MAKESENSE, C_NIFTI, C_PROJECT, flat } from './acc-common-C';

// 組 C 前置（不是手冊情境）：admin01 建「ZZ素材_建模」並加成員；pi01 上傳 DICOM、makesense、NIfTI，匯入診斷 CSV；ra01 上傳結構式資料。可重跑。
const MEMBERS: [string, string][] = [
  ['pi01', 'Principal Investigator'],
  ['md01', 'Medical Doctor'],
  ['ra01', 'Research Assistant'],
  ['ca01', 'Coder Assistant'],
  ['vw01', 'Viewer'],
];

test('組 C 前置', async ({ browser }) => {
  test.setTimeout(20 * 60_000);
  const { ctx, page } = await userPage(browser, 'admin01');
  await adminTab(page, '專案');
  await page.waitForLoadState('networkidle');
  const table = page.getByRole('table', { name: '專案列表' });
  await expect(table).toBeVisible();
  if (!(await table.getByRole('link', { name: C_PROJECT, exact: true }).count())) {
    const form = page.getByRole('form', { name: '新增專案' });
    await form.getByLabel('專案名稱（必填）', { exact: true }).fill(C_PROJECT);
    await form.getByLabel('說明', { exact: true }).fill('招標逐點素材（組 C：建模管理、模型部署）用測試專案，合成資料');
    const group = form.getByLabel('GPU 群組', { exact: true });
    const opts = (await group.locator('option').allInnerTexts()).map((s) => s.trim());
    console.log(`[C0] GPU 群組選項：${opts.join(' / ')}`);
    const option = opts.find((t) => t.startsWith('gpu-shared'));
    if (option) await group.selectOption({ label: option });
    await form.getByRole('button', { name: '新增專案', exact: true }).click();
    await expect(page.getByRole('status').filter({ hasText: `已新增專案「${C_PROJECT}」` })).toBeVisible();
  }
  await projectTab(page, C_PROJECT, PROJECT_TABS.members);
  const members = page.getByRole('table', { name: '目前的專案成員' });
  await expect(members).toBeVisible();
  await page.waitForLoadState('networkidle');
  for (const [user, role] of MEMBERS) {
    await expect(members.getByRole('rowheader').first().or(members.getByText('這個專案還沒有成員。'))).toBeVisible();
    const row = members.getByRole('row').filter({ has: page.getByRole('rowheader', { name: user, exact: true }) });
    if (await row.count()) continue;
    const form = page.getByRole('form', { name: '設定專案成員' });
    const userSelect = form.getByLabel('帳號', { exact: true });
    const label = (await userSelect.locator('option').allInnerTexts()).map((s) => s.trim()).find((t) => t === user || t.startsWith(`${user}（`));
    await userSelect.selectOption({ label: label! });
    await form.getByLabel('角色', { exact: true }).selectOption({ label: role });
    await form.getByRole('button', { name: '加入專案', exact: true }).click();
    await expect(page.getByRole('status').filter({ hasText: `已將「${user}」設定為「${C_PROJECT}」的 ${role}` })).toBeVisible();
  }
  console.log(`[C0] 成員：${flat(await members.innerText())}`);
  await ctx.close();

  // pi01：影像
  const u = await userPage(browser, 'pi01');
  await useProject(u.page, C_PROJECT);
  await u.page.goto('/data/imaging/import');
  const up = u.page.getByRole('form', { name: '從電腦上傳' });
  await up.getByRole('checkbox', { name: '選擇整個資料夾（保留資料夾路徑）' }).check();
  await up.locator('input[type=file]').setInputFiles(C_DICOM);
  await up.getByRole('button', { name: /^上傳到「/ }).click();
  await expect(up.getByRole('region', { name: 'DICOM 匯入結果' })).toContainText(/新增 \d+、重複 \d+、失敗 \d+/, { timeout: 5 * 60_000 });
  console.log(`[C0] DICOM：${flat(await up.getByRole('region', { name: 'DICOM 匯入結果' }).innerText()).slice(0, 200)}`);
  await u.page.goto('/data/imaging/import');
  const up2 = u.page.getByRole('form', { name: '從電腦上傳' });
  await up2.locator('input[type=file]').setInputFiles([...C_MAKESENSE, ...C_NIFTI]);
  await up2.getByRole('button', { name: /^上傳到「/ }).click();
  await u.page.waitForTimeout(3000);
  await expect(up2.getByRole('button', { name: /^上傳到「/ })).toBeEnabled({ timeout: 5 * 60_000 });
  console.log(`[C0] 檔案：${flat(await up2.innerText()).slice(0, 600)}`);
  // 診斷 CSV
  await u.page.goto('/labeling/datasets');
  const c = u.page.getByRole('form', { name: '匯入診斷結果' });
  await c.locator('input[type=file]').setInputFiles(C_DIAG);
  await c.getByLabel('用哪一種編號對照影像').selectOption('accession_number');
  await expect(c.getByTestId('csv-preview')).toBeVisible();
  await c.getByRole('button', { name: '匯入', exact: true }).click();
  await expect(u.page.getByTestId('csv-result')).toBeVisible({ timeout: 60_000 });
  console.log(`[C0] 診斷：${flat(await u.page.getByTestId('csv-result').innerText()).slice(0, 300)}`);
  await u.ctx.close();

  // ra01：結構式資料
  const r = await userPage(browser, 'ra01');
  await useProject(r.page, C_PROJECT);
  await r.page.goto('/data/tabular');
  await r.page.waitForLoadState('networkidle').catch(() => undefined);
  if (!(await r.page.getByRole('table', { name: '資料集列表' }).getByRole('link', { name: C_DS, exact: true }).count())) {
    await r.page.locator('main').getByRole('link', { name: /上傳 CSV/ }).click();
    await uploadDatasetOffCamera(r.page, C_CSV, C_DS);
  }
  console.log('[C0] 結構式資料完成');
  await r.ctx.close();
});
