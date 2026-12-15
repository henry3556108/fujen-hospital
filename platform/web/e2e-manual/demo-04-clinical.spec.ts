import { expect, test } from '@playwright/test';
import { SIDE, sideNav } from '../e2e-acceptance/helpers';
import { startScenario } from './kit';
import { CLINICAL_CSV, DS, PROJECT, TARGET, ensureProject, optionValue, writeSubs, type Sub } from './demo-clinical-common';

// 演示影片 04 臨床資料清理與存活分析（B-04）：ra01 上傳 25 位病人的臨床資料 → 欄位確認、少見值 → 上傳 25 列通過
// → 描述統計 → 資料清洗（Target 死亡、One-Hot、補值）→ 相關矩陣 → Kaplan-Meier。
// 可重跑：同名資料集已存在時鏡頭外選「取代舊的」。
//   KM_GROUP：Kaplan-Meier 分組欄位（做法 B 預設 tumor_nodul：單發 uninodular／多發 multinodular，方向符合臨床、曲線分得開；
//   bclc 分組不顯著且 C 期中位存活反而比 A、B 長，不採用）

const KM_GROUP = process.env.KM_GROUP || 'tumor_nodul';
//   DEMO_FEATURES：逗號分隔的 Feature 欄位。
//   做法 B 預設用 4 個治療前就知道、臨床上最核心的預後因子：age（年齡）、afp（腫瘤標記）、cps（肝功能 Child-Pugh）、
//   tumor_nodul（腫瘤數目）。25 位病人（訓練 20 位）樣本太少，特徵一多（例如 18 個 one-hot 欄）邏輯迴歸會過擬合，
//   交叉驗證 AUC 反而掉到比亂猜還差；用少數強預後因子較穩定，實測 AUC 約 0.5（接近亂猜，誠實呈現樣本不足）。
//   絕不放 os、death_1_*、censored_*、ttp、interval_fu、任何 *_easl/_recist/_mrecist（結果或追蹤後才知道，會資料洩漏）；
//   split 只標訓練組／測試組（07 用「依欄位切分」），也不是特徵。
//   bclc、tnm、agegp、pathology、hepatitis 的稀有類別 one-hot 在切分時消失的問題（G2-03）平台已修好，
//   要不要放回這些分期欄位由協調者定案；預設仍是 4 欄。
const DEFAULT_FEATURES = ['age', 'afp', 'cps', 'tumor_nodul'];
const FEATURES = (process.env.DEMO_FEATURES ? process.env.DEMO_FEATURES.split(',') : DEFAULT_FEATURES)
  .map((x) => x.trim()).filter(Boolean);

export const SUBS: Sub[] = [
  { zh: '接著上傳 25 位病人的臨床資料。', en: 'Next, upload clinical data for the 25 patients.' },
  { zh: '平台自動判斷每一欄的型態，並標出缺值和可疑的值。', en: "The platform detects each column's type and flags missing or suspicious values." },
  { zh: '不符合規則的資料會被擋下，並說明原因。', en: 'Rows that break the rules are rejected with a reason.' },
  { zh: '少見的值確認無誤後，清空「允許的值」。', en: 'After checking the rare values, clear "Allowed values".' },
  { zh: '這次 25 列全部通過。', en: 'All 25 rows pass this time.' },
  { zh: '先看看各欄的基本統計和分布。', en: 'Start with basic statistics and distributions for each column.' },
  { zh: '預測兩年內是否死亡，只選治療前就知道的欄位。', en: 'Predict death within two years, using only pre-treatment columns.' },
  { zh: '文字類別轉成數字、缺值補上。', en: 'encode categories and fill missing values.' },
  { zh: '相關矩陣幫助我們看出哪些因素彼此相關。', en: 'The correlation matrix shows which factors are related.' },
  { zh: '用存活分析比較單發與多發腫瘤的存活時間。', en: 'Survival analysis compares single- and multi-nodule tumors.' },
  { zh: '平台直接算出各組人數、中位存活和 p 值。', en: 'The platform reports group sizes, median survival and the p-value.' },
  { zh: '多發中位存活較短（約 71 對 128 週），p=0.13 尚未顯著。', en: 'Multinodular median survival is shorter (~71 vs 128 weeks), p=0.13, not yet significant.' },
];
const C = SUBS.map((x) => x.zh);

