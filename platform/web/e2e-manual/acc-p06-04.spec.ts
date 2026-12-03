import { expect, test } from '@playwright/test';
import { C_PROJECT, MANUAL, RUN_CLS, applySetting, flat, openRun } from './acc-common-C';
import { startScenario } from './kit';

// 六-4（pi01）：訓練／驗證／測試比例、Resize、手動隨機種子 123（套用六-3 送出時存下的設定示範，不另送訓練）；訓練結果頁顯示種子 123。
test('P06-04 資料分群、Resize、隨機種子', async ({ browser }) => {
  const s = await startScenario(browser, { id: 'P06-04', title: '設定資料分群、Resize 與隨機種子', role: 'pi01', manual: MANUAL, project: C_PROJECT });
  const p = s.page;
  const form = await applySetting(s, RUN_CLS);
  const split = form.getByRole('region', { name: /設定資料分群比例/ }).or(form.locator('section').filter({ has: p.locator('#ts-train') })).first();
  await s.step('「訓練集（%）」輸入 70', form.locator('#ts-train'), { fill: '70' });
  await s.step('「驗證集（%）」輸入 15', form.locator('#ts-validation'), { fill: '15' });
  await s.step('「測試集（%）」輸入 15', form.locator('#ts-test'), { fill: '15' });
  await s.step('比例條顯示訓練／驗證／測試', split, undefined, { detail: '三者合計必須是 100%（Data Splitting：訓練集、驗證集、測試集）。' });
  await s.step('展開「進階設定：影像範圍、Label、Resize」', form.locator('summary', { hasText: '進階設定：影像範圍、Label、Resize' }), 'click');
  await s.step('「Resize 高（像素）」輸入 128', form.getByLabel('Resize 高（像素）'), { fill: '128' });
  await s.step('「Resize 寬（像素）」輸入 128', form.getByLabel('Resize 寬（像素）'), { fill: '128' }, {
    detail: '影像訓練前統一縮放成這個大小（Resize）。',
  });
  await s.step('展開「進階設定：訓練回合、學習率…」', form.locator('summary', { hasText: /^進階設定：訓練回合/ }), 'click');
  await s.step('「隨機種子」輸入 123', form.locator('#ts-seed'), { fill: '123' }, {
    detail: '隨機種子決定資料怎麼隨機分組；同一份資料、設定與種子重跑會得到相同的切分與結果。',
  });
  console.log(`[P06-04] 種子：${await form.locator('#ts-seed').inputValue()}，Resize ${await form.getByLabel('Resize 高（像素）').inputValue()}`);
  p.once('dialog', (d) => { console.log(`[確認視窗] ${d.message()}`); void d.accept(); });
  await s.step('本例這份設定已送出過訓練，按「取消」', form.getByRole('button', { name: '取消', exact: true }), 'click', { detail: '瀏覽器跳出確認視窗時按「確定」離開，不另送訓練。' });
  await expect(p).toHaveURL(/\/training$/);

  const runId = await openRun(s, RUN_CLS);
  await s.step('展開「這次訓練的資料與設定」', p.locator('summary', { hasText: '這次訓練的資料與設定' }), 'click');
  const facts = p.locator('dl.training-facts');
  await expect(facts).toContainText('123');
  console.log(`[P06-04] 訓練 #${runId}：${flat(await facts.innerText())}`);
  await s.step('「隨機種子」顯示 123，與輸入值相同', facts, undefined);
  await s.finish();
});
