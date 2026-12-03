import { expect, test } from '@playwright/test';
import { C_PROJECT, MANUAL, RUN_CLS, RUN_TCLS, evidPath, flat, openDownload } from './acc-common-C';
import { startScenario } from './kit';

// 七-7（ca01）：「Python 載入範例」與「依賴套件版本」（H5、PKL 各一），下載依賴清單（給 evidence/07 的乾淨環境安裝用）。
test('P07-07 Python 載入範例與依賴套件', async ({ browser }) => {
  const s = await startScenario(browser, { id: 'P07-07', title: '在其他系統用 Python 載入模型', role: 'ca01', manual: MANUAL, project: C_PROJECT });
  const p = s.page;
  for (const [name, tag] of [[RUN_CLS, 'h5'], [RUN_TCLS, 'pkl']]) {
    await openDownload(s, name);
    const card = p.locator('section, .ui-card').filter({ has: p.getByRole('heading', { name: '依賴套件版本' }) }).last();
    await card.scrollIntoViewIfNeeded();
    console.log(`[P07-07] ${tag}：${flat(await card.innerText())}`);
    await s.step(`「Python 載入範例」與「依賴套件版本」（${tag}）`, card, undefined, { zoom: false });
    const dl = p.waitForEvent('download');
    await s.step('按「下載依賴清單」', card.getByRole('button', { name: '下載依賴清單' }), 'click');
    await (await dl).saveAs(evidPath('07', `p07-07_F-requirements-${tag}.txt`));
    const ex = p.waitForEvent('download');
    await s.step('按「下載範例與環境說明」', p.getByRole('button', { name: '下載範例與環境說明' }), 'click');
    const d = await ex;
    await d.saveAs(evidPath('07', `p07-07_F-使用說明-${tag}.txt`));
    await expect(p.getByRole('region', { name: '下載模型檔' })).toBeVisible();
  }
  await s.finish();
});
