import path from 'node:path';
import { expect, test } from '@playwright/test';
import { C_DICOM, C_PROJECT, MANUAL, RUN_CLS, RUN_DET, flat, modelTabs, openModel } from './acc-common-C';
import { startScenario } from './kit';

// 七-4（md01）：分類模型推論後自動顯示類別；物件偵測模型推論後自動在影像上畫出方框。
const CLS_FILE = path.join(C_DICOM, 'study_0018/series_001/IM0002.dcm');
const DET_FILES = ['IM0001.dcm', 'IM0002.dcm', 'IM0003.dcm'].map((f) => path.join(C_DICOM, 'study_0002/series_001', f));

test('P07-04 自動顯示分類與物件偵測結果', async ({ browser }) => {
  test.setTimeout(30 * 60_000);
  const s = await startScenario(browser, { id: 'P07-04', title: '影像推論自動顯示分類或框選結果', role: 'md01', manual: MANUAL, project: C_PROJECT });
  const p = s.page;
  const grid = p.getByRole('list', { name: '影像推論結果' });
  const title = p.getByRole('heading', { name: /^預測結果 #\d+/ });
  // 分類
  await openModel(s, RUN_CLS);
  await s.step('點「推論」分頁', modelTabs(p).getByRole('link', { name: '推論', exact: true }), 'click');
  const up = p.getByRole('form', { name: '上傳影像推論' });
  await s.step('「上傳影像推論」選 1 張影像', up.getByRole('button', { name: '選擇檔案' }), { upload: CLS_FILE });
  await s.step('按「上傳並推論」', up.getByRole('button', { name: '上傳並推論' }), 'click');
  await s.wait('等待預測完成', () => expect(title).toContainText('（1 筆）', { timeout: 5 * 60_000 }), { manual: false });
  const card = grid.getByTestId('image-result').first();
  console.log(`[P07-04] 分類：${flat(await card.innerText())}`);
  await s.step('影像下方自動顯示「分類：類別（機率）」', card, undefined);
  // 物件偵測
  await openModel(s, RUN_DET);
  await s.step('點「推論」分頁', modelTabs(p).getByRole('link', { name: '推論', exact: true }), 'click');
  await s.step('「上傳影像推論」選 3 張影像', up.getByRole('button', { name: '選擇檔案' }), { upload: DET_FILES });
  await s.step('按「上傳並推論」', up.getByRole('button', { name: '上傳並推論' }), 'click');
  await s.wait('等待預測完成', () => expect(title).toContainText('（3 筆）', { timeout: 5 * 60_000 }), { manual: false });
  console.log(`[P07-04] 偵測：${flat(await grid.innerText())}；方框 ${await grid.getByTestId('result-box').count()} 個`);
  const withBox = grid.getByTestId('image-result').filter({ has: p.getByTestId('result-box') }).first();
  const target = (await withBox.count()) ? withBox : grid.getByTestId('image-result').first();
  await s.step('影像上自動畫出偵測方框，下方列出物件與分數', target, undefined, {
    detail: '方框疊在影像上；下方「偵測：」列出每個方框的 Label 與分數。',
  });
  await s.step('每張影像都顯示偵測結果', p.locator('section').filter({ has: title }).first(), undefined, { zoom: false });
  await s.finish();
});