test('demo-04 臨床資料清理與存活分析', async ({ browser }) => {
  test.setTimeout(20 * 60_000);
  writeSubs('04', SUBS);
  await ensureProject(browser);
  const s = await startScenario(browser, { id: 'demo-04', title: '臨床資料清理與存活分析', role: process.env.DEMO_RA || 'ra01', manual: '演示影片', project: PROJECT });
  const p = s.page;
  const facts: string[] = [];

  // 1. 上傳
  await s.step(C[0], sideNav(p).getByRole('link', { name: SIDE.data, exact: true }), 'click');
  await s.step(C[0], p.getByRole('navigation', { name: '數據管理分頁' }).getByRole('link', { name: '結構式資料', exact: true }), 'click');
  const list = p.getByRole('table', { name: '資料集列表' });
  await expect(list).toBeVisible();
  await expect(list.getByRole('status').filter({ hasText: '載入中…' })).toHaveCount(0, { timeout: 30_000 });
  const form = p.getByRole('form', { name: '上傳 CSV' });
  await s.step(C[0], p.locator('main').getByRole('link', { name: /上傳 CSV/ }), 'click');
  await s.step(C[0], form.getByRole('button', { name: '選擇檔案' }).first(), { upload: CLINICAL_CSV });

  // 2. 欄位確認
  const schema = form.getByRole('table', { name: '欄位確認' });
  await s.wait(C[1], () => expect(schema).toBeVisible({ timeout: 60_000 }));
  const head = form.getByText(/^共 \d+ 列、\d+ 欄/);
  facts.push(`欄位確認：${(await head.innerText()).split('。')[0]}`);
  await s.step(C[1], head, undefined);
  await s.step(C[1], schema, undefined, { zoom: false });
  // 有「出現次數很少」提示的欄位
  const rareRows = schema.getByRole('row').filter({ hasText: '出現次數很少' });
  const rareCount = await rareRows.count();
  const rareNames: string[] = [];
  for (let i = 0; i < rareCount; i++) rareNames.push((await rareRows.nth(i).getByRole('rowheader').innerText()).trim());
  facts.push(`少見值提示欄位 ${rareCount} 個：${rareNames.join('、')}`);
  if (rareCount) await s.step(C[1], rareRows.first().locator('.schema-table__notes'), undefined);

  // 3. 預檢：被擋下的列
  await s.step(C[2], form.getByRole('button', { name: '重新預檢' }), 'click');
  const pre = form.getByRole('region', { name: '預檢結果（尚未上傳）' });
  await expect(pre).toBeVisible({ timeout: 60_000 });
  facts.push(`預檢（未清空）：${flat(await pre.getByRole('alert').or(pre.locator('.alert')).first().innerText()).slice(0, 120)}`);
  await s.step(C[2], pre, undefined, { zoom: false });

  // 4. 清空少見值欄位的允許的值
  for (let i = 0; i < rareNames.length; i++) {
    const input = schema.getByRole('textbox', { name: `${rareNames[i]} 允許的值`, exact: true });
    if (!(await input.count())) continue;
    if (i === 0) await s.step(C[3], input, { fill: '' });
    else await input.fill('');
  }
  await s.step(C[3], form.getByRole('button', { name: '重新預檢' }), 'click');
  await expect(pre).toContainText('拒絕 0 列', { timeout: 60_000 }).catch(() => undefined);
  facts.push(`預檢（清空後）：${flat(await pre.innerText()).slice(0, 120)}`);

  // 5. 上傳
  await s.step(C[4], form.getByLabel('資料集名稱', { exact: true }), { fill: DS });
  const replace = form.getByRole('radio', { name: /^取代舊的/ });
  if (await replace.count()) await replace.check(); // 重跑（鏡頭外）
  await s.step(C[4], form.getByRole('button', { name: '上傳並驗證', exact: true }), 'click');
  const result = p.getByRole('region', { name: `「${DS}」的上傳結果` });
  await s.wait(C[4], () => expect(result).toBeVisible({ timeout: 180_000 }), { manual: false });
  facts.push(`上傳結果：${flat(await result.innerText()).slice(0, 120)}`);
  await s.step(C[4], result, undefined);

  // 6. 描述統計
  await s.step(C[5], p.getByRole('link', { name: `開啟資料集「${DS}」` }), 'click');
  await expect(p.getByRole('heading', { name: `資料集：${DS}` })).toBeVisible();
  const sections = p.getByRole('group', { name: '資料視覺化的段落' });
  await s.step(C[5], sections.getByRole('button', { name: '欄位描述性統計', exact: true }), 'click');
  const desc = p.getByRole('table', { name: '描述性統計' });
  await s.wait(C[5], () => expect(desc).toBeVisible({ timeout: 60_000 }), { manual: false });
  await s.step(C[5], desc, undefined, { zoom: false });
  const dist = p.locator('#dist-column');
  await dist.scrollIntoViewIfNeeded();
  await s.step(C[5], dist, { select: await optionValue(dist, 'age') });
  await p.getByRole('heading', { name: '分布', exact: true }).evaluate((e) => e.scrollIntoView({ block: 'start' }));
  await s.note(C[5]);

  // 7. 資料清洗
  const tabs = p.getByRole('navigation', { name: '資料集分頁' });
  await s.step(C[6], tabs.getByRole('link', { name: '資料清洗', exact: true }), 'click');
  const prep = p.getByRole('form', { name: '資料清洗' });
  const table = prep.getByRole('table', { name: '欄位設定' });
  await expect(table).toBeVisible({ timeout: 60_000 });
  const target = p.locator('#prep-target');
  await s.step(C[6], target, { select: await optionValue(target, TARGET) });
  if (FEATURES.length) {
    // 只用治療前就知道的欄位（不放 os、ttp、追蹤影像等事後才知道的結果）
    await s.step(C[6], prep.getByRole('button', { name: '全部取消' }), 'click');
    for (const f of FEATURES) {
      const box = table.getByRole('checkbox', { name: f, exact: true });
      if (!(await box.isChecked())) await s.step(C[6], box, 'click');
    }
  } else {
    await s.step(C[6], prep.getByRole('button', { name: '全部勾選（不含識別碼）' }), 'click');
    const split = table.getByRole('checkbox', { name: 'split', exact: true });
    if (await split.isChecked()) await s.step(C[6], split, 'click', { detail: 'split 只是標示訓練組／測試組，不是病人特徵。' });
  }
  facts.push(`Feature：${flat(await p.getByTestId('chosen-features').innerText()).slice(0, 400)}`);
  await s.step(C[6], p.getByTestId('chosen-features'), undefined);
  const oneHot = prep.getByRole('button', { name: '全部 One Hot Encoding' });
  if (await oneHot.count()) await s.step(C[7], oneHot, 'click');
  // 平均數補值（測試手冊段落 1）
  const adv = p.getByTestId('steps-advanced');
  if (!(await adv.getAttribute('open').then((v) => v !== null))) await s.step(C[7], adv.locator('summary'), 'click');
  await s.step(C[7], p.locator('#step-search'), { fill: '補值' });
  const method = p.locator('#step-method');
  await s.step(C[7], method, { select: await optionValue(method, '平均數補值') });
  const addForm = p.getByRole('form', { name: '加入前處理步驟' });
  await s.step(C[7], addForm.getByRole('button', { name: '加入步驟' }), 'click');
  await s.step(C[7], p.getByRole('button', { name: '預覽處理結果' }), 'click');
  const cmp = p.getByRole('region', { name: '處理前後預覽' });
  await s.wait(C[7], () => expect(cmp).toBeVisible({ timeout: 60_000 }), { manual: false });
  const after = cmp.getByText(/^套用 \d+ 個步驟/);
  facts.push(`預覽：${flat(await after.innerText())}`);
  await s.step(C[7], after, undefined);
  await s.step(C[7], p.getByRole('button', { name: '儲存前處理步驟' }), 'click');
  const saved = p.getByText(/^已儲存：Target 欄位/).first();
  await expect(saved).toBeVisible({ timeout: 30_000 });
  facts.push(`儲存：${flat(await saved.innerText()).slice(0, 200)}`);

  // 8. 相關矩陣
  await s.step(C[8], tabs.getByRole('link', { name: '資料視覺化', exact: true }), 'click');
  await s.step(C[8], sections.getByRole('button', { name: 'Correlation Matrix 與 Scatter Chart', exact: true }), 'click');
  await s.step(C[8], p.getByRole('button', { name: '產生 Correlation Matrix' }), 'click');
  await s.wait(C[8], async () => {
    const m = p.getByText(/Correlation Matrix（pearson）/).first();
    await expect(m).toBeVisible({ timeout: 60_000 });
    await m.scrollIntoViewIfNeeded();
    await p.evaluate(() => window.scrollBy(0, 250));
  });

  // 9. Kaplan-Meier
  await s.step(C[9], tabs.getByRole('link', { name: '醫學統計分析', exact: true }), 'click');
  const sf = p.getByRole('form', { name: '醫學統計分析' });
  await expect(sf).toBeVisible();
  const model = sf.locator('#stats-model');
  await s.step(C[9], model, { select: await optionValue(model, 'Survival Analysis（Kaplan-Meier）') });
  const dur = sf.locator('#stats-duration');
  if ((await dur.inputValue()) !== 'os') await s.step(C[9], dur, { select: 'os' });
  const ev = sf.locator('#stats-event');
  facts.push(`KM 自動帶入：時間 ${await dur.inputValue()}、事件 ${await ev.inputValue()}`);
  if ((await ev.inputValue()) !== 'death_1_stillaliveorlosttofu_0') await s.step(C[9], ev, { select: 'death_1_stillaliveorlosttofu_0' });
  // os 的單位是週（os×7 全為整數，G4B-08）：結果的中位存活與橫軸標「週」
  const unit = sf.locator('#stats-time-unit');
  if (await unit.count()) await s.step(C[9], unit, { select: '週' });
  const grp = sf.locator('#stats-group');
  await s.step(C[9], grp, { select: KM_GROUP }); // option value＝欄名（標籤含型態，用 optionValue 會選到 ps_bclc_…）
  await s.step(C[9], sf.getByRole('button', { name: '執行分析' }), 'click');
  const res = p.getByRole('region', { name: '分析結果' });
  await s.wait(C[9], () => expect(res).toBeVisible({ timeout: 120_000 }), { manual: false });
  await res.locator('svg').first().scrollIntoViewIfNeeded();
  await s.note(C[10]);
  const stats = res.getByRole('list', { name: '統計量' });
  const summary = res.getByRole('table', { name: '各組存活摘要' });
  facts.push(`KM（${KM_GROUP}）統計量：${flat(await stats.innerText())}`);
  facts.push(`KM（${KM_GROUP}）各組：${flat(await summary.innerText())}`);
  await s.step(C[10], summary, undefined);
  await s.step(C[11], stats, undefined);

  console.log(`[demo-04 事實]\n${facts.join('\n')}`);
  await s.finish();
});

const flat = (t: string) => t.replace(/\s+/g, ' ').trim();
