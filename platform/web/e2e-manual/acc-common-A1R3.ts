import { expect, type Locator, type Page } from '@playwright/test';
import { sideNav } from '../e2e-acceptance/helpers';
import type { Scenario } from './kit';

// 第三輪重拍 A1 組（一～四）自己的小工具。不改 kit.ts／其他組的 acc-common-*。
/** 乾淨的示範專案（驗收示範專案首頁有舊測試殘留，不用） */
export const PRJ_DEMO = 'ZZ素材_建模';

/** 輸入類步驟：先填好再截圖，截圖看得到已輸入的內容 */
export async function fillStep(s: Scenario, caption: string, loc: Locator, value: string, o?: Parameters<Scenario['step']>[3]) {
  await loc.first().fill(value);
  await loc.first().evaluate((el) => el.scrollIntoView({ block: 'center' }));
  await s.step(caption, loc, undefined, o);
}

/** 下拉選單：先選好再截圖，截圖看得到已選的值 */
export async function selectStep(s: Scenario, caption: string, loc: Locator, value: string | { label: string }, o?: Parameters<Scenario['step']>[3]) {
  await loc.first().selectOption(value);
  await loc.first().evaluate((el) => el.scrollIntoView({ block: 'center' }));
  await s.step(caption, loc, undefined, o);
}

/** 從左側選單「專案管理」進到某專案的「成員與權限」（都在畫面上點） */
export async function openMembers(s: Scenario, p: Page, project: string, o: { quiet?: boolean } = {}) {
  // quiet：同一份手冊第二次以後走同一路徑時，只在畫面上點（錄影裡看得到），不再各截一張相同的圖
  const nav = sideNav(p).getByRole('link', { name: '專案管理', exact: true });
  if (o.quiet) await nav.click(); else await s.step('按左側選單「專案管理」', nav, 'click');
  const row = p.getByRole('table', { name: '專案列表' }).getByRole('row').filter({ has: p.getByRole('rowheader', { name: project, exact: true }) });
  await expect(row).toBeVisible();
  const link = row.getByRole('link', { name: '成員與權限' });
  if (o.quiet) { await p.waitForTimeout(800); await link.click(); } else await s.step(`在「${project}」那一列按「成員與權限」`, link, 'click');
  await expect(p.getByRole('form', { name: '設定專案成員' })).toBeVisible();
}

/** 鏡頭外：admin01 在「帳號管理」把測試帳號密碼重設成指定值（三-7 會把它改成隨機密碼，三-5 開拍前先設回） */
export async function resetTesterPw(p: Page, user: string, pw: string) {
  if (!user.startsWith('zz-sucai-')) throw new Error(`只可重設 zz-sucai- 帳號：${user}`);
  await p.goto('/admin/users');
  await p.getByRole('button', { name: `重設 ${user} 的密碼`, exact: true }).click();
  const f = p.getByRole('form', { name: `重設密碼：${user}` });
  await f.getByLabel('新密碼（必填）').fill(pw);
  await f.getByRole('button', { name: '確認重設' }).click();
  await expect(p.getByText(`已重設「${user}」的密碼`)).toBeVisible();
}

/** 選檔類步驟：在畫面上按按鈕、選好檔案後才截圖（框住按鈕與旁邊顯示的檔名） */
export async function uploadStep(s: Scenario, caption: string, btn: Locator, files: string | string[], o?: Parameters<Scenario['step']>[3]) {
  const p = s.page;
  const isInput = await btn.first().evaluate((n) => n instanceof HTMLInputElement && n.type === 'file');
  if (isInput) await btn.first().setInputFiles(files);
  else {
    const ch = p.waitForEvent('filechooser');
    await btn.first().click();
    await (await ch).setFiles(files);
  }
  await p.waitForTimeout(600);
  await s.step(caption, btn.first().locator('xpath=..'), undefined, o);
}

/** 勾選／取消勾選：先在畫面上點，再截圖（看得到勾選後的狀態） */
export async function checkStep(s: Scenario, caption: string, loc: Locator, o?: Parameters<Scenario['step']>[3]) {
  await loc.first().click();
  await s.page.waitForTimeout(300);
  await s.step(caption, loc, undefined, o);
}
