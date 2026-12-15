import { expect, test } from '@playwright/test';
import { useProject } from '../e2e-acceptance/helpers';
import { userPage } from '../e2e-acceptance/ops';
import { ensureDemoProject, projectIdOf } from './demo-hcc-common';
import { flat } from './img-common';
import { apiAs } from './llm-common';

// smoke 探測（不錄影）：同一批 DICOM 上傳到第二個專案時顯示「新增」還是「重複」；刪除專案後平台節點是否清掉。
//   DUP_PHASE=upload：建 DUP_PROJECT（只有 pi01），pi01 從頁面上傳 DUP_DIRS（逗號分隔），印出預檢與匯入結果
//   DUP_PHASE=delete：admin01 刪除 DUP_PROJECT
const NAME = process.env.DUP_PROJECT || 'SMOKE-G3-TMP-dup';
if (!NAME.startsWith('SMOKE-G3-TMP')) throw new Error('只能用 SMOKE-G3-TMP 開頭的暫時專案');

test('probe 重複影像與刪除清理', async ({ browser }) => {
  test.setTimeout(20 * 60_000);
  if (process.env.DUP_PHASE === 'delete') {
    const a = await apiAs(browser, 'admin01');
    const id = projectIdOf(NAME);
    const r = await a.call('DELETE', `/api/admin/projects/${id}`);
    console.log(`[dup] 刪除 ${NAME}（${id}）：HTTP ${r.status} ${JSON.stringify(r.body).slice(0, 300)}`);
    await a.close();
    return;
  }
  await ensureDemoProject(browser, NAME, [['pi01', 'principal_investigator']]);
  const u = await userPage(browser, 'pi01');
  await useProject(u.page, NAME);
  await u.page.goto('/data/imaging/import');
  const form = u.page.getByRole('form', { name: '從電腦上傳' });
  for (const d of (process.env.DUP_DIRS || '').split(',').filter(Boolean)) await form.locator('#upload-folder').setInputFiles(d);
  const start = form.getByRole('button', { name: /^開始上傳（/ });
  await expect(start).toBeVisible({ timeout: 5 * 60_000 });
  console.log(`[dup] 預檢：${flat(await form.getByRole('region', { name: '預檢結果' }).innerText()).slice(0, 600)}`);
  console.log(`[dup] 按鈕：${flat(await start.innerText())}（disabled=${await start.isDisabled()}）`);
  if (await start.isDisabled()) return;
  await start.click();
  const result = form.getByRole('region', { name: 'DICOM 匯入結果' });
  await expect(result).toContainText(/新增 \d+/, { timeout: 10 * 60_000 });
  await expect(form.getByRole('region', { name: '上傳進度' })).toHaveCount(0, { timeout: 10 * 60_000 });
  console.log(`[dup] 匯入結果：${flat(await result.innerText()).slice(0, 600)}`);
  await u.page.screenshot({ path: `${process.env.MANUAL_ROOT}/dup-${NAME}.png`, fullPage: true });
  await u.ctx.close();
});
