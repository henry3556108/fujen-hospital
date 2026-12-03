import { expect, test } from '@playwright/test';
import { SIDE, sideNav } from '../e2e-acceptance/helpers';
import { psql } from '../e2e-acceptance/ops';
import { C_PROJECT, MANUAL, RUN_CLS, flat, waitRun } from './acc-common-C';
import { startScenario } from './kit';

// 六-3（pi01）：影像分類訓練，「進階設定：影像範圍、Label、Resize」示範全部影像／部分影像（逐筆勾選）／選 Label，送出最小訓練並在結果頁看用了幾張影像與哪些 Label。
// 這次訓練同時帶入六-4（Resize 128、種子 123、比例 70/15/15）、六-5（資料增強）、六-6（骨幹與超參數）的設定（鏡頭外填，六-4～六-6 各自示範）。
const PICK = 12; // 勾選 ZZC0001～ZZC0012

test('P06-03 影像範圍與 Label', async ({ browser }) => {
  test.setTimeout(60 * 60_000);
  const s = await startScenario(browser, { id: 'P06-03', title: '選擇全部或部分影像、選擇 Label', role: 'pi01', manual: MANUAL, project: C_PROJECT });
  const p = s.page;
  // 鏡頭外：重跑時把同名設定改名
  psql(`UPDATE training_settings SET name = name || '-重跑前' || id WHERE name='${RUN_CLS}' AND project_id=(SELECT id FROM projects WHERE name='${C_PROJECT}')`);

  await s.step('按左側選單的「建模管理」', sideNav(p).getByRole('link', { name: SIDE.training, exact: true }), 'click');
  await s.step('按右上角「建立訓練任務」', p.getByRole('link', { name: '建立訓練任務', exact: true }).first(), 'click');
  await s.step('在「影像」選「影像分類」', p.locator('label.ui-option').filter({ hasText: '影像分類' }), 'click');
  await s.step('按「下一步：確認資料」', p.getByRole('button', { name: '下一步：確認資料' }), 'click');
  const ds = p.getByLabel('標註資料集', { exact: true });
  await expect(ds).toBeVisible();
  const options = await ds.locator('option').allInnerTexts();
  console.log(`[P06-03] 標註資料集選項：${options.join(' / ')}`);
  const pick = options.find((o) => o.includes('診斷')) ?? options.find((o) => o.includes('分類標註'))!;
  await s.step('「標註資料集」選匯入的診斷資料集', ds, { select: { label: pick } });
  const card = p.getByTestId('label-dataset-summary');
  await expect(card).toBeVisible();
  console.log(`[P06-03] 資料集：${flat(await card.innerText())}`);
  await s.step('右側列出筆數與各 Label 的分布', card);
  await s.step('按「下一步：確認並送出」', p.getByRole('button', { name: '下一步：確認並送出' }), 'click');
  const form = p.getByRole('form', { name: '確認並送出' });
  await expect(form).toBeVisible();

  // 影像範圍
  await s.step('展開「進階設定：影像範圍、Label、Resize」', form.locator('summary', { hasText: '進階設定：影像範圍、Label、Resize' }), 'click');
  const range = form.getByRole('radiogroup', { name: '影像範圍' });
  await s.step('「影像範圍」選「全部影像」', range.getByLabel('全部影像'), 'click', {
    detail: '全部影像：使用專案裡所有有標註的影像。',
  });
  await s.step('改選「部分影像」', range.getByLabel('部分影像'), 'click', { detail: '部分影像：下方列出專案的研究，逐筆勾選要用的研究。' });
  const list = form.getByRole('group', { name: '研究清單' });
  await expect(list.getByRole('checkbox').first()).toBeVisible({ timeout: 30_000 });
  const boxes = list.getByRole('checkbox');
  console.log(`[P06-03] 研究清單 ${await boxes.count()} 筆：${flat(await list.innerText()).slice(0, 300)}`);
  await s.step('勾選第 1 個研究 ZZC0001', list.locator('label').filter({ hasText: 'ZZC0001' }), 'click');
  for (let n = 2; n <= PICK; n++) {
    await list.locator('label').filter({ hasText: `ZZC${String(n).padStart(4, '0')}` }).getByRole('checkbox').check();
  }
  await s.step(`再勾選到 ZZC00${PICK}，共 ${PICK} 個研究`, list, undefined, { zoom: false, detail: `本例勾選 ZZC0001～ZZC00${PICK}（${PICK} 個研究），其餘不用於訓練。` });
  const labels = form.getByLabel('Label（以逗號分隔）');
  await s.step('「Label」輸入 normal, abnormal', labels, { fill: 'normal, abnormal' }, {
    detail: '只用列出的 Label 訓練；留白代表使用標註中出現的全部 Label。',
  });

  // 鏡頭外：六-4～六-6 的設定（各自的情境再示範）
  await form.getByLabel('Resize 高（像素）').fill('128');
  await form.getByLabel('Resize 寬（像素）').fill('128');
  await form.locator('#ts-train').fill('70');
  await form.locator('#ts-validation').fill('15');
  await form.locator('#ts-test').fill('15');
  await form.locator('summary', { hasText: /^進階設定：訓練回合/ }).click();
  await form.evaluate((f) => f.querySelectorAll('details').forEach((d) => ((d as HTMLDetailsElement).open = true)));
  await form.locator('#ts-seed').fill('123');
  await form.locator('#ts-hp-backbone').selectOption('densenet121');
  await form.locator('#ts-hp-epochs').fill('3');
  await form.locator('#ts-hp-batch_size').fill('8');
  await form.locator('#ts-hp-learning_rate').fill('0.0005');
  await form.locator('#ts-aug-rotation_range').fill('30');
  await form.locator('#ts-aug-width_shift_range').fill('0.1');
  await form.locator('#ts-aug-height_shift_range').fill('0.1');
  await form.locator('#ts-aug-shear_range').fill('5');
  await form.locator('#ts-aug-zoom_range').fill('0.1');
  await form.getByRole('checkbox', { name: '水平翻轉' }).check();
  await form.getByRole('checkbox', { name: '垂直翻轉' }).check();

  await s.step(`在「設定名稱」輸入 ${RUN_CLS}`, form.getByLabel('設定名稱'), { fill: RUN_CLS });
  await s.step('按「開始訓練」', form.getByRole('button', { name: '確認並送出訓練', exact: true }), 'click');
  await expect(p).toHaveURL(/\/training\/runs\/\d+$/, { timeout: 60_000 });
  const runId = /\/training\/runs\/(\d+)/.exec(p.url())![1];
  console.log(`[P06-03] 訓練 #${runId}`);
  await s.wait('等待訓練完成（自動更新）', async () => {
    const final = await waitRun(p, 50);
    console.log(`[P06-03] 訓練 #${runId}：${final}`);
    expect(final).toContain('已完成');
  });
  const facts = p.locator('summary', { hasText: '這次訓練的資料與設定' });
  await s.step('展開「這次訓練的資料與設定」', facts, 'click');
  const factList = p.locator('dl.training-facts');
  await expect(factList).toBeVisible();
  console.log(`[P06-03] 資料與設定：${flat(await factList.innerText())}`);
  await s.step('列出資料版本、測試筆數與隨機種子', factList, undefined);
  await s.step('展開「詳細（各資料的數字…）」', p.locator('summary', { hasText: /^詳細/ }).first(), 'click');
  const all = p.locator('summary', { hasText: /^所有指標/ }).first();
  await s.step('展開「所有指標（訓練、驗證、測試）」', all, 'click');
  const allBox = p.locator('details').filter({ has: all }).first();
  console.log(`[P06-03] 所有指標：${flat(await allBox.innerText()).slice(0, 800)}`);
  await s.step('各資料集實際用到的影像數（訓練、驗證、測試）', allBox, undefined, {
    zoom: false,
    detail: `本例勾選 ${PICK} 個研究、每個研究 5 張，共 ${PICK * 5} 張影像分成訓練、驗證、測試集。`,
  });
  const cm = p.getByRole('table').filter({ hasText: '實際＼預測' }).first();
  await cm.scrollIntoViewIfNeeded();
  await s.step('混淆矩陣列出訓練用的 Label', cm, undefined, { detail: '列與欄就是這次選用的 Label（normal、abnormal）。' });
  await s.step('點「訓練設定」分頁', p.getByRole('navigation', { name: '建模管理分頁' }).getByRole('link', { name: '訓練設定' }), 'click');
  await s.step(`按「${RUN_CLS}」的詳細設定`, p.getByRole('button', { name: `查看「${RUN_CLS}」的詳細設定` }).first(), 'click');
  const side = p.locator('aside, [role=complementary]').filter({ hasText: 'Label' }).first();
  console.log(`[P06-03] 設定：${flat(await side.innerText()).slice(0, 400)}`);
  await s.step('設定內容列出 Label：normal、abnormal', side, undefined);
  await s.finish();
});
