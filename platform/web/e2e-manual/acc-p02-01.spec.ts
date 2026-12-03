import { expect, test } from '@playwright/test';
import { sideNav } from '../e2e-acceptance/helpers';
import { MANUAL } from './acc-common-A';
import { startScenario } from './kit';

// 招標二-1：七個功能區都是網頁操作介面。帳號管理以 admin01，其餘以 pi01 在「驗收示範專案」（只看不改）。
const PRJ = '驗收示範專案';

test('P02-01 網頁式操作介面', async ({ browser }) => {
  test.setTimeout(6 * 60_000);
  const s = await startScenario(browser, { id: 'P02-01', title: '七個功能區的網頁操作畫面', role: 'admin01', manual: MANUAL });
  const p = s.page;
  await p.goto('/admin');
  await p.waitForLoadState('networkidle').catch(() => undefined);
  await s.step('admin01 登入後按左側選單「帳號管理」', sideNav(p).getByRole('link', { name: '帳號管理', exact: true }), 'click', {
    detail: '對應「帳號管理」：在瀏覽器中新增、編輯、停用、刪除帳號與重設密碼。',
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
  await s.step('按「自動標註」分頁', p.locator('main').getByRole('link', { name: '自動標註', exact: true }), 'click', {
    detail: '對應「自動影像分類標註」：在網頁送出自動標註並查看執行紀錄。',
  });
  await expect(p.getByRole('heading', { name: '送出自動標註' })).toBeVisible();
  await s.note('「自動標註」分頁：送出自動標註與執行紀錄');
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
  await s.finish();
});
