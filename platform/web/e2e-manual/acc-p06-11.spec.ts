import { expect, test } from '@playwright/test';
import { SIDE, sideNav } from '../e2e-acceptance/helpers';
import { C_PROJECT, MANUAL, RUN_TREG, cPage, flat, searchSetting, waitRun } from './acc-common-C';
import { startScenario } from './kit';
import { prep } from './acc-common-A2R6';

// 六-11（ca01）：在「各階段處理程式碼」修改「ZZ素材_結構式迴歸」的 train.py（加一行 print）並套用；
// 接著在「訓練設定」按「送出訓練」用修改後的程式訓練（結構式，CPU），訓練輸出出現這行。
const MARK = '[ZZ素材] 這次使用修改過的訓練程式';

test('P06-11 修改自動訓練產生的程式', async ({ browser }) => {
  test.setTimeout(40 * 60_000);
  const s = await startScenario(browser, { id: 'P06-11', title: '直接修改訓練程式', role: 'ca01', manual: MANUAL, project: C_PROJECT });
  const p = s.page;
  prep(s, 'ca01', C_PROJECT, [`本節修改六-7 建立的訓練設定「${RUN_TREG}」（結構式資料迴歸）的訓練程式，並用它送出一次訓練（結構式訓練用 CPU）。`]);
  // 鏡頭外（另開一個不錄影的瀏覽器分頁）：重跑時先把「訓練」改回介面設定
  {
    const u = await cPage(browser, 'ca01');
    const q = u.page;
    await sideNav(q).getByRole('link', { name: SIDE.training, exact: true }).click();
    await q.getByRole('navigation', { name: '建模管理分頁' }).getByRole('link', { name: '訓練設定' }).click();
    const m = q.getByRole('checkbox', { name: '只看我建立的' });
    await m.waitFor();
    if (await m.isChecked()) await m.uncheck();
    await q.getByRole('searchbox', { name: '搜尋設定' }).fill(RUN_TREG);
    await q.getByRole('link', { name: `各階段處理程式碼「${RUN_TREG}」`, exact: true }).first().click();
    await q.getByRole('table', { name: '流程階段' }).waitFor();
    const unlock = q.getByRole('button', { name: '改回用介面設定「訓練」', exact: true });
    if (await unlock.count()) {
      await unlock.click();
      await q.getByRole('dialog').getByRole('button', { name: '刪除匯入檔並改回介面設定' }).click();
      await expect(q.getByText('已改回用介面設定「訓練」')).toBeVisible();
    }
    await u.ctx.close();
  }

  await s.step('按左側選單的「建模管理」', sideNav(p).getByRole('link', { name: SIDE.training, exact: true }), 'click');
  const tabs = p.getByRole('navigation', { name: '建模管理分頁' });
  await s.step('點「訓練設定」分頁', tabs.getByRole('link', { name: '訓練設定' }), 'click');
  const mine = p.getByRole('checkbox', { name: '只看我建立的' });
  await mine.waitFor();
  if (await mine.isChecked()) await s.step('取消勾選「只看我建立的」', mine, 'click');
  await searchSetting(s, RUN_TREG);
  await s.step(`按「${RUN_TREG}」的「各階段處理程式碼」`, p.getByRole('link', { name: `各階段處理程式碼「${RUN_TREG}」`, exact: true }).first(), 'click');
  const panel = p.getByRole('region', { name: `各階段處理程式碼「${RUN_TREG}」` });
  await expect(panel.getByRole('table', { name: '流程階段' })).toBeVisible();
  await s.step('在「訓練」按「檢視程式碼」', panel.getByRole('button', { name: '檢視程式碼「訓練」', exact: true }), 'click');
  const codeDlg = p.getByRole('dialog', { name: '訓練程式碼' });
  await expect(codeDlg).toBeVisible();
  await p.waitForTimeout(400);
  const code = codeDlg.getByLabel('train.py', { exact: true });
  await expect(code).toBeVisible();
  await s.step('右側滑出面板，顯示自動產生的 train.py，可直接編輯', code, undefined);
  const lines = (await code.inputValue()).split('\n');
  let at = 0;
  lines.forEach((l, i) => { if (/^(import |from \S+ import )/.test(l)) at = i + 1; });
  lines.splice(at, 0, `print("${MARK}")`);
  await code.fill(lines.join('\n'));
  // 捲到新加的那一行並選取它，讓截圖看得到
  await code.evaluate((el, line) => {
    const t = el as HTMLTextAreaElement;
    const before = t.value.split('\n').slice(0, line).join('\n').length + (line ? 1 : 0);
    const len = t.value.split('\n')[line].length;
    t.focus();
    t.setSelectionRange(before, before + len);
    const lh = parseFloat(getComputedStyle(t).lineHeight) || 20;
    t.scrollTop = Math.max(0, lh * (line - 4));
    // textarea 依行數撐高，捲動的是面板本身：把新加的那一行捲到面板中間附近
    const body = t.closest('.ui-slideover__body') as HTMLElement | null;
    const pad = parseFloat(getComputedStyle(t).paddingTop) || 0;
    const y = t.getBoundingClientRect().top + pad + lh * line - t.scrollTop;
    if (body) body.scrollTop += y - body.getBoundingClientRect().top - body.clientHeight / 3;
    else t.scrollIntoView({ block: 'center' });
  }, at);
  await s.step('在 import 下面加入一行 print（反白處）', code, undefined, { detail: `加入 print("${MARK}")。` });
  await s.step('按面板下方的「檢查並套用」', codeDlg.getByRole('button', { name: '套用「訓練」', exact: true }), 'click', {
    detail: '平台先檢查程式；不符合時面板下方列出問題，設定不會改變。',
  });
  const ok = p.getByRole('status').filter({ hasText: '已套用「訓練」' }).first();
  await expect(ok).toBeVisible({ timeout: 60_000 });
  console.log(`[P06-11] ${flat(await ok.innerText())}`);
  await s.step('面板關閉，右上角顯示「已套用「訓練」…」', ok, undefined, { detail: '提示約 5 秒後自動消失。' });
  await expect(codeDlg).toBeHidden();
  const row = panel.getByRole('table', { name: '流程階段' }).getByRole('row').filter({ has: p.getByRole('rowheader', { name: '訓練', exact: true }) });
  console.log(`[P06-11] ${flat(await row.innerText())}`);
  await s.step('「訓練」改為匯入檔控制、程式已修改', row, undefined);

  // 用修改後的程式送出訓練
  await s.step('點「訓練設定」分頁', tabs.getByRole('link', { name: '訓練設定' }), 'click');
  await mine.waitFor();
  if (await mine.isChecked()) await mine.uncheck();
  await searchSetting(s, RUN_TREG);
  await s.step(`在「${RUN_TREG}」按「送出訓練」`, p.getByRole('button', { name: `送出訓練「${RUN_TREG}」`, exact: true }), 'click', {
    detail: '直接用這份設定送出訓練，「訓練」階段會執行剛修改的 train.py。',
  });
  await expect(p).toHaveURL(/\/training\/runs\/\d+$/, { timeout: 60_000 });
  const runId = /\/training\/runs\/(\d+)/.exec(p.url())![1];
  await s.wait('等待訓練完成', async () => {
    const final = await waitRun(p, 30);
    console.log(`[P06-11] 訓練 #${runId}：${final}`);
    expect(final).toContain('已完成');
  });
  await s.step('訓練完成', p.getByTestId('run-status'), undefined);
  await s.step('按「檢視訓練輸出」', p.getByRole('button', { name: '檢視訓練輸出' }), 'click');
  const log = p.getByLabel(/^訓練 #\d+ 的輸出$/);
  await expect(log).toContainText(MARK, { timeout: 30_000 });
  console.log(`[P06-11] 輸出：${(await log.innerText()).slice(0, 600)}`);
  // 捲到印出的那一行（面板本身捲動）
  await log.evaluate((el, mark) => {
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      const i = (n.textContent ?? '').indexOf(mark);
      if (i < 0) continue;
      const r = document.createRange();
      r.setStart(n, i);
      r.setEnd(n, i + mark.length);
      const body = el.closest('.ui-slideover__body') as HTMLElement | null;
      if (body) body.scrollTop += r.getBoundingClientRect().top - body.getBoundingClientRect().top - 160;
      else window.scrollBy(0, r.getBoundingClientRect().top - 200);
      return;
    }
  }, MARK);
  await s.step('右側滑出「訓練輸出」，看得到修改後程式印出的那一行', log, undefined, { zoom: false, detail: `輸出中出現「${MARK}」，表示這次訓練執行的是修改後的 train.py。` });
  await s.finish();
});
