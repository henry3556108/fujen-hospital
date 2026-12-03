import { expect, test } from '@playwright/test';
import { MANUAL, T_INIT, T_RESET, T_SELF, T_USER, ensureUser } from './acc-common-A';
import { startScenario } from './kit';

// 招標三-7：本系統帳號密碼：登入頁、Admin 重設測試帳號密碼、測試帳號用新密碼登入、使用者自行修改密碼（Keycloak 帳號服務）。
// 只對測試帳號 zz-sucai-a1 操作。
test('P03-07 帳號密碼管理', async ({ browser }) => {
  test.setTimeout(8 * 60_000);
  const s = await startScenario(browser, { id: 'P03-07', title: '登入與重設密碼', role: 'admin01', manual: MANUAL });
  const p = s.page;
  await ensureUser(p, T_USER, T_INIT); // 鏡頭外（三-3 已建立時略過）

  // 重設密碼
  await p.goto('/admin/users');
  await p.waitForLoadState('networkidle').catch(() => undefined);
  await p.getByLabel('搜尋帳號名稱或所屬專案').fill('zz-sucai');
  await s.step(`admin01 在「帳號管理」按 ${T_USER} 的「重設密碼」`, p.getByRole('button', { name: `重設 ${T_USER} 的密碼`, exact: true }), 'click');
  const reset = p.getByRole('form', { name: `重設密碼：${T_USER}` });
  await s.step('在「新密碼」輸入新的密碼', reset.getByLabel('新密碼（必填）'), { fill: T_RESET });
  await s.step('按「確認重設」', reset.getByRole('button', { name: '確認重設' }), 'click');
  await expect(p.getByText(`已重設「${T_USER}」的密碼`)).toBeVisible();
  await s.note('上方顯示「已重設密碼」');

  // 登出，登入頁
  await p.context().clearCookies();
  await p.evaluate(() => { localStorage.clear(); sessionStorage.clear(); });
  await p.goto('/');
  await p.waitForLoadState('networkidle').catch(() => undefined);
  await s.note('平台登入頁');
  await s.step('按「登入」', p.getByRole('button', { name: '登入' }), 'click');
  await p.locator('#username').waitFor();
  await s.note('本系統帳號登入頁（帳號與密碼）');
  await s.step(`「使用者名稱或電子郵件」輸入 ${T_USER}`, p.locator('#username'), { fill: T_USER });
  await s.step('「密碼」輸入 Admin 重設後的新密碼', p.locator('#password'), { fill: T_RESET });
  await s.step('按「登入」', p.locator('#kc-login'), 'click');
  const ok = p.locator('.topbar__username');
  const upd = p.locator('#password-new');
  await expect(ok.or(upd)).toBeVisible({ timeout: 20_000 });
  let pw = T_RESET;
  if (await upd.isVisible()) {
    await s.note('第一次登入要求設定自己的新密碼');
    await upd.fill(T_SELF);
    await p.locator('#password-confirm').fill(T_SELF);
    await s.step('輸入新密碼與確認後按送出', p.locator('input[type=submit], button[type=submit]').first(), 'click');
    pw = T_SELF;
    await expect(ok).toBeVisible({ timeout: 20_000 });
  }
  await expect(ok).toHaveText(T_USER);
  await s.note(`${T_USER} 以新密碼登入成功`);

  // 自行修改密碼
  await p.goto('/account');
  await p.waitForLoadState('networkidle').catch(() => undefined);
  const link = p.getByRole('link', { name: '前往本系統帳號服務修改密碼' });
  await s.step('右上角帳號選單的「個人帳號設定」→「安全性」：前往本系統帳號服務修改密碼', link, undefined, {
    detail: '按下後在新分頁開啟本系統帳號服務（Keycloak 帳號主控台）。',
  });
  const href = String(await link.getAttribute('href'));
  await p.goto(href);
  await p.waitForLoadState('networkidle').catch(() => undefined);
  await p.waitForTimeout(3000);
  await s.note('本系統帳號服務頁', { detail: `網址：${href}` });
  await s.step('按左側「帳號安全」', p.getByRole('button', { name: '帳號安全' }).or(p.getByRole('link', { name: '帳號安全' })).first(), 'click');
  await s.step('按「登入」設定頁', p.getByRole('link', { name: /^登入/ }).first(), 'click');
  await p.waitForTimeout(2000);
  await s.step('「密碼」列按「更新」', p.getByRole('button', { name: /更新|Update/ }).first(), 'click');
  await p.waitForLoadState('networkidle').catch(() => undefined);
  if ((await p.locator('#password').isVisible().catch(() => false)) && !(await p.locator('#password-new').isVisible().catch(() => false))) {
    await s.step('依畫面要求先輸入目前密碼再按「登入」', p.locator('#password'), { fill: pw });
    await p.locator('#kc-login').click();
  }
  await p.locator('#password-new').waitFor({ timeout: 20_000 });
  await s.step('在「新密碼」輸入自己的新密碼', p.locator('#password-new'), { fill: T_SELF });
  await s.step('在「確認密碼」再輸入一次', p.locator('#password-confirm'), { fill: T_SELF });
  await s.step('按「送出」', p.locator('input[type=submit], button[type=submit]').first(), 'click');
  await p.waitForLoadState('networkidle').catch(() => undefined);
  await p.waitForTimeout(3000);
  pw = T_SELF;
  await s.note('帳號服務顯示密碼已更新');
  console.log(`[P03-07] 最後密碼：${pw === T_SELF ? '使用者自設' : 'Admin 重設'}`);
  await s.finish();
});
