import { expect, test } from '@playwright/test';
import { sideNav } from '../e2e-acceptance/helpers';
import { MANUAL, PRJ_PERM, T_INIT, T_USER, addMember, collapseSelect, ensureProject, ensureUser, expandSelect, loginAs } from './acc-common-A';
import { before } from './acc-common-A1R6';
import { startScenario, type Scenario } from './kit';
import { openMembers, resetTesterPw, selectStep } from './acc-common-A1R3';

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

async function openMember(s: Scenario, quiet = false) {
  await s.page.goto('/admin');
  await s.page.waitForLoadState('networkidle').catch(() => undefined);
  await openMembers(s, s.page, PRJ_PERM, { quiet });
}

test('P03-05 權限管理', async ({ browser }) => {
  test.setTimeout(8 * 60_000);
  const s = await startScenario(browser, { id: 'P03-05', title: '依角色與功能權限產生選單', role: 'admin01', manual: MANUAL });
  const p = s.page;
  before(s, [
    '以 **admin01** 登入，進入管理後台（登入後若停在某個專案的首頁，按左側選單下方「管理後台」）。第 1～6、10～13、17～20 步在管理後台操作。',
    '事前準備：專案 **ZZ素材_A權限** 已建立，測試帳號 **zz-sucai-a1** 以 Research Assistant 角色加入（新增專案與加入成員的操作見三-3）。',
    '第 7～9、14～16 步以 **zz-sucai-a1** 登入（另開一個瀏覽器或無痕視窗較方便）；頂端「目前專案」選 **ZZ素材_A權限**。',
  ]);
  await ensureProject(p, PRJ_PERM, null, '示範專案：權限管理');
  await ensureUser(p);
  await resetTesterPw(p, T_USER, T_INIT); // 鏡頭外：三-7 會改掉密碼
  await addMember(p, PRJ_PERM, T_USER, ROLE); // 鏡頭外：先以 RA 加入（含 Training）
  await openMember(s);

  const f = p.getByRole('form', { name: '設定專案成員' });
  await selectStep(s, `右側「帳號」選 ${T_USER}`, f.getByLabel('帳號'), { label: `${T_USER}（已是成員）` });
  const role = f.getByLabel('角色');
  await expandSelect(role);
  await s.step('「角色」可選五種角色', role, undefined);
  await collapseSelect(role);
  await s.step(`角色為 ${ROLE} 時帶入的預設權限`, f.locator('.adm-note'), undefined, { detail: '選角色後，下方說明這個角色預設有哪些權限。' });
  await s.step('「功能權限」五個開關：Project、Labeling、Training、Prediction、Coding', f.getByRole('group', { name: '功能權限' }), undefined, {
    zoom: false,
    detail: 'Coding 權限管程式相關功能：建模管理「原始程式碼與專案包」中修改程式與匯入專案包（見六-11）、匯出原始程式碼，以及左側選單「大型語言模型」。',
  });

  // 關掉前：測試帳號的選單
  await asTester(s);
  await expect(p.locator('.topbar__username')).toHaveText(T_USER);
  await s.step(`${T_USER} 登入後的左側選單（有「建模管理」）`, sideNav(p), undefined, { zoom: false });
  await s.step('按左側選單「功能目錄」', sideNav(p).getByRole('link', { name: '功能目錄', exact: true }), 'click');
  await s.note(`${T_USER} 的「功能目錄」（關閉前）`);

  // 關掉 Training
  await s.switchUser('admin01');
  await openMember(s, true);
  await s.step(`admin01 同樣進「專案管理」→ ${PRJ_PERM}「成員與權限」，按 ${T_USER} 的「編輯」`, p.getByRole('button', { name: `編輯 ${T_USER}`, exact: true }), 'click');
  const training = f.getByRole('checkbox', { name: /^Training/ });
  await training.uncheck();
  await s.step('取消勾選「Training」', training);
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
  await openMember(s, true);
  await s.step(`還原：同樣進「成員與權限」，按 ${T_USER} 的「編輯」`, p.getByRole('button', { name: `編輯 ${T_USER}`, exact: true }), 'click');
  await training.check();
  await s.step('重新勾選「Training」', training);
  await s.step('按「儲存變更」', f.getByRole('button', { name: '儲存變更' }), 'click');
  if (await dlg.isVisible().catch(() => false)) await dlg.getByRole('button', { name: '確認變更' }).click();
  await expect(p.getByRole('status').filter({ hasText: /已將.*Training/ })).toBeVisible();
  await s.note('權限恢復為 Research Assistant 預設');
  await s.finish();
});
