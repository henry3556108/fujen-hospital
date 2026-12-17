import fs from 'node:fs';
import { expect, test, type Browser, type Locator, type Page } from '@playwright/test';
import { SIDE, sideNav, useProject } from '../e2e-acceptance/helpers';
import { userPage } from '../e2e-acceptance/ops';
import { C_PROJECT, MANUAL, RUN_CLS, confirmSettings, flat, searchSetting, waitRun } from './acc-common-C';
import { pageFetch, projectIdOf } from './acc-common-B';
import { startScenario, type Scenario } from './kit';
import { C_PREP_IMG, prep, dropSettings } from './acc-common-A2R6';
import { waitJobsIdle } from './acc-common-A2R7';

// 六-3（pi01）：影像分類訓練「進階設定：影像範圍、Label、Resize」。
// 第 1 次：資料集「診斷」（15 個研究）只勾 10 個研究（部分影像），結果頁看到只用了 10 個研究、50 張。
// 第 2 次：資料集「ZZ素材_診斷-三類」（normal、abnormal、待複查）只保留 normal、abnormal（部分 Label），結果的混淆矩陣只有這兩類。
// 其餘設定與 RUN_CLS 相同（Resize 224、60/20/20、種子 123、densenet121、15 回合）。不動 RUN_CLS（六-4～六-6 用）。
const RUN_PART = `${RUN_CLS}-部分影像`;
const RUN_LABEL = `${RUN_CLS}-部分Label`;
const DS3 = 'ZZ素材_診斷-三類';
const CSV3 = '/home/manager/fujen-prod/manual/資料/zz素材/C建模/診斷結果-三類.csv';
const PICK = 10;

/** 先在畫面外填好，再框出欄位截圖（截圖看得到填入的值） */
async function shown(s: Scenario, caption: string, loc: Locator, value: string, detail?: string) {
  await loc.fill(value);
  await loc.evaluate((e) => e.scrollIntoView({ block: 'center' }));
  await s.step(caption, loc, undefined, detail ? { detail } : {});
}

/** 鏡頭外：ra01 用「匯入診斷結果」建立三類資料集（已存在就略過） */
async function ensureDs3(browser: Browser) {
  const u = await userPage(browser, 'ra01');
  const p = u.page;
  await p.goto('/');
  await p.waitForLoadState('networkidle').catch(() => undefined);
  const pid = await projectIdOf(p, C_PROJECT);
  const list = (await pageFetch(p, 'GET', `/api/projects/${pid}/labels/datasets`)).body as { name: string }[];
  if (!list.some((d) => d.name === DS3)) {
    await useProject(p, C_PROJECT);
    await sideNav(p).getByRole('link', { name: SIDE.labeling, exact: true }).click();
    await p.locator('main').getByRole('link', { name: '標註資料集', exact: true }).click();
    const form = p.getByRole('form', { name: '匯入診斷結果' });
    await expect(form).toBeVisible({ timeout: 30_000 });
    await form.locator('input[type=file]').setInputFiles(CSV3);
    await form.locator('#csv-key').selectOption('accession_number');
    await expect(p.getByTestId('csv-preview')).toBeVisible({ timeout: 15_000 });
    await form.getByRole('radio', { name: /建立新資料集/ }).check();
    await form.locator('#csv-dataset-name').fill(DS3);
    await form.getByRole('button', { name: /^匯入/ }).click();
    await expect(p.getByTestId('csv-result')).toBeVisible({ timeout: 60_000 });
    console.log(`[P06-03] 建立 ${DS3}：${flat(await p.getByTestId('csv-result').innerText()).slice(0, 300)}`);
  }
  await u.ctx.close();
}

/** 其餘設定（與 RUN_CLS 相同；六-4 示範分群、Resize、種子，六-6 示範超參數） */
async function rest(p: Page, form: Locator) {
  await form.getByLabel('Resize 高（像素）').fill('224');
  await form.getByLabel('Resize 寬（像素）').fill('224');
  await form.locator('#ts-train').fill('60');
  await form.locator('#ts-validation').fill('20');
  await form.locator('#ts-test').fill('20');
  await form.evaluate((f) => f.querySelectorAll('details').forEach((d) => ((d as HTMLDetailsElement).open = true)));
  await form.locator('#ts-hp-backbone').selectOption('densenet121');
  await form.locator('#ts-hp-batch_size').fill('16');
  await form.locator('#ts-hp-learning_rate').fill('0.0001');
  for (const id of ['rotation_range', 'width_shift_range', 'height_shift_range', 'shear_range', 'zoom_range']) await form.locator(`#ts-aug-${id}`).fill('0');
  for (const n of ['水平翻轉', '垂直翻轉']) await form.getByRole('checkbox', { name: n }).uncheck();
  await p.evaluate(() => window.scrollTo(0, 0));
}

