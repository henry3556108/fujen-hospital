import { expect } from '@playwright/test';
import { modelTabs } from './acc-common-C';
import { openModelB } from './acc-common-B2';
import type { Scenario } from './kit';

// 招標逐點素材 第三輪 B 組（七、八）共用。

/** 鏡頭前：模型部署與推論服務 → 點模型（清單上顯示的名稱，openModelB）→「模型部署」→「模型下載」 */
export async function openDownloadB(s: Scenario, name: string) {
  const p = s.page;
  await openModelB(s, name);
  await s.step('點「模型部署」分頁', modelTabs(p).getByRole('link', { name: '模型部署', exact: true }), 'click');
  await s.step('點「模型下載」', p.getByRole('navigation', { name: '模型部署分頁' }).getByRole('link', { name: '模型下載' }), 'click');
  await expect(p.getByRole('region', { name: '下載模型檔' })).toBeVisible();
}

import type { Locator } from '@playwright/test';
/**
 * 選檔步驟：先按「選擇檔案」接下檔案選擇視窗、選好檔案，再截圖（紅框框住按鈕與旁邊顯示的檔名），
 * 手冊截圖看得到已選的檔名（kit 的 { upload } 是先截圖後選檔，圖上會是「尚未選擇檔案」）。
 */
export async function uploadStep(s: Scenario, caption: string, button: Locator, files: string | string[], o?: Parameters<Scenario['step']>[3]) {
  const p = s.page;
  const chooser = p.waitForEvent('filechooser');
  await button.first().click();
  await (await chooser).setFiles(files);
  const area = button.first().locator('xpath=..');
  await expect(area).not.toContainText('尚未選擇檔案');
  await s.step(caption, area, undefined, o);
}

/** 選單步驟：先選好再截圖（截圖看得到選取後的值；kit 的 { select } 是先截圖後選） */
export async function selectStep(s: Scenario, caption: string, sel: Locator, value: Parameters<Locator['selectOption']>[0], o?: Parameters<Scenario['step']>[3]) {
  await sel.first().selectOption(value);
  await s.page.waitForTimeout(300);
  await s.step(caption, sel, undefined, o);
}
