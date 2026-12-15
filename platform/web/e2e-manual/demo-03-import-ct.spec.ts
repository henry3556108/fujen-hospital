import { expect, test } from '@playwright/test';
import { SIDE, sideNav } from '../e2e-acceptance/helpers';
import { ACCESSIONS, PROJECT, TEST_DIR, TRAIN_DIR, ensureDemoProject, writeSubs, type Sub } from './demo-hcc-common';
import { addStep, flat, planAndStart } from './img-common';
import { startScenario } from './kit';

// 演示 03　匯入病人 CT 影像（B-01）：admin01 設 Accession 清單 ACC1001～1020 → ra01 上傳 20 位病人 CT（1,722 張）
// → 影像清單篩選 → 開啟 OHIF → （補充）清單外的 SYN-42-1021 進待審核，pi01 駁回。
export const SUBS: Sub[] = [
  { zh: '先設定這個研究可以收哪些影像：只有清單上的檢查編號會進入專案。', en: 'First, define which images this study may receive: only listed accession numbers are accepted.' },
  { zh: '研究助理從電腦上傳 20 位病人的 CT。', en: 'The research assistant uploads CT scans of 20 patients from the computer.' },
  { zh: '平台先檢查檔案格式，再分批上傳，大量影像也不會中斷。', en: 'Files are checked first and uploaded in batches, so large uploads do not break.' },
  { zh: '上傳結果逐一列出，成功、重複和失敗的數量一目了然。', en: 'The result shows how many files were added, duplicated or rejected.' },
  { zh: '影像依病人整理好，可以用病歷號、日期、檢查描述篩選。', en: 'Studies are organized by patient and can be filtered by ID, date or description.' },
  { zh: '點一下就能在瀏覽器裡看 CT，不需要另外安裝軟體。', en: 'Open the CT in the browser with one click—no extra software needed.' },
  { zh: '清單外的影像不會直接進專案，會先進待審核區，由主持人決定。', en: 'Images outside the list go to a review queue for the investigator to decide.' },
];
writeSubs('03', SUBS);

