import path from 'node:path';
import { expect, test } from '@playwright/test';
import { C_DICOM, C_PROJECT, MANUAL, flat, modelTabs } from './acc-common-C';
import { CLS_MODEL } from './acc-common-B2';
import { openModelByKeyword } from './acc-common-BR5';
import { uploadStep, selectStep } from './acc-common-BR3';
import { startScenario } from './kit';
import { before, sample } from './acc-common-BR6';

// 七-1（md01）：選訓練好的影像分類模型，「資料範圍」選測試集推論、再選「全部資料」做一次 20 筆以上的批次推論（附件冊 B-06-1）；再上傳 2 張新影像推論。
const FILES = ['IM0001.dcm', 'IM0003.dcm'].map((f) => path.join(C_DICOM, 'study_0017/series_001', f));

test('P07-01 測試集與上傳檔案推論', async ({ browser }) => {
  test.setTimeout(30 * 60_000);
  const s = await startScenario(browser, { id: 'P07-01', title: '用測試集或上傳檔案推論', role: 'md01', manual: MANUAL, project: C_PROJECT });
  const p = s.page;
  before(s, { user: 'md01', project: C_PROJECT, prep: ['要用的模型「ZZ素材_胸部影像分類」在七-8 部署（顯示名稱）；尚未部署時清單只顯示模型名稱 ZZ素材_影像分類_不寫程式_12032009-run90，操作相同。'], files: [sample('七-1', 'IM0001.dcm'), sample('七-1', 'IM0003.dcm')] });
  await openModelByKeyword(s, CLS_MODEL, '胸部影像', {
    detail: `清單顯示的「ZZ素材_胸部影像分類」是七-8 部署時設定的顯示名稱，下一行括號內是模型名稱（訓練 #90 的影像分類模型：較早一次照五-4 的流程、用 15 個研究訓練，測試集 AUC 0.92；五-4 的示範畫面是之後重拍的另一次訓練）。`,
  });
  await s.step('點「推論」分頁', modelTabs(p).getByRole('link', { name: '推論', exact: true }), 'click');
  const batch = p.getByRole('form', { name: '多張影像一起預測' });
  const range = batch.getByLabel('資料範圍');
  console.log(`[P07-01] 資料範圍選項：${(await range.locator('option').allInnerTexts()).join(' / ')}`);
  await selectStep(s, '「資料範圍」選「測試集」', range, { label: '測試集' }, { detail: '測試集是訓練時沒看過的影像；也可以選驗證集、訓練集或全部資料。' });
  await s.step('按「多張影像一起預測」', batch.getByRole('button', { name: '多張影像一起預測' }), 'click');
  const grid = p.getByRole('list', { name: '影像推論結果' });
  const title = p.getByRole('heading', { name: /^預測結果 #\d+/ });
  await s.wait('等待預測完成', () => expect(grid.getByTestId('image-result').first()).toBeVisible({ timeout: 20 * 60_000 }), { manual: false });
  console.log(`[P07-01] 測試集：${flat(await title.innerText())}；${flat(await grid.innerText()).slice(0, 300)}`);
  await s.step('測試集每張影像下方顯示預測類別', p.locator('section').filter({ has: title }).first(), undefined, { zoom: false });

  // 全部資料：一次 20 筆以上
  const firstTitle = flat(await title.innerText());
  await batch.scrollIntoViewIfNeeded();
  await selectStep(s, '「資料範圍」改選「全部資料」', range, { label: '全部資料' }, { detail: '一次對資料集裡的全部影像做批次推論。' });
  await s.step('按「多張影像一起預測」', batch.getByRole('button', { name: '多張影像一起預測' }), 'click');
  await s.wait('等待預測完成', () => expect(title).not.toHaveText(firstTitle, { timeout: 20 * 60_000 }), { manual: false });
  await expect(grid.getByTestId('image-result').first()).toBeVisible({ timeout: 20 * 60_000 });
  const allTitle = flat(await title.innerText());
  const n = Number(/（(\d+) 筆）/.exec(allTitle)?.[1] ?? 0);
  console.log(`[P07-01] 全部資料：${allTitle}；${flat(await grid.innerText()).slice(0, 200)}`);
  expect(n).toBeGreaterThanOrEqual(20);
  await title.evaluate((el) => { el.scrollIntoView({ block: 'start' }); window.scrollBy(0, -90); });
  const pages = Math.ceil(n / 24);
  await s.step(`全部資料一次預測 ${n} 筆`, p.locator('section').filter({ has: title }).first(), undefined, {
    zoom: false,
    detail: `標題「預測結果 #編號（${n} 筆）：…」，編號每次推論遞增，本例拍攝時是「${allTitle}」。每張卡片的標題是「檢查編號・病歷號」，下方顯示預測類別與機率（小數一位）。結果每頁 24 張，共 ${pages} 頁。`,
  });
  const pager = p.getByRole('navigation', { name: '影像推論結果分頁' });
  await expect(pager).toBeVisible();
  const firstCard = flat(await grid.getByTestId('result-title').first().innerText());
  await s.step('按結果下方的「›」（下一頁）看第 2 頁', pager.getByRole('button', { name: '下一頁' }), 'click', {
    detail: `也可以直接按頁碼，或把右邊「每頁顯示」改成 48 筆。本例 ${n} 筆分 ${pages} 頁。`,
  });
  await expect(grid.getByTestId('result-title').first()).not.toHaveText(firstCard);
  const pageSum = flat(await pager.locator('xpath=..').locator('.ui-pagination__summary').innerText());
  console.log(`[P07-01] 第 2 頁：${pageSum}；${flat(await grid.innerText()).slice(0, 160)}`);
  await grid.evaluate((el) => { el.scrollIntoView({ block: 'start' }); window.scrollBy(0, -90); });
  await s.step('顯示第 25 筆以後的結果', grid, undefined, { zoom: false, detail: `結果下方寫「${pageSum}」，標示目前看到哪幾筆。` });

  const up = p.getByRole('form', { name: '上傳影像推論' });
  await up.scrollIntoViewIfNeeded();
  await uploadStep(s, '「影像檔」按「選擇檔案」選 2 張新影像', up.getByRole('button', { name: '選擇檔案' }), FILES, {
    detail: '選範例檔 `範例檔/七-1/IM0001.dcm` 與 `IM0003.dcm`（研究 ZZC0017 的 2 張 DICOM，診斷標為「待複查」，不在訓練資料內）；可按住 Ctrl 一次選 2 個檔案。也可以上傳 NIfTI、ITK（.mha）或 PNG。',
  });
  await s.step('按「上傳並推論」', up.getByRole('button', { name: '上傳並推論' }), 'click');
  await s.wait('等待預測完成', () => expect(title).toContainText('（2 筆）', { timeout: 5 * 60_000 }), { manual: false });
  console.log(`[P07-01] 上傳：${flat(await title.innerText())}；${flat(await grid.innerText()).slice(0, 200)}`);
  await s.step('上傳的 2 張影像的預測結果', p.locator('section').filter({ has: title }).first(), undefined, { zoom: false });
  await s.finish();
});
