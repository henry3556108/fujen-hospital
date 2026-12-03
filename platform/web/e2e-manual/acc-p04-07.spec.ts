import { expect, test } from '@playwright/test';
import { SIDE, sideNav } from '../e2e-acceptance/helpers';
import { MANUAL, P_IMG, flat } from './acc-common-B';
import { startScenario } from './kit';

// 四-7（pi01）：在 ZZ素材_影像 用 Modality、Patient's Sex、Study Description、Study Date、Series Description 篩選並存成資料範圍。
// 資料範圍名稱加上執行時間（重跑不會撞名；舊的範圍留在自建專案內）。
test('P04-07 用 DICOM 欄位篩選專案影像', async ({ browser }) => {
  const s = await startScenario(browser, { id: 'P04-07', title: '用 DICOM 欄位篩選專案影像並存成資料範圍', role: 'pi01', manual: MANUAL, project: P_IMG });
  const p = s.page;
  const t = new Date().toLocaleString('sv-SE', { timeZone: 'Asia/Taipei' }).slice(5, 16).replace(/[-: ]/g, '');
  const SCOPE = `ZZ素材_胸部CT女性_${t}`;

  await s.step('按左側選單的「數據管理」', sideNav(p).getByRole('link', { name: SIDE.data, exact: true }), 'click');
  const filter = p.getByRole('form', { name: '篩選影像' });
  await expect(filter).toBeVisible();
  const toggle = filter.getByRole('button', { name: /展開/ });
  if (await toggle.count()) await s.step('按「篩選條件」右邊的「展開」', toggle, 'click');
  const summary = p.getByText(/^共 \d+ 筆影像/);
  await expect(summary).toBeVisible();
  const before = flat(await summary.innerText());
  console.log(`[P04-07] 篩選前：${before}`);
  await s.step('篩選條件有 5 個 DICOM 欄位', filter.locator('.rd-filter__grid'), undefined, {
    detail: 'Modality、Patient\'s Sex、Study Description、Study Date（起訖）、Series Description；滑鼠移到欄位名稱會顯示對應的 DICOM 欄位。',
  });
  await s.step('篩選前的影像筆數', summary, undefined);

  await s.step('「Modality」選 CT', filter.locator('#f-modality'), { select: 'CT' });
  await s.step('按「套用篩選」', filter.getByRole('button', { name: '套用篩選' }), 'click');
  await expect(summary).not.toHaveText(before);
  const afterCT = flat(await summary.innerText());
  console.log(`[P04-07] Modality=CT：${afterCT}`);
  await s.step('只剩 CT 的研究，筆數減少', summary, undefined);

  await s.step('「Patient\'s Sex」選女（F）', filter.locator('#f-sex'), { select: 'F' });
  await s.step('「Study Description」輸入 CHEST', filter.locator('#f-study-desc'), { fill: 'CHEST' });
  await s.step('「Study Date」起輸入 2026-11-01', filter.locator('#f-from'));
  await filter.locator('#f-from').fill('2026-11-01');
  await s.step('「Study Date」迄輸入 2026-11-10', filter.locator('#f-to'));
  await filter.locator('#f-to').fill('2026-11-10');
  await s.step('「Series Description」輸入 AXIAL', filter.locator('#f-series-desc'), { fill: 'AXIAL' });
  await s.step('按「套用篩選」', filter.getByRole('button', { name: '套用篩選' }), 'click');
  await expect(summary).not.toHaveText(afterCT);
  console.log(`[P04-07] 五個條件：${flat(await summary.innerText())}`);
  const table = p.getByRole('table', { name: '影像清單' });
  await expect(table).toContainText('ZZB0002');
  console.log(`[P04-07] 清單：${flat(await table.innerText()).slice(0, 400)}`);
  await s.step('五個條件同時成立的研究', table, undefined, { zoom: false });

  await s.step('按「儲存資料範圍」', filter.getByRole('button', { name: '儲存資料範圍' }), 'click');
  const save = p.getByRole('form', { name: '儲存資料範圍' });
  await s.step(`「資料範圍名稱」輸入 ${SCOPE}`, save.getByLabel('資料範圍名稱'), { fill: SCOPE });
  await s.step('按「儲存」', save.getByRole('button', { name: '儲存', exact: true }), 'click');
  const ok = p.getByText(`已儲存資料範圍「${SCOPE}」`);
  await expect(ok).toBeVisible();
  console.log(`[P04-07] ${flat(await ok.innerText())}`);
  await s.step('顯示「已儲存資料範圍」與筆數', ok, undefined);
  const scopeSel = filter.locator('#f-scope');
  await expect(scopeSel).toBeVisible();
  await s.step('篩選條件多了「資料範圍」可選', scopeSel, undefined, { detail: '標註時（影像標註的待處理清單）也可以選這個資料範圍。' });
  await s.finish();
});
