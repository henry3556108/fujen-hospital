import { expect, test } from '@playwright/test';
import { sideNav } from '../e2e-acceptance/helpers';
import { MANUAL } from './acc-common-A';
import { before } from './acc-common-A1R6';
import { startScenario } from './kit';

// 招標二-1：七個功能區都是網頁操作介面。帳號管理以 admin01，其餘以 pi01 在 ZZ素材_建模（只看不改；驗收示範專案有舊測試殘留，不用）。
// 「若無特定說明需另提供程式」：另提供的批次匯入程式 2026-12 起放在管理後台「資訊人員工具」（只給 Admin 或專案的資訊助理；只下載，不匯入；安裝與使用見四-1）。
const PRJ = 'ZZ素材_建模';

test('P02-01 網頁式操作介面', async ({ browser }) => {
  test.setTimeout(6 * 60_000);
  const s = await startScenario(browser, { id: 'P02-01', title: '七個功能區的網頁操作畫面', role: 'admin01', manual: MANUAL });
  const p = s.page;
  before(s, [
    '以 **admin01** 登入，進入管理後台（登入後若停在某個專案的首頁，按左側選單下方「管理後台」）。「帳號管理」與「資訊人員工具」在管理後台操作。',
    '之後改以 **pi01** 登入；頂端「目前專案」選 **ZZ素材_建模**（本手冊示範專案；請改選自己有參加的專案）。',
    '只查看與下載，不需要範例檔。',
  ]);
  s.section('說明', [
    '本平台各功能都在瀏覽器中以網頁操作，不需另裝用戶端程式。',
    '招標規範中需另提供程式的只有四-1「DICOM 批次匯入程式」（四-2、四-3 的批次匯入沿用同一支程式），給資訊人員自動化或排程匯入用；一般使用者在「數據管理 → 匯入資料」用網頁上傳即可。',
    '程式位置：管理後台左側選單「資訊人員工具」（Admin，或在任一專案擔任資訊助理的帳號，從右上角帳號選單進入），按「下載批次匯入程式」取得 zip 檔（頁面附版本、檔案大小、SHA-256 與使用說明）；安裝、登入與匯入步驟見四-1。',
  ].join('\n\n'));
  await p.goto('/admin');
  await p.waitForLoadState('networkidle').catch(() => undefined);
  await s.step('admin01 登入後按左側選單「帳號管理」', sideNav(p).getByRole('link', { name: '帳號管理', exact: true }), 'click', {
    detail: '對應「帳號管理」：在瀏覽器中新增、編輯、停用、刪除帳號與重設密碼。',
  });
  await expect(p.getByRole('heading', { level: 1, name: '帳號管理' })).toBeVisible();
  await s.note('「帳號管理」頁列出所有帳號');

  // 另提供的程式：批次匯入程式（資訊人員工具）
  await s.step('按左側選單「資訊人員工具」', sideNav(p).getByRole('link', { name: '資訊人員工具', exact: true }), 'click', {
    detail: '招標規範中需另提供的程式（DICOM 批次匯入程式）在這一頁下載。',
  });
  const box = p.getByRole('region', { name: '批次匯入程式' });
  await expect(box.getByRole('button', { name: /下載批次匯入程式/ })).toBeVisible({ timeout: 30_000 });
  await s.step('「批次匯入程式」區塊', box, undefined, {
    zoom: false,
    detail: '顯示安裝前置需求（Windows 或 Linux，Python 3.12 以上；院內 CA 憑證）、版本、檔名、檔案大小與 SHA-256；頁面下方有「批次匯入程式使用說明（README）」。',
  });
  const dl = p.waitForEvent('download', { timeout: 120_000 });
  await s.step('按「下載批次匯入程式」', box.getByRole('button', { name: /下載批次匯入程式/ }), 'click');
  const d = await dl;
  console.log(`[P02-01] 下載：${d.suggestedFilename()}`);
  expect(d.suggestedFilename()).toMatch(/^ai-platform-importer-.+\.zip$/);
  await s.note('瀏覽器下載批次匯入程式 zip 檔', { detail: `檔名 ${d.suggestedFilename()}。安裝與使用見四-1。` });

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
    detail: '對應「自動影像分類標註」：匯入診斷結果（CSV 或 FHIR Server），平台依檢查編號（Accession）或病歷號自動對照影像，建立分類標註資料集（操作見五-6）。',
  });
  await s.step('按「匯入診斷結果」', p.locator('main').getByRole('button', { name: '匯入診斷結果', exact: true }), 'click', {
    detail: '從右側滑出「匯入診斷結果」面板。',
  });
  const panel = p.getByRole('dialog', { name: '匯入診斷結果' });
  const diag = panel.getByRole('form', { name: '匯入診斷結果' });
  await expect(diag).toBeVisible({ timeout: 30_000 });
  await s.step('面板：選來源、診斷表與對照方式', panel, undefined, { zoom: false, detail: '上方分頁選來源（CSV 診斷表／FHIR Server）；選好診斷表與對照方式（病歷號或檢查編號）後，平台自動建立分類標註資料集。' });
  await s.step('按面板右上「✕」關閉', panel.getByRole('button', { name: '關閉', exact: true }), 'click');
  await expect(panel).toHaveCount(0);
  await s.step('按左側選單「建模管理」', nav.getByRole('link', { name: '建模管理', exact: true }), 'click', { detail: '對應「建模管理」。' });
  await expect(p.getByRole('heading', { level: 1, name: '建模管理' })).toBeVisible();
  await s.note('「建模管理」頁列出訓練紀錄');
  await s.step('按左側選單「模型部署與推論服務」', nav.getByRole('link', { name: '模型部署與推論服務', exact: true }), 'click', {
    detail: '對應「AI 模型部署及推論服務管理」。',
  });
  await expect(p.getByRole('heading', { level: 1, name: '模型部署與推論服務' })).toBeVisible();
  await s.note('「模型部署與推論服務」頁列出模型清單');
  await s.step('按左側選單「大型語言模型」', nav.getByRole('link', { name: '大型語言模型', exact: true }), 'click', {
    detail: '對應「大型語言模型 No-code 開發與應用」。',
  });
  await expect(p.getByRole('heading', { level: 1, name: 'LLM Playground' })).toBeVisible();
  await s.note('「大型語言模型」頁：LLM Playground 與各分頁');
  await s.finish();
});
