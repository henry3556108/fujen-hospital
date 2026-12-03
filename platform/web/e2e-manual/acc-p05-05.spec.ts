import { expect, test } from '@playwright/test';
import { SIDE, sideNav } from '../e2e-acceptance/helpers';
import { MANUAL, P_IMG, flat } from './acc-common-B';
import { startScenario } from './kit';

// 五-5（md01）：ZZ素材_影像 的 ACC8001（60 張合成軀幹 CT 假體，acc-B-setup 已由 ra01 上傳）送 MONAI Label 自動標註，
// 在工作台開啟草稿、用筆刷補塗、儲存；標註清單來源為「自動標註」。重跑時鏡頭外先用畫面刪掉上次的自動標註（只刪本專案、本研究）。
const ACC = 'ACC8001';
const SLICE = '第 36 張';

test('P05-05 MONAI Label 自動標註後人工修正', async ({ browser }) => {
  test.setTimeout(20 * 60_000);
  const s = await startScenario(browser, { id: 'P05-05', title: '用 MONAI Label 自動標註，再人工修正', role: 'md01', manual: MANUAL, project: P_IMG });
  const p = s.page;

  await s.step('按左側選單的「影像標註」', sideNav(p).getByRole('link', { name: SIDE.labeling, exact: true }), 'click');
  await s.step('點「自動標註」分頁', p.getByRole('navigation', { name: '影像標註分頁' }).getByRole('link', { name: '自動標註' }), 'click');
  const form = p.getByRole('form', { name: '送出自動標註' });
  const model = form.getByLabel('模型', { exact: true });
  await expect(model).toBeEnabled({ timeout: 30_000 });
  const models = await model.locator('option').allInnerTexts();
  console.log(`[P05-05] 可用模型：${models.join(' / ')}`);
  const pick = models.find((m) => m.startsWith('segmentation（')) ?? models[0];
  await s.step('「模型」下拉選單列出自動標註服務提供的模型', model, undefined, {
    detail: `選項：${models.filter((m) => m.trim()).join('；')}。名稱與 MONAI Label 服務回報的模型（segmentation、segmentation_spleen）相同。`,
  });
  await s.step('「模型」選 segmentation（全身器官分割）', model, { select: { label: pick } });
  const study = form.getByLabel('研究', { exact: true });
  const opt = (await study.locator('option').allInnerTexts()).find((t) => t.startsWith(ACC));
  if (!opt) throw new Error(`研究清單沒有 ${ACC}`);
  await s.step(`「研究」選 ${ACC}`, study, { select: { label: opt } });
  const image = form.getByLabel('影像', { exact: true });
  await expect(image).toBeEnabled({ timeout: 60_000 });
  await s.step(`「影像」選${SLICE}`, image, { select: { label: SLICE } }, { detail: '模型用整個序列（3D）推論，結果存回選的這一張。' });
  const submit = form.getByRole('button', { name: '送出自動標註' });
  await s.step('按「送出自動標註」', submit, 'click');
  const result = p.getByTestId('autolabel-result');
  await s.wait('等待自動標註完成', async () => {
    const deadline = Date.now() + 10 * 60_000;
    for (;;) {
      await expect(result.or(form.getByRole('alert'))).toBeVisible({ timeout: 180_000 });
      if (await result.isVisible()) break;
      const err = flat(await form.getByRole('alert').innerText());
      console.log(`[P05-05] 送出失敗：${err}`);
      if (!/稍後|無法連線|503/.test(err) || Date.now() > deadline) throw new Error(`自動標註失敗：${err}`);
      await p.waitForTimeout(15_000);
      await submit.click();
      await expect(submit).toBeEnabled({ timeout: 180_000 });
    }
    await expect(result).toContainText(/自動標註完成：已存為.*標註 #\d+/);
  }, { manual: false });
  const rtxt = flat(await result.innerText());
  console.log(`[P05-05] ${rtxt}`);
  const annotationId = /標註 #(\d+)/.exec(rtxt)![1];
  await s.step('顯示「自動標註完成」與標註編號', result, undefined);
  const runs = p.getByRole('table', { name: '自動標註執行紀錄' });
  if (await runs.count()) {
    console.log(`[P05-05] 執行紀錄：${flat(await runs.innerText()).slice(0, 300)}`);
    await s.step('「自動標註執行紀錄」多了這一筆', runs.locator('tbody tr').first(), undefined);
  }

  await s.step('按「在標註工作台開啟編輯」', result.getByRole('link', { name: '在標註工作台開啟編輯' }), 'click');
  await expect(p.getByText(`正在編輯標註 #${annotationId}`)).toBeVisible({ timeout: 60_000 });
  const vp = p.getByTestId('viewport').first();
  await s.wait('等待影像與草稿載入', () => expect(vp).toHaveAttribute('data-ready', '1', { timeout: 60_000 }), { manual: false });
  await p.waitForTimeout(800);
  await s.step('影像上疊著自動標註的草稿（各器官不同顏色）', vp, undefined, { zoom: false });
  await s.step('「標註狀態」顯示待確認', p.getByTestId('annotation-state'), undefined, {
    detail: '自動標註的結果先存成「待確認」的草稿；儲存或按「直接確認」後才會用在訓練。',
  });
  const info = p.getByTestId('mask-info');
  const before = flat(await info.innerText());
  await s.step('右側顯示草稿已塗的像素數與類別', info, undefined);
  await s.step('「標註類別」輸入 spleen', p.getByRole('combobox', { name: '標籤' }), { fill: 'spleen' }, { detail: '筆刷用目前的類別塗；草稿裡已有的類別會保留。' });
  await p.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  const c = (await vp.locator('canvas').last().boundingBox())!;
  const at = (x: number, y: number) => [c.x + c.width * x, c.y + c.height * y] as const;
  await s.wait('在影像上按住滑鼠拖曳，補塗修正', async () => {
    await p.mouse.move(...at(0.72, 0.7), { steps: 5 });
    await p.mouse.down();
    await p.mouse.move(...at(0.78, 0.76), { steps: 12 });
    await p.mouse.move(...at(0.84, 0.8), { steps: 12 });
    await p.mouse.up();
  });
  await expect(info).not.toHaveText(before);
  console.log(`[P05-05] 像素 ${before} → ${flat(await info.innerText())}`);
  await s.step('已塗像素數增加', info, undefined);
  await s.step('按「只儲存」', p.getByTestId('workbench-actions').getByRole('button', { name: '只儲存' }), 'click');
  const status = p.getByTestId('workbench-status');
  await expect(status).toContainText('已儲存', { timeout: 30_000 });
  console.log(`[P05-05] ${flat(await status.innerText())}`);
  await s.step('上方顯示已儲存', status, undefined);
  const list = p.getByRole('table', { name: '標註清單' });
  await list.scrollIntoViewIfNeeded();
  await expect(list).toContainText('自動標註');
  console.log(`[P05-05] 標註清單：${flat(await list.innerText()).slice(0, 300)}`);
  await s.step('「標註清單」：來源「自動標註」、狀態已確認、版本 2', list.getByRole('row').filter({ hasText: `#${annotationId}` }), undefined);
  await s.finish();
});
