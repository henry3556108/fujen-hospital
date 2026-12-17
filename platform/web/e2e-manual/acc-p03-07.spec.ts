import { expect, test } from '@playwright/test';
import { MANUAL, T_INIT, T_RESET, T_SELF, T_USER, ensureUser } from './acc-common-A';
import { before } from './acc-common-A1R6';
import { startScenario } from './kit';
import { sideNav } from '../e2e-acceptance/helpers';
import { fillStep } from './acc-common-A1R3';

// 招標三-7：本系統帳號密碼：登入頁、Admin 重設測試帳號密碼、測試帳號用新密碼登入、使用者自行修改密碼（Keycloak 帳號服務）。
// 只對測試帳號 zz-sucai-a1 操作。
test('P03-07 帳號密碼管理', async ({ browser }) => {
  test.setTimeout(8 * 60_000);
  const s = await startScenario(browser, { id: 'P03-07', title: '登入與重設密碼', role: 'admin01', manual: MANUAL });
  const p = s.page;
  before(s, [
    '以 **admin01** 登入，進入管理後台（登入後若停在某個專案的首頁，按左側選單下方「管理後台」）。重設密碼在管理後台操作。',
    '測試帳號 **zz-sucai-a1** 已建立（三-3「開始前」）。請換成自己的測試帳號，不要拿正在使用的帳號示範。',
    '重設後登出 admin01（右上角「登出」），以 **zz-sucai-a1** 登入。',
  ]);
  await ensureUser(p, T_USER, T_INIT); // 鏡頭外（三-3 已建立時略過）

  // 重設密碼
  await p.goto('/admin');
  await p.waitForLoadState('networkidle').catch(() => undefined);
  await s.step('admin01 按左側選單「帳號管理」', sideNav(p).getByRole('link', { name: '帳號管理', exact: true }), 'click');
  await fillStep(s, '在搜尋框輸入 zz-sucai 找到測試帳號', p.getByLabel('搜尋帳號名稱或所屬專案'), 'zz-sucai');
  await s.step(`按 ${T_USER} 的「重設密碼」`, p.getByRole('button', { name: `重設 ${T_USER} 的密碼`, exact: true }), 'click', {
    detail: `從右側滑出帳號 ${T_USER} 的面板，面板中展開「重設密碼：${T_USER}」。`,
  });
  const upanel = p.getByRole('dialog', { name: T_USER });
  const reset = upanel.getByRole('form', { name: `重設密碼：${T_USER}` });
  await fillStep(s, '在「新密碼」輸入新的密碼', reset.getByLabel('新密碼（必填）'), T_RESET, { detail: '密碼欄以圓點遮蔽。' });
  await s.step('按「確認重設」', reset.getByRole('button', { name: '確認重設' }), 'click');
  const done = p.getByRole('status').filter({ hasText: `已重設「${T_USER}」的密碼` });
  await expect(done).toBeVisible();
  await s.step(`右上角顯示「已重設「${T_USER}」的密碼」`, done, undefined);
  await s.step('按面板右上「✕」關閉', upanel.getByRole('button', { name: '關閉', exact: true }), 'click');
  await expect(upanel).toHaveCount(0);

  // 登出，登入頁
  await p.context().clearCookies();
  await p.evaluate(() => { localStorage.clear(); sessionStorage.clear(); });
  await p.goto('/');
  await p.waitForLoadState('networkidle').catch(() => undefined);
  await s.note('平台登入頁');
  await s.step('按「前往登入」', p.getByRole('button', { name: '前往登入' }), 'click');
  await p.locator('#username').waitFor();
  await s.note('本系統帳號登入頁（帳號與密碼）');
  await fillStep(s, `「使用者名稱或電子郵件」輸入 ${T_USER}`, p.locator('#username'), T_USER);
  await fillStep(s, '「密碼」輸入 Admin 重設後的新密碼', p.locator('#password'), T_RESET);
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
  await s.step(`按右上角帳號 ${T_USER}`, p.locator('.topbar__username').locator('xpath=ancestor::button[1]'), 'click');
  await s.step('選「個人設定」', p.getByRole('link', { name: '個人設定', exact: true }), 'click');
  await expect(p.getByRole('heading', { level: 1, name: '個人帳號設定' })).toBeVisible();
  const link = p.getByRole('link', { name: '前往本系統帳號服務修改密碼' });
  const href = String(await link.getAttribute('href'));
  // 連結原本開新分頁；為了同一段錄影連續，改在同一分頁開啟（目的網址相同）
  await link.evaluate((a) => a.removeAttribute('target'));
  await s.step('「安全性」卡按「前往本系統帳號服務修改密碼」', link, 'click', {
    detail: '開啟本系統帳號服務（Keycloak 帳號主控台；實際操作時在新分頁開啟）。',
  });
  await p.waitForLoadState('networkidle').catch(() => undefined);
  await p.waitForTimeout(3000);
  await s.note('本系統帳號服務頁', { detail: `網址：${href}` });
  await s.step('按左側「帳號安全」', p.getByRole('button', { name: '帳號安全' }).or(p.getByRole('link', { name: '帳號安全' })).first(), 'click');
  await s.step('按其下的「登入方式」', p.getByRole('link', { name: /^登入/ }).first(), 'click');
  await p.waitForTimeout(2000);
  await s.step('「密碼」列按「更新」', p.getByRole('button', { name: /更新|Update/ }).first(), 'click');
  await p.waitForLoadState('networkidle').catch(() => undefined);
  if ((await p.locator('#password').isVisible().catch(() => false)) && !(await p.locator('#password-new').isVisible().catch(() => false))) {
    await fillStep(s, '依畫面要求先輸入目前密碼再按「登入」', p.locator('#password'), pw);
    await p.locator('#kc-login').click();
  }
  await p.locator('#password-new').waitFor({ timeout: 20_000 });
  await fillStep(s, '在「新密碼」輸入自己的新密碼', p.locator('#password-new'), T_SELF);
  await fillStep(s, '在「確認密碼」再輸入一次', p.locator('#password-confirm'), T_SELF);
  await s.step('按「送出」', p.locator('input[type=submit], button[type=submit]').first(), 'click');
  await p.waitForLoadState('networkidle').catch(() => undefined);
  await p.waitForTimeout(3000);
  const oldPw = pw;
  pw = T_SELF;
  await s.note('回到「登入方式」，「我的密碼」的建立時間變成剛才的時間', { detail: '表示密碼已更新；下次登入使用自己設定的新密碼。' });
  // 舊密碼登入被拒（附件冊 A-03-5：密碼變更後舊密碼登入成功 0 次）
  await p.context().clearCookies();
  await p.goto('/');
  await p.evaluate(() => { localStorage.clear(); sessionStorage.clear(); });
  await p.goto('/');
  await p.waitForLoadState('networkidle').catch(() => undefined);
  await s.step('登出後回到平台登入頁，按「前往登入」', p.getByRole('button', { name: '前往登入' }), 'click');
  await p.locator('#username').waitFor();
  await p.locator('#username').fill(T_USER);
  await p.locator('#password').fill(oldPw);
  await s.step(`帳號輸入 ${T_USER}、「密碼」輸入修改前的舊密碼`, p.locator('#kc-form-login, form').first(), undefined);
  await s.step('按「登入」', p.locator('#kc-login'), 'click');
  const err = p.locator('#input-error, .kc-feedback-text, [class*=alert-error]').first();
  await expect(err).toBeVisible({ timeout: 20_000 });
  console.log(`[P03-07] 舊密碼：${(await err.innerText()).trim()}`);
  await expect(p.locator('.topbar__username')).toHaveCount(0);
  await s.step('舊密碼無法登入，畫面顯示帳號或密碼錯誤', err, undefined, {
    detail: `錯誤訊息為「${(await err.innerText()).trim()}」，仍停在登入頁。依附件冊 A-03-5，密碼變更後舊密碼不能登入。`,
  });
  await fillStep(s, '「密碼」改輸入新密碼', p.locator('#password'), pw);
  await s.step('按「登入」', p.locator('#kc-login'), 'click');
  await expect(p.locator('.topbar__username')).toHaveText(T_USER, { timeout: 20_000 });
  await s.note(`${T_USER} 以新密碼登入成功`);
  console.log(`[P03-07] 最後密碼：${pw === T_SELF ? '使用者自設' : 'Admin 重設'}`);
  await s.finish();
});
