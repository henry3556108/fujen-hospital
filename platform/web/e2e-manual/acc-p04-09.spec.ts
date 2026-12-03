import { expect, test } from '@playwright/test';
import { SIDE, sideNav } from '../e2e-acceptance/helpers';
import { MANUAL, P_TAB, TAB_DS, flat } from './acc-common-B';
import { startScenario } from './kit';
import { optionValue } from './tab-common';

// 四-9（ra01）：資料清洗：Target／Feature 欄位、One Hot Encoding 前後、缺值處理、儲存（接在 P04-05 之後）。
test('P04-09 Target／Feature、補值、One Hot Encoding', async ({ browser }) => {
  const s = await startScenario(browser, { id: 'P04-09', title: '設定 Target／Feature 欄位、補值與 One Hot Encoding', role: 'ra01', manual: MANUAL, project: P_TAB });
  const p = s.page;
  await s.step('按左側選單的「數據管理」', sideNav(p).getByRole('link', { name: SIDE.data, exact: true }), 'click');
  await s.step('點上方分頁「結構式資料」', p.getByRole('navigation', { name: '數據管理分頁' }).getByRole('link', { name: '結構式資料', exact: true }), 'click');
  const list = p.getByRole('table', { name: '資料集列表' });
  await s.step(`在「${TAB_DS}」按「資料清洗」`, list.getByRole('link', { name: `資料清洗 ${TAB_DS}`, exact: true }), 'click');
  const form = p.getByRole('form', { name: '資料清洗' });
  const table = form.getByRole('table', { name: '欄位設定' });
  await s.wait('畫面列出每一欄的型態、缺值與提示', () => expect(table).toBeVisible({ timeout: 60_000 }), { manual: false });

  // Target 與 Feature
  const target = p.locator('#prep-target');
  await s.step('「Target 欄位」選 high_risk', target, { select: await optionValue(target, 'high_risk') }, {
    detail: 'Target 欄位是要預測的結果。',
  });
  await s.step('按「全部勾選（不含識別碼）」', form.getByRole('button', { name: '全部勾選（不含識別碼）' }), 'click', {
    detail: 'Feature 欄位是用來預測的欄位；每列都不同的識別碼（record_id）不會被勾選。也可以在下表逐欄勾選或取消。',
  });
  const chosen = p.getByTestId('chosen-features');
  await expect(chosen).toContainText(/\d+ 個/);
  console.log(`[P04-09] ${flat(await chosen.innerText())}`);
  await s.step('「Feature 欄位」列出用來預測的欄位', chosen);

  // One Hot Encoding 前後
  const onehot = form.getByRole('button', { name: '全部 One Hot Encoding' });
  if (await onehot.count()) {
    await s.step('One Hot 前：sex、smoker、region 是文字欄位', table, undefined, {
      zoom: false,
      detail: '黃色提示寫出哪些欄位是文字或類別，需要先拆成 0／1 欄位（One Hot Encoding）；表格的「One Hot」欄開關是關的。',
    });
    await s.step('按「全部 One Hot Encoding」', onehot, 'click');
  }
  await expect(table.getByRole('switch', { name: 'sex 當作類別' })).toBeChecked();
  await s.step('One Hot 後：三個欄位的開關都打開', table, undefined, { zoom: false });

  // 缺值
  const gaps = form.getByRole('radiogroup', { name: '有缺值的病人怎麼處理' });
  await gaps.scrollIntoViewIfNeeded();
  await s.step('「有缺值的病人怎麼處理」列出處理方式', gaps, undefined, {
    detail: 'cholesterol、glucose 有缺值。「補值」：數字補訓練集的中位數、類別補最常見的值，預測時也照樣補上；另一個選項是不使用有缺值的病人。各欄也可在「加步驟」選其他補值方法。',
  });
  await s.step('選「補值，所有病人都使用（建議）」', gaps.getByRole('radio').first(), 'click');

  // 前後預覽、儲存
  await s.step('按「預覽處理結果」', p.getByRole('button', { name: '預覽處理結果' }), 'click');
  const cmp = p.getByRole('region', { name: '處理前後預覽' });
  await s.wait('等待預覽', () => expect(cmp).toBeVisible({ timeout: 60_000 }), { manual: false });
  await cmp.evaluate((e) => e.scrollIntoView({ block: 'start' }));
  await p.waitForTimeout(600);
  console.log(`[P04-09] 預覽：${flat(await cmp.innerText()).slice(0, 300)}`);
  await s.note('處理前後並列：文字欄位拆成 0／1 欄位、缺值已補上');
  await s.step('按「儲存前處理步驟」', p.getByRole('button', { name: '儲存前處理步驟' }), 'click');
  const saved = p.getByText(/^已儲存：Target 欄位 high_risk/).first();
  await expect(saved).toBeVisible({ timeout: 30_000 });
  await s.step('畫面寫出儲存的內容', saved);
  const card = p.getByRole('region', { name: '已儲存的前處理設定' });
  console.log(`[P04-09] 已儲存：${flat(await card.innerText()).slice(0, 300)}`);
  await s.step('「已儲存的前處理設定」列出 Target、Feature、缺值與步驟', card);
  await s.finish();
});
