import { expect, test } from '@playwright/test';
import { SIDE, sideNav } from '../e2e-acceptance/helpers';
import { C_PROJECT, MANUAL, flat } from './acc-common-C';
import { startScenario } from './kit';
import { prep } from './acc-common-A2R6';

// 六-1（pi01）：建立訓練任務第 1 步列出全部訓練種類（影像：分類、物件偵測、分割；結構式：分類、迴歸）。
test('P06-01 訓練種類', async ({ browser }) => {
  const s = await startScenario(browser, { id: 'P06-01', title: '選擇訓練種類', role: 'pi01', manual: MANUAL, project: C_PROJECT });
  const p = s.page;
  prep(s, 'pi01', C_PROJECT, ['本節後半段查看的訓練結果（影像分割、物件偵測、結構式資料迴歸）是本專案先前完成的訓練；自己操作時看自己專案的訓練即可。']);
  await s.step('按左側選單的「建模管理」', sideNav(p).getByRole('link', { name: SIDE.training, exact: true }), 'click');
  await s.step('按右上角「建立訓練任務」', p.getByRole('link', { name: '建立訓練任務', exact: true }).first(), 'click');
  await expect(p.getByRole('heading', { level: 1, name: '建立訓練任務' })).toBeVisible();
  const purpose = p.locator('section.trn-purpose');
  await expect(purpose).toBeVisible();
  console.log(`[P06-01] 第 1 步：${flat(await purpose.innerText())}`);
  await s.step('第 1 步列出全部訓練種類', purpose, undefined, {
    zoom: false,
    detail: '影像有「影像分類」「物件偵測」「影像分割」（對應 Classification、Object Detection、Segmentation）；結構式資料有「結構式資料分類」「結構式資料迴歸」（對應 Classification、Regression）。',
  });
  for (const k of ['影像分類', '物件偵測', '影像分割']) {
    await expect(purpose.locator('label.ui-option').filter({ hasText: k })).toBeVisible();
  }
  await s.step('點「物件偵測」', purpose.locator('label.ui-option').filter({ hasText: '物件偵測' }), 'click');
  await s.step('點「結構式資料迴歸」', purpose.locator('label.ui-option').filter({ hasText: /迴歸/ }).first(), 'click', {
    detail: '選好種類後按「下一步：確認資料」，影像種類接著選標註資料集，結構式種類接著選資料集。',
  });
  // 本專案五種訓練各完成一次（組 C 的最小訓練）
  p.once('dialog', (d) => void d.accept());
  await s.step('按左側選單的「建模管理」', sideNav(p).getByRole('link', { name: SIDE.training, exact: true }), 'click', {
    detail: '如果瀏覽器跳出「建立訓練任務還沒送出。確定要離開這一頁嗎？」，按「確定」（只點了訓練種類時通常不會跳出）。',
  });
  const table = p.getByRole('table', { name: '訓練清單' });
  await expect(table).toContainText('結構式資料迴歸', { timeout: 30_000 });
  console.log(`[P06-01] 訓練紀錄：${flat(await table.innerText())}`);
  await s.step('「訓練紀錄」列出本專案的訓練（由新到舊）', table, undefined, {
    zoom: false,
    detail: '本專案用合成資料做過影像分類、物件偵測、影像分割、結構式資料分類、結構式資料迴歸五種訓練，都已完成；每頁 20 筆，較早的訓練（例如物件偵測、影像分割）可用上方「任務」篩選或翻頁找到，下面示範篩選。',
  });
  const reg = table.locator('tbody tr').filter({ has: p.getByRole('cell', { name: 'ZZ素材_結構式迴歸', exact: true }) }).first();
  await s.step('結構式資料迴歸「ZZ素材_結構式迴歸」已完成', reg, undefined);
  // 打開影像分割與物件偵測的結果
  for (const [name, metric, kind] of [['ZZ素材_影像分割', 'Dice', 'image_segmentation'], ['ZZ素材_物件偵測', 'IoU', 'image_detection']] as const) {
    const kindSel = p.locator('#runs-kind');
    const kindLabel = flat(await kindSel.locator(`option[value="${kind}"]`).innerText());
    await kindSel.selectOption(kind);
    await expect(kindSel).toHaveValue(kind);
    await p.waitForTimeout(800);
    await s.step(`上方「任務」選「${kindLabel}」`, kindSel, undefined);
    const row = table.locator('tbody tr').filter({ has: p.getByRole('cell', { name, exact: true }) }).first();
    await expect(row).toBeVisible({ timeout: 30_000 });
    await s.step(`列出${kindLabel}的訓練，「${name}」已完成`, row, undefined);
    await s.step(`在「${name}」按「查看結果」`, row.getByRole('link', { name: /^查看結果 #\d+$/ }), 'click');
    await expect(p).toHaveURL(/\/training\/runs\/\d+$/);
    await expect(p.getByTestId('run-status')).toContainText('已完成', { timeout: 30_000 });
    await s.step('展開「詳細（各資料的數字…）」', p.locator('summary', { hasText: /^詳細/ }).first(), 'click');
    const all = p.locator('summary', { hasText: /^所有指標/ }).first();
    await s.step('展開「所有指標（訓練、驗證、測試）」', all, 'click');
    const box = p.locator('details').filter({ has: all }).first();
    console.log(`[P06-01] ${name}：${p.url()} ${flat(await box.innerText()).slice(0, 900)}`);
    const split = p.getByTestId('split-usage');
    if (await split.count()) {
      console.log(`[P06-01] ${name} 切分：${flat(await split.innerText()).slice(0, 400)}`);
      await split.scrollIntoViewIfNeeded();
      await s.step('「怎麼切分」說明三組各用了哪些資料', split, undefined, {
        detail: name.endsWith('分割')
          ? '影像分割以病例為單位切分，同一個病例的切片只會分到同一組，訓練、驗證、測試三組沒有重疊。'
          : '物件偵測以研究為單位切分，同一個研究的影像只會分到同一組，三組沒有重疊。',
      });
    }
    await all.scrollIntoViewIfNeeded();
    await s.step(`${name.replace('ZZ素材_', '')}的各資料集指標（${metric}）`, box, undefined, {
      zoom: false,
      detail: name.endsWith('分割')
        ? '影像分割以 Dice 評估預測遮罩與標註遮罩的重疊程度（1 為完全重疊）；欄位標題的括號寫出各組的病例數與張數。'
        : '物件偵測以 IoU 評估預測框與標註框的重疊程度（1 為完全重疊）。依附件冊第 3 節，模型預測正確率不列入驗收條件；本節示範的是訓練種類與評估指標的呈現。',
    });
    if (name.endsWith('分割')) {
      await s.step('按左側選單的「建模管理」', sideNav(p).getByRole('link', { name: SIDE.training, exact: true }), 'click');
      await expect(table).toBeVisible({ timeout: 30_000 });
    }
  }
  await s.finish();
});
