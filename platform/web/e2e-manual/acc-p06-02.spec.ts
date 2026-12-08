import { expect, test, type Locator } from '@playwright/test';
import { SIDE, sideNav } from '../e2e-acceptance/helpers';
import { C_DS, C_PROJECT, MANUAL, flat } from './acc-common-C';
import { startScenario } from './kit';
import { optionValue } from './tab-common';
import { C_PREP_TAB, prep } from './acc-common-A2R6';

// 六-2（ra01）：同一份結構式資料，在「資料清洗」加「轉換資料型別」（diagnosis、event：整數 → bool），
// 再到「醫學統計分析」勾「先套用前處理步驟」，依序做 Logistic、Linear、Kaplan-Meier、Cox。
const COLS = ['patient_id', 'age', 'sex', 'bmi', 'sbp', 'dbp', 'glucose', 'smoker', 'diagnosis', 'time_to_event', 'event', 'study_accession'];

test('P06-02 修改資料型態後做醫學統計分析', async ({ browser }) => {
  test.setTimeout(15 * 60_000);
  const s = await startScenario(browser, { id: 'P06-02', title: '修改資料型態後做醫學統計分析', role: 'ra01', manual: MANUAL, project: C_PROJECT });
  const p = s.page;
  prep(s, 'ra01', C_PROJECT, [C_PREP_TAB]);
  await s.step('按左側選單的「數據管理」', sideNav(p).getByRole('link', { name: SIDE.data, exact: true }), 'click');
  await s.step('點上方分頁「結構式資料」', p.getByRole('navigation', { name: '數據管理分頁' }).getByRole('link', { name: '結構式資料', exact: true }), 'click');
  const list = p.getByRole('table', { name: '資料集列表' });
  await expect(list.getByRole('link', { name: C_DS, exact: true })).toBeVisible({ timeout: 30_000 });
  await s.step(`點資料集「${C_DS}」`, list.getByRole('link', { name: C_DS, exact: true }), 'click');
  const tabs = p.getByRole('navigation', { name: '資料集分頁' });
  await s.step('點上方分頁「資料清洗」', tabs.getByRole('link', { name: '資料清洗', exact: true }), 'click');
  const fields = p.getByRole('table', { name: '欄位設定' });
  await expect(fields).toBeVisible({ timeout: 30_000 });
  const diagRow = fields.getByRole('row').filter({ has: p.getByRole('rowheader', { name: 'diagnosis', exact: true }) });
  console.log(`[P06-02] diagnosis 改前：${flat(await diagRow.innerText())}`);
  await s.step('改前：diagnosis 的型態是整數', diagRow, undefined);

  // 加「轉換資料型別」步驟
  const add = p.getByRole('form', { name: '加入前處理步驟' });
  if (!(await add.isVisible())) await s.step('在「前處理步驟」按「＋ 新增步驟」', p.locator('summary', { hasText: '＋ 新增步驟' }), 'click', {
    detail: '下方已經出現「搜尋方法」時不用再按（再按一次會收起來）。',
  });
  await s.step('「搜尋方法」輸入 型別', add.getByLabel('搜尋方法'), { fill: '型別' });
  const method = add.getByLabel('方法', { exact: true });
  await s.step('「方法」選「轉換資料型別」', method, { select: await optionValue(method, '轉換資料型別') });
  const dtype = add.getByLabel('目標型別');
  console.log(`[P06-02] 目標型別選項：${(await dtype.locator('option').allInnerTexts()).join(' / ')}`);
  await s.step('「目標型別」選 bool', dtype, { select: 'bool' }, {
    detail: '可轉成 int（整數）、float（小數）、str（文字）、category（類別）、bool（是否）。',
  });
  await s.step('「套用欄位」勾選 diagnosis', add.locator('label.checkbox').filter({ hasText: /^diagnosis$/ }), 'click');
  await s.step('再勾選 event', add.locator('label.checkbox').filter({ hasText: /^event$/ }), 'click');
  await s.step('按「加入步驟」', add.getByRole('button', { name: '加入步驟' }), 'click');
  const added = p.getByRole('list', { name: '已加入的步驟' });
  await expect(added).toContainText('轉換資料型別');
  console.log(`[P06-02] 步驟：${flat(await added.innerText())}`);
  await s.step('「前處理步驟」多了「轉換資料型別」', added);
  await s.step('按「預覽處理結果」', p.getByRole('button', { name: '預覽處理結果' }), 'click');
  const cmp = p.getByRole('region', { name: '處理前後預覽' });
  await expect(cmp).toBeVisible({ timeout: 60_000 });
  console.log(`[P06-02] 預覽：${flat(await cmp.innerText()).slice(0, 400)}`);
  // 左右捲到 diagnosis、event 欄（一般使用者在表格內左右捲動）
  await cmp.locator('div').evaluateAll((els) => els.forEach((e) => {
    if (e.scrollWidth <= e.clientWidth + 4) return;
    const th = [...e.querySelectorAll('th')].find((t) => (t as HTMLElement).innerText.trim() === 'diagnosis') as HTMLElement | undefined;
    const first = e.querySelector('th') as HTMLElement | null;
    if (th) e.scrollLeft = Math.max(0, th.offsetLeft - (first?.offsetWidth ?? 0) - 4);
  }));
  await cmp.evaluate((e) => e.scrollIntoView({ block: 'start' }));
  await s.step('diagnosis、event 改成 true／false', cmp, undefined, {
    zoom: false,
    detail: '左邊是處理前（0／1 整數），右邊是處理後（是否型態，顯示 true／false）。資料集本身不會被改掉，處理只在分析或訓練時套用。',
  });

  // 醫學統計分析
  await s.step('點上方分頁「醫學統計分析」', tabs.getByRole('link', { name: '醫學統計分析', exact: true }), 'click');
  const form = p.getByRole('form', { name: '醫學統計分析' });
  await expect(form).toBeVisible();
  const useSteps = form.getByRole('checkbox', { name: /^先套用前處理步驟/ });
  console.log(`[P06-02] ${flat(await useSteps.locator('xpath=..').innerText())}`);
  const useLabel = flat(await useSteps.locator('xpath=ancestor::label[1]').innerText().catch(() => '先套用前處理步驟'));
  await s.step(`勾選「${useLabel}」`, useSteps, 'click', {
    detail: '勾選後，分析使用的是轉換型態後的資料（diagnosis、event 為是否型態）。勾選項目列出的是這份資料集目前的前處理步驟；本例的資料集已在六-8 存過「One-Hot 編碼：sex」，自己新上傳的資料集只會列出「轉換資料型別」。',
  });
  const model = form.locator('#stats-model');
  const vars = () => form.getByRole('group', { name: /Feature 欄位|共變項/ });
  const result = p.getByRole('region', { name: '分析結果' });
  const pickVars = async (want: string[], caption?: string) => {
    const off: string[] = [];
    for (const c of COLS) {
      const box = vars().getByRole('checkbox', { name: c, exact: true });
      if ((await box.count()) && (await box.isChecked()) && !want.includes(c)) { off.push(c); await box.uncheck(); }
    }
    if (caption === 'auto') caption = off.length ? `取消勾選 ${off.join('、')}，只留 ${want.join('、')}` : `勾選 ${want.join('、')}`;
    for (const c of want) {
      const box = vars().getByRole('checkbox', { name: c, exact: true });
      if (!(await box.isChecked())) await box.check();
    }
    await s.step(caption ?? `勾選 ${want.join('、')}`, vars(), undefined, { zoom: false });
  };
  const sel = async (caption: string, l: Locator, text: string) => s.step(caption, l, { select: await optionValue(l, text) });
  const run = async (what: string) => {
    await s.step('按「執行分析」', form.getByRole('button', { name: '執行分析' }), 'click');
    await s.wait(`等待 ${what} 結果`, () => expect(result.or(p.getByRole('alert').first())).toBeVisible({ timeout: 120_000 }), { manual: false });
    if (!(await result.isVisible())) throw new Error(`${what} 失敗：${flat(await p.getByRole('alert').first().innerText())}`);
    console.log(`[P06-02] ${what}：${flat(await result.innerText()).slice(0, 300)}`);
  };

  await sel('「模型」選 Logistic Regression', model, 'Logistic Regression');
  const tgt = form.locator('#stats-target');
  console.log(`[P06-02] Logistic 結果欄位選項：${(await tgt.locator('option').evaluateAll((os) => os.map((o) => ((o as HTMLOptionElement).disabled ? '×' : '') + o.textContent))).join(' | ')}`);
  await s.step('「結果欄位」選 diagnosis（0／1）', tgt, { select: await optionValue(tgt, 'diagnosis') }, {
    detail: '選單裡每個欄位後面標了型態，例如「sbp（數值）」「sex（類別，2 種）」。Logistic Regression 的結果欄位必須只有 0／1，所以可以選的只有 0／1 欄位；其他欄位列在選單最下方的「不能選的欄位」，呈灰色並寫出原因（例如「Logistic 的結果要只有 0／1」）。diagnosis 前面已用「轉換資料型別」轉成是否型態，仍視為 0／1。',
  });
  await pickVars(['age', 'bmi', 'sbp']);
  await s.step('文字或類別欄位不能勾選', vars(), undefined, {
    zoom: false,
    detail: '每個欄位下方標了型態。patient_id、smoker 等文字或類別欄位呈灰色、不能勾，並提示「要先做 One-Hot」：先到「資料清洗」加入 One-Hot 編碼步驟，回來勾「先套用前處理步驟」，就會出現產生的 0／1 新欄位可以勾選。',
  });
  await run('Logistic Regression');
  await s.step('Logistic Regression 結果', result, undefined, { zoom: false });

  await sel('「模型」改選 Linear Regression', model, 'Linear Regression');
  await s.step('「結果欄位」選 sbp（數值）', tgt, { select: await optionValue(tgt, 'sbp') }, {
    detail: 'Linear Regression 的結果欄位要是數值，文字和類別欄位會列在「不能選的欄位」。如果選了只有 0／1 的欄位，畫面會建議改用 Logistic Regression。換模型時，不適用新模型的已選欄位會自動清掉。',
  });
  await pickVars(['age', 'bmi', 'diagnosis'], 'auto');
  await run('Linear Regression');
  await s.step('Linear Regression 結果', result, undefined, { zoom: false });

  await sel('「模型」改選 Survival Analysis（Kaplan-Meier）', model, 'Survival Analysis（Kaplan-Meier）');
  await s.step('時間 time_to_event、事件 event', form.locator('#stats-event'), undefined, {
    detail: '兩欄會自動帶入。「存活時間欄位」只列數值欄位，「事件欄位（0／1）」只列 0／1 欄位，不會選錯。',
  });
  await sel('「分組欄位」選 smoker', form.locator('#stats-group'), 'smoker');
  await run('Survival Analysis');
  await s.step('Kaplan-Meier 存活分析結果', result, undefined, { zoom: false });

  await sel('「模型」改選 Cox Proportional Hazard Model', model, 'Cox Proportional Hazard Model');
  await pickVars(['age', 'diagnosis'], 'auto');
  await run('Cox');
  await s.step('Cox 比例風險模型結果', result, undefined, { zoom: false });
  await s.finish();
});
