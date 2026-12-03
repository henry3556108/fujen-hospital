import { expect, test } from '@playwright/test';
import { SIDE, sideNav } from '../e2e-acceptance/helpers';
import { C_DS, C_PROJECT, MANUAL, RUN_TCLS, flat, waitRun } from './acc-common-C';
import { startScenario } from './kit';

// 六-8（pi01）：資料集「資料清洗」存下前處理設定；「訓練設定」分頁存下的訓練設定（含超參數）；「套用」帶入；「送出訓練」直接執行。
const FEATS = ['age', 'bmi', 'sbp', 'sex'];

test('P06-08 儲存前處理與訓練設定、直接訓練', async ({ browser }) => {
  test.setTimeout(40 * 60_000);
  const s = await startScenario(browser, { id: 'P06-08', title: '儲存前處理與訓練設定並直接訓練', role: 'pi01', manual: MANUAL, project: C_PROJECT });
  const p = s.page;
  // 1. 資料集的前處理設定
  await s.step('按左側選單的「數據管理」', sideNav(p).getByRole('link', { name: SIDE.data, exact: true }), 'click');
  await s.step('點上方分頁「結構式資料」', p.getByRole('navigation', { name: '數據管理分頁' }).getByRole('link', { name: '結構式資料', exact: true }), 'click');
  const list = p.getByRole('table', { name: '資料集列表' });
  await expect(list.getByRole('link', { name: C_DS, exact: true })).toBeVisible({ timeout: 30_000 });
  await s.step(`點資料集「${C_DS}」`, list.getByRole('link', { name: C_DS, exact: true }), 'click');
  await s.step('點上方分頁「資料清洗」', p.getByRole('navigation', { name: '資料集分頁' }).getByRole('link', { name: '資料清洗', exact: true }), 'click');
  const fields = p.getByRole('table', { name: '欄位設定' });
  await expect(fields).toBeVisible({ timeout: 30_000 });
  await s.step('「Target」選 diagnosis', fields.getByRole('radio', { name: 'Target diagnosis' }), 'click');
  for (const c of await fields.locator('input[type=checkbox]:not([role=switch])').all()) {
    const n = await c.getAttribute('aria-label');
    if (n && (await c.isChecked()) && !FEATS.includes(n)) await c.uncheck();
  }
  for (const f of FEATS) {
    const box = fields.getByRole('checkbox', { name: f, exact: true });
    if (!(await box.isChecked())) await box.check();
  }
  await s.step(`「Feature」勾選 ${FEATS.join('、')}`, fields, undefined, { zoom: false });
  const sw = fields.getByRole('switch', { name: 'sex 當作類別' });
  if (!(await sw.isChecked())) await s.step('sex 打開「當作類別」', sw, 'click', { detail: '文字欄位 sex 會拆成 0／1 欄位（One Hot Encoding），成為前處理步驟。' });
  await s.step('按「儲存前處理步驟」', p.getByRole('button', { name: '儲存前處理步驟' }), 'click');
  const saved = p.getByRole('region', { name: '已儲存的前處理設定' });
  await expect(saved.getByTestId('saved-target')).toHaveText('diagnosis', { timeout: 30_000 });
  console.log(`[P06-08] 已儲存：${flat(await saved.innerText())}`);
  await s.step('「已儲存的前處理設定」列出 Target、Feature 與步驟', saved, undefined);

  // 2. 訓練設定
  await s.step('按左側選單的「建模管理」', sideNav(p).getByRole('link', { name: SIDE.training, exact: true }), 'click');
  const tabs = p.getByRole('navigation', { name: '建模管理分頁' });
  await s.step('點「訓練設定」分頁', tabs.getByRole('link', { name: '訓練設定' }), 'click');
  const mine = p.getByRole('checkbox', { name: '只看我建立的' });
  await mine.waitFor();
  if (await mine.isChecked()) await s.step('取消勾選「只看我建立的」', mine, 'click');
  const table = p.getByRole('table').filter({ hasText: '設定名稱' }).first();
  await expect(table).toContainText(RUN_TCLS);
  console.log(`[P06-08] 訓練設定：${flat(await table.innerText()).slice(0, 600)}`);
  await s.step('清單列出存下的訓練設定', table, undefined, { zoom: false, detail: '每次送出訓練時，設定（資料、前處理、演算法與超參數）都會一併存下。' });
  await s.step(`按「${RUN_TCLS}」的詳細設定`, p.getByRole('button', { name: `查看「${RUN_TCLS}」的詳細設定` }).first(), 'click');
  const adv = p.getByText('進階參數設定').first();
  if (await adv.count()) await adv.click();
  const side = p.locator('aside, [role=complementary]').filter({ hasText: RUN_TCLS }).last();
  console.log(`[P06-08] 詳細：${flat(await side.innerText()).slice(0, 600)}`);
  await s.step('右側列出這份設定的內容與超參數', side, undefined);

  // 3. 套用
  await s.step(`按「套用」`, p.getByRole('link', { name: `套用「${RUN_TCLS}」`, exact: true }).first(), 'click');
  const form = p.getByRole('form', { name: '確認並送出' });
  await expect(form).toBeVisible();
  const banner = p.getByText(`已套用訓練設定「${RUN_TCLS}」`);
  await expect(banner).toBeVisible();
  await s.step('上方顯示「已套用訓練設定」', banner, undefined);
  await s.step('Target、Feature、演算法都已帶入', form, undefined, { zoom: false });
  p.once('dialog', (d) => { console.log(`[確認視窗] ${d.message()}`); void d.accept(); });
  await s.step('這次不修改，按「取消」', form.getByRole('button', { name: '取消', exact: true }), 'click', { detail: '瀏覽器跳出確認視窗時按「確定」。' });
  await expect(p).toHaveURL(/\/training$/);

  // 4. 直接送出
  await s.step('點「訓練設定」分頁', tabs.getByRole('link', { name: '訓練設定' }), 'click');
  await mine.waitFor();
  if (await mine.isChecked()) await mine.uncheck();
  await s.step(`在「${RUN_TCLS}」按「送出訓練」`, p.getByRole('button', { name: `送出訓練「${RUN_TCLS}」`, exact: true }), 'click', {
    detail: '不必重新設定，直接用存下的設定執行自動訓練。',
  });
  await expect(p).toHaveURL(/\/training\/runs\/\d+$/, { timeout: 60_000 });
  await s.wait('等待訓練完成', async () => {
    const final = await waitRun(p, 30);
    console.log(`[P06-08] ${final}`);
    expect(final).toContain('已完成');
  });
  await s.step('訓練完成', p.getByTestId('run-status'), undefined);
  await s.finish();
});
