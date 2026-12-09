import { expect, test } from '@playwright/test';
import { SIDE, sideNav } from '../e2e-acceptance/helpers';
import { pageFetch, projectIdOf } from './acc-common-B';
import { C_DS, C_PROJECT, MANUAL, RUN_TCLS, RUN_TREG, flat, waitRun } from './acc-common-C';
import { startScenario, type Scenario } from './kit';
import { C_PREP_TAB, prep, dropSettings } from './acc-common-A2R6';
import { waitJobsIdle } from './acc-common-A2R7';

// 六-7（ra01）：結構式資料分類（Target diagnosis，隨機森林）與迴歸（Target sbp，線性迴歸）各訓練一次，看結果頁指標。
const FEATURES = ['age', 'bmi', 'dbp', 'glucose'];

async function train(s: Scenario, kind: '結構式資料分類' | '結構式資料迴歸', target: string, algo: string, name: string) {
  const p = s.page;
  await s.step('按左側選單的「建模管理」', sideNav(p).getByRole('link', { name: SIDE.training, exact: true }), 'click');
  await s.step('按右上角「建立訓練任務」', p.getByRole('link', { name: '建立訓練任務', exact: true }).first(), 'click');
  await s.step(`選「${kind}」`, p.locator('label.ui-option').filter({ hasText: kind }), 'click');
  await s.step('按「下一步：確認資料」', p.getByRole('button', { name: '下一步：確認資料' }), 'click');
  const ds = p.locator('#wizard-dataset');
  await s.step(`「資料集」選 ${C_DS}`, ds, { select: { label: (await ds.locator('option', { hasText: C_DS }).first().innerText()).trim() } });
  await s.step('按「下一步：確認並送出」', p.getByRole('button', { name: '下一步：確認並送出' }), 'click');
  const form = p.getByRole('form', { name: '確認並送出' });
  await expect(form).toBeVisible();
  await s.step(`「Target 欄位」選 ${target}`, form.locator('#ts-target'), { select: target });
  const feats = form.getByRole('group', { name: 'Feature 欄位' });
  const pre: string[] = [];
  for (const c of await feats.getByRole('checkbox').all()) if (await c.isChecked()) pre.push(flat(await c.locator('xpath=..').innerText()));
  console.log(`[P06-07] ${kind} 預先勾選的 Feature：${pre.join('、')}`);
  await s.step(`「Feature 欄位」已預先勾選 ${pre.map((x) => x.split('（')[0]).join('、')}`, feats, undefined, {
    zoom: false,
    detail: `選好資料集後，會先帶入資料集在「資料清洗」存下的 Feature；本節要用的 Feature 不同，先按「全部取消」再勾選。資料集還沒在「資料清洗」存過設定時不會預先勾選，直接做第 ${kind === '結構式資料分類' ? 10 : 29} 步。`,
  });
  const none = form.getByRole('button', { name: '全部取消', exact: true });
  await none.scrollIntoViewIfNeeded();
  await s.step('按 Feature 欄位上方的「全部取消」', none, 'click', { detail: '旁邊的「全部選取」會一次勾選全部欄位。' });
  await expect(feats.getByRole('checkbox', { checked: true })).toHaveCount(0);
  for (const f of FEATURES) {
    const box = feats.getByRole('checkbox', { name: f, exact: true });
    await s.step(`勾選「${f}」`, box.locator('xpath=..'), 'click');
  }
  await s.step(`「Feature 欄位」只留 ${FEATURES.join('、')}`, feats, undefined, { zoom: false });
  const sel = form.getByRole('combobox', { name: '演算法' });
  const opts = (await sel.locator('option').allInnerTexts()).map((t) => t.trim());
  console.log(`[P06-07] ${kind} 演算法：${opts.join(' / ')}`);
  await sel.scrollIntoViewIfNeeded();
  await s.step(`「演算法」選「${algo}」`, sel, { select: { label: opts.find((o) => o.startsWith(algo))! } }, {
    detail: `${kind}可選的演算法：${opts.join('、')}。`,
  });
  await p.evaluate(() => window.scrollTo(0, 0)); // 「設定名稱」在右側固定欄最上方
  await s.step(`「設定名稱」輸入 ${name}`, form.getByLabel('設定名稱'), { fill: name });
  await waitJobsIdle('P06-07');
  await s.step('按「開始訓練」', form.getByRole('button', { name: '開始訓練', exact: true }), 'click');
  await expect(p).toHaveURL(/\/training\/runs\/\d+$/, { timeout: 60_000 });
  const runId = /\/training\/runs\/(\d+)/.exec(p.url())![1];
  await s.wait('等待訓練完成', async () => {
    const final = await waitRun(p, 30);
    console.log(`[P06-07] ${kind} 訓練 #${runId}：${final}`);
    expect(final).toContain('已完成');
  });
  const good = p.getByRole('region', { name: '模型好不好？' });
  await expect(good).toBeVisible();
  console.log(`[P06-07] ${kind} 結果：${flat(await good.innerText()).slice(0, 600)}`);
  await s.step(`${kind}的結果與指標`, good, undefined, { zoom: false });
  return runId;
}

test('P06-07 結構式資料分類與迴歸', async ({ browser }) => {
  test.setTimeout(60 * 60_000);
  const s = await startScenario(browser, { id: 'P06-07', title: '結構式資料分類與迴歸模型', role: 'ra01', manual: MANUAL, project: C_PROJECT });
  // 鏡頭外：刪掉上次重拍留下的同名設定（以 ra01 身分經平台 API，不直接改資料庫）
  const p = s.page;
  await dropSettings(p, C_PROJECT, [RUN_TCLS, RUN_TREG], 'P06-07');
  prep(s, 'ra01', C_PROJECT, [C_PREP_TAB, '兩次訓練一次只送一個；第一個完成後再做第二個。']);
  await train(s, '結構式資料分類', 'diagnosis', '隨機森林', RUN_TCLS);
  await train(s, '結構式資料迴歸', 'sbp', '線性迴歸', RUN_TREG);
  await s.finish();
});
