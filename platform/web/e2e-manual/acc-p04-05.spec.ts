import { expect, test } from '@playwright/test';
import { SIDE, sideNav } from '../e2e-acceptance/helpers';
import { B, MANUAL, P_TAB, TAB_DS, flat } from './acc-common-B';
import { startScenario } from './kit';

// 四-5（ra01）：上傳 CSV 結構式資料到 ZZ素材_結構式：欄位確認 → 預檢 → 上傳並驗證（通過／拒絕列數）→ 資料集清單。
// 合成資料：結構式-代謝風險.csv（200 列、10 欄；cholesterol、glucose 有少數缺值）。可重跑（同名資料集選「取代舊的」）。
test('P04-05 上傳 CSV 結構式資料', async ({ browser }) => {
  const s = await startScenario(browser, { id: 'P04-05', title: '上傳 CSV 結構式資料到訓練專案', role: 'ra01', manual: MANUAL, project: P_TAB });
  const p = s.page;
  s.section('說明', `本節用合成資料「結構式-代謝風險.csv」（200 列、10 個欄位：record_id、age、sex、bmi、sbp、cholesterol、glucose、smoker、region、high_risk），上傳到專案「${P_TAB}」。`);

  await s.step('按左側選單的「數據管理」', sideNav(p).getByRole('link', { name: SIDE.data, exact: true }), 'click');
  await s.step('點上方分頁「結構式資料」', p.getByRole('navigation', { name: '數據管理分頁' }).getByRole('link', { name: '結構式資料', exact: true }), 'click');
  const list = p.getByRole('table', { name: '資料集列表' });
  await expect(list).toBeVisible();
  const form = p.getByRole('form', { name: '上傳 CSV' });
  await s.step('按右上角「上傳 CSV」', p.locator('main').getByRole('link', { name: /上傳 CSV/ }), 'click');
  await s.step('按「選擇檔案」，選 CSV 檔', form.getByRole('button', { name: '選擇檔案' }).first(), { upload: B.csv });
  const schema = form.getByRole('table', { name: '欄位確認' });
  await s.wait('平台自動判斷每一欄的型態', () => expect(schema).toBeVisible({ timeout: 60_000 }), { manual: false });
  await s.step('「欄位確認」表列出每一欄的型態與缺值', schema, undefined, {
    zoom: false,
    detail: '每一欄列出平台判斷的型態、缺值數、不同值數、範例與提示；型態不對時可在「型態」下拉選單修改，也可勾選「必填」。',
  });
  await s.step('glucose 勾選「必填」', schema.getByRole('checkbox', { name: 'glucose 必填' }), 'click', {
    detail: '必填欄位空白的列會被拒絕，不會進入資料集。',
  });
  await s.step('按「重新預檢」', form.getByRole('button', { name: '重新預檢' }), 'click');
  const pre = form.getByRole('region', { name: '預檢結果（尚未上傳）' });
  await expect(pre).toContainText(/拒絕 \d+ 列/);
  console.log(`[P04-05] 預檢：${flat(await pre.innerText()).slice(0, 200)}`);
  await s.step('預檢結果：通過與拒絕的列數', pre, undefined, { zoom: false });
  await s.step(`在「資料集名稱」輸入 ${TAB_DS}`, form.getByLabel('資料集名稱', { exact: true }), { fill: TAB_DS });
  const replace = form.getByRole('radio', { name: /^取代舊的/ });
  if (await replace.count()) await replace.check();
  await s.step('按「上傳並驗證」', form.getByRole('button', { name: '上傳並驗證', exact: true }), 'click');
  const result = p.getByRole('region', { name: `「${TAB_DS}」的上傳結果` });
  await s.wait('等待上傳與驗證完成', () => expect(result).toBeVisible({ timeout: 120_000 }), { manual: false });
  console.log(`[P04-05] 結果：${flat(await result.innerText()).slice(0, 300)}`);
  await s.step('上傳結果：總列數、通過與拒絕列數', result, undefined, { zoom: false });
  await expect(list.getByRole('link', { name: TAB_DS, exact: true })).toBeVisible({ timeout: 30_000 });
  await s.step(`同一頁上方的「資料集列表」出現「${TAB_DS}」`, list.getByRole('row').filter({ has: p.getByRole('link', { name: TAB_DS, exact: true }) }), undefined);
  await s.finish();
});
