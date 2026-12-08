import { expect, test } from '@playwright/test';
import { userPage } from '../e2e-acceptance/ops';
import { SIDE, sideNav, useProject } from '../e2e-acceptance/helpers';

// A2 第五輪（鏡頭外，不進手冊）：在「建模管理 › 訓練紀錄」網頁刪除示範殘留的試參／失敗訓練。
// CLEAN='[["ZZ素材_建模","試參",[45,46,48]],...]'；每筆：專案、名稱關鍵字、要刪的編號。
test('A2R5 clean', async ({ browser }) => {
  test.setTimeout(10 * 60_000);
  const jobs = JSON.parse(process.env.CLEAN || '[]') as [string, string, number[]][];
  const u = await userPage(browser, 'pi01');
  const p = u.page;
  await p.goto('/');
  for (const [project, kw, ids] of jobs) {
    await useProject(p, project);
    await sideNav(p).getByRole('link', { name: SIDE.training, exact: true }).click();
    const table = p.getByRole('table', { name: '訓練清單' });
    await table.locator('tbody tr').first().waitFor({ timeout: 30_000 });
    await p.getByLabel('名稱關鍵字').fill(kw);
    await p.waitForTimeout(1200);
    for (const id of ids) {
      const row = table.locator('tbody tr').filter({ has: p.getByRole('cell', { name: `#${id}`, exact: true }) });
      const name = (await row.locator('td').nth(1).innerText()).trim();
      await row.getByRole('button', { name: `刪除 #${id}`, exact: true }).click();
      const d = p.getByRole('dialog', { name: '刪除訓練紀錄' });
      await expect(d).toContainText(`#${id}`);
      await d.getByRole('button', { name: '刪除', exact: true }).click();
      await expect(p.getByText(`已刪除訓練 #${id}`)).toBeVisible({ timeout: 30_000 });
      await expect(row).toHaveCount(0, { timeout: 30_000 });
      console.log(`[A2R5] ${project} 刪除訓練 #${id}「${name}」`);
    }
  }
  await u.ctx.close();
});
