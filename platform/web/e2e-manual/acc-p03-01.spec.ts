import { expect, test } from '@playwright/test';
import { sideNav } from '../e2e-acceptance/helpers';
import { MANUAL, collapseSelect, expandSelect } from './acc-common-A';
import { startScenario } from './kit';

// 招標三-1：多專案、多帳號、帳號可切換專案。只看不改。
test('P03-01 多專案與多帳號', async ({ browser }) => {
  test.setTimeout(5 * 60_000);
  const s = await startScenario(browser, { id: 'P03-01', title: '多專案、多帳號與切換專案', role: 'admin01', manual: MANUAL });
  const p = s.page;
  await p.goto('/admin');
  await p.waitForLoadState('networkidle').catch(() => undefined);
  await s.step('admin01 按左側選單「帳號管理」', sideNav(p).getByRole('link', { name: '帳號管理', exact: true }), 'click');
  const users = p.getByRole('table', { name: '帳號列表' });
  await expect(users.getByRole('rowheader', { name: 'pi01', exact: true })).toBeVisible();
  await s.step('「帳號列表」列出多個帳號與「所屬專案」數', users, undefined, { zoom: false });
  await s.step('按左側選單「專案管理」', sideNav(p).getByRole('link', { name: '專案管理', exact: true }), 'click');
  const projects = p.getByRole('table', { name: '專案列表' });
  await expect(projects).toBeVisible();
  await s.step('「專案列表」列出多個專案', projects, undefined, { zoom: false });

  await s.switchUser('pi01', '驗收示範專案');
  await p.goto('/');
  await p.waitForLoadState('networkidle').catch(() => undefined);
  const sw = p.locator('select#project-switcher');
  await expandSelect(sw);
  await s.step('pi01 頂端「目前專案」可選的專案', sw, undefined, {
    detail: '同一個帳號加入多個專案時，在頂端「目前專案」切換；選項只列出自己加入的專案。',
  });
  await collapseSelect(sw);
  await s.finish();
});
