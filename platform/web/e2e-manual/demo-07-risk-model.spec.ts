import fs from 'node:fs';
import path from 'node:path';
import { expect, test } from '@playwright/test';
import { SIDE, sideNav } from '../e2e-acceptance/helpers';
import { ROOT, startScenario } from './kit';
import { CLASS_LABELS, COLUMN_LABELS, DS, PROJECT, SETTING, SPLIT_COLUMN, TARGET_LABEL, writeSubs, type Sub } from './demo-clinical-common';

// 演示影片 07 訓練死亡風險預測模型（B-05）：pi01 開啟 hcc-clinical → 用這份資料建立訓練（帶入 Target／Feature／前處理、
// 預選 5 折）→ 顯示名稱（兩年內死亡、欄位中文名）→ 依 split 欄切分（SYN-42-1021～1025 留作測試）→ 邏輯迴歸 → 確認設定
// → 送出前確認 → 開始訓練 → 進度 → 「模型好不好？」→ SHAP → 測試集逐筆預測 → 下載。
// 接在 04 之後。可重跑：鏡頭外先刪掉同名訓練設定（訓練紀錄保留）。完成後把訓練編號寫到 <MANUAL_ROOT>/demo-07-run.txt 給 09 用。
//   DEMO_ALGO：演算法標籤（預設 隨機森林（Random Forest））

// 做法 B：小樣本（20 筆訓練）用邏輯迴歸比隨機森林穩定（G2 實測），且預測死亡機率較直觀。
const ALGO = process.env.DEMO_ALGO || '邏輯迴歸（Logistic Regression）';

// 字幕不寫 AUC 數字：改成依 split 欄切分後數字會變，等 smoke 實測再決定要不要補上
export const SUBS: Sub[] = [
  { zh: '王醫師用整理好的臨床資料，直接建立預測模型，', en: 'Dr. Wang builds a prediction model from the cleaned data,' },
  { zh: '不需要寫程式。', en: 'with no coding required.' },
  { zh: '先幫結果和欄位取中文名稱，之後會寫成「兩年內死亡機率」。', en: 'Give the outcome and columns plain names, so results read "risk of death within two years".' },
  { zh: '資料少於 1,000 筆，平台自動建議用 5 折交叉驗證。', en: 'With fewer than 1,000 rows, the platform suggests 5-fold cross-validation.' },
  { zh: '依資料標好的 split 欄，5 位病人留到最後測試，不參與訓練。', en: 'Following the split column, 5 patients are held out for the final test and never used in training.' },
  { zh: '每個參數都有白話說明；', en: 'Every parameter has a plain explanation,' },
  { zh: '送出前會先檢查設定和資料是否一致。', en: 'and settings are checked before submission.' },
  { zh: '訓練進度會自動更新。', en: 'Training progress updates automatically.' },
  { zh: '只有 25 位病人，平台提醒樣本太少、指標不穩定，如實呈現。', en: 'With only 25 patients, the platform warns the scores are unstable, and says so honestly.' },
  { zh: '這些圖說明模型主要依據哪些因素做判斷。', en: "These charts show which factors drive the model's predictions." },
  { zh: '測試的 5 位病人，逐一列出實際結果和預測機率。', en: 'Each of the 5 test patients is listed with the actual outcome and predicted risk.' },
  { zh: '報表、模型檔和原始碼都可以下載保存。', en: 'The report, model file and source code can all be downloaded.' },
];
const C = SUBS.map((x) => x.zh);
const flat = (t: string) => t.replace(/\s+/g, ' ').trim();

