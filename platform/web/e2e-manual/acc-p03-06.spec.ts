import { expect, test } from '@playwright/test';
import { MANUAL, PRJ_PERM, T_USER, collapseSelect, expandSelect, projectId } from './acc-common-A';
import { startScenario } from './kit';

// 招標三-6：五種角色。角色選單在自己的 ZZ素材_A權限（只展開、不儲存）；五種角色並存的成員清單看「驗收示範專案」（只看）。
test('P03-06 角色管理', async ({ browser }) => {
  test.setTimeout(4 * 60_000);
  const s = await startScenario(browser, { id: 'P03-06', title: '五種專案角色', role: 'admin01', manual: MANUAL });
  const p = s.page;
  await p.goto(`/admin/projects/${projectId(PRJ_PERM)}/members`);
  await p.waitForLoadState('networkidle').catch(() => undefined);
  const f = p.getByRole('form', { name: '設定專案成員' });
  await s.step(`「成員與權限」右側「帳號」選 ${T_USER}`, f.getByLabel('帳號'), { select: { label: `${T_USER}（已是成員）` } });
  const role = f.getByLabel('角色');
  await expandSelect(role);
  await s.step('「角色」列出五種角色', role, undefined, {
    detail: 'Viewer、Medical Doctor、Research Assistant、Coder Assistant、Principal Investigator。本步只展開選單，未儲存。',
  });
  await collapseSelect(role);
  await p.goto(`/admin/projects/${projectId('驗收示範專案')}/members`);
  await p.waitForLoadState('networkidle').catch(() => undefined);
  const list = p.getByRole('table', { name: '目前的專案成員' });
  await expect(list).toContainText('Viewer');
  await s.step('專案「驗收示範專案」的成員清單同時有五種角色', list, undefined, { zoom: false });
  await s.finish();
});
