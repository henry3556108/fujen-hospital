import fs from 'node:fs';
import { expect, test, type Page } from '@playwright/test';
import { EVIDENCE, MANUAL, P_IMG, flat, openWorkbench } from './acc-common-B';
import { startScenario } from './kit';

// 五-2（md01）：標註工作台的快捷鍵（「更多工具 → 快捷鍵」完整清單，逐一實測並寫成 T1）與標註評分。
// 用 ZZB0003；鏡頭前示範幾個按鍵、Ctrl+S 存分類標註、標註評分；其餘按鍵在鏡頭外逐一按過，結果寫進 evidence/05/p05-02_T1.md。
type Row = { key: string; feature: string; expect: string; status: string; ok: boolean };

test('P05-02 快捷鍵與標註評分', async ({ browser }) => {
  test.setTimeout(10 * 60_000);
  const s = await startScenario(browser, { id: 'P05-02', title: '標註畫面的快捷鍵與標註評分', role: 'md01', manual: MANUAL, project: P_IMG });
  const p = s.page;
  const vp = await openWorkbench(s, 'ZZB0003');
  const status = p.getByTestId('workbench-status');
  const toolbar = p.getByRole('toolbar', { name: '檢視工具列' });
  const rows: Row[] = [];
  const blur = (pg: Page) => pg.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  async function press(key: string, feature: string, expectText: string) {
    await blur(p);
    await p.keyboard.press(key);
    let ok = true;
    try {
      await expect(status).toContainText(expectText, { timeout: 5000 });
    } catch {
      ok = false;
    }
    const st = flat(await status.innerText());
    rows.push({ key, feature, expect: expectText, status: st, ok });
    console.log(`[P05-02] ${key} → ${st}${ok ? '' : '（不符）'}`);
    return ok;
  }

  // 快捷鍵清單
  await s.step('按工具列右邊的「更多工具」', toolbar.getByRole('button', { name: /更多工具/ }), 'click');
  const menu = p.getByTestId('more-menu');
  const sum = menu.locator('summary', { hasText: '快捷鍵' });
  await s.step('按「快捷鍵」展開清單', sum, 'click');
  const table = menu.locator('details.hotkeys table');
  await expect(table).toBeVisible();
  const listed = await table.locator('tbody tr').evaluateAll((trs) => trs.map((tr) => [...tr.querySelectorAll('td')].map((td) => (td as HTMLElement).innerText.replace(/\s+/g, ' ').trim())));
  console.log(`[P05-02] 清單：${JSON.stringify(listed)}`);
  await s.step('列出全部快捷鍵與動作', table, undefined, { zoom: false });
  await p.keyboard.press('Escape');
  await expect(menu).toBeHidden();

  // 鏡頭前示範
  await press('2', '套用預設器官數值：肺窗', 'WW 1500');
  await s.step('按鍵盤「2」：套用肺窗，上方顯示 WW／WC', status, undefined, { detail: '1～5 依序是軟組織、肺、骨、腦、腹部窗。' });
  await press('r', '向右旋轉 90 度', '旋轉 90 度');
  await s.step('按「R」：向右旋轉 90 度', vp, undefined, { zoom: false });
  await press('g', '切換排列', '排列 1×2');
  await s.step('按「G」：切換排列（1×1 → 1×2 → 2×2）', p.getByTestId('viewport-grid'), undefined, { zoom: false });
  await press('ArrowDown', '下一張', '第 2 / 6 張');
  await s.step('按「↓」：下一張', status, undefined);
  await press('Space', '重設檢視', '已重設檢視');
  await s.step('按空白鍵：重設檢視', status, undefined);

  // 鏡頭外：其餘按鍵逐一實測
  // 空白鍵「重設檢視」同時把排列與旋轉歸回 1×1、0 度
  await press('g', '切換排列', '排列 1×2');
  await press('g', '切換排列', '排列 2×2');
  await press('g', '切換排列', '排列 1×1');
  await press('ArrowUp', '上一張', '第 1 / 6 張');
  await press('h', '檢視工具：移動', '移動');
  await press('z', '檢視工具：放大', '放大');
  await press('w', '檢視工具：WW/WC', 'WW/WC');
  await press('1', '套用預設器官數值：軟組織窗', '軟組織窗：WW 400、WC 40');
  await press('3', '套用預設器官數值：骨窗', '骨窗：WW 1800、WC 400');
  await press('4', '套用預設器官數值：腦窗', '腦窗：WW 80、WC 40');
  await press('5', '套用預設器官數值：腹部窗', '腹部窗：WW 350、WC 50');
  await press('l', '向左旋轉 90 度（由 0 度）', '旋轉 270 度');
  await press('r', '向右旋轉 90 度（轉回）', '旋轉 0 度');
  await press('i', '反相', '反相');
  await press('i', '取消反相', '取消反相');
  await press('b', '標註工具：分割筆刷', '影像分割');
  await press('Escape', '放下標註工具', '已放下標註工具');
  await press('d', '標註工具：偵測畫框', '物件偵測');
  // Ctrl+Z：先畫一個框再復原
  await p.getByRole('combobox', { name: '標籤' }).fill('nodule');
  await blur(p);
  const canvas = vp.locator('canvas').last();
  const bb = (await canvas.boundingBox())!;
  await p.mouse.move(bb.x + bb.width * 0.35, bb.y + bb.height * 0.35);
  await p.mouse.down();
  await p.mouse.move(bb.x + bb.width * 0.5, bb.y + bb.height * 0.5, { steps: 8 });
  await p.mouse.up();
  const drew = flat(await status.innerText());
  rows.push({ key: '（滑鼠畫框）', feature: 'Ctrl+Z 前置：畫一個框', expect: '新增框', status: drew, ok: drew.includes('新增框') });
  await press('Control+z', '復原上一步（畫框）', '已復原上一步');
  await press('Escape', '放下標註工具', '已放下標註工具');
  await press('c', '標註工具：分類', '分類');

  // 鏡頭前：Ctrl+S 存分類標註、評分
  const field = p.getByRole('combobox', { name: '標籤' });
  await s.step('「標註類別」輸入 normal', field, { fill: 'normal' });
  await s.step('按「Ctrl+S」儲存', field, { press: 'Control+s' }, { detail: '輸入文字時 Ctrl 組合鍵仍有效；其他單鍵快捷鍵在輸入框內不觸發。' });
  let ok = true;
  try {
    await expect(status).toContainText('已儲存', { timeout: 15_000 });
  } catch {
    ok = false;
  }
  rows.push({ key: 'Ctrl+S', feature: '儲存目前的標註', expect: '已儲存', status: flat(await status.innerText()), ok });
  await s.step('上方顯示已儲存', status, undefined);
  const rating = p.getByRole('group', { name: /的標註評分$/ });
  await expect(rating).toBeVisible({ timeout: 15_000 });
  await s.step('「標註評分」按 4 分', rating.getByRole('button', { name: '4 分' }), 'click', {
    detail: '評分（1–5 分）表示這筆標註有多確定，儲存後才能評分；再按一次同一分數可取消。',
  });
  await expect(rating.getByRole('button', { name: '4 分' })).toHaveAttribute('aria-pressed', 'true');
  await s.step('4 分已選取', rating, undefined);
  const list = p.getByRole('table', { name: '標註清單' });
  if (await list.count()) {
    await list.scrollIntoViewIfNeeded();
    console.log(`[P05-02] 標註清單：${flat(await list.innerText()).slice(0, 300)}`);
    await s.step('「標註清單」這筆標註顯示評分', list, undefined, { zoom: false });
  }

  // T1
  const keyName = (k: string) => k.replace('Control+', 'Ctrl+').replace('ArrowDown', '↓').replace('ArrowUp', '↑').replace('Space', '空白鍵').toUpperCase().replace('CTRL+', 'Ctrl+').replace('ESCAPE', 'Esc').replace('空白鍵', '空白鍵');
  fs.mkdirSync(`${EVIDENCE}/05`, { recursive: true });
  fs.writeFileSync(`${EVIDENCE}/05/p05-02_T1.md`, [
    '# 五-2 T1：標註工作台快捷鍵清單與實測結果',
    '',
    `來源：正式機 https://192.168.1.97，md01 登入專案「${P_IMG}」，研究 ZZB0003 的影像標註工作台。清單取自「更多工具 → 快捷鍵」（畫面原文）；實測由自動化腳本 acc-p05-02.spec.ts 逐一按鍵，記錄畫面上方狀態列（workbench-status）的文字。${new Date().toLocaleString('zh-TW', { timeZone: 'Asia/Taipei', hour12: false })}。`,
    '',
    '## 畫面上的快捷鍵清單（共 ' + listed.length + ' 列）',
    '',
    '| 按鍵 | 動作 |',
    '|---|---|',
    ...listed.map((r) => `| ${r[0]} | ${r[1]} |`),
    '',
    `## 逐一實測（${rows.length} 次，符合 ${rows.filter((r) => r.ok).length} 次）`,
    '',
    '| # | 按鍵 | 測試的功能 | 預期狀態列含 | 實際狀態列 | 結果 |',
    '|---|---|---|---|---|---|',
    ...rows.map((r, i) => `| ${i + 1} | ${keyName(r.key)} | ${r.feature} | ${r.expect} | ${r.status} | ${r.ok ? '符合' : '不符'} |`),
    '',
  ].join('\n'));
  await s.finish();
});
