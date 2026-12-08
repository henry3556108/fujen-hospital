import { expect, test } from '@playwright/test';
import { SIDE, sideNav } from '../e2e-acceptance/helpers';
import { psql } from '../e2e-acceptance/ops';
import { AUTOLABEL_ACC, AUTOLABEL_CT_DIR, IMG_PROJECT, flat, uploadDicom } from './img-common';
import { startScenario } from './kit';

// B5（md01）：對合成軀幹 CT 假體 ACC8001 的第 36 張送出自動影像標注（正式機常駐的 MONAI Label，全身器官分割模型），
// 在工作台開啟草稿、用筆刷修正後儲存。示範影像（5 張一組）不夠組成 3D 體積，所以鏡頭外先由 ra01 上傳假體。
const ACC = AUTOLABEL_ACC;
const SLICE = '第 36 張';
const maskCount = async (t: string) => Number(/已塗 (\d+) 個像素/.exec(t)?.[1] ?? 0);

test('B5 讓 AI 先標、醫師再修', async ({ browser }) => {
  test.setTimeout(15 * 60_000);
  // 鏡頭外：ra01 上傳 60 張切面的 CT 假體（已上傳過就算重複略過）
  await uploadDicom(browser, 'ra01', IMG_PROJECT, AUTOLABEL_CT_DIR);
  const s = await startScenario(browser, { id: 'B5', title: '自動影像標注後再修正', role: 'md01', manual: '03-醫師', project: IMG_PROJECT });
  const p = s.page;
  // 鏡頭外：重跑時先刪掉上次自動影像標注產生的分割標註
  psql(`DELETE FROM label_annotations WHERE kind='segmentation' AND source='autolabel' AND project_id=(SELECT id FROM projects WHERE name='${IMG_PROJECT}')`);
  s.section('目的', '分割、偵測手動畫很慢。先讓自動影像標注模型產生草稿，醫師在工作台修改後存成正式標註。');
  s.section('開始前準備', '專案裡已有 CT 影像，且系統管理者已接好自動影像標注服務（「模型」下拉選單有選項）。自動影像標注模型做的是 3D 器官分割，影像所屬的序列至少要 8 張連續切面；單張 X 光或切面太少的序列會被拒絕。本手冊示範用的是一組 60 張切面的合成軀幹 CT（ACC8001），模型是全身器官分割（segmentation）。');

  await s.step('按左側選單的「影像標註」', sideNav(p).getByRole('link', { name: SIDE.labeling, exact: true }), 'click');
  await s.step('點「自動影像標注」分頁', p.getByRole('navigation', { name: '影像標註分頁' }).getByRole('link', { name: '自動影像標注' }), 'click');
  const form = p.getByRole('form', { name: '送出自動影像標注' });
  const model = form.getByLabel('模型', { exact: true });
  await expect(model).toBeEnabled({ timeout: 30_000 });
  const models = await model.locator('option').allInnerTexts();
  console.log(`[B5] 可用模型：${models.join(' / ')}`);
  const pick = models.find((m) => m.startsWith('segmentation（')) ?? models[0];
  await s.step('在「模型」選 segmentation', model, { select: { label: pick } }, {
    detail: '括號內是模型種類與會標出的類別：segmentation 是全身器官分割（脾、肝、肺葉、心臟等 25 類），segmentation_spleen 只標脾臟。',
  });
  const study = form.getByLabel('研究', { exact: true });
  const opt = (await study.locator('option').allInnerTexts()).find((t) => t.startsWith(ACC))!;
  await s.step(`在「研究」選 ${ACC}`, study, { select: { label: opt } });
  const image = form.getByLabel('影像', { exact: true });
  await expect(image).toBeEnabled({ timeout: 60_000 });
  await s.step(`在「影像」選${SLICE}`, image, { select: { label: SLICE } }, {
    detail: '模型會用整個序列推論，結果存回你選的這一張。',
  });
  const submit = form.getByRole('button', { name: '送出自動影像標注' });
  await s.step('按「送出自動影像標注」', submit, 'click');
  const result = p.getByTestId('autolabel-result');
  // 第一次推論整個序列要比較久；服務等候逾時會回「請稍後再試」，結果留在快取，再送一次就會拿到
  await s.wait('等待自動影像標注完成', async () => {
    const deadline = Date.now() + 8 * 60_000;
    for (;;) {
      await expect(result.or(form.getByRole('alert'))).toBeVisible({ timeout: 120_000 });
      if (await result.isVisible()) break;
      const err = flat(await form.getByRole('alert').innerText());
      console.log(`[B5] 送出失敗：${err}`);
      if (!/稍後|無法連線|503/.test(err) || Date.now() > deadline) throw new Error(`[B5] 自動影像標注失敗：${err}`);
      await p.waitForTimeout(15_000);
      await submit.click();
      await expect(submit).toBeEnabled({ timeout: 120_000 });
    }
    await expect(result).toContainText(/自動影像標注完成：已存為.*標註 #\d+/);
  }, { manual: false });
  const text = flat(await result.innerText());
  console.log(`[B5] ${text}`);
  const annotationId = Number(/標註 #(\d+)/.exec(text)![1]);
  await s.step('顯示「自動影像標注完成」與標註編號', result, undefined);
  await s.step('按「在標註工作台開啟編輯」', result.getByRole('link', { name: '在標註工作台開啟編輯' }), 'click');

  await expect(p.getByText(`正在編輯標註 #${annotationId}`)).toBeVisible({ timeout: 60_000 });
  const vp = p.getByTestId('viewport').first();
  await s.wait('等待影像與草稿載入', () => expect(vp).toHaveAttribute('data-ready', '1', { timeout: 60_000 }), { manual: false });
  const status = p.getByTestId('workbench-status');
  console.log(`[B5] 開啟：${flat(await status.innerText())}`);
  await s.step('影像上疊著自動影像標注的草稿', vp, undefined, { zoom: false });
  await s.step('「標註狀態」顯示待確認', p.getByTestId('annotation-state'), undefined, {
    detail: '自動影像標注的結果先存成「待確認」的草稿；醫師儲存或按「直接確認」後才會用在訓練。',
  });

  const info = p.getByTestId('mask-info');
  const segmentation = (await info.count()) > 0;
  if (segmentation) {
    const before = await maskCount(await info.innerText());
    await s.step('確認「筆刷」已選取', p.getByRole('button', { name: '筆刷', exact: true }), undefined);
    await s.step('「筆刷大小」可左右拖曳調整', p.getByLabel('筆刷半徑（像素）', { exact: true }), undefined);
    const canvas = vp.locator('canvas').first();
    const box = (await canvas.boundingBox())!;
    const at = (x: number, y: number) => [box.x + box.width * x, box.y + box.height * y] as const;
    await s.step('在「標註類別」輸入 spleen', p.getByRole('combobox', { name: '標籤' }), { fill: 'spleen' }, {
      detail: '筆刷會用目前的類別塗；草稿裡已有的類別會保留。',
    });
    await s.wait('在影像上拖曳，補塗漏掉的範圍', async () => {
      await p.mouse.move(...at(0.72, 0.7), { steps: 10 });
      await p.mouse.down();
      await p.mouse.move(...at(0.78, 0.76), { steps: 12 });
      await p.mouse.move(...at(0.84, 0.8), { steps: 12 });
      await p.mouse.up();
    });
    const after = await maskCount(await info.innerText());
    console.log(`[B5] 已塗像素 ${before} → ${after}`);
    await s.step('下方顯示塗了多少像素', info, undefined);
  } else {
    await s.note('影像上顯示自動畫出的框');
  }
  await s.step('按「只儲存」存成正式標註', p.getByRole('button', { name: '只儲存', exact: true }), 'click');
  await expect(status).toContainText(`已儲存`, { timeout: 30_000 });
  console.log(`[B5] 儲存：${flat(await status.innerText())}`);
  await s.step('上方顯示已儲存與版本', status, undefined);
  const list = p.getByRole('table', { name: '標註清單' });
  await expect(list).toBeVisible();
  console.log(`[B5] 標註清單：${flat(await list.innerText()).slice(0, 300)}`);
  await s.step('來源「自動影像標注」、版本變成 2', list, undefined, { zoom: false });

  s.section('完成後的樣子', '「這個研究的標註」清單裡，這筆分割標註的狀態變成「已確認」，「來源」欄是「自動影像標注」，「版本」是 2（醫師改過一次）；「自動影像標注」分頁的「執行紀錄」可以再開回這筆結果。');
  s.section('常見問題', [
    '- 「模型」下拉選單是空的、按鈕不能按：還沒有接好自動影像標注服務，請聯絡系統管理者。',
    '- 想換張修改卻被擋下：畫面顯示「目前影像有尚未儲存的標註，請先儲存或捨棄草稿再換張。」',
    '- 一次要送很多張：目前一次只能選一個研究的一張影像送出，要逐張送。同一個序列第二張以後會用已算好的結果，很快就回來。',
    '- 送出後顯示「自動影像標注服務拒絕這次請求（HTTP 422）：…」：冒號後是自動影像標注服務回傳的原因（MONAI Label 的原文，多半是英文）。最常見的是序列切面太少（少於 8 張）或不是連續切面，無法組成 3D 體積；3D 模型要選切面足夠的連續 CT／MR 序列，單張 X 光、定位片不適用。',
    '- 出現「請稍後再試」：第一次推論整個序列需要一點時間，過幾十秒再按一次「送出自動影像標注」。',
    '- 出現「自動影像標注沒有偵測到物件，未建立標註」：模型在這張影像沒有找到任何器官，換一張切面再試。',
  ].join('\n'));
  await s.finish();
});
