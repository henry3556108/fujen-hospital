import fs from 'node:fs';
import { expect, test } from '@playwright/test';
import { SIDE, sideNav } from '../e2e-acceptance/helpers';
import { EVIDENCE, MANUAL, P_TAB, TAB_DS, flat } from './acc-common-B';
import { selectStep } from './acc-common-A1R3';
import { collapseSelect, expandSelect } from './acc-common-A';
import { before } from './acc-common-A1R6';
import { startScenario } from './kit';

// 四-11（ra01）：「全部前處理方式」完整清單（分段截圖、前後重疊一列），抄成文字列表 T1；任選一個方法加入步驟。
test('P04-11 結構式資料前處理方式清單', async ({ browser }) => {
  test.setTimeout(10 * 60_000);
  const s = await startScenario(browser, { id: 'P04-11', title: '查看全部前處理方式並加入一個步驟', role: 'ra01', manual: MANUAL, project: P_TAB });
  const p = s.page;
  before(s, [
    '以 **ra01** 登入；頂端「目前專案」選 **ZZ素材_結構式**（請改成自己的專案；角色要有 Project 權限）。',
    '事前準備：結構式資料集 **ZZ素材_代謝風險** 已在四-5 上傳到這個專案（若尚未上傳，先做四-5）。',
  ]);
  // 鏡頭外：先讀出完整清單，放進「說明」段（手冊段落要在步驟之前）
  {
    await p.goto('/data/tabular');
    const l0 = p.getByRole('table', { name: '資料集列表' });
    await l0.getByRole('link', { name: `資料清洗 ${TAB_DS}`, exact: true }).click();
    await p.getByTestId('method-count').click();
    const t0 = p.getByRole('table', { name: '前處理方式清單' });
    await expect(t0).toBeVisible({ timeout: 60_000 });
    const cells = await t0.locator('tbody tr').evaluateAll((trs) => trs.map((tr) => [...tr.querySelectorAll('th,td')].map((c) => (c as HTMLElement).innerText.trim())));
    const n = cells.length;
    const byCat = new Map<string, string[]>();
    for (const c of cells) byCat.set(c[2], [...(byCat.get(c[2]) ?? []), c[0]]);
    s.section('說明', [
      `「全部前處理方式」共 ${n} 種，依分類列出如下（與下方截圖的「前處理方式清單」相同）：`,
      ...[...byCat].map(([cat, ms]) => `- ${cat}（${ms.length} 種）：${ms.join('、')}`),
    ].join('\n'));
    await p.goto('/');
  }
  await s.step('按左側選單的「數據管理」', sideNav(p).getByRole('link', { name: SIDE.data, exact: true }), 'click');
  await s.step('點上方分頁「結構式資料」', p.getByRole('navigation', { name: '數據管理分頁' }).getByRole('link', { name: '結構式資料', exact: true }), 'click');
  const list = p.getByRole('table', { name: '資料集列表' });
  await s.step(`在「${TAB_DS}」按「資料清洗」`, list.getByRole('link', { name: `資料清洗 ${TAB_DS}`, exact: true }), 'click');
  const summary = p.getByTestId('method-count');
  await expect(summary).toBeVisible({ timeout: 60_000 });
  const sumText = flat(await summary.innerText());
  console.log(`[P04-11] ${sumText}`);
  const nTotal = /共 (\d+) 種/.exec(sumText)?.[1] ?? '';
  await summary.evaluate((e) => e.scrollIntoView({ block: 'center' }));
  await s.step(`頁面最下方「全部前處理方式：共 ${nTotal} 種」`, summary, 'click', { detail: '這張卡片在資料清洗頁主欄最下方、整列寬度；括號內是各分類的數量，按一下展開完整清單。' });
  const table = p.getByRole('table', { name: '前處理方式清單' });
  await expect(table).toBeVisible();
  const rows = table.locator('tbody tr');
  const n = await rows.count();

  // T1：抄錄全部方法
  const cells = await rows.evaluateAll((trs) => trs.map((tr) => [...tr.querySelectorAll('th,td')].map((c) => (c as HTMLElement).innerText.trim())));
  fs.mkdirSync(`${EVIDENCE}/04`, { recursive: true });
  fs.writeFileSync(`${EVIDENCE}/04/p04-11_T1.md`, [
    '# 四-11 T1：結構式資料「全部前處理方式」清單（照畫面抄錄）',
    '',
    `來源：正式機 https://192.168.1.97 以 ra01 登入，專案「${P_TAB}」→ 數據管理 → 結構式資料 → 「${TAB_DS}」資料清洗 → 頁面最下方「全部前處理方式」展開的「前處理方式清單」表格，${new Date().toLocaleString('zh-TW', { timeZone: 'Asia/Taipei', hour12: false })} 由自動化腳本讀取表格文字（acc-p04-11.spec.ts）。對照截圖 p04-11_S1a～。`,
    '',
    `畫面摘要：${sumText}`,
    '',
    `**總數：${n} 種**`,
    '',
    '| # | 方法 | 代號 | 分類 | 適用欄位類型 |',
    '|---|---|---|---|---|',
    ...cells.map((c, i) => `| ${i + 1} | ${c.join(' | ')} |`),
    '',
  ].join('\n'));
  console.log(`[P04-11] 共 ${n} 列`);

  // 分段截圖：每段從上一段最後一列的下一列開始（不重疊）
  let i = 0;
  let prevLast = -1;
  // 頁尾加空白（只改畫面顯示），讓最後幾列也能捲到最上方，各段截圖不重疊
  await table.evaluate((e) => { (e as HTMLElement).style.marginBottom = '900px'; });
  for (let part = 0; part < 40 && i < n; part++) {
    await rows.nth(i).evaluate((e) => e.scrollIntoView({ block: 'start' }));
    await p.evaluate(() => window.scrollBy(0, -110));
    await p.waitForTimeout(300);
    const start = i;
    const [first, last] = await rows.evaluateAll((trs, start) => {
      let f = -1;
      let l = -1;
      trs.forEach((tr, k) => {
        const r = tr.getBoundingClientRect();
        if (r.top >= 63 && r.bottom <= window.innerHeight + 1) {
          if (f < 0) f = k;
          l = k;
        }
      });
      return [f, l];
    }, start);
    if (last <= prevLast) break;
    await s.note(first === last ? `清單第 ${first + 1} 種（共 ${n} 種）` : `清單第 ${first + 1}～${last + 1} 種（共 ${n} 種）`);
    prevLast = last;
    if (last >= n - 1) break;
    i = last + 1;
  }
  // 任選一個方法加入步驟
  await table.evaluate((e) => { (e as HTMLElement).style.marginBottom = ''; });
  await p.evaluate(() => window.scrollTo(0, 0));
  const form = p.getByRole('form', { name: '資料清洗' });
  const ftable = form.getByRole('table', { name: '欄位設定' });
  await s.step('在 glucose 這列按「加步驟」', ftable.getByRole('button', { name: '替 glucose 加前處理步驟' }), 'click');
  const add = p.getByRole('form', { name: '加入前處理步驟' });
  await expect(add).toBeVisible();
  const cat = add.locator('#step-category');
  const catOpts = await cat.locator('option').allInnerTexts();
  console.log(`[P04-11] 類別：${catOpts.join(' / ')}`);
  await expandSelect(cat);
  await s.step('「類別」下拉選單列出各分類', cat, undefined);
  await collapseSelect(cat);
  const want = catOpts.find((o) => o.includes('縮放')) ?? catOpts[1];
  await selectStep(s, `「類別」選 ${want.trim()}`, cat, { label: want });
  const method = add.locator('#step-method');
  const mOpts = (await method.locator('option').allInnerTexts()).map((t) => t.trim()).filter(Boolean);
  console.log(`[P04-11] 方法：${mOpts.join(' / ')}`);
  const pick = mOpts.find((o) => o.includes('對數')) ?? mOpts.find((o) => !o.includes('請選')) ?? mOpts[0];
  await selectStep(s, `「方法」選 ${pick}`, method, { label: pick });
  const g = add.getByRole('group', { name: /套用欄位/ }).getByRole('checkbox', { name: 'glucose', exact: true });
  if ((await g.count()) && !(await g.isChecked())) { await g.check(); await s.step('「套用欄位」勾選 glucose', g, undefined); }
  await s.step('按「加入步驟」', add.getByRole('button', { name: '加入步驟' }), 'click');
  const steps = p.getByRole('list', { name: '已加入的步驟' });
  await expect(steps).toContainText(pick.replace(/（.*$/, ''));
  await s.step('「前處理步驟」出現剛加入的步驟', steps, undefined, { detail: '按「儲存前處理步驟」才會存進資料集；本節只示範加入，未儲存。' });
  await s.finish();
});