test('P06-03 影像範圍與 Label', async ({ browser }) => {
  test.setTimeout(60 * 60_000);
  await ensureDs3(browser);
  const s = await startScenario(browser, { id: 'P06-03', title: '選擇全部或部分影像、選擇 Label', role: 'pi01', manual: MANUAL, project: C_PROJECT });
  const p = s.page;
  // 鏡頭外：刪掉上次重拍留下的同名設定
  await dropSettings(p, C_PROJECT, [RUN_PART, RUN_LABEL], 'P06-03');
  const csv3 = fs.readFileSync(CSV3, 'utf8').trim();
  fs.copyFileSync(CSV3, '/home/manager/fujen-prod/manual/交付/範例檔/六-3/診斷結果-三類.csv');
  prep(s, 'pi01', C_PROJECT, [
    C_PREP_IMG,
    '第 1 次用的標註資料集「診斷」收錄本專案 normal、abnormal 兩類的已確認分類標註（五-6 匯入的診斷）；還沒有診斷標註時先做五-6。',
    '還沒有「診斷」時：「影像標註」→「標註資料集」→「建立標註資料集」，名稱填 診斷、任務選影像分類、「要用的類別」填 normal, abnormal，按「建立」。',
    `第 2 次用的標註資料集「${DS3}」：以 **ra01** 照五-6 第 1～12 步「匯入診斷結果」建立，檔案選範例檔（隨手冊交付）\`範例檔/六-3/診斷結果-三類.csv\`、「用哪一種編號對照影像」選「檢查編號（Accession）」、「新資料集名稱」填 ${DS3}。內容如下（ZZC0016～ZZC0020 為「待複查」）：\n\n  \`\`\`\n${csv3.split('\n').map((l) => `  ${l}`).join('\n')}\n  \`\`\``,
  ]);
  s.section('說明', `本節送出兩次影像分類訓練：第 1 次示範「部分影像」（只用 ${PICK} 個研究），第 2 次示範「部分 Label」（三類資料集只用其中兩類）。兩次的 Resize、資料分群、隨機種子與超參數都相同（224×224、60／20／20、123、densenet121、15 回合），差別只在影像範圍與 Label。`);

  async function openForm(dsPrefix: string, cardDetail: string) {
    await s.step('按左側選單的「建模管理」', sideNav(p).getByRole('link', { name: SIDE.training, exact: true }), 'click');
    await s.step('按右上角「建立訓練任務」', p.getByRole('link', { name: '建立訓練任務', exact: true }).first(), 'click');
    await s.step('在「影像」選「影像分類」', p.locator('label.ui-option').filter({ hasText: '影像分類' }), 'click');
    await s.step('按「下一步：確認資料」', p.getByRole('button', { name: '下一步：確認資料' }), 'click');
    const ds = p.getByLabel('標註資料集', { exact: true });
    await expect(ds).toBeVisible();
    const options = await ds.locator('option').allInnerTexts();
    console.log(`[P06-03] 標註資料集選項：${options.join(' / ')}`);
    const pick = options.find((o) => o.startsWith(dsPrefix))!;
    await ds.selectOption({ label: pick });
    const card = p.getByTestId('label-dataset-summary');
    await expect(card).toBeVisible();
    await s.step(`「標註資料集」選「${flat(pick)}」`, ds, undefined);
    console.log(`[P06-03] 資料集：${flat(await card.innerText())}`);
    await s.step('右側列出筆數與各 Label 的分布', card, undefined, { detail: cardDetail });
    await s.step('按「下一步：確認並送出」', p.getByRole('button', { name: '下一步：確認並送出' }), 'click');
    const form = p.getByRole('form', { name: '確認並送出' });
    await expect(form).toBeVisible();
    await s.step('展開「進階設定：影像範圍、Label、Resize」', form.locator('summary', { hasText: '進階設定：影像範圍、Label、Resize' }), 'click');
    return form;
  }

  async function submitAndShow(form: Locator, name: string, allDetail: string, cmDetail: string) {
    await rest(p, form);
    const adv = form.locator('summary', { hasText: /^進階設定：訓練回合/ });
    await adv.evaluate((e) => { (e.parentElement as HTMLDetailsElement).open = false; });
    await s.step('展開「進階設定：訓練回合、學習率、資料增強與其他超參數」', adv, 'click');
    await shown(s, '「隨機種子」填 123（預設 42）', form.locator('#ts-seed'), '123');
    await shown(s, '「訓練回合數」填 15（預設 20）', form.locator('#ts-hp-epochs'), '15', '其餘欄位用預設值（Resize 224×224、訓練／驗證／測試 60／20／20、骨幹網路 densenet121、批次大小 16、學習率 0.0001、不做資料增強）。');
    const dlg = await confirmSettings(s, form, name);
    await waitJobsIdle('P06-03');
    await s.step('按面板下方的「開始訓練」', dlg.getByRole('button', { name: '開始訓練', exact: true }), 'click');
    await expect(p).toHaveURL(/\/training\/runs\/\d+$/, { timeout: 60_000 });
    const runId = /\/training\/runs\/(\d+)/.exec(p.url())![1];
    console.log(`[P06-03] ${name} 訓練 #${runId}`);
    await s.wait('等待訓練完成（自動更新）', async () => {
      const final = await waitRun(p, 50);
      console.log(`[P06-03] 訓練 #${runId}：${final}`);
      expect(final).toContain('已完成');
    });
    await s.step('展開「這次訓練的資料與設定」', p.locator('summary', { hasText: '這次訓練的資料與設定' }), 'click');
    const factList = p.locator('dl.training-facts');
    await expect(factList).toBeVisible();
    console.log(`[P06-03] #${runId} 資料與設定：${flat(await factList.innerText())}`);
    await s.step('列出這次訓練的資料與設定', factList, undefined);
    await s.step('展開「詳細（各資料的數字…）」', p.locator('summary', { hasText: /^詳細/ }).first(), 'click');
    const all = p.locator('summary', { hasText: /^所有指標/ }).first();
    await s.step('展開「所有指標（訓練、驗證、測試）」', all, 'click');
    const allBox = p.locator('details').filter({ has: all }).first();
    console.log(`[P06-03] #${runId} 所有指標：${flat(await allBox.innerText()).slice(0, 1200)}`);
    await s.step('各資料集實際用到的影像數與指標', allBox, undefined, { zoom: false, detail: allDetail });
    const cm = p.getByRole('table').filter({ hasText: '實際＼預測' }).first();
    await cm.scrollIntoViewIfNeeded();
    console.log(`[P06-03] #${runId} 混淆矩陣：${flat(await cm.innerText())}`);
    await s.step('混淆矩陣只列出這次選用的 Label', cm, undefined, { detail: cmDetail });
    return runId;
  }

  // ---- 第 1 次：部分影像 ----
  let form = await openForm('診斷', '「診斷」資料集收錄本專案 normal、abnormal 兩類的已確認分類標註：15 個研究（ZZC0001～ZZC0015）。每個研究各有一筆從診斷表匯入、一筆從 FHIR Server 取得的相同診斷（五-6），所以標註筆數是 30。');
  const range = form.getByRole('radiogroup', { name: '影像範圍' });
  await s.step('「影像範圍」預設「全部影像」', range.getByLabel('全部影像'), undefined, {
    detail: '全部影像：使用標註資料集裡所有有標註的影像（本資料集 15 個研究、每個研究 5 張，共 75 張）。',
  });
  await s.step('改選「部分影像」', range.getByLabel('部分影像'), 'click', { detail: '部分影像：下方列出專案的研究，逐筆勾選要用的研究。' });
  const studies = form.getByRole('group', { name: '研究清單' });
  await expect(studies.getByRole('checkbox').first()).toBeVisible({ timeout: 30_000 });
  console.log(`[P06-03] 研究清單 ${await studies.getByRole('checkbox').count()} 筆：${flat(await studies.innerText()).slice(0, 400)}`);
  const box = (n: number) => studies.locator('label').filter({ hasText: `ZZC${String(n).padStart(4, '0')}` }).getByRole('checkbox');
  await box(1).check();
  await s.step('勾選第 1 個研究 ZZC0001', studies.locator('label').filter({ hasText: 'ZZC0001' }), undefined, {
    detail: '清單只列這份標註資料集內的研究、依檢查編號排序；研究多時可在上方「搜尋檢查編號（Accession）」輸入編號找。',
  });
  for (let n = 2; n <= PICK; n++) await box(n).check();
  await expect(box(PICK + 1)).not.toBeChecked();
  await s.step(`依序勾選到 ZZC00${PICK}，共 ${PICK} 個研究`, studies, undefined, {
    zoom: false,
    detail: `本例只勾 ZZC0001～ZZC00${PICK}（${PICK} 個研究）；ZZC00${PICK + 1}～ZZC0015 雖有診斷也不勾，這次訓練不使用。`,
  });
  const labels = form.getByLabel('Label（以逗號分隔）');
  const lv1 = await labels.inputValue();
  console.log(`[P06-03] Label 預設值：${lv1}`);
  await s.step(`「Label」已帶入資料集的全部 Label：${lv1}`, labels, undefined, {
    detail: '選好標註資料集後，這一欄會帶入資料集裡的全部 Label（欄位下方提示：留白也代表使用全部 Label）。第 1 次兩類都用，不修改。',
  });
  await submitAndShow(form, RUN_PART,
    `只用勾選的 ${PICK} 個研究（每個研究 5 張，共 ${PICK * 5} 張），以研究為單位分成訓練、驗證、測試集；同一份資料集選「全部影像」時是 15 個研究、75 張（見六-4）。`,
    '列與欄是 abnormal、normal。');

  // ---- 第 2 次：部分 Label ----
  form = await openForm(DS3, `「${DS3}」有 20 個研究、三種 Label：normal、abnormal、待複查（ZZC0016～ZZC0020）。`);
  await s.step('「影像範圍」用「全部影像」', form.getByRole('radiogroup', { name: '影像範圍' }).getByLabel('全部影像'), undefined);
  const labels2 = form.getByLabel('Label（以逗號分隔）');
  const lv2 = await labels2.inputValue();
  console.log(`[P06-03] 三類 Label 預設值：${lv2}`);
  await s.step(`「Label」先帶入全部三種：${lv2}`, labels2, undefined);
  await shown(s, '「Label」改成 normal, abnormal（刪掉待複查）', labels2, 'normal, abnormal',
    '只保留要訓練的 Label；帶有其他 Label（待複查）的影像不會用於這次訓練。');
  await submitAndShow(form, RUN_LABEL,
    '「待複查」的 5 個研究沒有用到：只用 normal、abnormal 的 15 個研究（75 張），而不是資料集全部 20 個研究（100 張）。',
    '列與欄只有 normal、abnormal，沒有「待複查」。');

  await s.step('點「訓練設定」分頁', p.getByRole('navigation', { name: '建模管理分頁' }).getByRole('link', { name: '訓練設定' }), 'click');
  const mine = p.getByRole('checkbox', { name: '只看我建立的' });
  await mine.waitFor();
  if (await mine.isChecked()) await mine.uncheck();
  await searchSetting(s, RUN_LABEL);
  await s.step(`點設定「${RUN_LABEL}」右邊的「›」，右側滑出詳細設定`, p.getByRole('button', { name: `查看「${RUN_LABEL}」的詳細設定`, exact: true }).first(), 'click');
  const side = p.getByRole('dialog', { name: RUN_LABEL });
  await expect(side).toContainText('normal');
  console.log(`[P06-03] 設定：${flat(await side.innerText()).slice(0, 500)}`);
  await s.step('設定內容的 Label 是 normal、abnormal', side, undefined, { detail: '存下的訓練設定記錄選用的 Label，之後套用這份設定時沿用。' });
  await s.step('按面板右上角的「✕」關閉', side.getByRole('button', { name: '關閉', exact: true }), 'click');
  await expect(side).toBeHidden();
  await s.finish();
});