test('demo-07 訓練死亡風險預測模型', async ({ browser }) => {
  test.setTimeout(40 * 60_000);
  writeSubs('07', SUBS);
  const s = await startScenario(browser, { id: 'demo-07', title: '訓練死亡風險預測模型', role: 'pi01', manual: '演示影片', project: PROJECT });
  const p = s.page;
  const facts: string[] = [];

  // 鏡頭外：刪掉上一輪同名的訓練設定
  await p.goto('/training/settings');
  await p.waitForLoadState('networkidle').catch(() => undefined);
  const old = p.getByRole('button', { name: `查看「${SETTING}」的詳細設定` });
  if (await old.count()) {
    await old.first().click();
    await p.getByRole('button', { name: /^刪除/ }).last().click();
    await p.getByRole('dialog').getByRole('button', { name: '刪除', exact: true }).click();
    await expect(p.getByText(`已刪除訓練設定「${SETTING}」。`)).toBeVisible();
  }
  await p.goto('/');
  await p.waitForLoadState('networkidle').catch(() => undefined);

  // 1. 開資料集 → 建立訓練
  await s.step(C[0], sideNav(p).getByRole('link', { name: SIDE.data, exact: true }), 'click');
  await s.step(C[0], p.getByRole('navigation', { name: '數據管理分頁' }).getByRole('link', { name: '結構式資料', exact: true }), 'click');
  const list = p.getByRole('table', { name: '資料集列表' });
  await expect(list.getByRole('link', { name: DS, exact: true })).toBeVisible({ timeout: 30_000 });
  await s.step(C[0], list.getByRole('link', { name: DS, exact: true }), 'click');
  await expect(p.getByRole('heading', { name: `資料集：${DS}` })).toBeVisible();
  await s.step(C[1], p.getByRole('link', { name: '用這份資料建立訓練任務' }), 'click');
  const notice = p.getByRole('status').filter({ hasText: `已帶入資料集「${DS}」的設定` });
  await s.wait(C[1], () => expect(notice).toBeVisible({ timeout: 60_000 }), { manual: false });
  facts.push(`帶入：${flat(await notice.innerText()).slice(0, 300)}`);
  await s.step(C[1], notice, undefined);

  // 2. 顯示名稱（Target、類別、欄位的中文名稱；只影響顯示，09 的機率寫成「兩年內死亡機率」）
  const next = p.getByRole('button', { name: '下一步：確認並送出' });
  if (await next.count()) await s.step(C[2], next, 'click');
  const labels = p.getByTestId('display-labels');
  await expect(labels).toBeVisible({ timeout: 30_000 });
  await s.step(C[2], labels.locator('summary'), 'click');
  await s.step(C[2], p.locator('#ts-target-label'), { fill: TARGET_LABEL });
  await s.step(C[2], p.locator('#ts-class-labels'), { fill: CLASS_LABELS });
  await s.step(C[2], p.locator('#ts-column-labels'), { fill: COLUMN_LABELS });

  // 3. 驗證方式：5 折＋依 split 欄切分（SYN-42-1021～1025 留作測試）
  const valid = p.getByRole('region', { name: /驗證方式/ }).first();
  await expect(valid).toBeVisible({ timeout: 30_000 });
  await s.step(C[3], valid, undefined, { zoom: false });
  if (SPLIT_COLUMN) {
    await s.step(C[4], valid.getByRole('radio', { name: /^依欄位切分/ }), 'click');
    await s.step(C[4], p.locator('#ts-split-column'), { select: SPLIT_COLUMN });
    await s.step(C[4], p.getByTestId('split-column-note'), undefined);
  }
  facts.push(`驗證方式：${flat(await valid.innerText()).slice(0, 300)}`);

  // 4. 演算法
  const algo = p.getByRole('combobox', { name: '演算法' });
  await s.step(C[5], algo, { select: { label: ALGO } });
  const help = p.getByTestId('algorithm-help');
  await s.step(C[5], help, undefined);
  const confirmBtn = p.getByRole('button', { name: '確認設定' });
  if (await confirmBtn.count()) await s.step(C[6], confirmBtn, 'click');
  const panel = p.getByRole('dialog', { name: '送出前確認' }).or(p.getByRole('complementary', { name: '送出前確認' })).first();
  await expect(panel).toBeVisible({ timeout: 30_000 });
  facts.push(`送出前確認：${flat(await panel.innerText()).slice(0, 400)}`);
  await s.step(C[6], panel, undefined, { zoom: false });
  await s.step(C[6], p.getByRole('textbox', { name: '設定名稱' }), { fill: SETTING });
  await s.step(C[6], p.getByRole('button', { name: '開始訓練' }), 'click');

  // 4. 進度
  await expect(p).toHaveURL(/\/training\/runs\/\d+/, { timeout: 60_000 });
  const runId = /\/training\/runs\/(\d+)/.exec(p.url())![1];
  fs.mkdirSync(ROOT, { recursive: true });
  fs.writeFileSync(path.join(ROOT, 'demo-07-run.txt'), runId);
  facts.push(`訓練 #${runId}`);
  await s.step(C[7], p.getByRole('list', { name: `訓練 #${runId} 的進度` }), undefined);
  const t0 = Date.now();
  await s.wait(C[7], () => expect(p.getByText(/目前狀態：(已完成|失敗)/)).toBeVisible({ timeout: 30 * 60_000 }));
  facts.push(`訓練耗時 ${Math.round((Date.now() - t0) / 1000)} 秒；${flat(await p.getByText(/目前狀態：/).first().innerText())}`);
  if (await p.getByText('目前狀態：失敗').count()) {
    facts.push(`失敗訊息：${flat(await p.locator('main').innerText()).slice(0, 800)}`);
    console.log(`[demo-07 事實]\n${facts.join('\n')}`);
    throw new Error('訓練失敗');
  }

  // 5. 模型好不好
  const good = p.getByRole('region', { name: '模型好不好？' });
  await expect(good).toBeVisible();
  facts.push(`模型好不好：${flat(await good.innerText()).slice(0, 900)}`);
  await s.step(C[8], good.getByText(/^整體表現：/), undefined);
  await s.step(C[8], good.getByRole('list', { name: `訓練 #${runId} 的重點指標` }), undefined);

  // 6. 圖表
  const charts = p.getByRole('group', { name: `訓練 #${runId} 的圖表` });
  await charts.scrollIntoViewIfNeeded();
  await s.note(C[9]);
  const shap = charts.getByTestId('shap-chart');
  if (await shap.count()) {
    const bar = shap.getByRole('figure', { name: 'SHAP：各特徵的平均影響' });
    await bar.evaluate((e) => { e.scrollIntoView({ block: 'start' }); window.scrollBy(0, -90); });
    await s.step(C[9], bar, undefined, { zoom: false });
    facts.push(`SHAP 說明：${flat(await shap.locator('.field__hint').last().innerText()).slice(0, 300)}`);
  } else facts.push('沒有 SHAP 圖');
  facts.push(`圖表區文字：${flat(await charts.innerText()).slice(0, 600)}`);

  // 7. 測試集逐筆預測（病歷號、實際、預測、兩年內死亡機率）
  const table = charts.getByTestId('prediction-rows');
  await expect(table).toBeVisible();
  await table.evaluate((e) => { e.scrollIntoView({ block: 'start' }); window.scrollBy(0, -90); });
  facts.push(`逐筆預測：${flat(await table.innerText()).slice(0, 600)}`);
  await s.step(C[10], table, undefined);

  // 8. 下載
  await good.scrollIntoViewIfNeeded();
  const report = p.getByRole('button', { name: /下載報表/ }).or(p.getByRole('link', { name: /下載報表/ })).first();
  const dlModel = p.getByRole('button', { name: /下載模型/ }).or(p.getByRole('link', { name: /下載模型/ })).first();
  const dlCode = p.getByRole('button', { name: /匯出原始/ }).or(p.getByRole('link', { name: /匯出原始/ })).first();
  facts.push(`下載按鈕：報表 ${await report.count()}、模型 ${await dlModel.count()}、原始碼 ${await dlCode.count()}`);
  if (await report.count()) await s.step(C[11], report, undefined);
  if (await dlModel.count()) await s.step(C[11], dlModel, undefined);
  if (await dlCode.count()) await s.step(C[11], dlCode, undefined);
  if (!(await report.count()) || !(await dlModel.count())) await s.note(C[11]);

  console.log(`[demo-07 事實]\n${facts.join('\n')}`);
  await s.finish();
});
