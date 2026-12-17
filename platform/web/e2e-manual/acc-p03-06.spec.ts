import { expect, test } from '@playwright/test';
import { MANUAL, PRJ_PERM, T_USER, collapseSelect, expandSelect, } from './acc-common-A';
import { before } from './acc-common-A1R6';
import { startScenario } from './kit';
import { PRJ_DEMO } from './acc-common-A1R3';
import { memberForm, openMembersPanel } from './acc-common-G1';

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
  await openMembersPanel(s, p, PRJ_PERM);
  await s.step(`按 ${T_USER} 那一列的「編輯」`, p.getByRole('button', { name: `編輯 ${T_USER}`, exact: true }), 'click', {
    detail: '從右側滑出「編輯成員」面板。',
  });
  const panel = p.getByRole('dialog', { name: '編輯成員' });
  const f = memberForm(p);
  const role = f.getByLabel('角色');
  await expect(role).toBeEnabled();
  await expandSelect(role);
  await s.step('「角色」列出五種角色', role, undefined, {
    detail: 'Viewer、Medical Doctor、Research Assistant、Coder Assistant、Principal Investigator。本步只展開選單，未儲存。',
  });
  await collapseSelect(role);
  await s.step('按面板右上「✕」關閉（未修改）', panel.getByRole('button', { name: '關閉', exact: true }), 'click');
  await expect(panel).toHaveCount(0);
  await openMembersPanel(s, p, PRJ_DEMO);
  const list = p.getByRole('table', { name: '目前的專案成員' });
  await expect(list).toContainText('Viewer');
  for (const r of ['Viewer', 'Medical Doctor', 'Research Assistant', 'Coder Assistant', 'Principal Investigator']) await expect(list).toContainText(r);
  await s.step(`專案「${PRJ_DEMO}」的成員清單同時有五種角色`, list, undefined, { zoom: false });
  await s.finish();
});
