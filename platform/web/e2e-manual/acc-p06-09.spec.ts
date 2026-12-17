import { expect, test } from '@playwright/test';
import { SIDE, sideNav } from '../e2e-acceptance/helpers';
import { C_PROJECT, MANUAL, RUN_CLS, evidPath, flat, searchSetting } from './acc-common-C';
import { startScenario } from './kit';
import { prep } from './acc-common-A2R6';

// 六-9（ca01）：「各階段處理程式碼」頁（五個階段、各自的 Python 與設定檔），下載整個流程（專案包）zip。
test('P06-09 各階段程式碼與專案包', async ({ browser }) => {
  const s = await startScenario(browser, { id: 'P06-09', title: '各階段處理程式碼與專案包', role: 'ca01', manual: MANUAL, project: C_PROJECT });
  const p = s.page;
  prep(s, 'ca01', C_PROJECT, [`本節查看訓練設定「${RUN_CLS}」（六-4 開始前有說明）的各階段程式碼；只查看與下載，不修改。`]);
  await s.step('按左側選單的「建模管理」', sideNav(p).getByRole('link', { name: SIDE.training, exact: true }), 'click');
  const tabs = p.getByRole('navigation', { name: '建模管理分頁' });
  await s.step('點「訓練設定」分頁', tabs.getByRole('link', { name: '訓練設定' }), 'click');
  const mine = p.getByRole('checkbox', { name: '只看我建立的' });
  await mine.waitFor();
  if (await mine.isChecked()) await s.step('取消勾選「只看我建立的」', mine, 'click');
  await searchSetting(s, RUN_CLS);
  await s.step(`按「${RUN_CLS}」的「各階段處理程式碼」`, p.getByRole('link', { name: `各階段處理程式碼「${RUN_CLS}」`, exact: true }).first(), 'click');
  const panel = p.getByRole('region', { name: `各階段處理程式碼「${RUN_CLS}」` });
  const stages = panel.getByRole('table', { name: '流程階段' });
  await expect(stages).toBeVisible();
  console.log(`[P06-09] 階段：${flat(await stages.innerText())}`);
  await s.step('列出五個階段與目前由誰控制', stages, undefined, {
    zoom: false,
    detail: '資料匯入、標註、資料清理與前處理、訓練、模型匯出與部署五個階段都是在網頁上點選設定完成（「目前由誰控制」顯示「介面設定」），不需要寫程式；平台把每個階段存成設定檔與 Python 程式。',
  });
  await s.step('在「訓練」按「檢視程式碼」', panel.getByRole('button', { name: '檢視程式碼「訓練」', exact: true }), 'click');
  const codeDlg = p.getByRole('dialog', { name: '訓練程式碼' });
  await expect(codeDlg).toBeVisible();
  await p.waitForTimeout(400);
  const code = codeDlg.getByLabel('train.py', { exact: true });
  await expect(code).toBeVisible();
  await s.step('右側滑出面板，顯示訓練階段的 train.py', code, undefined, { detail: '面板上方的 train.json 是這個階段的設定值，下方 train.py 是程式。' });
  const dlStage = p.waitForEvent('download', { timeout: 60_000 });
  await s.step('按面板下方的「下載 Python 與設定檔」', codeDlg.getByRole('button', { name: /下載 Python 與設定檔/ }).first(), 'click');
  const st = await dlStage;
  await st.saveAs(evidPath('06', `p06-09_F2-${st.suggestedFilename()}`));
  console.log(`[P06-09] 階段檔：${st.suggestedFilename()}`);
  await s.note('訓練階段的程式與設定檔下載到電腦', { detail: `檔名「${st.suggestedFilename()}」（設定名稱-階段.zip）。` });
  await s.step('按面板下方的「不套用，關閉」', codeDlg.getByRole('button', { name: '不套用，關閉', exact: true }), 'click', {
    detail: '只查看、沒有修改，不必套用。面板開著時點不到後面的按鈕，要先關掉。',
  });
  await expect(codeDlg).toBeHidden();
  const dl = p.waitForEvent('download', { timeout: 120_000 });
  await s.step('按「下載整個流程（專案包）」', panel.getByRole('button', { name: '下載整個流程（專案包）', exact: true }), 'click', {
    detail: '專案包是一個 zip，內含五個階段的設定與 Python 程式、README.md 與 run_all.py。',
  });
  const d = await dl;
  const file = evidPath('06', `p06-09_F1-${d.suggestedFilename()}`);
  await d.saveAs(file);
  console.log(`[P06-09] 專案包：${file}`);
  await s.note('專案包下載到電腦', { detail: `檔名例如「${d.suggestedFilename()}」（專案名稱-設定名稱-flow-下載日期.zip，日期是台灣日期）。` });
  await s.finish();
});
