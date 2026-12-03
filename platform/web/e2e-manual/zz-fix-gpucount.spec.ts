import { expect, test } from '@playwright/test';
import { sideNav } from '../e2e-acceptance/helpers';
import { startScenario } from './kit';

// 維運：本機只剩 1 張 GPU，把 gpu-exclusive 群組的「GPU 數量」由管理後台改成 1（不產生手冊）。
test('ZZ 修正 GPU 群組數量', async ({ browser }) => {
  test.setTimeout(3 * 60_000);
  const s = await startScenario(browser, { id: 'ZZFIX-GPU', title: '修正 GPU 群組數量', role: 'admin01', manual: 'zz-fix' });
  const p = s.page;
  await p.goto('/admin');
  await p.waitForLoadState('networkidle').catch(() => undefined);
  await sideNav(p).getByRole('link', { name: 'GPU／CPU 伺服器管理', exact: true }).click();
  await p.getByRole('navigation', { name: 'GPU／CPU 伺服器管理分頁' }).getByRole('link', { name: 'GPU 群組', exact: true }).click();
  const groups = p.getByRole('table', { name: 'GPU 群組列表' });
  await expect(groups.getByRole('rowheader', { name: 'gpu-exclusive', exact: true })).toBeVisible();
  await p.getByRole('button', { name: '編輯 gpu-exclusive' }).click();
  const form = p.getByRole('form', { name: '編輯 GPU 群組' });
  await form.getByLabel('GPU 數量').fill('1');
  await form.getByRole('button', { name: '儲存' }).click();
  const row = groups.getByRole('row').filter({ has: p.getByRole('rowheader', { name: 'gpu-exclusive', exact: true }) });
  await expect(row.locator('td.num')).toHaveText('1');
  console.log('gpu-exclusive 已改為', await row.locator('td.num').innerText());
  await s.finish();
});
