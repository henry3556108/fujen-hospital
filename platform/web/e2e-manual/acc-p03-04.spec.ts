import { expect, test } from '@playwright/test';
import { sideNav } from '../e2e-acceptance/helpers';
import { MANUAL } from './acc-common-A';
import { startScenario } from './kit';

// 招標三-4：User 類型帳號在專案內能做的事依權限而定。pi01（User，PI）與 vw01（User，Viewer）在「驗收示範專案」只看不改。
const PRJ = '驗收示範專案';
test('P03-04 User 帳號依專案權限操作', async ({ browser }) => {
  test.setTimeout(5 * 60_000);
  const s = await startScenario(browser, { id: 'P03-04', title: 'User 帳號的專案功能隨權限不同', role: 'pi01', manual: MANUAL, project: PRJ });
  const p = s.page;
  await p.goto('/');
  await p.waitForLoadState('networkidle').catch(() => undefined);
  await s.note('pi01（User 帳號、專案角色 Principal Investigator）的專案首頁', {
    detail: '帳號類型是 User；左側選單依他在這個專案的權限顯示。',
  });
  await s.step('按左側選單「功能目錄」', sideNav(p).getByRole('link', { name: '功能目錄', exact: true }), 'click');
  await expect(p.getByRole('table', { name: '功能目錄' })).toBeVisible();
  await s.note('「功能目錄」列出 pi01 在這個專案可用的功能');
  await s.step('按左側選單「數據管理」', sideNav(p).getByRole('link', { name: '數據管理', exact: true }), 'click');
  await s.step('按「Accession Number 清單」分頁', p.locator('main').getByRole('link', { name: 'Accession Number 清單', exact: true }), 'click');
  await s.note('專案的「Accession Number 清單」', { detail: '專案層級的影像範圍設定。本步只查看。' });
  await p.goto('/api-tokens');
  await p.waitForLoadState('networkidle').catch(() => undefined);
  const manage = p.getByRole('tab', { name: '專案權杖管理' }).or(p.getByRole('button', { name: '專案權杖管理' }));
  await s.step('在「API 存取權杖」頁按「專案權杖管理」', manage, 'click', {
    detail: '從右上角帳號選單的個人帳號設定「管理我的 API 權杖」進入。Principal Investigator 可看到自己主持之專案的成員權杖。',
  });
  await s.note('「我主持的專案的權杖」');

  await s.switchUser('vw01', PRJ);
  await p.goto('/');
  await p.waitForLoadState('networkidle').catch(() => undefined);
  await s.step('vw01（User、Viewer）的左側選單較少', sideNav(p), undefined, { zoom: false, detail: '同為 User 帳號，Viewer 的預設權限只有 Project、Prediction。' });
  await s.step('按左側選單「功能目錄」', sideNav(p).getByRole('link', { name: '功能目錄', exact: true }), 'click');
  await s.note('vw01 的「功能目錄」');
  await p.goto('/training');
  await p.waitForLoadState('networkidle').catch(() => undefined);
  await s.note('vw01 直接輸入網址 /training（建模管理）時的畫面', { detail: '沒有 Training 權限，網址列直接輸入也進不去。' });
  await s.finish();
});
