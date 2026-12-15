import { expect, test } from '@playwright/test';
import { useProject } from '../e2e-acceptance/helpers';
import { userPage } from '../e2e-acceptance/ops';
import { DATA, ensureDemoProject } from './demo-hcc-common';
import { flat } from './img-common';

// smoke 探測（不錄影）：找「不合格的序列」示範四段說明。暫時專案 SMOKE-G3-TMP-rej：上傳 SYN-42-1022 的 CT＋專家標註 DICOM-SEG，
// md01 在「自動影像標注」單張模式選 SEG 序列送出，印出畫面的錯誤說明。
const NAME = 'SMOKE-G3-TMP-rej';

test('probe 不合格序列的四段說明', async ({ browser }) => {
  test.setTimeout(15 * 60_000);
  await ensureDemoProject(browser, NAME, [['pi01', 'principal_investigator'], ['md01', 'medical_doctor']]);
  const u = await userPage(browser, 'pi01');
  await useProject(u.page, NAME);
  await u.page.goto('/data/imaging/import');
  const form = u.page.getByRole('form', { name: '從電腦上傳' });
  await form.locator('#upload-folder').setInputFiles(`${DATA}/影像-測試/SYN-42-1022`);
  await form.locator('#upload-files').setInputFiles(`${DATA}/專家標註-參考/SYN-42-1022/SEG0001.dcm`);
  const start = form.getByRole('button', { name: /^開始上傳（/ });
  await expect(start).toBeVisible({ timeout: 5 * 60_000 });
  console.log(`[rej] 預檢：${flat(await form.getByRole('region', { name: '預檢結果' }).innerText()).slice(0, 500)}`);
  if (await start.isEnabled()) {
    await start.click();
    const result = form.getByRole('region', { name: 'DICOM 匯入結果' });
    await expect(result).toContainText(/新增 \d+/, { timeout: 10 * 60_000 });
    console.log(`[rej] 匯入：${flat(await result.innerText()).slice(0, 300)}`);
  }
  await u.ctx.close();

  const m = await userPage(browser, 'md01');
  await useProject(m.page, NAME);
  const p = m.page;
  await p.goto('/labeling/auto');
  const f = p.getByRole('form', { name: '送出自動影像標注' });
  await expect(f.getByLabel('模型', { exact: true })).toBeEnabled({ timeout: 30_000 });
  const study = f.getByLabel('研究', { exact: true });
  const opt = (await study.locator('option').allInnerTexts()).find((t) => t.startsWith('ACC1022'))!;
  await study.selectOption({ label: opt });
  const series = f.getByLabel('序列', { exact: true });
  await expect(series).toBeEnabled({ timeout: 60_000 });
  const sopts = await series.locator('option').allInnerTexts();
  console.log(`[rej] 序列：${sopts.join(' / ')}`);
  const seg = sopts.find((t) => /SEG/i.test(t));
  if (!seg) throw new Error('沒有 SEG 序列');
  await series.selectOption({ label: seg });
  await p.waitForTimeout(2000);
  const image = f.getByLabel('影像', { exact: true });
  console.log(`[rej] 影像：${(await image.locator('option').allInnerTexts()).slice(0, 3).join(' / ')}`);
  await f.getByRole('button', { name: '送出自動影像標注' }).click();
  const alert = f.getByRole('alert').or(p.getByTestId('autolabel-result'));
  await expect(alert.first()).toBeVisible({ timeout: 5 * 60_000 });
  await p.waitForTimeout(1500);
  console.log(`[rej] 結果：${flat(await alert.first().innerText())}`);
  await p.screenshot({ path: `${process.env.MANUAL_ROOT}/demo-06-reject.png`, fullPage: true });
  await m.ctx.close();
});
