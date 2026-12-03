import { expect, test } from '@playwright/test';
import { SIDE, sideNav } from '../e2e-acceptance/helpers';
import { C_PROJECT, MANUAL, flat } from './acc-common-C';
import { startScenario } from './kit';

// 六-1（pi01）：建立訓練任務第 1 步列出全部訓練種類（影像：分類、物件偵測、分割；結構式：分類、迴歸）。
test('P06-01 訓練種類', async ({ browser }) => {
  const s = await startScenario(browser, { id: 'P06-01', title: '選擇訓練種類', role: 'pi01', manual: MANUAL, project: C_PROJECT });
  const p = s.page;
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
    detail: '離開建立訓練任務時，瀏覽器跳出確認視窗按「確定」。',
  });
  const table = p.getByRole('table', { name: '訓練清單' });
  await expect(table).toContainText('物件偵測', { timeout: 30_000 });
  console.log(`[P06-01] 訓練紀錄：${flat(await table.innerText())}`);
  await s.step('訓練紀錄：五種訓練都已完成', table, undefined, {
    zoom: false,
    detail: '本專案用合成資料各做了一次最小設定的訓練：影像分類、物件偵測、影像分割、結構式資料分類、結構式資料迴歸。',
  });
  await s.finish();
});
