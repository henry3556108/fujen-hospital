import { expect, test } from '@playwright/test';
import { sideNav } from '../e2e-acceptance/helpers';
import { MANUAL } from './acc-common-A';
import { before } from './acc-common-A1R6';
import { startScenario } from './kit';

// 招標二-1：七個功能區都是網頁操作介面。帳號管理以 admin01，其餘以 pi01 在 ZZ素材_建模（只看不改；驗收示範專案有舊測試殘留，不用）。
// 「若無特定說明需另提供程式」：另提供的批次匯入程式從「數據管理 → 匯入資料」下載（只下載，不匯入；安裝與使用見四-1）。
const PRJ = 'ZZ素材_建模';

test('P02-01 網頁式操作介面', async ({ browser }) => {
  test.setTimeout(6 * 60_000);
  const s = await startScenario(browser, { id: 'P02-01', title: '七個功能區的網頁操作畫面', role: 'admin01', manual: MANUAL });
  const p = s.page;
  before(s, [
    '以 **admin01** 登入，進入管理後台（登入後若停在某個專案的首頁，按左側選單下方「管理後台」）。第 1～2 步在管理後台操作。',
    '第 3 步起改以 **pi01** 登入；頂端「目前專案」選 **ZZ素材_建模**（本手冊示範專案；請改選自己有參加的專案）。',
    '只查看與下載，不需要範例檔。',
  ]);
  s.section('說明', [
    '本平台各功能都在瀏覽器中以網頁操作，不需另裝用戶端程式。',
    '招標規範中需另提供程式的只有四-1「DICOM 批次匯入程式」（四-2、四-3 的批次匯入沿用同一支程式）。',
    '程式位置：平台網頁「數據管理 → 匯入資料」面板最下方「批次匯入程式」，按「下載批次匯入程式」取得 ai-platform-importer-0.1.1.zip（附 SHA-256 與「使用說明」）；安裝、登入與匯入步驟見四-1。',
  ].join('\n\n'));
  await p.goto('/admin');
  await p.waitForLoadState('networkidle').catch(() => undefined);
  await s.step('admin01 登入後按左側選單「帳號管理」', sideNav(p).getByRole('link', { name: '帳號管理', exact: true }), 'click', {
    detail: '對應「帳號管理」：在瀏覽器中新增、編輯、停用、刪除帳號與重設密碼。管理後台 Dashboard 的「失敗工作」含本手冊示範用的故意失敗工作。',
  });
  await expect(p.getByRole('heading', { level: 1, name: '帳號管理' })).toBeVisible();
  await s.note('「帳號管理」頁列出所有帳號');

  await s.switchUser('pi01', PRJ);
  await p.waitForLoadState('networkidle').catch(() => undefined);
  const nav = sideNav(p);
  await s.step('pi01 登入後按左側選單「數據管理」', nav.getByRole('link', { name: '數據管理', exact: true }), 'click', {
    detail: `頂端「目前專案」為 ${PRJ}，右上角顯示帳號與角色。對應「數據管理」。`,
  });
  await expect(p.getByRole('heading', { level: 1, name: '數據管理' })).toBeVisible();
  await s.note('「數據管理」頁：醫療影像與結構式資料');
  await s.step('按左側選單「影像標註」', nav.getByRole('link', { name: '影像標註', exact: true }), 'click', { detail: '對應「影像標註」。' });
  await expect(p.getByRole('heading', { level: 1, name: '影像標註' })).toBeVisible();
  await s.note('「影像標註」頁列出待處理影像');
  await s.step('按「標註資料集」分頁', p.locator('main').getByRole('link', { name: '標註資料集', exact: true }), 'click', {
    detail: '對應「自動影像分類標註」：匯入診斷結果（CSV 或 FHIR Server），平台依影像編號或病歷號自動對照影像，建立分類標註資料集（操作見五-6）。',
  });
  const diag = p.getByRole('form', { name: '匯入診斷結果' });
  await expect(diag).toBeVisible({ timeout: 30_000 });
  await s.step('「匯入診斷結果」：選診斷表、選對照方式後自動建立分類標註', diag, undefined, { zoom: false });
  await s.step('按左側選單「建模管理」', nav.getByRole('link', { name: '建模管理', exact: true }), 'click', { detail: '對應「建模管理」。' });
  await expect(p.getByRole('heading', { level: 1, name: '建模管理' })).toBeVisible();
  await s.note('「建模管理」頁列出訓練紀錄');
  await s.step('按左側選單「模型部署與推論服務」', nav.getByRole('link', { name: '模型部署與推論服務', exact: true }), 'click', {
    detail: '對應「AI 模型部署及推論服務管理」。',
  });
  await expect(p.getByRole('heading', { level: 1, name: '模型部署與推論服務' })).toBeVisible();
  await s.note('「模型部署與推論服務」頁列出模型清單');
  await s.step('按左側選單「大型語言模型」', nav.getByRole('link', { name: '大型語言模型', exact: true }), 'click', {
    detail: '對應「大型語言模型 No code 開發與應用」。',
  });
  await expect(p.getByRole('heading', { level: 1, name: 'LLM Playground' })).toBeVisible();
  await s.note('「大型語言模型」頁：LLM Playground 與各分頁');

  // 另提供的程式：批次匯入程式
  await s.step('按左側選單「數據管理」', nav.getByRole('link', { name: '數據管理', exact: true }), 'click');
  await s.step('按「匯入資料」', p.getByRole('link', { name: '匯入資料', exact: true }), 'click', {
    detail: '大量 DICOM 的匯入，平台另外提供「批次匯入程式」，在匯入資料面板最下方下載。',
  });
  const box = p.getByRole('region', { name: '批次匯入程式' });
  await expect(box.getByRole('button', { name: /下載批次匯入程式/ })).toBeVisible({ timeout: 30_000 });
  await s.step('面板最下方「批次匯入程式」', box, undefined, {
    detail: '顯示版本、檔名、檔案大小與 SHA-256；「使用說明」可展開安裝與使用步驟（Windows、Linux 皆可）。',
  });
  const dl = p.waitForEvent('download', { timeout: 120_000 });
  await s.step('按「下載批次匯入程式」', box.getByRole('button', { name: /下載批次匯入程式/ }), 'click');
  const d = await dl;
  console.log(`[P02-01] 下載：${d.suggestedFilename()}`);
  expect(d.suggestedFilename()).toMatch(/^ai-platform-importer-.+\.zip$/);
  await s.finish();
});
