import { expect, expectNoHorizontalOverflow, loginAs, test } from './fixtures';

// B13：手冊二-2 用 1,396 px 寬的瀏覽器截圖時，側欄的平台全名比側欄寬，側欄底部多出一條橫向捲軸。
// 側欄本身與整頁都不能有橫向溢出。
test.use({ viewport: { width: 1396, height: 956 } });

async function expectSidebarNoOverflow(page: import('@playwright/test').Page) {
  const { scrollWidth, clientWidth } = await page.locator('.sidebar').evaluate((el) => ({
    scrollWidth: el.scrollWidth,
    clientWidth: el.clientWidth,
  }));
  expect(scrollWidth, `側欄水平溢出 ${scrollWidth - clientWidth}px`).toBeLessThanOrEqual(clientWidth);
}

test('B13 1396 px 寬：專案首頁與管理後台沒有橫向捲軸，側欄顯示完整平台名稱', async ({ page }) => {
  await loginAs(page, 'pi01');
  await page.goto('/');
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
  await expect(page.locator('.sidebar__brand-text')).toHaveText('AI 模型開發管理軟體平台');
  await expectSidebarNoOverflow(page);
  await expectNoHorizontalOverflow(page);

  await loginAs(page, 'admin01');
  for (const path of ['/admin', '/admin/compute/gpu', '/admin/compute/nodes']) {
    await page.goto(path);
    await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
    await expectSidebarNoOverflow(page);
    await expectNoHorizontalOverflow(page);
  }
});
