import { expect, test } from '@playwright/test';
import { SIDE, sideNav } from '../e2e-acceptance/helpers';
import { MANUAL, P_TAB, TAB_DS, flat } from './acc-common-B';
import { selectStep, checkStep } from './acc-common-A1R3';
import { before as startNote } from './acc-common-A1R6';
import { startScenario } from './kit';
import { userPage } from '../e2e-acceptance/ops';
import { useProject } from '../e2e-acceptance/helpers';
import { optionValue } from './tab-common';

// 四-9（ra01）：資料清洗：Target／Feature 欄位、One Hot Encoding 前後、缺值處理、儲存（接在 P04-05 之後）。
test('P04-09 Target／Feature、補值、One Hot Encoding', async ({ browser }) => {
  test.setTimeout(6 * 60_000);
  // 鏡頭外（另一個瀏覽器環境）：先在網頁把已儲存設定改成「不使用有缺值的病人」，讓鏡頭前儲存「補值」時「最後儲存」時間會更新
  // （平台在設定內容完全相同時不更新「最後儲存」時間）
  {
    const u = await userPage(browser, 'ra01');
    await useProject(u.page, P_TAB);
    await u.page.goto('/data/tabular');
    await u.page.getByRole('table', { name: '資料集列表' }).getByRole('link', { name: `資料清洗 ${TAB_DS}`, exact: true }).click();
    const g = u.page.getByRole('radiogroup', { name: '有缺值的病人怎麼處理' });
    // 四-5 以「取代舊的」重新上傳後沒有已存設定：先選 Target 與 Feature，缺值處理選項才會出現
    await expect(u.page.getByRole('radio', { name: 'Target high_risk' })).toBeVisible({ timeout: 60_000 });
    if (!(await g.isVisible())) {
      await u.page.getByRole('radio', { name: 'Target high_risk' }).check();
      await u.page.getByRole('button', { name: /全部勾選（不含識別碼）/ }).click();
    }
    await expect(g).toBeVisible({ timeout: 60_000 });
    // 已存設定含 One Hot 時，鏡頭前就看不到 One Hot 前的狀態：先把三個欄位的「當作類別」關掉
    const ut = u.page.getByRole('form', { name: '資料清洗' }).getByRole('table', { name: '欄位設定' });
    for (const c of ['sex', 'smoker', 'region']) {
      const sw = ut.getByRole('switch', { name: `${c} 當作類別` });
      if (await sw.isChecked()) await sw.click();
    }
    await g.getByRole('radio').nth(1).check();
    await u.page.getByRole('button', { name: '儲存前處理步驟' }).click();
    await expect(u.page.getByText(/已儲存：/).first()).toBeVisible({ timeout: 30_000 });
    console.log(`[P04-09] 鏡頭外先存成：${flat(await u.page.getByRole('region', { name: '已儲存的前處理設定' }).innerText()).slice(0, 200)}`);
    await u.ctx.close();
  }
  const s = await startScenario(browser, { id: 'P04-09', title: '設定 Target／Feature 欄位、補值與 One Hot Encoding', role: 'ra01', manual: MANUAL, project: P_TAB });
  const p = s.page;
  startNote(s, [
    '以 **ra01** 登入；頂端「目前專案」選 **ZZ素材_結構式**（請改成自己的專案；角色要有 Project 權限）。',
    '事前準備：結構式資料集 **ZZ素材_代謝風險** 已在四-5 上傳到這個專案（若尚未上傳，先做四-5）。',
  ]);
  await s.step('按左側選單的「數據管理」', sideNav(p).getByRole('link', { name: SIDE.data, exact: true }), 'click');
  await s.step('點上方分頁「結構式資料」', p.getByRole('navigation', { name: '數據管理分頁' }).getByRole('link', { name: '結構式資料', exact: true }), 'click');
  const list = p.getByRole('table', { name: '資料集列表' });
  await s.step(`在「${TAB_DS}」按「資料清洗」`, list.getByRole('link', { name: `資料清洗 ${TAB_DS}`, exact: true }), 'click');
  const form = p.getByRole('form', { name: '資料清洗' });
  const table = form.getByRole('table', { name: '欄位設定' });
  await s.wait('畫面列出每一欄的型態、缺值與提示', () => expect(table).toBeVisible({ timeout: 60_000 }), { manual: false });

  // Target 與 Feature
  const target = p.locator('#prep-target');
  await selectStep(s, '「Target 欄位」選 high_risk', target, await optionValue(target, 'high_risk'), {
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
    detail: '這份資料只有 cholesterol 有缺值，glucose 沒有缺值（上表「缺值」欄）。「補值」：數字補中位數、類別補最常見的值，預測時也照樣補上；另一個選項是不使用有缺值的病人。各欄也可在「加步驟」選其他補值方法。',
  });
  await checkStep(s, '選「補值，所有病人都使用（建議）」', gaps.getByRole('radio').first());

  // 前後預覽、儲存
  await s.step('按「預覽處理結果」', p.getByRole('button', { name: '預覽處理結果' }), 'click');
  const cmp = p.getByRole('region', { name: '處理前後預覽' });
  await s.wait('等待預覽', () => expect(cmp).toBeVisible({ timeout: 60_000 }), { manual: false });
  const stat = cmp.getByRole('status');
  const miss = cmp.getByTestId('preview-missing');
  await expect(miss).toContainText('補了');
  const statText = flat(await stat.innerText());
  const missText = flat(await miss.innerText());
  console.log(`[P04-09] 預覽：${statText}｜${missText}`);
  await stat.evaluate((e) => e.scrollIntoView({ block: 'center' }));
  await p.waitForTimeout(600);
  const filled = /cholesterol 補了 (\d+) 筆（中位數 ([\d.]+)）/.exec(missText);
  await s.step('預覽上方：缺值合計 0 筆，並寫出補了哪一欄、幾筆、補什麼值', miss, undefined, {
    zoom: false,
    detail: `狀態列「${statText}」；下一行「${missText.replace(/。預覽用.*$/, '')}」。${filled ? `cholesterol 的 ${filled[1]} 個缺值補上中位數 ${filled[2]}。` : ''}`,
  });
  const afterHead = cmp.locator('h4').filter({ hasText: '處理後' });
  await expect(afterHead).toContainText('已補齊');
  await cmp.locator('.rd-compare').evaluate((e) => e.scrollIntoView({ block: 'center' }));
  await p.waitForTimeout(400);
  await s.step('「處理後」表頭為綠色「已補齊」，補上的值以綠底標示', cmp.locator('.rd-compare'), undefined, {
    zoom: false,
    detail: '左邊「處理前」的缺值格標橘色；右邊「處理後」補上的值標綠色。文字欄位（sex、smoker、region）同時拆成 0／1 欄位。',
  });
  await s.step('按「儲存前處理步驟」', p.getByRole('button', { name: '儲存前處理步驟' }), 'click');
  const saved = p.locator('.alert, [role=alert], [role=status]').filter({ hasText: /已儲存：Target 欄位 high_risk/ }).first();
  await expect(saved).toBeVisible({ timeout: 30_000 });
  console.log(`[P04-09] 儲存訊息：${flat(await saved.innerText())}`);
  await saved.evaluate((e) => e.scrollIntoView({ block: 'center' }));
  await s.step('上方顯示「已儲存：…」，列出 Target、Feature、缺值處理與步驟', saved, undefined, { zoom: false });
  const card = p.getByRole('region', { name: '已儲存的前處理設定' });
  await expect(card.getByTestId('saved-missing')).toHaveText('補值後使用');
  console.log(`[P04-09] 已儲存：${flat(await card.innerText()).slice(0, 400)}`);
  await s.step('「已儲存的前處理設定」：Target、Feature、「有缺值的病人：補值後使用」與步驟', card, undefined, {
    detail: '補值設定與前處理步驟一起存下，訓練與預測時照樣套用。',
  });
  // 不改設定再存一次：「最後儲存」時間也會更新
  const last = card.locator('dt', { hasText: '最後儲存' }).locator('xpath=following-sibling::dd[1]');
  const before = flat(await last.innerText());
  await p.waitForTimeout(2500);
  await s.step('不改任何設定，再按一次「儲存前處理步驟」', p.getByRole('button', { name: '儲存前處理步驟' }), 'click');
  await expect(last).not.toHaveText(before, { timeout: 30_000 });
  const after = flat(await last.innerText());
  console.log(`[P04-09] 最後儲存：${before} → ${after}`);
  await card.evaluate((e) => e.scrollIntoView({ block: 'center' }));
  await s.step(`「最後儲存」更新為「${after}」`, card, undefined, {
    detail: `設定內容相同時再儲存，「最後儲存」仍會更新（原為「${before}」），可用來確認最近一次是誰在什麼時間存的。`,
  });
  await s.finish();
});
