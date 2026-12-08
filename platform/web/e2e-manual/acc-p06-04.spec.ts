import { expect, test, type Locator } from '@playwright/test';
import { C_PROJECT, MANUAL, RUN_CLS, applySetting, evidPath, flat, modelTabs, waitRun } from './acc-common-C';
import { pageFetch, projectIdOf } from './acc-common-B';
import { startScenario, type Scenario } from './kit';
import { prep, dropSettings } from './acc-common-A2R6';
import { waitJobsIdle } from './acc-common-A2R7';

// 六-4（pi01）：套用「ZZ素材_影像分類」（訓練／驗證／測試 60/20/20、Resize 224、隨機種子 123），隨機種子改成 42，另取名送出一次訓練；
// 結果頁看到種子 42、切分與原設定（種子 123）的訓練不同；「模型部署 › 模型下載」的使用範例看到 Resize 224×224。
const SEED = '42';
const RUN_SEED = `${RUN_CLS}-種子${SEED}`;

async function shown(s: Scenario, caption: string, loc: Locator, value: string, detail?: string) {
  await loc.fill(value);
  await s.step(caption, loc, undefined, detail ? { detail } : {});
}

test('P06-04 資料分群、Resize、隨機種子', async ({ browser }) => {
  test.setTimeout(60 * 60_000);
  const s = await startScenario(browser, { id: 'P06-04', title: '設定資料分群、Resize 與隨機種子', role: 'pi01', manual: MANUAL, project: C_PROJECT });
  const p = s.page;
  // 鏡頭外：刪掉上次重拍留下的同名設定，避免撞名
  const pid = await projectIdOf(p, C_PROJECT);
  const api = `/api/projects/${pid}/training/settings`;
  await dropSettings(p, C_PROJECT, [RUN_SEED], 'P06-04');
  prep(s, 'pi01', C_PROJECT, [`本節套用訓練設定「${RUN_CLS}」（影像分類：Resize 224×224、60／20／20、隨機種子 123、15 回合）。還沒有這份設定時，照六-3 第 1 次訓練的步驟（「影像範圍」用「全部影像」）建立，「設定名稱」填 ${RUN_CLS}。`]);
  const form = await applySetting(s, RUN_CLS);
  await s.step('上方顯示「已套用訓練設定」', p.getByText(`已套用訓練設定「${RUN_CLS}」`), undefined);
  await shown(s, '「訓練集（%）」填 60', form.locator('#ts-train'), '60');
  await shown(s, '「驗證集（%）」填 20', form.locator('#ts-validation'), '20');
  await shown(s, '「測試集（%）」填 20', form.locator('#ts-test'), '20', '三者合計必須是 100%（Data Splitting：訓練集、驗證集、測試集），上方比例條同步顯示。');
  await s.step('展開「進階設定：影像範圍、Label、Resize」', form.locator('summary', { hasText: '進階設定：影像範圍、Label、Resize' }), 'click');
  await shown(s, '「Resize 高（像素）」填 224', form.getByLabel('Resize 高（像素）'), '224');
  await shown(s, '「Resize 寬（像素）」填 224', form.getByLabel('Resize 寬（像素）'), '224', '影像訓練前統一縮放成 224×224 像素（Resize）。');
  await s.step('展開「進階設定：訓練回合、學習率、資料增強與其他超參數」', form.locator('summary', { hasText: /^進階設定：訓練回合/ }), 'click');
  const seed0 = await form.locator('#ts-seed').inputValue();
  await s.step(`「隨機種子」原本是 ${seed0}`, form.locator('#ts-seed'), undefined);
  await shown(s, `「隨機種子」改成 ${SEED}`, form.locator('#ts-seed'), SEED,
    `隨機種子決定資料怎麼隨機分組與模型初始值；同一份資料、設定與種子重跑會得到相同的切分與結果，換種子則分組不同。本例由 ${seed0} 改成 ${SEED}。`);
  console.log(`[P06-04] 種子 ${await form.locator('#ts-seed').inputValue()}、Resize ${await form.getByLabel('Resize 高（像素）').inputValue()}×${await form.getByLabel('Resize 寬（像素）').inputValue()}`);
  await p.evaluate(() => window.scrollTo(0, 0));
  await shown(s, `「設定名稱」改成 ${RUN_SEED}`, form.getByLabel('設定名稱'), RUN_SEED);
  const saveHint = form.locator('#ts-name-save-hint');
  await expect(saveHint).toContainText('會另存成新的訓練設定');
  console.log(`[P06-04] 名稱提示：${flat(await saveHint.innerText())}`);
  await s.step('欄位下方提示會另存成新的訓練設定，原設定不變', saveHint, undefined, {
    detail: `名稱和套用的「${RUN_CLS}」不同，送出時另存成新的訓練設定「${RUN_SEED}」，訓練紀錄也用這個名稱；原設定不變。`,
  });
  await waitJobsIdle('P06-04');
  await s.step('按「開始訓練」', form.getByRole('button', { name: '開始訓練', exact: true }), 'click');
  await expect(p).toHaveURL(/\/training\/runs\/\d+$/, { timeout: 60_000 });
  const runId = /\/training\/runs\/(\d+)/.exec(p.url())![1];
  await s.wait('等待訓練完成（自動更新）', async () => {
    const final = await waitRun(p, 50);
    console.log(`[P06-04] 訓練 #${runId}：${final}`);
    expect(final).toContain('已完成');
  });
  await s.step('展開「這次訓練的資料與設定」', p.locator('summary', { hasText: '這次訓練的資料與設定' }), 'click');
  const facts = p.locator('dl.training-facts');
  await expect(facts).toContainText(SEED);
  console.log(`[P06-04] 訓練 #${runId}：${flat(await facts.innerText())}`);
  await expect(facts).toContainText('224×224');
  await s.step(`「Resize」224×224、「隨機種子」${SEED}，與輸入值相同`, facts, undefined, {
    detail: '「影像前處理（Resize）」一列是 224×224（高×寬，像素）；「資料增強」一列列出這次訓練的增強設定（本例旋轉、位移、Shear、Zoom 都是 0，不翻轉）。',
  });
  await s.step('展開「詳細（各資料的數字…）」', p.locator('summary', { hasText: /^詳細/ }).first(), 'click');
  const all = p.locator('summary', { hasText: /^所有指標/ }).first();
  await s.step('展開「所有指標（訓練、驗證、測試）」', all, 'click');
  const allBox = p.locator('details').filter({ has: all }).first();
  console.log(`[P06-04] 所有指標：${flat(await allBox.innerText()).slice(0, 1200)}`);
  await s.step('各資料集的研究數、張數與指標', allBox, undefined, {
    zoom: false,
    detail: '60／20／20 以研究為單位分組：15 個研究分成訓練 9、驗證 3、測試 3 個研究（每個研究 5 張，即 45／15／15 張）。換了隨機種子，分到各組的研究和原設定（種子 123）不同，指標也跟著不同。',
  });

  // 訓練報表的設定表同樣列出 Resize 與資料增強
  await p.evaluate(() => window.scrollTo(0, 0));
  const dlr = p.waitForEvent('download');
  await s.step('按「下載報表（可列印）」', p.getByRole('button', { name: /下載報表/ }).first(), 'click');
  const repFile = evidPath('06', `p06-04_F1-訓練報表-${runId}.html`);
  await (await dlr).saveAs(repFile);
  await p.goto(`file://${repFile}`);
  const repTable = p.locator('table').first();
  const rep = flat(await repTable.innerText());
  console.log(`[P06-04] 報表 #${runId} 設定：${rep}`);
  expect(rep).toContain('224×224');
  await s.step(`下載的報表列出 Resize 224×224、亂數種子 ${SEED}`, repTable, undefined, { zoom: false, detail: '報表上的時間是台灣時間。' });
  await p.goBack();
  await expect(p.getByRole('link', { name: '前往模型部署與推論服務' })).toBeVisible();

  // Resize：模型的使用範例記錄訓練時的影像大小
  await s.step('按「前往模型部署與推論服務」', p.getByRole('link', { name: '前往模型部署與推論服務' }), 'click');
  await expect(p).toHaveURL(/\/models\/\d+/);
  await s.step('點「模型部署」分頁', modelTabs(p).getByRole('link', { name: '模型部署', exact: true }), 'click');
  await s.step('點「模型下載」', p.getByRole('navigation', { name: '模型部署分頁' }).getByRole('link', { name: '模型下載' }), 'click');
  const code = p.locator('pre').filter({ hasText: '影像先縮放成' }).first();
  await expect(code).toContainText('224');
  console.log(`[P06-04] 使用範例：${flat(await code.innerText())}`);
  await s.step('使用範例的影像大小是 224×224', code, undefined, {
    detail: '模型記錄訓練時的 Resize（224×224），使用模型時影像要先縮放成同樣大小。',
  });
  // 鏡頭外：六-3 的設定名稱給後續各點使用，用同樣內容再存一份 ZZ素材_影像分類
  const all1 = (await pageFetch(p, 'GET', api)).body as { id: number; name: string; config: Record<string, unknown> }[];
  const seed = all1.find((x) => x.name === RUN_SEED);
  if (seed && !all1.some((x) => x.name === RUN_CLS)) {
    const { executor: _e, ...config } = seed.config;
    console.log(`[P06-04] 另存 ${RUN_CLS}：HTTP ${(await pageFetch(p, 'POST', api, { name: RUN_CLS, config })).status}`);
  }
  await s.finish();
});
