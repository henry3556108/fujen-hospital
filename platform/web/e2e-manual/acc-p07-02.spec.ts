import fs from 'node:fs';
import { expect, test } from '@playwright/test';
import { C_PROJECT, MANUAL, evidPath, flat, modelTabs } from './acc-common-C';
import { CLS_MODEL, DET_MODEL, SMALL_DATA_NOTE, openModelB } from './acc-common-B2';
import { startScenario } from './kit';
import { before } from './acc-common-BR6';

// 七-2（md01）：模型各自的「推論服務歷史紀錄」：影像分類模型有多筆紀錄 → 檢視一筆 → 下載結果檔（內容另存 C1）；
// 再打開物件偵測模型，它的歷史紀錄是另一份清單。
test('P07-02 推論服務歷史紀錄', async ({ browser }) => {
  test.setTimeout(10 * 60_000);
  const s = await startScenario(browser, { id: 'P07-02', title: '推論服務歷史紀錄', role: 'md01', manual: MANUAL, project: C_PROJECT });
  const p = s.page;
  before(s, { user: 'md01', project: C_PROJECT, prep: ['先做過七-1（或任何一次推論），清單才有紀錄。'] });
  const hist = p.getByRole('table', { name: '推論服務歷史紀錄' });
  await openModelB(s, CLS_MODEL);
  await s.step('點「推論服務歷史紀錄」分頁', modelTabs(p).getByRole('link', { name: '推論服務歷史紀錄' }), 'click');
  await expect(hist.locator('tbody tr').nth(1)).toBeVisible({ timeout: 30_000 });
  const n1 = await hist.locator('tbody tr').count();
  console.log(`[P07-02] ${CLS_MODEL} 紀錄 ${n1} 筆：${flat(await hist.innerText()).slice(0, 600)}`);
  await s.step('列出這個模型的每一次推論', hist, undefined, {
    zoom: false,
    detail: `每次推論各留一筆：編號、方式（批次、上傳檔案、程式呼叫）、筆數、結果、使用者與時間，保留多筆預測結果。本例拍攝時 ${n1} 筆，之後每推論一次多一筆。`,
  });
  const row = hist.locator('tbody tr').filter({ hasText: '上傳檔案' }).first();
  const pick = (await row.count()) ? row : hist.locator('tbody tr').first();
  const viewBtn = pick.getByRole('button', { name: /^檢視 #\d+$/ });
  const id = /#(\d+)/.exec((await viewBtn.innerText()) || (await viewBtn.getAttribute('aria-label')) || '')?.[1] ?? '';
  await s.step(`按 #${id} 的「檢視」`, viewBtn, 'click', { detail: `本例選方式為「上傳檔案」的 #${id}；編號以實際畫面為準，選任一筆都可以。` });
  const title = p.getByRole('heading', { name: /^預測結果 #\d+/ });
  await expect(title).toBeVisible({ timeout: 30_000 });
  console.log(`[P07-02] 檢視：${flat(await title.innerText())}；${flat(await p.locator('section').filter({ has: title }).first().innerText()).slice(0, 300)}`);
  await s.step(`畫面顯示 #${id} 那一次的預測結果`, p.locator('section').filter({ has: title }).first(), undefined, { zoom: false });
  await s.step('回到「推論服務歷史紀錄」分頁', modelTabs(p).getByRole('link', { name: '推論服務歷史紀錄' }), 'click');
  const dl = p.waitForEvent('download');
  const dlRow = hist.locator('tbody tr').filter({ has: p.getByRole('button', { name: `下載 #${id}`, exact: true }) });
  await s.step(`按 #${id} 的「下載」`, dlRow.getByRole('button', { name: `下載 #${id}`, exact: true }), 'click', { detail: `結果檔 inference-${id}.json 下載到電腦，內容見下方「下載的結果檔內容」。` });
  const d = await dl;
  const file = evidPath('07', `p07-02_F1-${d.suggestedFilename()}`);
  await d.saveAs(file);
  const body = fs.readFileSync(file, 'utf8');
  console.log(`[P07-02] 下載：${file}\n${body.slice(0, 1500)}`);

  // 另一個模型：歷史紀錄是自己的
  await openModelB(s, DET_MODEL);
  await s.step('點「推論服務歷史紀錄」分頁', modelTabs(p).getByRole('link', { name: '推論服務歷史紀錄' }), 'click');
  await expect(hist.locator('tbody tr').first()).toBeVisible({ timeout: 30_000 });
  const n2 = await hist.locator('tbody tr').count();
  console.log(`[P07-02] ${DET_MODEL} 紀錄 ${n2} 筆：${flat(await hist.innerText()).slice(0, 600)}`);
  await s.step(`${DET_MODEL} 有自己的紀錄`, hist, undefined, {
    zoom: false,
    detail: `每個模型各有一份推論服務歷史紀錄；這裡只列 ${DET_MODEL} 的推論（本例拍攝時 ${n2} 筆），${CLS_MODEL} 的 #${id} 不在這份清單。`,
  });
  expect(await hist.getByRole('cell', { name: `#${id}`, exact: true }).count()).toBe(0);
  s.section('說明', SMALL_DATA_NOTE);
  await s.finish();
});
