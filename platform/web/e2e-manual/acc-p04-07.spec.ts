import { expect, test } from '@playwright/test';
import { SIDE, sideNav } from '../e2e-acceptance/helpers';
import { MANUAL, P_IMG, flat } from './acc-common-B';
import { fillStep, selectStep } from './acc-common-A1R3';
import { before as startNote } from './acc-common-A1R6';
import { startScenario } from './kit';

// 四-7（pi01）：在 ZZ素材_影像 用 Modality、Patient's Sex、Study Description、Study Date、Series Description 各單獨篩選 1 次（附件冊），再 5 個一起篩選並存成資料範圍。
// 資料範圍名稱加上執行時間（重跑不會撞名；舊的範圍留在自建專案內）。
test('P04-07 用 DICOM 欄位篩選專案影像', async ({ browser }) => {
  const s = await startScenario(browser, { id: 'P04-07', title: '用 DICOM 欄位篩選專案影像並存成資料範圍', role: 'pi01', manual: MANUAL, project: P_IMG });
  const p = s.page;
  startNote(s, [
    '以 **pi01** 登入；頂端「目前專案」選 **ZZ素材_影像**（請改成自己的影像專案）。',
    '本節的筆數依專案內現有影像而定（本例專案已有四-1、四-4 等節匯入的合成影像），以實際畫面為準。',
  ]);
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
  await s.step('篩選前的影像筆數', summary, undefined, { detail: '筆數以實際畫面為準；以下各條件篩選後的筆數同樣依專案內現有影像而定。' });

  // 附件冊：5 個欄位各單獨篩選 1 次，再 5 個一起
  const clearBtn = filter.getByRole('button', { name: '清除篩選' });
  const apply = filter.getByRole('button', { name: '套用篩選' });
  const singles: { name: string; set: (cap: string) => Promise<void> }[] = [
    { name: 'Modality＝CT', set: (cap) => selectStep(s, `${cap}「Modality」選 CT`, filter.locator('#f-modality'), 'CT') },
    { name: 'Patient\'s Sex＝女（F）', set: (cap) => selectStep(s, `${cap}「Patient's Sex」選女（F）`, filter.locator('#f-sex'), 'F') },
    { name: 'Study Description 含 CHEST', set: (cap) => fillStep(s, `${cap}「Study Description」輸入 CHEST`, filter.locator('#f-study-desc'), 'CHEST') },
    {
      name: 'Study Date 2026-11-01～2026-11-10',
      set: async (cap) => {
        await filter.locator('#f-from').fill('2026-11-01');
        await filter.locator('#f-to').fill('2026-11-10');
        await s.step(`${cap}「Study Date」起訖輸入 2026-11-01、2026-11-10`, filter.locator('#f-from').locator('xpath=ancestor::div[contains(@class,"field")][1]'));
      },
    },
    { name: 'Series Description 含 AXIAL', set: (cap) => fillStep(s, `${cap}「Series Description」輸入 AXIAL`, filter.locator('#f-series-desc'), 'AXIAL') },
  ];
  const counts: string[] = [];
  for (const [k, f] of singles.entries()) {
    if (k > 0) {
      if (k === 1) await s.step('按「清除篩選」，回到全部影像', clearBtn, 'click');
      else await clearBtn.click();
      await expect(summary).toHaveText(before);
    }
    await f.set(k > 1 ? '（已清除篩選）' : '');
    await s.step('按「套用篩選」', apply, 'click');
    await p.waitForLoadState('networkidle').catch(() => undefined);
    await p.waitForTimeout(800);
    const t = flat(await summary.innerText());
    counts.push(`${f.name}：${t}`);
    console.log(`[P04-07] 單獨 ${f.name}：${t}`);
    await s.step(`只用 ${f.name} 篩選後的筆數`, summary, undefined, { detail: `篩選前「${before}」，篩選後「${t}」。` });
  }

  // 五個條件一起
  await clearBtn.click();
  await expect(summary).toHaveText(before);
  await filter.locator('#f-modality').selectOption('CT');
  await filter.locator('#f-sex').selectOption('F');
  await filter.locator('#f-study-desc').fill('CHEST');
  await filter.locator('#f-from').fill('2026-11-01');
  await filter.locator('#f-to').fill('2026-11-10');
  await filter.locator('#f-series-desc').fill('AXIAL');
  await s.step('（已清除篩選）五個欄位一起填入上面的條件', filter.locator('.rd-filter__grid'), undefined, { zoom: false });
  await s.step('按「套用篩選」', apply, 'click');
  await expect(summary).not.toHaveText(before);
  console.log(`[P04-07] 五個條件：${flat(await summary.innerText())}`);
  const table = p.getByRole('table', { name: '影像清單' });
  await expect(table).toContainText('ZZB0002');
  console.log(`[P04-07] 清單：${flat(await table.innerText()).slice(0, 400)}`);
  await s.step('五個條件同時成立的研究', table, undefined, { zoom: false, detail: `各欄位單獨篩選的結果：${counts.join('；')}。` });

  await s.step('按「儲存資料範圍」', filter.getByRole('button', { name: '儲存資料範圍' }), 'click');
  const save = p.getByRole('form', { name: '儲存資料範圍' });
  await fillStep(s, `「資料範圍名稱」輸入 ${SCOPE}`, save.getByLabel('資料範圍名稱'), SCOPE);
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
