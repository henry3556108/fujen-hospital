import fs from 'node:fs';
import { expect, test } from '@playwright/test';
import { SIDE, sideNav } from '../e2e-acceptance/helpers';
import { EVIDENCE, MANUAL, P_TAB, TAB_DS, flat } from './acc-common-B';
import { C_PROJECT } from './acc-common-C';
import { startScenario } from './kit';
import { prep } from './acc-common-A2R6';

// 五-4：不寫程式完成訓練。
// 影像（pi01，ZZ素材_建模）：建模管理 → 建立訓練任務 → 影像分類 → 選五-6 匯入診斷結果建立的「ZZ素材_診斷-影像編號_…」標註資料集 → 訓練回合數 15、其餘預設 → 完成。
// 結構式（ra01，ZZ素材_結構式）：資料集「用這份資料建立訓練任務」→ 預設設定 → 完成。一次只跑一個訓練。
test('P05-04 不寫程式執行影像與結構式資料訓練', async ({ browser }) => {
  test.setTimeout(90 * 60_000);
  const ds = 'ZZ素材_診斷-影像編號_'; // 五-6 用影像編號匯入診斷結果建立的資料集（取最新一份）
  const t = new Date().toLocaleString('sv-SE', { timeZone: 'Asia/Taipei' }).slice(5, 16).replace(/[-: ]/g, '');
  const RUN_IMG = `ZZ素材_影像分類_不寫程式_${t}`;
  const RUN_TAB = `ZZ素材_代謝風險_${t}`;
  const s = await startScenario(browser, { id: 'P05-04', title: '不寫程式執行影像與結構式資料訓練', role: 'pi01', manual: MANUAL, project: C_PROJECT });
  const p = s.page;
  const out: Record<string, string> = { ds, RUN_IMG, RUN_TAB };
  prep(s, 'pi01', C_PROJECT, [
    '影像訓練用五-6 建立的標註資料集「ZZ素材_診斷-影像編號_（建立時間）」；還沒有時先做五-6 第 1～11 步（匯入 `範例檔/五-6/診斷結果-影像編號.csv`）。',
    `結構式訓練在後半段改以 **ra01** 登入、「目前專案」選 **${P_TAB}**，用四-5 上傳、四-9 在「資料清洗」存好前處理的資料集「${TAB_DS}」；還沒有時先做四-5、四-9。`,
    '訓練一次只送一個；送出後等狀態變成「已完成」再做下一步。',
  ]);

  // 影像
  await s.step('按左側選單的「建模管理」', sideNav(p).getByRole('link', { name: SIDE.training, exact: true }), 'click');
  await s.step('按右上角「建立訓練任務」', p.getByRole('link', { name: '建立訓練任務', exact: true }).first(), 'click');
  await expect(p.getByRole('heading', { level: 1, name: '建立訓練任務' })).toBeVisible();
  await s.step('訓練種類選「影像分類」', p.locator('label.ui-option').filter({ hasText: '影像分類' }), 'click');
  await s.step('按「下一步：確認資料」', p.getByRole('button', { name: '下一步：確認資料' }), 'click');
  const dsSel = p.getByLabel('標註資料集', { exact: true });
  await expect(dsSel).toBeVisible();
  const opt = (await dsSel.locator('option').allInnerTexts()).filter((o) => o.startsWith(ds)).sort().pop();
  if (!opt) throw new Error(`找不到標註資料集 ${ds}`);
  await dsSel.selectOption({ label: opt });
  await s.step(`「標註資料集」選「${flat(opt)}」`, dsSel, undefined, { detail: '這份資料集就是五-6 在本專案「匯入診斷結果」、用影像編號對照診斷表建立的分類標註資料集（15 個研究，normal、abnormal 兩類）。' });
  const card = p.getByTestId('label-dataset-summary');
  await expect(card).toBeVisible();
  console.log(`[P05-04] 資料集摘要：${flat(await card.innerText()).slice(0, 300)}`);
  await s.step('確認筆數與類別分布', card, undefined);
  await s.step('按「下一步：確認並送出」', p.getByRole('button', { name: '下一步：確認並送出' }), 'click');
  const form = p.getByRole('form', { name: '確認並送出' });
  await expect(form).toBeVisible();
  await s.step('展開「進階設定：訓練回合、學習率、資料增強與其他超參數」', form.locator('summary', { hasText: /^進階設定：訓練回合/ }), 'click');
  const epochs = form.getByLabel('訓練回合數', { exact: true });
  await epochs.fill('15');
  await s.step('「訓練回合數」填 15', epochs, undefined, { detail: '其餘參數用預設值。' });
  await form.getByLabel('設定名稱').fill(RUN_IMG);
  await p.evaluate(() => window.scrollTo(0, 0)); // 「設定名稱」在右側固定欄最上方
  await s.step(`「設定名稱」輸入 ${RUN_IMG}`, form.getByLabel('設定名稱'), undefined);
  await s.step('按「開始訓練」', form.getByRole('button', { name: '開始訓練', exact: true }), 'click');
  await expect(p).toHaveURL(/\/training\/runs\/\d+$/, { timeout: 60_000 });
  out.img_url = p.url();
  const st = p.getByTestId('run-status');
  await s.step('畫面顯示訓練進度與目前狀態', st, undefined);
  await s.wait('等待訓練完成（自動更新）', () => expect(st).toHaveText(/目前狀態：(已完成|失敗|已取消)/, { timeout: 40 * 60_000 }), { manual: false });
  out.img_status = flat(await st.innerText());
  console.log(`[P05-04] 影像訓練 ${out.img_url}：${out.img_status}`);
  expect(out.img_status).toContain('已完成');
  await p.evaluate(() => window.scrollTo(0, 0));
  await s.note('訓練完成：目前狀態「已完成」');
  fs.writeFileSync(`${EVIDENCE}/05/p05-04_runs.json`, JSON.stringify(out, null, 2));

  // 結構式
  await s.switchUser('ra01', P_TAB);
  await p.goto('/');
  await p.waitForLoadState('networkidle').catch(() => undefined);
  await s.step('（以 ra01 登入專案 ZZ素材_結構式）按「數據管理」', sideNav(p).getByRole('link', { name: SIDE.data, exact: true }), 'click');
  await s.step('點上方分頁「結構式資料」', p.getByRole('navigation', { name: '數據管理分頁' }).getByRole('link', { name: '結構式資料', exact: true }), 'click');
  await s.step(`在「${TAB_DS}」這列按「資料視覺化」`, p.getByRole('link', { name: `資料視覺化 ${TAB_DS}` }), 'click');
  await s.step('按「用這份資料建立訓練任務」', p.getByRole('link', { name: '用這份資料建立訓練任務' }), 'click');
  const notice = p.getByRole('status').filter({ hasText: `已帶入資料集「${TAB_DS}」的設定` });
  await expect(notice).toBeVisible({ timeout: 60_000 });
  console.log(`[P05-04] 帶入：${flat(await notice.innerText()).slice(0, 300)}`);
  await s.step('上方說明帶入資料清洗存的設定', notice, undefined, { detail: 'Target 欄位、Feature 欄位、缺值處理與前處理步驟沿用四-9 在「資料清洗」儲存的設定。' });
  await s.step('按「下一步：確認並送出」', p.getByRole('button', { name: '下一步：確認並送出' }), 'click');
  const name = p.getByRole('textbox', { name: '設定名稱' });
  await expect(name).toBeVisible({ timeout: 30_000 });
  await s.step('「演算法」用預設值', p.getByRole('combobox', { name: '演算法' }), undefined);
  await name.fill(RUN_TAB);
  await p.evaluate(() => window.scrollTo(0, 0)); // 「設定名稱」在右側固定欄最上方
  await s.step(`「設定名稱」輸入 ${RUN_TAB}`, name, undefined);
  await s.step('按「開始訓練」', p.getByRole('button', { name: '開始訓練' }), 'click');
  await expect(p).toHaveURL(/\/training\/runs\/\d+/, { timeout: 60_000 });
  out.tab_url = p.url();
  const st2 = p.getByTestId('run-status');
  await s.wait('等待訓練完成（自動更新）', () => expect(st2).toHaveText(/目前狀態：(已完成|失敗|已取消)/, { timeout: 30 * 60_000 }), { manual: false });
  out.tab_status = flat(await st2.innerText());
  console.log(`[P05-04] 結構式訓練 ${out.tab_url}：${out.tab_status}`);
  expect(out.tab_status).toContain('已完成');
  await p.evaluate(() => window.scrollTo(0, 0));
  await s.note('訓練完成：目前狀態「已完成」');
  fs.writeFileSync(`${EVIDENCE}/05/p05-04_runs.json`, JSON.stringify(out, null, 2));
  await s.finish();
});
