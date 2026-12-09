import { test, expect } from '@playwright/test';
import { startScenario } from './kit';

test('smoke 登入', async ({ browser }) => {
  for (const role of ['admin01', 'pi01']) {
    const s = await startScenario(browser, { id: `ZZSMOKE-${role}`, title: '登入檢查', role, manual: '99-smoke', video: false } as any);
    await expect(s.page.locator('body')).toContainText(/專案|管理/, { timeout: 30_000 });
    await s.page.screenshot({ path: `${process.env.MANUAL_OUT}/smoke-${role}.png` });
    await s.ctx.close();
  }
});
