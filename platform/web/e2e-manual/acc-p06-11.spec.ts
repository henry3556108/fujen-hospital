import { expect, test } from '@playwright/test';
import { SIDE, sideNav } from '../e2e-acceptance/helpers';
import { C_PROJECT, MANUAL, RUN_TREG, flat, waitRun } from './acc-common-C';
import { startScenario } from './kit';

// 六-11（ca01）：在「各階段處理程式碼」修改「ZZ素材_結構式迴歸」的 train.py（加一行 print），套用後送出訓練，訓練輸出出現這行。
const MARK = '[ZZ素材] 這次使用修改過的訓練程式';

test('P06-11 修改自動訓練產生的程式', async ({ browser }) => {
  test.setTimeout(40 * 60_000);
  const s = await startScenario(browser, { id: 'P06-11', title: '直接修改訓練程式', role: 'ca01', manual: MANUAL, project: C_PROJECT });
  const p = s.page;
  // 鏡頭外：重跑時先改回介面設定
  await p.goto('/training/settings');
  const mine0 = p.getByRole('checkbox', { name: '只看我建立的' });
  await mine0.waitFor();
  if (await mine0.isChecked()) await mine0.uncheck();
  await p.getByRole('link', { name: `各階段處理程式碼「${RUN_TREG}」`, exact: true }).first().click();
  await p.getByRole('table', { name: '流程階段' }).waitFor();
  const unlock = p.getByRole('button', { name: '改回用介面設定「訓練」', exact: true });
  if (await unlock.count()) {
    await unlock.click();
    await p.getByRole('dialog').getByRole('button', { name: '刪除匯入檔並改回介面設定' }).click();
    await expect(p.getByText('已改回用介面設定「訓練」')).toBeVisible();
  }
  await p.goto('/');
  await p.waitForLoadState('networkidle').catch(() => undefined);

  await s.step('按左側選單的「建模管理」', sideNav(p).getByRole('link', { name: SIDE.training, exact: true }), 'click');
  const tabs = p.getByRole('navigation', { name: '建模管理分頁' });
  await s.step('點「訓練設定」分頁', tabs.getByRole('link', { name: '訓練設定' }), 'click');
  const mine = p.getByRole('checkbox', { name: '只看我建立的' });
  await mine.waitFor();
  if (await mine.isChecked()) await s.step('取消勾選「只看我建立的」', mine, 'click');
  await s.step(`按「${RUN_TREG}」的「各階段處理程式碼」`, p.getByRole('link', { name: `各階段處理程式碼「${RUN_TREG}」`, exact: true }).first(), 'click');
  const panel = p.getByRole('region', { name: `各階段處理程式碼「${RUN_TREG}」` });
  await expect(panel.getByRole('table', { name: '流程階段' })).toBeVisible();
  await s.step('在「訓練」按「檢視程式碼」', panel.getByRole('button', { name: '檢視程式碼「訓練」', exact: true }), 'click');
  const code = panel.getByLabel('train.py', { exact: true });
  await expect(code).toBeVisible();
  await s.step('顯示自動產生的 train.py，可直接編輯', code, undefined);
  const lines = (await code.inputValue()).split('\n');
  let at = 0;
  lines.forEach((l, i) => { if (/^(import |from \S+ import )/.test(l)) at = i + 1; });
  lines.splice(at, 0, `print("${MARK}")`);
  await s.step('在 import 下面加一行 print', code, { fill: lines.join('\n') }, { detail: `加入 print("${MARK}")。` });
  await s.step('按「檢查並套用」', panel.getByRole('button', { name: '套用「訓練」', exact: true }), 'click');
  const ok = panel.getByText('已套用「訓練」');
  await expect(ok).toBeVisible({ timeout: 60_000 });
  await s.step('顯示「已套用「訓練」」', ok, undefined);
  const row = panel.getByRole('table', { name: '流程階段' }).getByRole('row').filter({ has: p.getByRole('rowheader', { name: '訓練', exact: true }) });
  console.log(`[P06-11] ${flat(await row.innerText())}`);
  await s.step('「訓練」改為匯入檔控制、程式已修改', row, undefined);

  await s.step('點「訓練設定」分頁', tabs.getByRole('link', { name: '訓練設定' }), 'click');
  await mine.waitFor();
  if (await mine.isChecked()) await mine.uncheck();
  await s.step('在這份設定按「送出訓練」', p.getByRole('button', { name: `送出訓練「${RUN_TREG}」`, exact: true }), 'click');
  await expect(p).toHaveURL(/\/training\/runs\/\d+$/, { timeout: 60_000 });
  await s.wait('等待訓練完成', async () => {
    const final = await waitRun(p, 30);
    console.log(`[P06-11] ${final}`);
    expect(final).toContain('已完成');
  });
  await s.step('按「檢視訓練輸出」', p.getByRole('button', { name: '檢視訓練輸出' }), 'click');
  const log = p.getByLabel(/^訓練 #\d+ 的輸出$/);
  await expect(log).toContainText(MARK, { timeout: 30_000 });
  console.log(`[P06-11] 輸出：${(await log.innerText()).slice(0, 600)}`);
  await s.step('輸出裡有修改後程式印出的那一行', log, undefined);
  await s.finish();
});
