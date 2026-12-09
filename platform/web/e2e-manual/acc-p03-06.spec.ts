import { expect, test } from '@playwright/test';
import { MANUAL, PRJ_PERM, T_USER, collapseSelect, expandSelect, } from './acc-common-A';
import { before } from './acc-common-A1R6';
import { startScenario } from './kit';
import { PRJ_DEMO, openMembers, selectStep } from './acc-common-A1R3';

// 招標三-6：五種角色。角色選單在自己的 ZZ素材_A權限（只展開、不儲存）；五種角色並存的成員清單看 ZZ素材_建模（只看）。
test('P03-06 角色管理', async ({ browser }) => {
  test.setTimeout(4 * 60_000);
  const s = await startScenario(browser, { id: 'P03-06', title: '五種專案角色', role: 'admin01', manual: MANUAL });
  const p = s.page;
  before(s, [
    '以 **admin01** 登入，進入管理後台（登入後若停在某個專案的首頁，按左側選單下方「管理後台」）。',
    '事前準備：專案 **ZZ素材_A權限**（三-5）與一個有五種角色成員的專案（本手冊為 **ZZ素材_建模**）。本節只展開選單、不儲存。',
  ]);
  await p.goto('/admin');
  await p.waitForLoadState('networkidle').catch(() => undefined);
  await openMembers(s, p, PRJ_PERM);
  const f = p.getByRole('form', { name: '設定專案成員' });
  await selectStep(s, `右側「帳號」選 ${T_USER}`, f.getByLabel('帳號'), { label: `${T_USER}（已是成員）` });
  const role = f.getByLabel('角色');
  await expandSelect(role);
  await s.step('「角色」列出五種角色', role, undefined, {
    detail: 'Viewer、Medical Doctor、Research Assistant、Coder Assistant、Principal Investigator。本步只展開選單，未儲存。',
  });
  await collapseSelect(role);
  await openMembers(s, p, PRJ_DEMO);
  const list = p.getByRole('table', { name: '目前的專案成員' });
  await expect(list).toContainText('Viewer');
  await s.step(`專案「${PRJ_DEMO}」的成員清單同時有五種角色`, list, undefined, { zoom: false });
  await s.finish();
});
