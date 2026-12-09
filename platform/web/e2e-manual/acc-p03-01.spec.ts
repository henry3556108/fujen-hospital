import { expect, test } from '@playwright/test';
import { sideNav } from '../e2e-acceptance/helpers';
import { MANUAL, collapseSelect, expandSelect } from './acc-common-A';
import { before } from './acc-common-A1R6';
import { startScenario } from './kit';
import { PRJ_DEMO } from './acc-common-A1R3';

// 招標三-1：多專案、多帳號、帳號可切換專案。只看不改。
test('P03-01 多專案與多帳號', async ({ browser }) => {
  test.setTimeout(5 * 60_000);
  const s = await startScenario(browser, { id: 'P03-01', title: '多專案、多帳號與切換專案', role: 'admin01', manual: MANUAL });
  const p = s.page;
  before(s, [
    '以 **admin01** 登入，進入管理後台（登入後若停在某個專案的首頁，按左側選單下方「管理後台」）。第 1～4 步在管理後台操作。',
    '第 5 步改以 **pi01** 登入（任何加入兩個以上專案的帳號都可以）。',
  ]);
  s.section('說明', '平台可建立多個專案、多個帳號；同一帳號可加入多個專案，在頂端「目前專案」切換。多個帳號同時上線（pi01、md01、ra01 三個瀏覽器視窗同時登入同一專案，並由稽核紀錄查到三個帳號的登入）的操作與截圖見二-3。');
  await p.goto('/admin');
  await p.waitForLoadState('networkidle').catch(() => undefined);
  await s.step('admin01 按左側選單「帳號管理」', sideNav(p).getByRole('link', { name: '帳號管理', exact: true }), 'click');
  const users = p.getByRole('table', { name: '帳號列表' });
  await expect(users.getByRole('rowheader', { name: 'pi01', exact: true })).toBeVisible();
  await s.step('「帳號管理」頁的帳號表格列出多個帳號與「所屬專案」數', users, undefined, { zoom: false });
  await s.step('按左側選單「專案管理」', sideNav(p).getByRole('link', { name: '專案管理', exact: true }), 'click');
  const projects = p.getByRole('table', { name: '專案列表' });
  await expect(projects).toBeVisible();
  await s.step('「專案列表」列出多個專案', projects, undefined, { zoom: false });

  await s.switchUser('pi01', PRJ_DEMO);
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
