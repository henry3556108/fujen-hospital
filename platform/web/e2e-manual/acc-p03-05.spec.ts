import { expect, test, type Page } from '@playwright/test';
import { sideNav } from '../e2e-acceptance/helpers';
import { MANUAL, PRJ_PERM, T_INIT, T_USER, addMember, collapseSelect, ensureProject, ensureUser, expandSelect, loginAs, projectId } from './acc-common-A';
import { startScenario, type Scenario } from './kit';

// 招標三-5：角色帶入預設權限、五個功能權限開關；關掉測試帳號的 Training 前後，左側選單與功能目錄跟著變。做完把 Training 打開（還原）。
// 只動 ZZ素材_A權限 專案與測試帳號 zz-sucai-a1。
const ROLE = 'Research Assistant';

async function asTester(s: Scenario) {
  const p = s.page;
  const r = await loginAs(p, T_USER, T_INIT);
  if (r !== 'ok') throw new Error('測試帳號登入要求更新密碼，請先跑 acc-p03-07');
  await p.locator('select#project-switcher').selectOption({ label: PRJ_PERM }).catch(() => undefined);
  await p.goto('/');
  await p.waitForLoadState('networkidle').catch(() => undefined);
}

async function openMember(p: Page) {
  await p.goto(`/admin/projects/${projectId(PRJ_PERM)}/members`);
  await p.waitForLoadState('networkidle').catch(() => undefined);
}

test('P03-05 權限管理', async ({ browser }) => {
  test.setTimeout(8 * 60_000);
  const s = await startScenario(browser, { id: 'P03-05', title: '依角色與功能權限產生選單', role: 'admin01', manual: MANUAL });
  const p = s.page;
  await ensureProject(p, PRJ_PERM, null, '招標逐點素材：權限管理示範（組 A）');
  await ensureUser(p);
  await addMember(p, PRJ_PERM, T_USER, ROLE); // 鏡頭外：先以 RA 加入（含 Training）
  await openMember(p);

  const f = p.getByRole('form', { name: '設定專案成員' });
  await s.step(`在「成員與權限」右側「帳號」選 ${T_USER}`, f.getByLabel('帳號'), { select: { label: `${T_USER}（已是成員）` } });
  const role = f.getByLabel('角色');
  await expandSelect(role);
  await s.step('「角色」可選五種角色', role, undefined);
  await collapseSelect(role);
  await s.step(`角色為 ${ROLE} 時帶入的預設權限`, f.locator('.adm-note'), undefined, { detail: '選角色後，下方說明這個角色預設有哪些權限。' });
  await s.step('「功能權限」五個開關：Project、Labeling、Training、Prediction、Coding', f.getByRole('group', { name: '功能權限' }), undefined, { zoom: false });

  // 關掉前：測試帳號的選單
  await asTester(s);
  await expect(p.locator('.topbar__username')).toHaveText(T_USER);
  await s.step(`${T_USER} 登入後的左側選單（有「建模管理」）`, sideNav(p), undefined, { zoom: false });
  await s.step('按左側選單「功能目錄」', sideNav(p).getByRole('link', { name: '功能目錄', exact: true }), 'click');
  await s.note(`${T_USER} 的「功能目錄」（關閉前）`);

  // 關掉 Training
  await s.switchUser('admin01');
  await openMember(p);
  await s.step(`按 ${T_USER} 的「編輯」`, p.getByRole('button', { name: `編輯 ${T_USER}`, exact: true }), 'click');
  const training = f.getByRole('checkbox', { name: /^Training/ });
  await s.step('取消勾選「Training」', training, 'click');
  await s.step('按「儲存變更」', f.getByRole('button', { name: '儲存變更' }), 'click');
  const dlg = p.getByRole('dialog');
  if (await dlg.isVisible().catch(() => false)) await s.step('確認後按「確認變更」', dlg.getByRole('button', { name: '確認變更' }), 'click');
  await expect(p.getByRole('status').filter({ hasText: `已將「${T_USER}」設定為` })).toBeVisible();
  await s.step('成員清單的權限不再有 Training', p.getByRole('table', { name: '目前的專案成員' }).getByRole('row', { name: new RegExp(T_USER) }), undefined, { zoom: false });

  // 關掉後
  await asTester(s);
  await s.step(`${T_USER} 重新登入後左側選單沒有「建模管理」`, sideNav(p), undefined, { zoom: false });
  await s.step('按左側選單「功能目錄」', sideNav(p).getByRole('link', { name: '功能目錄', exact: true }), 'click');
  await s.note(`${T_USER} 的「功能目錄」（關閉後）`);

  // 還原
  await s.switchUser('admin01');
  await openMember(p);
  await s.step(`還原：按 ${T_USER} 的「編輯」`, p.getByRole('button', { name: `編輯 ${T_USER}`, exact: true }), 'click');
  await s.step('重新勾選「Training」後按「儲存變更」', training, 'click');
  await f.getByRole('button', { name: '儲存變更' }).click();
  if (await dlg.isVisible().catch(() => false)) await dlg.getByRole('button', { name: '確認變更' }).click();
  await expect(p.getByRole('status').filter({ hasText: /已將.*Training/ })).toBeVisible();
  await s.note('權限恢復為 Research Assistant 預設');
  await s.finish();
});
