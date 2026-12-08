import { expect, test } from '@playwright/test';
import { C_PROJECT, MANUAL, evidPath, flat, modelTabs } from './acc-common-C';
import { CLS_MODEL, TCLS_MODEL, openModelB } from './acc-common-B2';
import { startScenario } from './kit';
import { before, sample } from './acc-common-BR6';

// 七-7（ca01）：「Python 載入範例」與「依賴套件版本」（H5、PKL 各一），下載依賴清單（給 evidence/07 的乾淨環境安裝用）。
test('P07-07 Python 載入範例與依賴套件', async ({ browser }) => {
  const s = await startScenario(browser, { id: 'P07-07', title: '在其他系統用 Python 載入模型', role: 'ca01', manual: MANUAL, project: C_PROJECT });
  const p = s.page;
  before(s, { user: 'ca01', project: C_PROJECT, prep: ['要載入的兩個模型檔（.h5、.pkl）在七-5／七-6 下載；在其他電腦載入時另需 Python 3.12 與 uv（下方「在其他 Python 環境載入模型並預測」）。'], files: [sample('七-7', 'load_models.py'), sample('七-7', 'cohort_02.csv')] });
  for (const [name, tag] of [[CLS_MODEL, 'h5'], [TCLS_MODEL, 'pkl']]) {
    await openModelB(s, name);
    await s.step('點「模型部署」分頁', modelTabs(p).getByRole('link', { name: '模型部署', exact: true }), 'click');
    await s.step('點「模型下載」', p.getByRole('navigation', { name: '模型部署分頁' }).getByRole('link', { name: '模型下載' }), 'click');
    await expect(p.getByRole('region', { name: '下載模型檔' })).toBeVisible();
    const card = p.locator('section, .ui-card').filter({ has: p.getByRole('heading', { name: '依賴套件版本' }) }).last();
    await card.scrollIntoViewIfNeeded();
    console.log(`[P07-07] ${tag}：${flat(await card.innerText())}`);
    await s.step(`「Python 載入範例」與「依賴套件版本」（${tag}）`, card, undefined, { zoom: false });
    const req = card.locator('pre, code').filter({ hasText: /==/ }).last();
    console.log(`[P07-07] requirements（${tag}）：\n${await req.innerText()}`);
    await s.step(`「依賴套件版本」的內容（${tag}）`, req, undefined, {
      detail: '開頭「#」的行是註解（說明訓練環境與安裝方式），其餘每行是「套件==版本」，可直接用 pip 安裝。',
    });
    const dl = p.waitForEvent('download');
    await s.step('按「下載依賴清單」', card.getByRole('button', { name: '下載依賴清單' }), 'click', {
      detail: tag === 'h5'
        ? '下載的檔名是 requirements.txt，請改名為 requirements-h5.txt（下方指令用這個名稱）。下一個模型的依賴清單檔名也是 requirements.txt，下載到同一資料夾會蓋掉這一份，所以要先改名。'
        : '下載的檔名也是 requirements.txt，請改名為 requirements-pkl.txt（下方指令用這個名稱）。',
    });
    await (await dl).saveAs(evidPath('07', `p07-07_F-requirements-${tag}.txt`));
    const ex = p.waitForEvent('download');
    await s.step('按「下載範例與環境說明」', p.getByRole('button', { name: '下載範例與環境說明' }), 'click');
    const d = await ex;
    await d.saveAs(evidPath('07', `p07-07_F-使用說明-${tag}.txt`));
    await expect(p.getByRole('region', { name: '下載模型檔' })).toBeVisible();
  }
  await s.finish();
});
