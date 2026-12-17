import { expect, test } from '@playwright/test';
import { SIDE, sideNav } from '../e2e-acceptance/helpers';
import { B, MANUAL, P_TAB, TAB_DS, flat } from './acc-common-B';
import {fillStep, uploadStep } from './acc-common-A1R3';
import { before, sample, sampleRef } from './acc-common-A1R6';
import { startScenario } from './kit';

// 四-5（ra01）：上傳 CSV 結構式資料到 ZZ素材_結構式：欄位確認 → 預檢 → 上傳並驗證（通過／拒絕列數）→ 資料集清單。
// 合成資料：結構式-代謝風險.csv（200 列、10 欄；cholesterol、glucose 有少數缺值）。可重跑（同名資料集選「取代舊的」）。
test('P04-05 上傳 CSV 結構式資料', async ({ browser }) => {
  const s = await startScenario(browser, { id: 'P04-05', title: '上傳 CSV 結構式資料到訓練專案', role: 'ra01', manual: MANUAL, project: P_TAB });
  const p = s.page;
  sample('四-5', B.csv);
  before(s, [
    '以 **ra01** 登入；頂端「目前專案」選 **ZZ素材_結構式**（請改成自己的專案；角色要有 Project 權限）。',
    `${sampleRef('四-5', '結構式-代謝風險.csv')}（200 列、10 個欄位，合成資料）。`,
  ]);
  s.section('說明', `本節用合成資料「結構式-代謝風險.csv」（200 列、10 個欄位：record_id、age、sex、bmi、sbp、cholesterol、glucose、smoker、region、high_risk），上傳到專案「${P_TAB}」。單一 CSV 最多 200 MB；超過 10 萬列的檔案，欄位型態依前 10 萬列判斷（畫面會提醒「欄位型態依前 100,000 列判斷」），整份檔案仍全部驗證，不符合的列列在預檢結果。`);

  await s.step('按左側選單的「數據管理」', sideNav(p).getByRole('link', { name: SIDE.data, exact: true }), 'click');
  await s.step('點上方分頁「結構式資料」', p.getByRole('navigation', { name: '數據管理分頁' }).getByRole('link', { name: '結構式資料', exact: true }), 'click');
  const list = p.getByRole('table', { name: '資料集列表' });
  await expect(list).toBeVisible();
  const form = p.getByRole('form', { name: '上傳 CSV' });
  await s.step('按右上角「上傳 CSV」', p.locator('main').getByRole('link', { name: /上傳 CSV/ }), 'click');
  await uploadStep(s, '按「選擇檔案」，選 CSV 檔', form.locator('#csv-file'), B.csv, {
    detail: '選範例檔 `範例檔/四-5/結構式-代謝風險.csv`。',
  });
  const schema = form.getByRole('table', { name: '欄位確認' });
  await s.wait('平台自動判斷每一欄的型態', () => expect(schema).toBeVisible({ timeout: 60_000 }), { manual: false });
  await s.step('「欄位確認」表列出每一欄的型態與缺值', schema, undefined, {
    zoom: false,
    detail: '每一欄列出平台判斷的型態、缺值數、不同值數、範例與提示；型態不對時可在「型態」下拉選單修改，也可勾選「必填」。',
  });
  await schema.getByRole('checkbox', { name: 'glucose 必填' }).check();
  await s.step('glucose 勾選「必填」', schema.getByRole('checkbox', { name: 'glucose 必填' }), undefined, {
    detail: '必填欄位空白的列會被拒絕，不會進入資料集。',
  });
  await s.step('按「重新預檢」', form.getByRole('button', { name: '重新預檢' }), 'click');
  const pre = form.getByRole('region', { name: '預檢結果（尚未上傳）' });
  await expect(pre).toContainText(/拒絕 \d+ 列/);
  console.log(`[P04-05] 預檢：${flat(await pre.innerText()).slice(0, 200)}`);
  await s.step('預檢結果：通過與拒絕的列數', pre, undefined, { zoom: false });
  await fillStep(s, `在「資料集名稱」輸入 ${TAB_DS}`, form.getByLabel('資料集名稱', { exact: true }), TAB_DS);
  const replace = form.getByRole('radio', { name: /^取代舊的/ });
  if (await replace.count()) {
    await replace.check();
    await s.step('同名資料集已存在：選「取代舊的」', replace, undefined, { detail: '專案裡已有同名資料集時才會出現這個選項（第一次上傳沒有，直接做下一步）。另一個選項「建立新版本」會保留舊的資料集，另存成第 2 版。' });
  }
  await s.step('按「上傳並驗證」', form.getByRole('button', { name: '上傳並驗證', exact: true }), 'click');
  const result = p.getByRole('region', { name: `「${TAB_DS}」的上傳結果` });
  await s.wait('等待上傳與驗證完成', () => expect(result).toBeVisible({ timeout: 120_000 }), { manual: false });
  console.log(`[P04-05] 結果：${flat(await result.innerText()).slice(0, 300)}`);
  await s.step('上傳結果：總列數、通過與拒絕列數', result, undefined, { zoom: false });
  await expect(list.getByRole('link', { name: TAB_DS, exact: true })).toBeVisible({ timeout: 30_000 });
  await s.step(`同一頁上方的「資料集列表」出現「${TAB_DS}」`, list.getByRole('row').filter({ has: p.getByRole('link', { name: TAB_DS, exact: true }) }), undefined);

  // ---------- 2026-12-06 CSV 多選：一次選多個檔案，欄名相同的合併成一個資料集 ----------
  const MULTI = B.csv.replace(/結構式-代謝風險\.csv$/, '結構式-多檔');
  sample('四-5', MULTI, '多檔');
  const mfiles = ['檢驗_2026-01.csv', '檢驗_2026-02.csv', '檢驗_2026-03.csv', '基本資料.csv'].map((n) => `${MULTI}/${n}`);
  s.section('一次上傳多個 CSV', `同一種表分成多個檔案（例如每月匯出一次）時，可一次選多個 CSV（最多 20 個、合計 500 MB；合併成同一個資料集的檔案合計不超過 200 MB）。平台依「欄名」分組：欄名完全相同的預設合併成一個資料集，並加上「來源檔名」欄記錄每一列來自哪個檔案；欄名不同的各自建立。${sampleRef('四-5', '多檔')}（3 個月的檢驗資料，欄名相同；1 個基本資料，欄名不同；合成資料）。`);
  await s.step('再按右上角「上傳 CSV」', p.locator('main').getByRole('link', { name: /上傳 CSV/ }), 'click');
  await uploadStep(s, '按「選擇檔案」，一次選 4 個 CSV', form.locator('#csv-file'), mfiles, {
    detail: '在檔案視窗按住 Ctrl（Mac 為 Command）點選多個檔案。選好後還可以再按「加入檔案」補選，或按檔名旁的「移除」拿掉。',
  });
  const groups = form.locator('section[aria-labelledby="batch-groups"]');
  await expect(groups.getByText(/依欄名分成 \d+ 組/)).toBeVisible({ timeout: 60_000 });
  console.log(`[P04-05] 分組：${flat(await groups.innerText()).slice(0, 400)}`);
  await s.step('「檔案分組」：3 個檢驗檔合併成一組，基本資料另成一組', groups, undefined, {
    zoom: false,
    detail: '欄名相同的檔案預設「合併成一個資料集」（預設名稱可在下一步修改），也可改選「分別建立」；「加上「來源檔名」欄」建議保留。欄名只差一兩欄的組會另外提醒，請先修正 CSV 的欄名再上傳。',
  });
  await s.step('按「下一步：上傳檔案並確認欄位」', form.getByRole('button', { name: /^下一步：上傳檔案並確認欄位/ }), 'click');
  await expect(form.getByRole('button', { name: '下一組' })).toBeVisible({ timeout: 120_000 });
  await form.locator('#batch-id').selectOption({ label: '病歷號' });
  await s.step('在合併的那一組（檢驗_2026，3 個檔案；如果第 1 組是「基本資料.csv」，先按「下一組」）：「識別欄」選「病歷號」', form.locator('#batch-id'), undefined, {
    detail: '選了識別欄，平台會檢查同一個值是否出現在不同檔案（只提醒、不刪除）。每組都有「欄位確認」表，和單檔上傳一樣可改型態、勾必填。',
  });
  await s.step('按「重新預檢」', form.getByRole('button', { name: '重新預檢' }), 'click');
  const dup = form.getByText(/在不同檔案重複出現|沒有跨檔重複的值/).first();
  await expect(dup).toBeVisible({ timeout: 60_000 });
  await s.step('預檢結果：逐檔列出總列數、通過與拒絕', form.getByRole('table', { name: '逐檔預檢' }), undefined, { zoom: false });
  await s.step('識別欄「病歷號」的跨檔重複提醒', form.getByRole('status').filter({ hasText: /在不同檔案重複出現/ }).or(form.getByText(/沒有跨檔重複的值/)).first(), undefined, {
    detail: '同一位病人在不同月份都有檢驗是正常的，所以只提醒、不刪除；如果是同一批資料重複匯出，請先修正檔案再上傳。',
  });
  await s.step('按「下一組」或「上一組」確認另一組', form.getByRole('button', { name: '下一組' }), 'click');
  const create = form.getByRole('button', { name: /^建立 \d+ 個資料集$/ });
  await expect(create).toBeVisible({ timeout: 120_000 });
  await s.step(`按「${flat(await create.innerText())}」`, create, 'click');
  const made = p.getByRole('table', { name: '建立結果' });
  await s.wait('等待建立完成', () => expect(made).toBeVisible({ timeout: 300_000 }), { manual: false });
  console.log(`[P04-05] 多檔建立結果：${flat(await made.innerText()).slice(0, 400)}`);
  await s.step('建立結果：合併的資料集列出 3 個來源檔案', made, undefined, { zoom: false, detail: '合併資料集的「來源檔案」列出所有原始檔名；資料集多一欄「來源檔名」，可用來篩選或核對。' });
  await s.finish();
});
