import path from 'node:path';
import { expect, test } from '@playwright/test';
import { C_DICOM, C_PROJECT, DEPLOY_TITLE, MANUAL, evidPath, flat, modelTabs } from './acc-common-C';
import { CLS_MODEL, openModelB } from './acc-common-B2';
import { uploadStep } from './acc-common-BR3';
import { startScenario } from './kit';
import { before as beforeR6, sample } from './acc-common-BR6';

// 七-9（pi01）：「模型部署」分頁「已部署的模型」→「推論紀錄「X」」→「「X」的推論紀錄」（七-8 的線上推論與 user01 的程式呼叫）；
// 再送一次「線上推論測試」→「重新整理」看到新紀錄 →「下載 #N」。同樣的紀錄也在「推論服務歷史紀錄」（方式「程式呼叫」）。
const FILE = path.join(C_DICOM, 'study_0020/series_001/IM0003.dcm');

test('P07-09 部署後的推論紀錄', async ({ browser }) => {
  test.setTimeout(10 * 60_000);
  const s = await startScenario(browser, { id: 'P07-09', title: '部署後的推論紀錄', role: 'pi01', manual: MANUAL, project: C_PROJECT });
  const p = s.page;
  beforeR6(s, { user: 'pi01', project: C_PROJECT, prep: ['先完成七-8（模型已部署為「ZZ素材_胸部影像分類」，並做過線上推論測試或程式呼叫）。'], files: [sample('七-9', 'IM0003.dcm')] });
  await openModelB(s, CLS_MODEL);
  await s.step('點「模型部署」分頁', modelTabs(p).getByRole('link', { name: '模型部署', exact: true }), 'click');
  const list = p.getByRole('table', { name: '已部署的模型' });
  await expect(list).toBeVisible({ timeout: 30_000 });
  await s.step(`在「已部署的模型」按「推論紀錄「${DEPLOY_TITLE}」」`, list.getByRole('button', { name: `推論紀錄「${DEPLOY_TITLE}」`, exact: true }), 'click');
  const box = p.getByRole('region', { name: `「${DEPLOY_TITLE}」的推論紀錄` });
  const rows = box.getByRole('table', { name: `「${DEPLOY_TITLE}」的推論紀錄清單` }).locator('tbody tr');
  await expect(rows.first()).toBeVisible({ timeout: 30_000 });
  const before = await rows.count();
  console.log(`[P07-09] 紀錄（${before} 筆）：${flat(await box.innerText()).slice(0, 800)}`);
  await s.step('「線上推論測試」下方打開推論紀錄，列出經部署端點的每次呼叫', box, undefined, {
    zoom: false,
    detail: '每筆列出編號、呼叫帳號、筆數、結果與時間；七-8 的線上推論測試（pi01）與 user01 的 RESTful、gRPC 程式呼叫都在這裡。',
  });

  // 再呼叫一次，按「重新整理」看到新紀錄
  const call = p.getByRole('form', { name: '線上推論測試' });
  await uploadStep(s, '「線上推論測試」按「選擇檔案」選一張影像', call.getByRole('button', { name: '選擇檔案' }), FILE, { detail: '選範例檔 `範例檔/七-9/IM0003.dcm`。' });
  await s.step('按「送出線上推論測試」', call.getByRole('button', { name: /^送出線上推論測試/ }), 'click');
  const reply = call.getByText(/^呼叫成功（推論紀錄 #\d+）。/);
  await s.wait('等待呼叫結果', () => expect(reply).toBeVisible({ timeout: 120_000 }), { manual: false });
  const newId = /#(\d+)/.exec(await reply.innerText())![1];
  console.log(`[P07-09] 新紀錄 #${newId}`);
  await s.step(`顯示「呼叫成功（推論紀錄 #${newId}）」`, reply, undefined, { detail: '編號每次推論遞增，以實際畫面為準。' });
  const newRow = rows.filter({ has: p.getByRole('cell', { name: `#${newId}`, exact: true }) });
  await expect(newRow).toBeVisible({ timeout: 30_000 });
  console.log(`[P07-09] 新列：${flat(await newRow.innerText())}`);
  await s.step(`下方推論紀錄自動更新，多了 #${newId}`, newRow, undefined, { detail: '測試成功後推論紀錄會自動重新整理；要手動更新時按推論紀錄上的「重新整理」。' });

  const dl = p.waitForEvent('download');
  await s.step(`按「下載 #${newId}」`, newRow.getByRole('button', { name: `下載 #${newId}`, exact: true }), 'click', { detail: `結果檔 inference-${newId}.json 下載到電腦（內容格式同七-2）。` });
  const d = await dl;
  const file = evidPath('07', `p07-09_F1-${d.suggestedFilename()}`);
  await d.saveAs(file);
  console.log(`[P07-09] 下載：${file}`);

  // 個別觀看：模型的「推論服務歷史紀錄」按「檢視」
  await s.step('點「推論服務歷史紀錄」分頁', modelTabs(p).getByRole('link', { name: '推論服務歷史紀錄' }), 'click');
  const hist = p.getByRole('table', { name: '推論服務歷史紀錄' });
  const hrow = hist.locator('tbody tr').filter({ has: p.getByRole('cell', { name: `#${newId}`, exact: true }) });
  await expect(hrow).toBeVisible({ timeout: 30_000 });
  console.log(`[P07-09] 歷史列：${flat(await hrow.innerText())}`);
  await s.step(`#${newId} 也列在這裡，方式「程式呼叫」`, hrow, undefined, { detail: '部署後經端點的每次呼叫（含線上推論測試）都記在模型的推論服務歷史紀錄，和部署的「推論紀錄」是同一批紀錄。' });
  await s.step(`按 #${newId} 的「檢視」`, hrow.getByRole('button', { name: `檢視 #${newId}`, exact: true }), 'click');
  const sec = p.getByRole('dialog', { name: `推論結果 #${newId}` });
  const title = sec.getByRole('heading', { name: new RegExp(`^預測結果 #${newId}`) });
  await expect(title).toBeVisible({ timeout: 30_000 });
  await p.waitForTimeout(400);
  console.log(`[P07-09] 檢視：${flat(await sec.innerText()).slice(0, 300)}`);
  await s.step(`右側滑出面板，顯示 #${newId} 的推論結果`, sec, undefined, { zoom: false, detail: '看完按面板右上角「✕」關閉。' });
  await s.finish();
});
