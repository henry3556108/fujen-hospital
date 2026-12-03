import fs from 'node:fs';
import { expect, test } from '@playwright/test';
import { SIDE, sideNav } from '../e2e-acceptance/helpers';
import { EVIDENCE, MANUAL, P_IMG, P_TAB, TAB_DS, flat } from './acc-common-B';
import { startScenario } from './kit';

// 五-4：不寫程式完成訓練。
// 影像（pi01，ZZ素材_影像）：建模管理 → 建立訓練任務 → 影像分類 → 選五-6 匯入的標註資料集 → 最小設定（訓練回合數 1）→ 完成。這個訓練同時是五-6 S3。
// 結構式（ra01，ZZ素材_結構式）：資料集「用這份資料建立訓練任務」→ 預設設定 → 完成。一次只跑一個訓練。
test('P05-04 不寫程式執行影像與結構式資料訓練', async ({ browser }) => {
  test.setTimeout(90 * 60_000);
  const ds = JSON.parse(fs.readFileSync(`${EVIDENCE}/05/p05-06_datasets.json`, 'utf8')).DS_ACC as string;
  const t = new Date().toLocaleString('sv-SE', { timeZone: 'Asia/Taipei' }).slice(5, 16).replace(/[-: ]/g, '');
  const RUN_IMG = `ZZ素材_影像分類_${t}`;
  const RUN_TAB = `ZZ素材_代謝風險_${t}`;
  const s = await startScenario(browser, { id: 'P05-04', title: '不寫程式執行影像與結構式資料訓練', role: 'pi01', manual: MANUAL, project: P_IMG });
  const p = s.page;
  const out: Record<string, string> = { ds, RUN_IMG, RUN_TAB };

  // 影像
  await s.step('按左側選單的「建模管理」', sideNav(p).getByRole('link', { name: SIDE.training, exact: true }), 'click');
  await s.step('按右上角「建立訓練任務」', p.getByRole('link', { name: '建立訓練任務', exact: true }).first(), 'click');
  await expect(p.getByRole('heading', { level: 1, name: '建立訓練任務' })).toBeVisible();
  await s.step('訓練種類選「影像分類」', p.locator('label.ui-option').filter({ hasText: '影像分類' }), 'click');
  await s.step('按「下一步：確認資料」', p.getByRole('button', { name: '下一步：確認資料' }), 'click');
  const dsSel = p.getByLabel('標註資料集', { exact: true });
  await expect(dsSel).toBeVisible();
  const opt = (await dsSel.locator('option').allInnerTexts()).find((o) => o.includes(ds));
  if (!opt) throw new Error(`找不到標註資料集 ${ds}`);
  await s.step(`「標註資料集」選 ${ds}`, dsSel, { select: { label: opt } });
  const card = p.getByTestId('label-dataset-summary');
  await expect(card).toBeVisible();
  console.log(`[P05-04] 資料集摘要：${flat(await card.innerText()).slice(0, 300)}`);
  await s.step('確認筆數與類別分布', card, undefined);
  await s.step('按「下一步：確認並送出」', p.getByRole('button', { name: '下一步：確認並送出' }), 'click');
  const form = p.getByRole('form', { name: '確認並送出' });
  await expect(form).toBeVisible();
  await s.step('展開「進階設定：訓練回合、學習率…」', form.locator('summary', { hasText: /^進階設定：訓練回合/ }), 'click');
  const epochs = form.getByLabel('訓練回合數', { exact: true });
  await s.step('「訓練回合數」填 1', epochs, { fill: '1' }, { detail: '其餘參數用預設值。本次只為示範流程，用最少回合數。' });
  await s.step(`「設定名稱」輸入 ${RUN_IMG}`, form.getByLabel('設定名稱'), { fill: RUN_IMG });
  await s.step('按「確認並送出訓練」', form.getByRole('button', { name: '確認並送出訓練', exact: true }), 'click');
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
  await s.step(`「設定名稱」輸入 ${RUN_TAB}`, name, { fill: RUN_TAB });
  await s.step('按「確認並送出訓練」', p.getByRole('button', { name: '確認並送出訓練' }), 'click');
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
