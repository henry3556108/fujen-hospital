import { expect, test } from '@playwright/test';
import { SIDE, sideNav } from '../e2e-acceptance/helpers';
import { MANUAL, P_IMG, flat, pageFetch, projectIdOf } from './acc-common-B';
import { collapseSelect, expandSelect } from './acc-common-A';
import { startScenario } from './kit';
import { IMPORT_DIR, prep } from './acc-common-A2R6';

// 五-5（md01）：ZZ素材_影像 的 ACC8001（60 張合成軀幹 CT 假體，acc-B-setup 已由 ra01 上傳）送 MONAI Label 自動影像標注，
// 在工作台開啟草稿、用筆刷補塗、儲存；標註清單來源為「自動影像標注」。重跑時鏡頭外先用畫面刪掉上次的自動影像標注（只刪本專案、本研究）。
const ACC = 'ACC8001';
const SLICE = '第 36 張';

test('P05-05 MONAI Label 自動影像標注後人工修正', async ({ browser }) => {
  test.setTimeout(20 * 60_000);
  const s = await startScenario(browser, { id: 'P05-05', title: '用 MONAI Label 自動影像標注，再人工修正', role: 'md01', manual: MANUAL, project: P_IMG });
  const p = s.page;
  prep(s, 'md01', P_IMG, [
    `本節用的影像是研究 **${ACC}**（合成軀幹 CT 假體，60 張）。範例檔（隨手冊交付）：\`範例檔/五-5/${ACC}/\`（IM0001.dcm～IM0060.dcm）。`,
    IMPORT_DIR(`範例檔/五-5/${ACC}`, '這個研究'),
  ]);
  // 鏡頭外：刪掉本專案先前（重跑）留下的自動影像標注，標註清單才不會出現多筆相同的自動影像標注（只刪 source=autolabel）
  const pid = await projectIdOf(p, P_IMG);
  const prev = (await pageFetch(p, 'GET', `/api/projects/${pid}/labels/annotations?source=autolabel&include_superseded=true`)).body as { id: number }[];
  for (const a of prev) console.log(`[P05-05] 刪除舊自動影像標注 #${a.id}：HTTP ${(await pageFetch(p, 'DELETE', `/api/projects/${pid}/labels/annotations/${a.id}`)).status}`);

  await s.step('按左側選單的「影像標註」', sideNav(p).getByRole('link', { name: SIDE.labeling, exact: true }), 'click');
  await s.step('點「自動影像標注」分頁', p.getByRole('navigation', { name: '影像標註分頁' }).getByRole('link', { name: '自動影像標注' }), 'click');
  // 2026-12：送出方式分「單張」「批次」；批次依病歷號分組、預設全選（本節只展示，不送出批次）
  const mode = p.getByRole('group', { name: '送出方式' });
  await expect(mode).toBeVisible({ timeout: 30_000 });
  await s.step('「送出方式」選「批次」看看', mode.getByRole('radio', { name: /^批次/ }), 'click', {
    detail: '批次：一次處理多個研究的整個序列或指定範圍，平台在背景逐張處理，可以離開頁面。',
  });
  const bform = p.getByRole('form', { name: '批次自動影像標注' });
  await expect(bform).toBeVisible({ timeout: 30_000 });
  const pts = bform.getByRole('group', { name: /^病人與研究/ });
  await expect(bform.getByTestId('batch-chosen')).toContainText('已選', { timeout: 30_000 });
  console.log(`[P05-05] 批次：${flat(await bform.getByTestId('batch-chosen').innerText())}`);
  await s.step('批次：研究依病歷號分組，預設全選', pts, undefined, {
    zoom: false,
    detail: `「病人與研究（預設全選，取消勾選不要的）」依病歷號分組列出本專案的研究（目前${flat(await bform.getByTestId('batch-chosen').innerText())}），可整位病人勾選或取消，也有「全選」「全部取消」。選到的序列不是 CT 或少於 8 張切面時，送出前會提醒。每張結果都存成「待確認」草稿。`,
  });
  await s.step('改回「單張」', mode.getByRole('radio', { name: '單張', exact: true }), 'click', {
    detail: '本節示範單張：送出一張影像，完成後直接到標註工作台修正。',
  });
  const form = p.getByRole('form', { name: '送出自動影像標注' });
  const model = form.getByLabel('模型', { exact: true });
  await expect(model).toBeEnabled({ timeout: 30_000 });
  const models = await model.locator('option').allInnerTexts();
  console.log(`[P05-05] 可用模型：${models.join(' / ')}`);
  const pick = models.find((m) => m.startsWith('segmentation（')) ?? models[0];
  await expandSelect(model);
  await s.step('「模型」下拉列出可用的模型', model, undefined, {
    detail: `選項：${models.filter((m) => m.trim()).join('；')}。名稱與 MONAI Label 服務回報的模型（segmentation、segmentation_spleen）相同。`,
  });
  await collapseSelect(model);
  await model.selectOption({ label: pick });
  await s.step(`「模型」選「${pick.split('（')[0]}」`, model, undefined);
  const study = form.getByLabel('研究', { exact: true });
  const opt = (await study.locator('option').allInnerTexts()).find((t) => t.startsWith(ACC));
  if (!opt) throw new Error(`研究清單沒有 ${ACC}`);
  await study.selectOption({ label: opt });
  await s.step(`「研究」選「${ACC}」`, study, undefined);
  const image = form.getByLabel('影像', { exact: true });
  await expect(image).toBeEnabled({ timeout: 60_000 });
  const series = form.getByLabel('序列', { exact: true });
  await s.step('「序列」預設張數最多的序列', series, undefined, {
    detail: `本例是「${flat(await series.locator('option:checked').innerText())}」。一個研究有多個序列（例如定位片與軸切面）時，預設選張數最多的序列，可以改選。自動影像標注需要 3D 序列（至少 8 張切面）；切面不足、2D 影像，或模型在這張影像沒有找到任何器官時，會顯示「這張影像沒有產生自動影像標注」與原因、建議做法，不會存草稿。`,
  });
  await image.selectOption({ label: SLICE });
  await s.step(`「影像」選「${SLICE}」`, image, undefined, { detail: '模型用整個序列（3D）推論，結果存回選的這一張。' });
  const submit = form.getByRole('button', { name: '送出自動影像標注' });
  await s.step('按「送出自動影像標注」', submit, 'click');
  const result = p.getByTestId('autolabel-result');
  await s.wait('等待自動影像標注完成', async () => {
    const deadline = Date.now() + 10 * 60_000;
    for (;;) {
      await expect(result.or(form.getByRole('alert'))).toBeVisible({ timeout: 180_000 });
      if (await result.isVisible()) break;
      const err = flat(await form.getByRole('alert').innerText());
      console.log(`[P05-05] 送出失敗：${err}`);
      if (!/稍後|無法連線|503/.test(err) || Date.now() > deadline) throw new Error(`自動影像標注失敗：${err}`);
      await p.waitForTimeout(15_000);
      await submit.click();
      await expect(submit).toBeEnabled({ timeout: 180_000 });
    }
    await expect(result).toContainText(/自動影像標注完成：已存為.*標註 #\d+/);
  }, { manual: false });
  const rtxt = flat(await result.innerText());
  console.log(`[P05-05] ${rtxt}`);
  const annotationId = /標註 #(\d+)/.exec(rtxt)![1];
  await s.step('顯示「自動影像標注完成」與標註編號', result, undefined);
  const runs = p.getByRole('table', { name: '自動影像標注執行紀錄' });
  if (await runs.count()) {
    console.log(`[P05-05] 執行紀錄：${flat(await runs.innerText()).slice(0, 300)}`);
    await s.step('下方「執行紀錄」多了這一筆', runs.locator('tbody tr').first(), undefined);
  }

  await s.step('按「在標註工作台開啟編輯」', result.getByRole('link', { name: '在標註工作台開啟編輯' }), 'click');
  await expect(p.getByText(`正在編輯標註 #${annotationId}`)).toBeVisible({ timeout: 60_000 });
  const vp = p.getByTestId('viewport').first();
  await s.wait('等待影像與草稿載入', () => expect(vp).toHaveAttribute('data-ready', '1', { timeout: 60_000 }), { manual: false });
  await p.waitForTimeout(800);
  await s.step('影像上疊著草稿（各器官不同顏色）', vp, undefined, { zoom: false });
  await s.step('「標註狀態」顯示待確認', p.getByTestId('annotation-state'), undefined, {
    detail: '自動影像標注的結果先存成「待確認」的草稿；儲存或按「直接確認」後才會用在訓練。',
  });
  const info = p.getByTestId('mask-info');
  const before = flat(await info.innerText());
  await s.step('右側顯示草稿已塗的像素數與類別', info, undefined);
  await s.step('「標註類別」輸入 spleen', p.getByRole('combobox', { name: '標籤' }), { fill: 'spleen' }, { detail: '筆刷用目前的類別塗；草稿裡已有的類別會保留。' });
  await p.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  const c = (await vp.locator('canvas').last().boundingBox())!;
  const at = (x: number, y: number) => [c.x + c.width * x, c.y + c.height * y] as const;
  await s.wait('在影像上按住滑鼠拖曳，補塗修正', async () => {
    await p.mouse.move(...at(0.72, 0.7), { steps: 5 });
    await p.mouse.down();
    await p.mouse.move(...at(0.78, 0.76), { steps: 12 });
    await p.mouse.move(...at(0.84, 0.8), { steps: 12 });
    await p.mouse.up();
  });
  await expect(info).not.toHaveText(before);
  console.log(`[P05-05] 像素 ${before} → ${flat(await info.innerText())}`);
  await s.step('已塗像素數增加', info, undefined);
  await s.step('按「只儲存」', p.getByTestId('workbench-actions').getByRole('button', { name: '只儲存' }), 'click');
  const status = p.getByTestId('workbench-status');
  await expect(status).toContainText('已儲存', { timeout: 30_000 });
  console.log(`[P05-05] ${flat(await status.innerText())}`);
  await s.step('上方顯示已儲存', status, undefined);
  const list = p.getByRole('table', { name: '標註清單' });
  await list.scrollIntoViewIfNeeded();
  await expect(list).toContainText('自動影像標注');
  console.log(`[P05-05] 標註清單：${flat(await list.innerText()).slice(0, 300)}`);
  await s.step('標註清單：來源「自動影像標注」、版本 2', list.getByRole('row').filter({ hasText: `#${annotationId}` }), undefined);

  // ── 同一張影像再跑一次：送出前提醒、取代成「已取代」、可以還原 ──
  s.section('同一張影像再跑一次', '同一張影像、同一個模型再送一次時，如果先前的結果還是「沒人修改過的待確認草稿」，送出前會提醒，可以選「用這次結果取代」（舊草稿標成「已取代」，不會刪除，之後可以查看或還原）或「保留舊草稿，另存一筆」。已經修改或確認過的標註（例如上面存成版本 2 的這筆）不受影響。');
  async function pickSame() {
    await model.selectOption({ label: pick });
    await study.selectOption({ label: opt! });
    await expect(image).toBeEnabled({ timeout: 60_000 });
    await image.selectOption({ label: SLICE });
  }
  async function submitAndWait() {
    await submit.click();
    await expect(submit).toHaveText('送出自動影像標注', { timeout: 300_000 });
    await expect(result).toContainText(/自動影像標注完成：已存為.*標註 #\d+/, { timeout: 60_000 });
    return /標註 #(\d+)/.exec(flat(await result.innerText()))![1];
  }
  await s.step('回到左側選單的「影像標註」', sideNav(p).getByRole('link', { name: SIDE.labeling, exact: true }), 'click');
  await s.step('點「自動影像標注」分頁', p.getByRole('navigation', { name: '影像標註分頁' }).getByRole('link', { name: '自動影像標注' }), 'click');
  await expect(model).toBeEnabled({ timeout: 30_000 });
  await pickSame();
  await expect(p.getByTestId('autolabel-existing')).toHaveCount(0);
  await s.step('選同一模型、研究、影像後送出', submit, undefined, {
    detail: '上面那筆已經修改並確認（版本 2），不算「沒人修改過的草稿」，所以這次沒有提醒，直接另存一筆新的待確認草稿。',
  });
  const firstDraft = await submitAndWait();
  console.log(`[P05-05] 再跑一次：新草稿 #${firstDraft}`);
  await s.step(`完成：新的待確認草稿 #${firstDraft}`, result, undefined);
  await pickSame();
  const existing = p.getByTestId('autolabel-existing');
  await expect(existing).toContainText(`#${firstDraft}`, { timeout: 30_000 });
  console.log(`[P05-05] 送出前提醒：${flat(await existing.innerText())}`);
  await s.step('再選同一張：送出前提醒已有草稿', existing, undefined, {
    detail: `送出按鈕上方提醒這張影像已有 1 筆同模型的待確認草稿 #${firstDraft}。「舊草稿的處理方式」預設是「用這次結果取代」；選「保留舊草稿，另存一筆」則兩筆都留在待處理清單。`,
  });
  await s.step('維持「用這次結果取代」並送出', submit, 'click');
  await expect(submit).toHaveText('送出自動影像標注', { timeout: 300_000 });
  await expect(result).toContainText(`#${firstDraft} 已標成「已取代」`, { timeout: 60_000 });
  const secondDraft = /標註 #(\d+)/.exec(flat(await result.innerText()))![1];
  console.log(`[P05-05] 取代：${flat(await result.innerText())}`);
  await s.step(`完成：舊草稿 #${firstDraft} 標成「已取代」`, result, undefined, {
    detail: '已取代的草稿不會出現在待處理清單與標註工作台，也不會進入訓練用的資料集；資料完整保留。',
  });
  const replacedBtn = runs.getByRole('button', { name: `查看被取代的草稿 #${firstDraft}` });
  await expect(replacedBtn).toBeVisible({ timeout: 30_000 });
  await s.step(`「執行紀錄」按「取代 #${firstDraft}」`, replacedBtn, 'click');
  const panel = p.getByRole('dialog', { name: `自動影像標注草稿 #${firstDraft}` });
  await expect(panel).toContainText('已取代', { timeout: 30_000 });
  console.log(`[P05-05] 面板：${flat(await panel.innerText()).slice(0, 200)}`);
  await s.step('右側面板顯示「已取代」與取代者', panel, undefined, { zoom: false, detail: '面板列出狀態「已取代」、由哪一筆取代與取代時間。' });
  await s.step('按「還原成待確認」', panel.getByRole('button', { name: '還原成待確認' }), 'click');
  await expect(panel).toContainText(`草稿 #${firstDraft} 已還原成待確認`, { timeout: 30_000 });
  console.log(`[P05-05] 還原：${flat(await panel.innerText()).slice(0, 200)}`);
  await s.step('顯示已還原與後續處理提醒', panel, undefined, { zoom: false, detail: '同一張影像另有待確認草稿時，提醒兩筆都在待處理清單，請確認一筆、刪除另一筆。' });
  await panel.getByRole('button', { name: '關閉' }).first().click();
  // 鏡頭外：刪掉這段產生的兩筆草稿，只留上面確認過的版本 2
  for (const id of [firstDraft, secondDraft]) console.log(`[P05-05] 清理草稿 #${id}：HTTP ${(await pageFetch(p, 'DELETE', `/api/projects/${pid}/labels/annotations/${id}`)).status}`);
  await s.finish();
});
