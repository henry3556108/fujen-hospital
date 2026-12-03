import { expect, test } from '@playwright/test';
import { sideNav } from '../e2e-acceptance/helpers';
import { MANUAL, PRJ_SHARED, collapseSelect, expandSelect, projectId } from './acc-common-A';
import { startScenario } from './kit';

// 招標九-6：專案個別指定 GPU 群組。新增專案表單與 ZZ素材_A共享 的「基本資料與 GPU 群組」只展開選單、不儲存；專案列表 GPU 群組欄。
test('P09-06 專案指定 GPU 群組', async ({ browser }) => {
  test.setTimeout(4 * 60_000);
  const s = await startScenario(browser, { id: 'P09-06', title: '每個專案指定 GPU 群組', role: 'admin01', manual: MANUAL });
  const p = s.page;
  await p.goto('/admin');
  await p.waitForLoadState('networkidle').catch(() => undefined);
  await s.step('按左側選單「專案管理」', sideNav(p).getByRole('link', { name: '專案管理', exact: true }), 'click');
  const form = p.getByRole('form', { name: '新增專案' });
  const g = form.getByLabel('GPU 群組');
  await expandSelect(g);
  await s.step('新增專案時在「GPU 群組」選擇群組', g, undefined, { detail: '選項：不綁定、gpu-exclusive（獨占）、gpu-shared（共享）。本步只展開選單，未新增專案。' });
  await collapseSelect(g);
  const projects = p.getByRole('table', { name: '專案列表' });
  await s.step('「專案列表」的「GPU 群組」欄顯示每個專案綁定的群組', projects, undefined, { zoom: false });
  await p.goto(`/admin/projects/${projectId(PRJ_SHARED)}`);
  await p.waitForLoadState('networkidle').catch(() => undefined);
  const edit = p.getByRole('form', { name: '基本資料與 GPU 群組' });
  await expect(edit).toBeVisible();
  const g2 = edit.getByLabel('GPU 群組');
  await expandSelect(g2);
  await s.step(`已建立的專案（${PRJ_SHARED}）在「基本資料與 GPU 群組」改群組`, g2, undefined, { detail: '改好後按「儲存」。本步只展開選單，未儲存。' });
  await collapseSelect(g2);
  await s.finish();
});
