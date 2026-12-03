import path from 'node:path';
import { expect, test } from '@playwright/test';
import { C_DICOM, C_PROJECT, MANUAL, RUN_CLS, flat, modelTabs, openModel } from './acc-common-C';
import { startScenario } from './kit';

// 七-1（md01）：選訓練好的影像分類模型，「資料範圍」選測試集推論；再上傳 2 張新影像推論。
const FILES = ['IM0001.dcm', 'IM0003.dcm'].map((f) => path.join(C_DICOM, 'study_0017/series_001', f));

test('P07-01 測試集與上傳檔案推論', async ({ browser }) => {
  test.setTimeout(30 * 60_000);
  const s = await startScenario(browser, { id: 'P07-01', title: '用測試集或上傳檔案推論', role: 'md01', manual: MANUAL, project: C_PROJECT });
  const p = s.page;
  await openModel(s, RUN_CLS);
  await s.step('點「推論」分頁', modelTabs(p).getByRole('link', { name: '推論', exact: true }), 'click');
  const batch = p.getByRole('form', { name: '多張影像一起預測' });
  const range = batch.getByLabel('資料範圍');
  console.log(`[P07-01] 資料範圍選項：${(await range.locator('option').allInnerTexts()).join(' / ')}`);
  await s.step('「資料範圍」選「測試集」', range, { select: { label: '測試集' } }, { detail: '測試集是訓練時沒看過的影像；也可以選驗證集、訓練集或全部資料。' });
  await s.step('按「多張影像一起預測」', batch.getByRole('button', { name: '多張影像一起預測' }), 'click');
  const grid = p.getByRole('list', { name: '影像推論結果' });
  const title = p.getByRole('heading', { name: /^預測結果 #\d+/ });
  await s.wait('等待預測完成', () => expect(grid.getByTestId('image-result').first()).toBeVisible({ timeout: 20 * 60_000 }));
  console.log(`[P07-01] 測試集：${flat(await title.innerText())}；${flat(await grid.innerText()).slice(0, 300)}`);
  await s.step('測試集每張影像下方顯示預測類別', p.locator('section').filter({ has: title }).first(), undefined, { zoom: false });

  const up = p.getByRole('form', { name: '上傳影像推論' });
  await up.scrollIntoViewIfNeeded();
  await s.step('「上傳影像推論」選 2 張新影像', up.getByRole('button', { name: '選擇檔案' }), { upload: FILES }, {
    detail: '本例上傳專案裡沒有診斷的研究 ZZC0017 的 2 張 DICOM；也可以上傳 NIfTI、ITK（.mha）或 PNG。',
  });
  await s.step('按「上傳並推論」', up.getByRole('button', { name: '上傳並推論' }), 'click');
  await s.wait('等待預測完成', () => expect(title).toContainText('（2 筆）', { timeout: 5 * 60_000 }), { manual: false });
  console.log(`[P07-01] 上傳：${flat(await title.innerText())}；${flat(await grid.innerText()).slice(0, 200)}`);
  await s.step('上傳的 2 張影像的預測結果', p.locator('section').filter({ has: title }).first(), undefined, { zoom: false });
  await s.finish();
});
