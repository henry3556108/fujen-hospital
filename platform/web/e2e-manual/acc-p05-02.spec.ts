import fs from 'node:fs';
import { expect, test, type Page } from '@playwright/test';
import { EVIDENCE, MANUAL, P_IMG, flat, openWorkbench, pageFetch, projectIdOf } from './acc-common-B';
import { IMPORT_DIR, prep } from './acc-common-A2R6';
import { startScenario } from './kit';

// 五-2（md01）：標註工作台的快捷鍵（「更多工具 → 快捷鍵」完整清單，逐一實測並寫成 T1）與標註評分。
// 用 ZZB0003；鏡頭前逐一按每個快捷鍵（每鍵一張圖）、Ctrl+S 存分類標註、標註評分；實測結果寫進 evidence/05/p05-02_T1.md。
type Row = { key: string; feature: string; expect: string; status: string; ok: boolean };

test('P05-02 快捷鍵與標註評分', async ({ browser }) => {
  test.setTimeout(15 * 60_000);
  const s = await startScenario(browser, { id: 'P05-02', title: '標註畫面的快捷鍵與標註評分', role: 'md01', manual: MANUAL, project: P_IMG });
  const p = s.page;
  prep(s, 'md01', P_IMG, [
    '本節用的影像是研究 **ZZB0003**（合成胸部 DICOM，6 張）。範例檔（隨手冊交付）：`範例檔/五-2/ZZB0003/`。',
    IMPORT_DIR('範例檔/五-2/ZZB0003', '這個研究'),
  ]);
  // 鏡頭外：刪掉上次重拍在 ZZB0003 用 Ctrl+S 存下的手動分類標註（只刪 md01 手動建立的分類），清單只留這次一筆
  {
    const pid = await projectIdOf(p, P_IMG);
    const studies = (await pageFetch(p, 'GET', `/api/projects/${pid}/labels/annotations?source=manual`)).body as { id: number; kind: string; created_by: string; study_instance_uid: string }[];
    const zz3 = (await pageFetch(p, 'GET', `/api/projects/${pid}/labels/annotations`)).body as { id: number; source: string; study_instance_uid: string; payload: { label?: string } }[];
    const uid = zz3.find((a) => a.id === 166)?.study_instance_uid; // #166：ZZB0003 匯入的診斷（abnormal）
    for (const a of studies.filter((x) => x.kind === 'classification' && x.created_by === 'md01' && uid && x.study_instance_uid === uid)) {
      console.log(`[P05-02] 鏡頭外刪除 ZZB0003 舊手動分類 #${a.id}：HTTP ${(await pageFetch(p, 'DELETE', `/api/projects/${pid}/labels/annotations/${a.id}`)).status}`);
    }
  }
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
  const listed = await table.locator('tbody tr').evaluateAll((trs) => trs.map((tr) => [...tr.querySelectorAll('td')].map((td, i) => {
    const kbd = [...td.querySelectorAll('kbd')].map((k) => (k as HTMLElement).innerText.trim());
    return i === 0 && kbd.length ? kbd.join('、') : (td as HTMLElement).innerText.replace(/\s+/g, ' ').trim();
  })));
  console.log(`[P05-02] 清單：${JSON.stringify(listed)}`);
  // 讓整張表落在畫面內（只捲動，不改內容）
  await table.evaluate((e) => e.scrollIntoView({ block: 'center' }));
  await s.step(`列出全部快捷鍵與動作（共 ${listed.length} 列）`, table, undefined, { zoom: false });
  await blur(p);
  await p.keyboard.press('Escape');
  await expect(menu).toBeHidden();

  // 逐一按鍵（每一鍵一張圖）
  const k = async (key: string, feature: string, expectText: string, caption: string, target?: import('@playwright/test').Locator, detail?: string) => {
    const ok = await press(key, feature, expectText);
    if (!ok) throw new Error(`${key} 結果不符：${flat(await status.innerText())}`);
    await s.step(caption, target ?? status, undefined, { zoom: !target, ...(detail ? { detail } : {}) });
  };
  const grid = p.getByTestId('viewport-grid');
  await k('h', '檢視工具：移動', '移動', '按「H」：上方顯示「檢視工具：移動」', undefined, '之後在影像上拖曳即可移動影像。');
  await k('z', '檢視工具：放大', '放大', '按「Z」：切換成「檢視工具：放大」');
  await k('w', '檢視工具：WW/WC', 'WW/WC', '按「W」：切換成「檢視工具：WW/WC」');
  await k('1', '套用預設器官數值：軟組織窗', '軟組織窗：WW 400、WC 40', '按「1」：軟組織窗 WW 400、WC 40');
  await k('2', '套用預設器官數值：肺窗', '肺窗：WW 1500', '按「2」：肺窗 WW 1500、WC -600');
  await k('3', '套用預設器官數值：骨窗', '骨窗：WW 1800、WC 400', '按「3」：骨窗 WW 1800、WC 400');
  await k('4', '套用預設器官數值：腦窗', '腦窗：WW 80、WC 40', '按「4」：腦窗 WW 80、WC 40');
  await k('5', '套用預設器官數值：腹部窗', '腹部窗：WW 350、WC 50', '按「5」：腹部窗 WW 350、WC 50');
  await k('r', '向右旋轉 90 度', '旋轉 90 度', '按「R」：影像向右旋轉 90 度', vp);
  await k('l', '向左旋轉 90 度', '旋轉 0 度', '按「L」：向左轉回 0 度', vp);
  await k('g', '切換排列', '排列 1×2', '按「G」：排列變成 1×2', grid);
  await k('g', '切換排列', '排列 2×2', '再按「G」：排列變成 2×2', grid);
  await k('g', '切換排列', '排列 1×1', '再按「G」：回到 1×1', grid);
  await k('ArrowDown', '下一張', '第 2 / 6 張', '按「↓」：下一張（第 2 / 6 張）');
  await k('ArrowUp', '上一張', '第 1 / 6 張', '按「↑」：上一張（第 1 / 6 張）');
  await k('i', '反相', '反相', '按「I」：影像反相（黑白顛倒）', vp);
  await k('i', '取消反相', '取消反相', '再按「I」：取消反相', vp);
  await k('r', '向右旋轉 90 度', '旋轉 90 度', '先按「R」旋轉，示範重設', vp);
  await k('Space', '重設檢視', '已重設檢視', '按空白鍵：重設檢視（旋轉歸 0）');
  await k('b', '標註工具：分割筆刷', '標註工具：影像分割', '按「B」：上方顯示「標註工具：影像分割」', undefined, '拿起影像分割的筆刷。');
  await k('Escape', '放下標註工具', '已放下標註工具', '按「Esc」：上方顯示「已放下標註工具」');
  await k('d', '標註工具：偵測畫框', '標註工具：物件偵測', '按「D」：上方顯示「標註工具：物件偵測」', undefined, '拿起物件偵測的畫框工具。');
  const field = p.getByRole('combobox', { name: '標籤' });
  await s.step('「標註類別」輸入 nodule', field, { fill: 'nodule' });
  await blur(p);
  const canvas = vp.locator('canvas').last();
  const bb = (await canvas.boundingBox())!;
  await p.mouse.move(bb.x + bb.width * 0.35, bb.y + bb.height * 0.35);
  await p.mouse.down();
  await p.mouse.move(bb.x + bb.width * 0.5, bb.y + bb.height * 0.5, { steps: 8 });
  await p.mouse.up();
  const drew = flat(await status.innerText());
  rows.push({ key: '（滑鼠畫框）', feature: 'Ctrl+Z 前置：畫一個框', expect: '新增框', status: drew, ok: drew.includes('新增框') });
  console.log(`[P05-02] 畫框 → ${drew}`);
  await s.step('在影像上拖曳畫出一個框', vp, undefined, { zoom: false });
  await k('Control+z', '復原上一步（畫框）', '已復原上一步', '按「Ctrl+Z」：復原，剛畫的框消失', vp);
  await k('Escape', '放下標註工具', '已放下標註工具', '按「Esc」放下偵測畫框');
  await k('c', '標註工具：分類', '標註工具：影像分類', '按「C」：上方顯示「標註工具：影像分類」', undefined, '切換成分類標註。');

  // Ctrl+S 存分類標註、評分
  await s.step('「標註類別」輸入 abnormal', field, { fill: 'abnormal' }, { detail: 'ZZB0003 匯入的診斷結果也是 abnormal，手動標註與它一致。' });
  let ok = true;
  await field.press('Control+s');
  try {
    await expect(status).toContainText('已儲存', { timeout: 15_000 });
  } catch {
    ok = false;
  }
  rows.push({ key: 'Ctrl+S', feature: '儲存目前的標註', expect: '已儲存', status: flat(await status.innerText()), ok });
  await s.step('按「Ctrl+S」：上方顯示已儲存', status, undefined, { detail: '輸入文字時 Ctrl 組合鍵仍有效；其他單鍵快捷鍵在輸入框內不觸發。' });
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
  s.section('說明', ['標註畫面「更多工具 → 快捷鍵」列出的快捷鍵（畫面原文）：', '', ...listed.map((r) => `- ${r[0]}：${r[1]}`), '', `上面每一個按鍵都已在步驟中實際按過，結果顯示在影像上方的狀態列。`].join('\n'));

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
