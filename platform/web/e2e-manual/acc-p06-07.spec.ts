import { expect, test } from '@playwright/test';
import { SIDE, sideNav } from '../e2e-acceptance/helpers';
import { psql } from '../e2e-acceptance/ops';
import { C_DS, C_PROJECT, MANUAL, RUN_TCLS, RUN_TREG, flat, waitRun } from './acc-common-C';
import { startScenario, type Scenario } from './kit';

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
  for (const c of await feats.getByRole('checkbox').all()) {
    const n = flat(await c.locator('xpath=..').innerText());
    if (await c.isChecked() && !FEATURES.includes(n)) await c.uncheck();
  }
  for (const f of FEATURES) {
    const box = feats.getByRole('checkbox', { name: f, exact: true });
    if (!(await box.isChecked())) await box.check();
  }
  await s.step(`「Feature 欄位」勾選 ${FEATURES.join('、')}`, feats, undefined, { zoom: false });
  const sel = form.getByRole('combobox', { name: '演算法' });
  const opts = (await sel.locator('option').allInnerTexts()).map((t) => t.trim());
  console.log(`[P06-07] ${kind} 演算法：${opts.join(' / ')}`);
  await sel.scrollIntoViewIfNeeded();
  await s.step(`「演算法」選「${algo}」`, sel, { select: { label: opts.find((o) => o.startsWith(algo))! } }, {
    detail: `${kind}可選的演算法：${opts.join('、')}。`,
  });
  await s.step(`「設定名稱」輸入 ${name}`, form.getByLabel('設定名稱'), { fill: name });
  await s.step('按「開始訓練」', form.getByRole('button', { name: '確認並送出訓練', exact: true }), 'click');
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
  for (const n of [RUN_TCLS, RUN_TREG]) psql(`UPDATE training_settings SET name = name || '-重跑前' || id WHERE name='${n}' AND project_id=(SELECT id FROM projects WHERE name='${C_PROJECT}')`);
  await train(s, '結構式資料分類', 'diagnosis', '隨機森林', RUN_TCLS);
  await train(s, '結構式資料迴歸', 'sbp', '線性迴歸', RUN_TREG);
  await s.finish();
});
