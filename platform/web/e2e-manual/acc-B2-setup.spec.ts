import { expect, test } from '@playwright/test';
import { userPage } from '../e2e-acceptance/ops';
import { useProject } from '../e2e-acceptance/helpers';
import { LLM_PROJECT } from './acc-common-D';

// B 組第二輪部署後設定（不是手冊情境，admin01 網頁操作）：
// 1. GPU／CPU 伺服器管理 › GPU 群組：各群組 GPU 型號（選填）= NVIDIA RTX PRO 6000 Blackwell Workstation Edition
// 2. LLM 模型管理 › 載入設定：gemma-3-4b-it 的 GPU 類型改 gpu-shared 並重新載入
const MODEL = 'NVIDIA RTX PRO 6000 Blackwell Workstation Edition';
const SHOT = process.env.B2_SHOT_DIR || '/tmp';

test('B2 部署後設定', async ({ browser }) => {
  test.setTimeout(20 * 60_000);
  const { ctx, page } = await userPage(browser, 'admin01');
  await page.goto('/admin/compute/groups');
  const table = page.getByRole('table', { name: 'GPU 群組列表' });
  await expect(table.locator('tbody tr').first()).toBeVisible({ timeout: 30_000 });
  const names = await table.locator('tbody tr th[scope=row]').allInnerTexts();
  for (const n of names) {
    const row = table.locator('tbody tr').filter({ has: page.getByRole('rowheader', { name: n, exact: true }) });
    if ((await row.innerText()).includes(MODEL)) { console.log(`[B2] ${n} 已設定`); continue; }
    await row.getByRole('button', { name: `編輯 ${n}`, exact: true }).click();
    const form = page.getByRole('form', { name: '編輯 GPU 群組' });
    await form.getByLabel('GPU 型號（選填）').fill(MODEL);
    await form.getByRole('button', { name: '儲存', exact: true }).click();
    await expect(page.getByText(`已更新 GPU 群組「${n}」`)).toBeVisible();
    console.log(`[B2] ${n} → ${MODEL}`);
  }
  await expect(table).toContainText(MODEL);
  console.log(`[B2] 群組：${(await table.innerText()).replace(/\s+/g, ' ')}`);
  await page.screenshot({ path: `${SHOT}/b2-gpu-groups.png`, fullPage: true });

  await useProject(page, LLM_PROJECT);
  await page.goto('/llm/models');
  await page.getByRole('tab', { name: '載入設定' }).click();
  const inst = page.getByRole('table', { name: '已下載的模型' });
  const row = inst.locator('tbody tr').filter({ has: page.getByRole('rowheader', { name: 'gemma-3-4b-it', exact: true }) });
  await row.getByRole('button', { name: '載入設定' }).click();
  const form = page.getByRole('form', { name: 'gemma-3-4b-it 載入設定' });
  await expect(form).toBeVisible();
  const gpu = form.getByRole('group', { name: 'GPU 類型' });
  console.log(`[B2] GPU 類型選項：${(await gpu.innerText()).replace(/\s+/g, ' ')}`);
  await gpu.getByRole('radio', { name: /^gpu-shared/ }).check();
  await form.getByRole('button', { name: '套用並重新載入' }).click();
  await expect(form.getByText('已依新設定重新載入')).toBeVisible({ timeout: 15 * 60_000 });
  await expect(form.getByLabel('gemma-3-4b-it 執行狀態')).toBeVisible({ timeout: 120_000 });
  console.log(`[B2] ${(await form.innerText()).replace(/\s+/g, ' ')}`);
  await page.screenshot({ path: `${SHOT}/b2-gemma-load.png`, fullPage: true });
  await ctx.close();
});
