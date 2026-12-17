import { expect, test } from '@playwright/test';
import { SIDE, sideNav } from '../e2e-acceptance/helpers';
import { C_DS, C_PROJECT, MANUAL, RUN_TCLS, evidPath, flat, searchSetting, waitRun } from './acc-common-C';
import { pageFetch, projectIdOf } from './acc-common-B';
import { startScenario } from './kit';
import { C_PREP_TAB, prep } from './acc-common-A2R6';
import { waitJobsIdle } from './acc-common-A2R7';

// 六-8（pi01）：資料集「資料清洗」存下前處理設定 →「訓練設定」把同一組前處理套用到存下的訓練設定（含超參數）→
// 各階段處理程式碼看到同一組 Target／Feature／步驟 →「送出訓練」直接執行 → 訓練報表的「前處理步驟」與存下的相同。
const FEATS = ['age', 'bmi', 'sbp', 'sex'];

test('P06-08 儲存前處理與訓練設定、直接訓練', async ({ browser }) => {
  test.setTimeout(40 * 60_000);
  const s = await startScenario(browser, { id: 'P06-08', title: '儲存前處理與訓練設定並直接訓練', role: 'pi01', manual: MANUAL, project: C_PROJECT });
  const p = s.page;
  prep(s, 'pi01', C_PROJECT, [
    C_PREP_TAB,
    `先完成六-7：六-7 建立的訓練設定「${RUN_TCLS}」用的 Feature 是 age、bmi、dbp、glucose，和本節前半段在資料集「資料清洗」存下的 Feature（age、bmi、sbp、sex）不同，後半段打開這份設定時才會出現差異提示。這份設定已經套用過資料集設定（和資料集相同）時不會出現提示，可直接跳到「右側列出資料版本…」那一步。`,
  ]);
  // 鏡頭外：六-7 之後設定的 Feature 應與資料集不同；若已相同（例如之前套用過），把 sbp 拿掉，讓畫面看得到差異提示與套用
  {
    const pid = await projectIdOf(p, C_PROJECT);
    const api = `/api/projects/${pid}/training/settings`;
    const st = ((await pageFetch(p, 'GET', api)).body as { id: number; name: string; config: Record<string, any> }[]).find((x) => x.name === RUN_TCLS)!;
    const f: string[] = st.config.tabular?.features ?? [];
    console.log(`[P06-08] 設定 #${st.id} Feature：${f.join('、')}`);
    if (f.includes('sbp') && !f.includes('dbp')) {
      const { executor: _e, ...config } = st.config;
      config.tabular = { ...config.tabular, features: f.filter((x) => x !== 'sbp') };
      console.log(`[P06-08] 鏡頭外拿掉 sbp #${st.id}：HTTP ${(await pageFetch(p, 'PUT', `${api}/${st.id}`, { name: RUN_TCLS, config })).status}`);
    }
  }
  // 1. 資料集的前處理設定
  await s.step('按左側選單的「數據管理」', sideNav(p).getByRole('link', { name: SIDE.data, exact: true }), 'click');
  await s.step('點上方分頁「結構式資料」', p.getByRole('navigation', { name: '數據管理分頁' }).getByRole('link', { name: '結構式資料', exact: true }), 'click');
  const list = p.getByRole('table', { name: '資料集列表' });
  await expect(list.getByRole('link', { name: C_DS, exact: true })).toBeVisible({ timeout: 30_000 });
  await s.step(`點資料集「${C_DS}」`, list.getByRole('link', { name: C_DS, exact: true }), 'click');
  await s.step('點上方分頁「資料清洗」', p.getByRole('navigation', { name: '資料集分頁' }).getByRole('link', { name: '資料清洗', exact: true }), 'click');
  const fields = p.getByRole('table', { name: '欄位設定' });
  await expect(fields).toBeVisible({ timeout: 30_000 });
  await fields.getByRole('radio', { name: 'Target diagnosis' }).check();
  await s.step('「Target」選 diagnosis', fields.getByRole('radio', { name: 'Target diagnosis' }), undefined);
  for (const c of await fields.locator('input[type=checkbox]:not([role=switch])').all()) {
    const n = await c.getAttribute('aria-label');
    if (n && (await c.isChecked()) && !FEATS.includes(n)) await c.uncheck();
  }
  for (const f of FEATS) {
    const box = fields.getByRole('checkbox', { name: f, exact: true });
    if (!(await box.isChecked())) await box.check();
  }
  await s.step(`「Feature」勾選 ${FEATS.join('、')}`, fields, undefined, { zoom: false });
  const sw = fields.getByRole('switch', { name: 'sex 當作類別' });
  if (!(await sw.isChecked())) await sw.click();
  await s.step('sex 打開「當作類別」', sw, undefined, { detail: '文字欄位 sex 會拆成 0／1 欄位（One Hot Encoding），成為前處理步驟。' });
  await s.step('按「儲存前處理步驟」', p.getByRole('button', { name: '儲存前處理步驟' }), 'click');
  const saved = p.getByRole('region', { name: '已儲存的前處理設定' });
  await expect(saved.getByTestId('saved-target')).toHaveText('diagnosis', { timeout: 30_000 });
  console.log(`[P06-08] 已儲存：${flat(await saved.innerText())}`);
  await s.step('「已儲存的前處理設定」列出 Target、Feature 與步驟', saved, undefined);

  // 2. 訓練設定：把同一組前處理套用到存下的設定
  await s.step('按左側選單的「建模管理」', sideNav(p).getByRole('link', { name: SIDE.training, exact: true }), 'click');
  const tabs = p.getByRole('navigation', { name: '建模管理分頁' });
  await s.step('點「訓練設定」分頁', tabs.getByRole('link', { name: '訓練設定' }), 'click');
  const mine = p.getByRole('checkbox', { name: '只看我建立的' });
  await mine.waitFor();
  if (await mine.isChecked()) await s.step('取消勾選「只看我建立的」', mine, 'click');
  await searchSetting(s, RUN_TCLS);
  const table = p.getByRole('table', { name: '訓練設定清單' });
  await expect(table).toContainText(RUN_TCLS);
  await s.step('清單列出存下的訓練設定', table, undefined, { zoom: false, detail: '每次送出訓練時，設定（資料、前處理、演算法與超參數）都會一併存下。' });
  const openDetail = p.getByRole('button', { name: `查看「${RUN_TCLS}」的詳細設定`, exact: true }).first();
  await s.step(`點設定「${RUN_TCLS}」右邊的「›」，右側滑出詳細設定`, openDetail, 'click');
  const side = p.getByRole('dialog', { name: RUN_TCLS });
  await expect(side).toBeVisible();
  const diff = side.getByTestId('setting-difference');
  if (await diff.count()) {
    console.log(`[P06-08] 與資料集不同：${flat(await diff.innerText())}`);
    await diff.evaluate((e) => e.scrollIntoView({ block: 'center' }));
    const diffText = flat(await diff.innerText());
    await s.step('面板上方出現「與資料集設定不同」並寫出差異', diff.locator('xpath=ancestor::*[contains(@class,"alert")][1]').or(diff).first(), undefined, {
      detail: `本例：${diffText.replace(/[。．.]+$/, '')}（若六-7 建立設定時資料集還沒存前處理，還會寫「前處理步驟不同」）。清單上這一列也標「資料集設定已變更」。這份設定和資料集相同時不會出現提示，可直接跳到「右側列出資料版本…」那一步。`,
    });
    await s.step(`按「套用資料集設定到「${RUN_TCLS}」」`, side.getByRole('button', { name: `套用資料集設定到「${RUN_TCLS}」` }), 'click', {
      detail: '若按的是迴歸設定，而資料集的 Target 是分類用的欄位，會跳出「任務類型不符」視窗，請按藍色的「保留 Target「…」，套用其他設定」；完成後提示與「資料集設定已變更」會消失。要改預測別的欄位，請用「建立訓練任務」另建設定。',
    });
    const okMsg = p.getByRole('status').filter({ hasText: new RegExp(`已把資料集.*套用到「${RUN_TCLS}」`) }).first();
    await expect(okMsg).toBeVisible({ timeout: 30_000 });
    console.log(`[P06-08] 套用訊息：${flat(await okMsg.innerText())}`);
    await s.step('面板自動關閉，右上角顯示已套用資料集的欄位與前處理', okMsg, undefined, { detail: '提示約 5 秒後自動消失；清單上這一列的「資料集設定已變更」也不見了。' });
    await expect(side).toBeHidden();
    await s.step(`再點一次「${RUN_TCLS}」右邊的「›」打開詳細設定`, openDetail, 'click');
    await expect(side).toBeVisible();
    await expect(side.getByTestId('setting-difference')).toHaveCount(0, { timeout: 15_000 });
  } else {
    console.log('[P06-08] 訓練設定與資料集前處理相同（沒有差異提示）');
  }
  const adv = side.getByText('進階參數設定').first();
  if (await adv.count()) await adv.click();
  console.log(`[P06-08] 詳細：${flat(await side.innerText()).slice(0, 600)}`);
  await s.step('右側列出資料版本、資料分群、任務類型、Target、Feature（欄位數）與演算法', side, undefined);
  const split = side.getByText(/^測試集 [\d.]+%，其餘做 \d+ 折交叉驗證$/).first();
  await expect(split).toBeVisible();
  const splitText = flat(await split.innerText());
  await s.step(`「資料分群」顯示「${splitText}」`, split, undefined, { detail: '這份設定的驗證方式是 K 折交叉驗證：先保留測試集，其餘資料做 K 折交叉驗證。' });
  await s.step('按面板右上角的「✕」關閉詳細設定', side.getByRole('button', { name: '關閉', exact: true }), 'click', { detail: '面板開著時點不到後面的清單，要先關掉。' });
  await expect(side).toBeHidden();

  // 3. 各階段處理程式碼：前處理設定檔與資料集存的相同
  await s.step(`按「${RUN_TCLS}」的「各階段處理程式碼」`, p.getByRole('link', { name: `各階段處理程式碼「${RUN_TCLS}」`, exact: true }).first(), 'click');
  const panel = p.getByRole('region', { name: `各階段處理程式碼「${RUN_TCLS}」` });
  await expect(panel.getByRole('table', { name: '流程階段' })).toBeVisible();
  await s.step('在「資料清理與前處理」按「檢視程式碼」', panel.getByRole('button', { name: /^檢視(程式碼|設定檔)「資料清理與前處理」$/ }).first(), 'click');
  const codeDlg = p.getByRole('dialog', { name: /^資料清理與前處理(程式碼|設定檔)$/ });
  await expect(codeDlg).toBeVisible();
  const json = codeDlg.locator('textarea[id$=".json"]').first();
  await expect(json).toBeVisible();
  const text = await json.inputValue();
  console.log(`[P06-08] 前處理設定檔：${flat(text)}`);
  expect(text).toContain('onehot');
  await json.evaluate((e) => { (e as HTMLTextAreaElement).style.height = `${e.scrollHeight + 4}px`; e.scrollIntoView({ block: 'center' }); });
  await s.step('右側滑出的面板裡，設定檔的前處理步驟與資料集相同', json, undefined, {
    detail: 'steps 裡 sex 的 onehot（One Hot Encoding）與上方 "missing": "impute"（缺值補值），就是在「資料清洗」存下的前處理；Target、Feature 列在右側詳細設定。',
  });

  await s.step('按面板下方的「不套用，關閉」', codeDlg.getByRole('button', { name: '不套用，關閉', exact: true }), 'click', { detail: '只查看、沒有修改，不必套用。' });
  await expect(codeDlg).toBeHidden();

  // 4. 直接送出
  await s.step('點「訓練設定」分頁', tabs.getByRole('link', { name: '訓練設定' }), 'click');
  await mine.waitFor();
  if (await mine.isChecked()) await mine.uncheck();
  await searchSetting(s, RUN_TCLS);
  await waitJobsIdle('P06-08');
  await s.step(`在「${RUN_TCLS}」按「送出訓練」`, p.getByRole('button', { name: `送出訓練「${RUN_TCLS}」`, exact: true }), 'click', {
    detail: '不必重新設定，直接用存下的設定（前處理、演算法與超參數）執行自動訓練。',
  });
  await expect(p).toHaveURL(/\/training\/runs\/\d+$/, { timeout: 60_000 });
  const runId = /\/training\/runs\/(\d+)/.exec(p.url())![1];
  await s.wait('等待訓練完成', async () => {
    const final = await waitRun(p, 30);
    console.log(`[P06-08] 訓練 #${runId}：${final}`);
    expect(final).toContain('已完成');
  });
  await s.step('訓練完成', p.getByTestId('run-status'), undefined, {
    detail: '下方「整體表現」的 AUC 是 5 折交叉驗證的平均（訓練用的 80 位病人輪流當檢查資料）；報表「模型表現」表格裡「測試集」那幾列，是另外保留、訓練時沒看過的 20 位病人的結果。兩者用的資料不同，數字也不同。',
  });

  // 5. 訓練報表：前處理步驟
  await s.step('按「前往模型部署與推論服務」', p.getByRole('link', { name: '前往模型部署與推論服務' }), 'click');
  const dl = p.waitForEvent('download', { timeout: 120_000 });
  await s.step('按右上角「下載報表（可列印）」', p.getByRole('button', { name: '下載報表（可列印）' }), 'click');
  const d = await dl;
  const file = evidPath('06', `p06-08_F1-${d.suggestedFilename()}`);
  await d.saveAs(file);
  await p.goto(`file://${file}`);
  const facts = p.locator('table').first();
  console.log(`[P06-08] 報表設定：${flat(await facts.innerText())}`);
  await expect(facts).toContainText('sbp');
  await s.step('報表「設定」列出 Feature 與前處理步驟', facts, undefined, {
    detail: `下載的訓練報表（訓練 #${runId}）：「用來預測的資料（Feature）」「前處理步驟」與資料清洗存下的相同；報表的產生時間與開始／結束時間都是台灣時間。`,
  });
  await p.goBack();
  await s.finish();
});