test('demo-03 匯入病人 CT 影像', async ({ browser }) => {
  test.setTimeout(40 * 60_000);
  await ensureDemoProject(browser);
  const s = await startScenario(browser, { id: 'demo-03', title: '匯入病人 CT 影像', role: 'admin01', manual: '演示影片' });
  const p = s.page;
  await p.goto('/admin');
  await p.waitForLoadState('networkidle').catch(() => undefined);

  // 1. admin01 設 Accession 清單
  await s.step(SUBS[0].zh, sideNav(p).getByRole('link', { name: '專案管理', exact: true }), 'click');
  const plink = p.getByRole('table', { name: '專案列表' }).getByRole('link', { name: PROJECT, exact: true });
  for (let i = 0; i < 5 && !(await plink.isVisible()); i++) {
    console.log('[demo-03] 專案列表第 1 頁找不到專案，按「下一頁」（專案列表沒有搜尋）');
    await s.step('按「下一頁」找專案', p.getByRole('navigation', { name: '專案列表分頁' }).getByRole('button', { name: '下一頁' }), 'click');
  }
  await s.step('點專案名稱', plink, 'click');
  await expect(p).toHaveURL(/\/admin\/projects\/\d+/);
  await s.step('點「Accession Number 清單」分頁', p.locator('main').getByRole('link', { name: 'Accession Number 清單', exact: true }), 'click');
  const af = p.getByRole('form', { name: '設定 Accession Number 清單' });
  await expect(af).toBeVisible({ timeout: 30_000 });
  await s.step('貼上 ACC1001～ACC1020', af.locator('#allowlist-text'), { fill: ACCESSIONS.join('\n') });
  const confirm = af.getByRole('checkbox');
  if (await confirm.isEnabled()) {
    await s.step('勾「已確認變更範圍」', confirm, 'click');
    await s.step('按「儲存清單」', af.getByRole('button', { name: '儲存清單' }), 'click');
    await p.waitForTimeout(1500);
    console.log(`[demo-03] 儲存清單後：${flat(await p.locator('main').innerText()).slice(0, 300)}`);
  } else console.log('[demo-03] 清單已是 ACC1001～ACC1020（未變更）');
  await s.note('清單共 20 筆');

  // 2. ra01 上傳 20 位病人
  // smoke：ra01 的密碼與 k8s secret 不一致時（G3-01），以 DEMO_UPLOADER=pi01 代替
  await s.switchUser(process.env.DEMO_UPLOADER || 'ra01', PROJECT);
  await p.goto('/');
  await p.waitForLoadState('networkidle').catch(() => undefined);
  await s.step(SUBS[1].zh, sideNav(p).getByRole('link', { name: SIDE.data, exact: true }), 'click');
  const med = p.getByRole('link', { name: '醫療影像', exact: true });
  if (await med.count()) await s.step('點「醫療影像」', med.first(), 'click');
  await s.step('按「匯入資料」', p.getByRole('link', { name: '匯入資料', exact: true }), 'click');
  const form = p.getByRole('form', { name: '從電腦上傳' });
  await expect(form).toBeVisible();
  const t0 = Date.now();
  await addStep(s, form, 'folder', '加入「影像-訓練」資料夾', TRAIN_DIR);
  console.log(`[demo-03] 加入資料夾 ${(Date.now() - t0) / 1000}s：${flat(await form.innerText()).slice(0, 200)}`);
  const t1 = Date.now();
  const text = await planAndStart(s, form, SUBS[2].zh);
  console.log(`[demo-03] 上傳耗時 ${(Date.now() - t1) / 1000}s；${text}`);
  const result = form.getByRole('region', { name: 'DICOM 匯入結果' });
  console.log(`[demo-03] 匯入結果：${flat(await result.innerText()).slice(0, 400)}`);
  await s.step(SUBS[3].zh, result.locator('dl.rd-import__stats'), undefined, { zoom: false });

  // 3. 影像清單
  await s.step('按「到影像清單查看」', form.getByRole('link', { name: '到影像清單查看' }), 'click');
  await expect(p.getByTestId('slideover-backdrop')).toHaveCount(0);
  const table = p.getByRole('table', { name: '影像清單' });
  await expect(table.locator('tbody tr').first()).toBeVisible();
  console.log(`[demo-03] 影像清單：${flat(await p.locator('main').innerText()).slice(0, 600)}`);
  await s.step(SUBS[4].zh, table, undefined, { zoom: false });
  const filt = p.getByRole('form', { name: '篩選影像' });
  const toggle = filt.getByRole('button', { name: /展開/ });
  if (await toggle.count()) await toggle.click();
  await s.step('Patient\'s Sex 選 F', filt.locator('#f-sex'), { select: 'F' });
  await s.step('按「套用篩選」', filt.getByRole('button', { name: /套用篩選/ }), 'click');
  await p.waitForTimeout(1500);
  console.log(`[demo-03] 性別 F：${flat(await table.innerText()).slice(0, 300)}`);
  await s.note('只列出女性病人');
  await filt.getByRole('button', { name: /清除/ }).click().catch(() => undefined);
  await p.waitForTimeout(1000);

  // 4. 開 OHIF：影像清單 →「開始標註」→ 工作台「進階檢視（OHIF）」（新分頁）
  await s.step('ACC1004 按「開始標註」', table.getByRole('link', { name: '開始標註 ACC1004' }), 'click');
  const adv = p.getByRole('link', { name: /進階檢視（OHIF）/ });
  await expect(adv).toBeVisible({ timeout: 60_000 });
  const popupP = p.context().waitForEvent('page');
  await s.step(SUBS[5].zh, adv, 'click');
  const ohif = await popupP;
  await ohif.waitForLoadState('domcontentloaded');
  await ohif.waitForTimeout(15_000);
  await ohif.screenshot({ path: `${process.env.MANUAL_ROOT}/demo-03-ohif.png` });
  console.log(`[demo-03] OHIF 新分頁網址：${ohif.url()}`);
  await ohif.mouse.move(700, 450);
  for (let i = 0; i < 10; i++) await ohif.mouse.wheel(0, 120);
  await ohif.waitForTimeout(2000);
  await ohif.screenshot({ path: `${process.env.MANUAL_ROOT}/demo-03-ohif-scrolled.png` });
  await ohif.close();

  // 5. 清單外 SYN-42-1021 → 待審核 → pi01 駁回
  await p.goto('/data/imaging');
  await p.waitForLoadState('networkidle').catch(() => undefined);
  await s.step('再按「匯入資料」', p.getByRole('link', { name: '匯入資料', exact: true }), 'click');
  const f2 = p.getByRole('form', { name: '從電腦上傳' });
  await addStep(s, f2, 'folder', '加入清單外的 SYN-42-1021', `${TEST_DIR}/SYN-42-1021`);
  await planAndStart(s, f2, '預檢：清單外的影像標示「待審核」');
  const r2 = f2.getByRole('region', { name: 'DICOM 匯入結果' });
  console.log(`[demo-03] 清單外匯入：${flat(await r2.innerText()).slice(0, 400)}`);
  await s.step(SUBS[6].zh, r2, undefined, { zoom: false });
  await s.switchUser('pi01', PROJECT);
  await p.goto('/');
  await p.waitForLoadState('networkidle').catch(() => undefined);
  await s.step('（pi01）數據管理', sideNav(p).getByRole('link', { name: SIDE.data, exact: true }), 'click');
  await s.step('點「待審核」分頁', p.locator('main').getByRole('link', { name: '待審核', exact: true }), 'click');
  const rv = p.getByRole('table', { name: 'Accession 審核紀錄' });
  await expect(rv).toContainText('ACC1021', { timeout: 30_000 });
  const row = rv.locator('tbody tr', { hasText: 'ACC1021' });
  await s.step('ACC1021 按「駁回」', row.getByRole('button', { name: '駁回', exact: true }), 'click');
  const rf = p.getByRole('form', { name: '駁回 ACC1021' });
  await s.step('填駁回原因', rf.getByLabel(/駁回原因/), { fill: '不在本研究收案名單（測試用病人）' });
  await s.step('按「確認駁回」', rf.getByRole('button', { name: '確認駁回' }), 'click');
  const ok = p.getByRole('alert').or(p.getByRole('status')).filter({ hasText: '已駁回 ACC1021' });
  await expect(ok.first()).toBeVisible({ timeout: 30_000 });
  console.log(`[demo-03] ${flat(await ok.first().innerText())}`);
  await s.note('已駁回，影像從本專案刪除');
  await s.finish();
});
