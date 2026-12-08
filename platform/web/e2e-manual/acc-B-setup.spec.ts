import { test } from '@playwright/test';
import { B, P_IMG, P_TAB, ensureProject, uploadDicomB } from './acc-common-B';

// 組 B 前置（不是手冊情境）：建立 ZZ素材_影像（pi01/md01/ra01）並由 ra01 上傳合成 DICOM 與自動影像標注用 CT 假體；
// 建立 ZZ素材_結構式（pi01/ra01）。可重跑（已存在就沿用，重複影像略過）。
test('B 前置：ZZ素材_ 專案與影像', async ({ browser }) => {
  test.setTimeout(20 * 60_000);
  await ensureProject(browser, P_IMG);
  await uploadDicomB(browser, 'ra01', P_IMG, B.dicom);
  await uploadDicomB(browser, 'ra01', P_IMG, B.autoCT);
  await ensureProject(browser, P_TAB, [
    ['pi01', 'Principal Investigator'],
    ['ra01', 'Research Assistant'],
  ]);
});
