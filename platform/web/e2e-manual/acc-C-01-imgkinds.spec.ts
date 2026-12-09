import { expect, test, type Page } from '@playwright/test';
import { psql } from '../e2e-acceptance/ops';
import { C_PROJECT, RUN_DET, RUN_SEG, cPage, flat, waitRun } from './acc-common-C';

// 組 C 前置（不是手冊情境）：pi01 送出最小的物件偵測（makesense 方框）與影像分割（NIfTI 遮罩）訓練，一次一個，等完成。
async function submit(p: Page, kind: '物件偵測' | '影像分割', name: string, setup: (form: ReturnType<Page['getByRole']>) => Promise<void>) {
  psql(`UPDATE training_settings SET name = name || '-重跑前' || id WHERE name='${name}' AND project_id=(SELECT id FROM projects WHERE name='${C_PROJECT}')`);
  await p.goto('/training/new');
  await p.locator('label.ui-option').filter({ hasText: kind }).click();
  await p.getByRole('button', { name: '下一步：確認資料' }).click();
  await p.waitForTimeout(1000);
  console.log(`[C1] ${kind} 第 2 步：${flat(await p.locator('main').innerText()).slice(0, 500)}`);
  await p.getByRole('button', { name: '下一步：確認並送出' }).click();
  const form = p.getByRole('form', { name: '確認並送出' });
  await expect(form).toBeVisible();
  await form.locator('summary', { hasText: '進階設定：影像範圍、Label、Resize' }).click();
  await form.locator('summary', { hasText: /^進階設定：訓練回合/ }).click();
  await form.evaluate((f) => f.querySelectorAll('details').forEach((d) => ((d as HTMLDetailsElement).open = true)));
  await setup(form);
  await form.locator('#ts-seed').fill('123');
  await form.locator('#ts-hp-backbone').selectOption('simple');
  await form.locator('#ts-hp-epochs').fill('3');
  await form.getByLabel('設定名稱').fill(name);
  await form.getByRole('button', { name: '確認並送出訓練', exact: true }).click();
  const err = p.getByRole('alert').first();
  await expect(p.getByTestId('run-status').or(err)).toBeVisible({ timeout: 60_000 });
  if (!/\/training\/runs\/\d+$/.test(p.url())) throw new Error(`${kind} 送出失敗：${flat(await err.innerText())}`);
  const final = await waitRun(p, 40);
  console.log(`[C1] ${kind} ${p.url()}：${final}`);
  console.log(`[C1] ${kind} 結果：${flat(await p.locator('main').innerText()).slice(0, 1200)}`);
}

test('組 C 前置：偵測與分割', async ({ browser }) => {
  test.setTimeout(90 * 60_000);
  const { page: p } = await cPage(browser, 'pi01');
  await submit(p, '物件偵測', RUN_DET, async (form) => {
    await form.locator('#ts-provider').selectOption('makesense');
    await form.getByLabel('Label（以逗號分隔）').fill('nodule, organ');
    await form.getByLabel('Resize 高（像素）').fill('64');
    await form.getByLabel('Resize 寬（像素）').fill('64');
  });
  await submit(p, '影像分割', RUN_SEG, async (form) => {
    await form.locator('#ts-source').selectOption('files');
    await form.locator('#ts-format').selectOption('nifti');
    await form.getByLabel('Label（以逗號分隔）').fill('lesion, organ');
    await form.getByLabel('Resize 高（像素）').fill('64');
    await form.getByLabel('Resize 寬（像素）').fill('64');
  });
});
