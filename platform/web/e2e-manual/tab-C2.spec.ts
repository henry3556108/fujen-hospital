import { expect, test } from '@playwright/test';
import { startScenario } from './kit';
import { CSV_NEW, DS, DS2, RECIPE, TAB_PROJECT, optionValue, uploadDatasetOffCamera } from './tab-common';

// C2 清洗與前處理（ra01，手冊 04-研究助理；影片 2 第 2 段）。接在 C1 之後（C1 重跑會以新上傳取代資料集，整理設定歸零）。
test('C2 清洗與前處理', async ({ browser }) => {
  const s = await startScenario(browser, { id: 'C2', title: '清洗與前處理', role: 'ra01', manual: '04-研究助理', project: TAB_PROJECT });
  const p = s.page;
  s.section('目的', '指定要預測的結果（Target 欄位）與用來預測的欄位（Feature 欄位），處理文字欄位與缺值，把資料整理成可以統計或訓練模型的樣子；整理步驟可以存成範本，下一批資料直接套用。');
  s.section('開始前準備', `已完成「上傳表格並看懂資料」，專案裡有資料集「${DS}」。`);

  // 鏡頭外：上傳第二批病人（套用範本用）、刪掉上一輪存的同名範本，再回到結構式資料清單
  await p.goto('/data/tabular');
  const list = p.getByRole('table', { name: '資料集列表' });
  await expect(list.getByRole('link', { name: DS, exact: true })).toBeVisible({ timeout: 30_000 });
  await p.waitForLoadState('networkidle').catch(() => undefined);
  await uploadDatasetOffCamera(p, CSV_NEW, DS2);
  await list.getByRole('link', { name: `資料清洗 ${DS2}`, exact: true }).click();
  await expect(p.getByRole('heading', { name: '前處理範本' })).toBeVisible({ timeout: 60_000 });
  await p.waitForLoadState('networkidle').catch(() => undefined);
  for (let i = 0; i < 5; i++) {
    const pick = p.locator('#recipe-pick');
    if (!(await pick.count())) break;
    const opt = pick.locator('option', { hasText: `${RECIPE}（` });
    if (!(await opt.count())) break;
    await pick.selectOption((await opt.first().getAttribute('value'))!);
    const all = p.getByRole('button', { name: '刪除全部版本' });
    const one = p.getByRole('button', { name: '刪除這個版本' });
    await expect(one).toBeVisible({ timeout: 30_000 });
    await ((await all.count()) ? all : one).click();
    await p.getByRole('dialog').getByRole('button', { name: '刪除', exact: true }).click();
    await expect(p.getByText(/^已刪除範本/)).toBeVisible({ timeout: 30_000 });
  }
  await p.goto('/data/tabular');
  await expect(list.getByRole('link', { name: DS, exact: true })).toBeVisible({ timeout: 30_000 });
  await p.waitForLoadState('networkidle').catch(() => undefined);

  await s.step(`在「${DS}」這列按「資料清洗」`, list.getByRole('link', { name: `資料清洗 ${DS}`, exact: true }), 'click');
  const form = p.getByRole('form', { name: '資料清洗' });
  const table = form.getByRole('table', { name: '欄位設定' });
  await s.wait('畫面列出每一欄的型態、缺值與提示', () => expect(table).toBeVisible({ timeout: 60_000 }));

  // Target 與 Feature
  const target = p.locator('#prep-target');
  await s.step('「Target 欄位」選 diagnosis', target, { select: await optionValue(target, 'diagnosis') });
  await s.step('按「全部勾選（不含識別碼）」', form.getByRole('button', { name: '全部勾選（不含識別碼）' }), 'click');
  // 追蹤結果與檢查單號不能拿來預測：取消勾選（依畫面實際勾選狀態）
  for (const [col, why] of [
    ['time_to_event', '追蹤天數是事後才知道的結果'],
    ['event', '是否發生事件也是事後的結果'],
    ['study_accession', '影像檢查單號不是病人特徵'],
  ] as const) {
    const box = table.getByRole('checkbox', { name: col, exact: true });
    if (await box.isChecked()) await s.step(`取消勾選 ${col}`, box, 'click', { detail: `${why}，不能拿來預測。` });
  }
  await expect(p.getByTestId('chosen-features')).toContainText('7 個');
  await s.step('「Feature 欄位」寫出用來預測的 7 個欄位', p.getByTestId('chosen-features'));

  // One-Hot
  const warn = form.getByRole('button', { name: '全部 One Hot Encoding' });
  await expect(warn).toBeVisible();
  await s.step('文字欄位拆 0／1：按「全部 One Hot Encoding」', warn, 'click', {
    detail: 'sex、smoker 是文字欄位，黃色提示寫「有欄位還不能用來訓練」，要先拆成 0／1 欄位（One Hot Encoding）。以數字代表分類的欄位，可在「當作類別」打開開關。',
  });
  await expect(table.getByRole('switch', { name: 'sex 當作類別' })).toBeChecked();

  // 缺值
  const gaps = form.getByRole('radiogroup', { name: '有缺值的病人怎麼處理' });
  await expect(gaps).toBeVisible();
  await s.step('缺值選「補值，所有病人都使用（建議）」', gaps.getByRole('radio').first(), 'click', {
    detail: '數字補訓練集的中位數，類別補最常見的值；預測時也照樣補上。另一個選項「不使用這些病人」會在訓練時跳過有缺值的病人，預測時有缺值的病人不會有結果。',
  });

  // 自己加一個前處理步驟（依類別分組，可搜尋）
  await s.step('在 bmi 這列按「加步驟」', table.getByRole('button', { name: '替 bmi 加前處理步驟' }), 'click');
  const add = p.getByRole('form', { name: '加入前處理步驟' });
  await expect(add).toBeVisible();
  const cat = add.locator('#step-category');
  await s.step('「類別」選 縮放與數值轉換', cat, { select: await optionValue(cat, '縮放與數值轉換') });
  const method = add.locator('#step-method');
  await s.step('「方法」選 標準化（Z 分數）', method, { select: await optionValue(method, '標準化（Z 分數）') });
  const bmi = add.getByRole('group', { name: /套用欄位/ }).getByRole('checkbox', { name: 'bmi', exact: true });
  if (!(await bmi.isChecked())) await s.step('「套用欄位」勾選 bmi', bmi, 'click');
  await s.step('按「加入步驟」', add.getByRole('button', { name: '加入步驟' }), 'click');
  const steps = p.getByRole('list', { name: '已加入的步驟' });
  await expect(steps).toBeVisible();
  await s.step('右側「前處理步驟」列出加入的步驟', steps, undefined, { detail: '可以上移、下移、修改或移除；按「移除」就回到處理前。' });

  // 處理前後比較、儲存
  await s.step('按「預覽處理結果」', p.getByRole('button', { name: '預覽處理結果' }), 'click');
  const cmp = p.getByRole('region', { name: '處理前後預覽' });
  await s.wait('畫面並列處理前與處理後的資料', () => expect(cmp).toBeVisible({ timeout: 60_000 }));
  await s.step('按「儲存前處理步驟」', p.getByRole('button', { name: '儲存前處理步驟' }), 'click');
  const saved = p.getByText(/^已儲存：Target 欄位 diagnosis/).first();
  await expect(saved).toBeVisible({ timeout: 30_000 });
  await s.step('畫面寫出儲存的內容', saved);
  const savedCard = p.getByRole('region', { name: '已儲存的前處理設定' });
  await s.step('「已儲存的前處理設定」列出目前設定', savedCard);

  // 存成範本
  const recipeHead = p.getByRole('heading', { name: '前處理範本' });
  await recipeHead.scrollIntoViewIfNeeded();
  await s.step('右側往下是「前處理範本」', recipeHead, undefined, {
    detail: '把這裡的前處理步驟存成範本，同一個專案的其他資料集就能直接套用。同名再存一次會變成新版本，舊版本仍可查看與套用。',
  });
  const saveSet = p.getByRole('group', { name: '存成範本' });
  await s.step(`「範本名稱」輸入 ${RECIPE}`, saveSet.locator('#recipe-name'), { fill: RECIPE });
  await s.step('「說明」寫下用途', saveSet.locator('#recipe-description'), { fill: '門診病人：sex、smoker 拆 0／1，bmi 標準化' });
  await s.step('按「存成範本」', saveSet.getByRole('button', { name: '存成範本', exact: true }), 'click');
  const recipeSaved = p.getByText(new RegExp(`^已存成範本「${RECIPE}」第 1 版`));
  await expect(recipeSaved).toBeVisible({ timeout: 30_000 });
  await s.step('畫面寫出已存成第 1 版與步驟數', recipeSaved);

  // 套用到第二批病人
  await s.step('按上方「回結構式資料清單」', p.getByRole('link', { name: '回結構式資料清單' }), 'click');
  await expect(list.getByRole('link', { name: DS2, exact: true })).toBeVisible({ timeout: 30_000 });
  await s.step(`在第二批資料「${DS2}」按「資料清洗」`, list.getByRole('link', { name: `資料清洗 ${DS2}`, exact: true }), 'click', {
    detail: '第二批是同樣格式、另外 100 位病人的資料（cohort_02.csv），已先上傳成資料集。',
  });
  const applySet = p.getByRole('group', { name: '套用範本' });
  await expect(applySet).toBeVisible({ timeout: 60_000 });
  await applySet.scrollIntoViewIfNeeded();
  const pick = applySet.locator('#recipe-pick');
  await s.step(`「範本」選 ${RECIPE}`, pick, { select: { label: (await pick.locator('option', { hasText: `${RECIPE}（` }).first().innerText()).trim() } });
  const detail = p.getByTestId('recipe-detail');
  await expect(detail).toBeVisible({ timeout: 30_000 });
  await s.step('下方列出範本的步驟與需要的欄位', detail, undefined, {
    detail: '「需要的欄位」是範本步驟會用到的欄位，這份資料要有同名欄位才能套用；「版本」可選舊版本。',
  });
  await s.step('按「套用範本」', applySet.getByRole('button', { name: '套用範本', exact: true }), 'click');
  const applied = p.getByText(new RegExp(`^已套用範本「${RECIPE}」第 1 版`));
  await expect(applied).toBeVisible({ timeout: 30_000 });
  await expect(applied).toContainText('請按「儲存前處理步驟」');
  await s.step('步驟已放進「前處理步驟」', applied, undefined, {
    detail: '提示最後寫「確認無誤後請按「儲存前處理步驟」才會存進這個資料集」：套用只是把步驟放進上方的前處理步驟；這份資料的 Target 欄位、Feature 欄位照前面的方式選好後，按「儲存前處理步驟」才會存進這個資料集。',
  });
  const appliedSteps = p.getByRole('list', { name: '已加入的步驟' });
  await appliedSteps.scrollIntoViewIfNeeded();
  await s.step('「前處理步驟」出現範本的 2 個步驟', appliedSteps);

  s.section(
    '完成後的樣子',
    `「已儲存的前處理設定」寫出 Target 欄位 diagnosis、Feature 欄位 7 個（sex、smoker 拆成 0／1 欄位）、有缺值的病人補值後使用，以及前處理步驟（One Hot Encoding、bmi 標準化）。之後在「醫學統計分析」或「用這份資料建立訓練任務」會直接帶入這些設定。專案裡多了前處理範本「${RECIPE}」第 1 版，第二批資料「${DS2}」套用後也有同樣的前處理步驟。`,
  );
  s.section(
    '常見問題',
    [
      '- 出現「有欄位還不能用來訓練」：表示勾選的 Feature 中有文字或類別欄位，按「全部 One Hot Encoding」即可。',
      '- 欄位旁的提示寫「像病歷號等識別碼」：每列都不同的欄位不要當 Feature，「全部勾選（不含識別碼）」會自動略過。',
      '- 找不到想要的前處理方法：按「＋ 新增步驟」，在「搜尋方法」輸入關鍵字（例如：補值、標準化、onehot），或展開右側「全部前處理方式」看完整清單。',
      '- 原始資料會不會被改掉：不會。前處理步驟只套用在副本上，隨時可以移除步驟或重新儲存。',
      '- 套用範本出現缺少欄位的錯誤：這份資料沒有範本「需要的欄位」，請確認欄名完全相同（大小寫也要一樣）。',
      '- 範本存錯了：在「套用範本」選該範本後按「刪除這個版本」或「刪除全部版本」。已套用到資料集的步驟不受影響。檢視者只能查看範本，存成範本、套用與刪除需要訓練權限。',
    ].join('\n'),
  );
  await s.finish();
});
