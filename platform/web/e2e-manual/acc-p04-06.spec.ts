import fs from 'node:fs';
import { expect, test } from '@playwright/test';
import { SIDE, sideNav } from '../e2e-acceptance/helpers';
import { B, MANUAL, P_ALLOW, ensureProject, flat, pageFetch, uploadDicomB } from './acc-common-B';
import { checkStep, fillStep, selectStep, uploadStep } from './acc-common-A1R3';
import { before, sample, sampleRef } from './acc-common-A1R6';
import { addStep, planAndStart } from './img-common';
import { startScenario } from './kit';
import { userPage } from '../e2e-acceptance/ops';

const A1DATA = '/home/manager/fujen-prod/manual/資料/zz素材/A1';
const LIST = `${A1DATA}/Accession清單.txt`;
const DICOM = `${A1DATA}/dicom-清單10`;
const REVIEW_DATA = `${A1DATA}/dicom-待審核`;
const P_REV = 'ZZ素材_待審核';

// 四-6：Admin「專案管理 → 新增專案」時一併設定檢查編號（Accession）清單（先示範格式錯誤，再上傳清單檔 ZZB0301–ZZB0310，附件冊 B-01-5 基線 10 筆）。
// 鏡頭外：先刪除上次的 ZZ素材_影像清單；建立後加入成員、ra01 上傳 12 個研究（ZZB0301–ZZB0312）。
// 鏡頭前：成員 md01 只看得到清單內的 10 個研究；「檢查編號（Accession）」篩選清單外的 ZZB0311 查無結果。
test('P04-06 新增專案時設定檢查編號（Accession）清單', async ({ browser }) => {
  test.setTimeout(15 * 60_000);
  const s = await startScenario(browser, { id: 'P04-06', title: '新增專案時設定檢查編號（Accession）清單，限制專案能存取的影像', role: 'admin01', manual: MANUAL });
  const p = s.page;
  sample('四-6', LIST);
  sample('四-6', DICOM);
  before(s, [
    '第 1～24 步以 **admin01** 登入，進入管理後台（登入後若停在某個專案的首頁，按左側選單下方「管理後台」）。',
    `${sampleRef('四-6', 'Accession清單.txt')}（10 筆：ZZB0301～ZZB0310）；${sampleRef('四-6', 'dicom-清單10')}（12 個合成研究 ZZB0301～ZZB0312，其中 ZZB0311、ZZB0312 不在清單內）。`,
    '第 25～31 步以 **ra01** 登入、頂端「目前專案」選 **ZZ素材_影像清單**，把 12 個研究匯入專案；第 32 步起以 **md01** 登入、「目前專案」同樣選 **ZZ素材_影像清單**。',
    '本例專案另有 pi01（Principal Investigator）與 ra01（Research Assistant）兩位成員，加入方式與第 19～23 步相同。',
  ]);
  await p.goto('/admin');
  await p.waitForLoadState('networkidle').catch(() => undefined);
  // 鏡頭外：刪除上次建立的同名專案（只限 ZZ素材_）
  const all = await pageFetch(p, 'GET', '/api/admin/projects');
  for (const x of (all.body ?? []) as { id: number; name: string }[]) {
    if (x.name === P_ALLOW) console.log(`[P04-06] 刪除舊專案 ${x.id}：HTTP ${(await pageFetch(p, 'DELETE', `/api/admin/projects/${x.id}`)).status}`);
  }
  const listText = fs.readFileSync(LIST, 'utf8').trim();
  s.section('說明', `依附件冊 B-01-5，清單 10 筆。清單檔「Accession清單.txt」列 ZZB0301～ZZB0310，每行一個：\n\n\`\`\`\n${listText}\n\`\`\`\n\n建立專案後，專案內匯入 12 個合成研究（ZZB0301～ZZB0312），用來確認清單外的 ZZB0311、ZZB0312 專案成員看不到。`);

  await s.step('按左側選單的「專案管理」', sideNav(p).getByRole('link', { name: '專案管理', exact: true }), 'click');
  await s.step('按右上方「新增專案 ＋」', p.getByRole('button', { name: '新增專案 ＋' }), 'click', { detail: '右側滑出「新增專案」面板。' });
  const form = p.getByRole('dialog', { name: '新增專案' }).getByRole('form', { name: '新增專案' });
  await expect(form).toBeVisible({ timeout: 30_000 });
  await fillStep(s, `「專案名稱（必填）」輸入 ${P_ALLOW}`, form.getByLabel('專案名稱（必填）'), P_ALLOW);
  await fillStep(s, '「說明」輸入 示範專案：檢查編號（Accession）清單（合成資料）', form.getByLabel('說明', { exact: true }), '示範專案：檢查編號（Accession）清單（合成資料）');
  const group = form.getByLabel('GPU 群組');
  const gopt = (await group.locator('option').allInnerTexts()).map((t) => t.trim()).find((t) => t.startsWith('gpu-shared'));
  if (gopt) await selectStep(s, `「GPU 群組」選 ${gopt}`, group, { label: gopt });
  const fs1 = form.locator('fieldset.adm-new-accessions');
  const ta = form.locator('#new-accessions');
  await fs1.scrollIntoViewIfNeeded();
  await s.step('「檢查編號（Accession）清單（選填）」欄位', fs1, undefined, {
    detail: '文字框的標籤是「限制專案能存取的影像（一行一筆，也可以直接貼上）」，下方「或上傳清單檔（.csv、.txt）」可選檔。清單留空時，專案內的影像都看得到；填了清單，專案成員只看得到清單內的影像。',
  });
  // 格式錯誤示範
  await fillStep(s, '貼上清單 ZZB0301、ZZB#0302（含錯誤）', ta, 'ZZB0301\nZZB#0302');
  const warn = fs1.getByText(/^格式不符 \d+ 筆：/);
  await expect(warn).toBeVisible();
  console.log(`[P04-06] 格式錯誤：${flat(await fs1.innerText())}`);
  await s.step('顯示「格式不符 1 筆：ZZB#0302」', warn, undefined, {
    detail: '檢查編號（Accession）最多 16 個字元，只能用英數字、句點、底線、連字號；不符的會列出來，修正後再新增。',
  });
  await fillStep(s, '清空文字框', ta, '');
  // 上傳清單檔
  await uploadStep(s, '按「選擇檔案」，選 Accession清單.txt', fs1.getByRole('button', { name: '選擇檔案' }), LIST, {
    detail: '選範例檔 `範例檔/四-6/Accession清單.txt`。',
  });
  const hint = fs1.locator('#new-accessions-hint');
  await expect(hint).toContainText('目前輸入 10 筆');
  console.log(`[P04-06] 讀入：${flat(await fs1.innerText())}`);
  await s.step('顯示「已讀入…共 10 筆」「目前輸入 10 筆」', fs1, undefined, {
    detail: '文字框帶入檔案內容（ZZB0301～ZZB0310），可再直接修改。',
  });
  await s.step('按「新增專案」', form.getByRole('button', { name: '新增專案', exact: true }), 'click');
  const ok = p.locator('.ui-toast').filter({ hasText: `已新增專案「${P_ALLOW}」` });
  await expect(ok).toBeVisible({ timeout: 30_000 });
  console.log(`[P04-06] ${flat(await ok.innerText())}`);
  await expect(ok).toContainText('檢查編號（Accession）清單共 10 筆');
  await s.step('右上角顯示「…清單共 10 筆」', ok, undefined, { detail: `完整訊息：「已新增專案「${P_ALLOW}」，檢查編號（Accession）清單共 10 筆」；面板自動關閉，提示約 5 秒後消失。` });

  // 專案的「檢查編號（Accession）清單」分頁
  const table = p.getByRole('table', { name: '專案列表' });
  await fillStep(s, `「搜尋專案名稱或說明」輸入 ${P_ALLOW}`, p.getByRole('searchbox', { name: '搜尋專案名稱或說明' }), P_ALLOW, {
    detail: '專案列表每頁 20 筆；專案多時用搜尋框找，比翻頁快。',
  });
  await s.step(`在專案列表點「${P_ALLOW}」`, table.getByRole('link', { name: P_ALLOW, exact: true }), 'click');
  await expect(p).toHaveURL(/\/admin\/projects\/\d+/);
  await s.step('點「檢查編號（Accession）清單」分頁', p.locator('main').getByRole('link', { name: '檢查編號（Accession）清單', exact: true }), 'click');
  await p.waitForLoadState('networkidle').catch(() => undefined);
  await expect(p.locator('main')).toContainText('ZZB0310', { timeout: 30_000 });
  await s.note('專案清單為 ZZB0301～ZZB0310，之後可在此修改');

  // 鏡頭外：加入 pi01、ra01；鏡頭前：加入 md01，ra01 匯入 12 個研究
  await ensureProject(browser, P_ALLOW, [['pi01', 'Principal Investigator'], ['ra01', 'Research Assistant']]);
  await p.reload();
  await p.waitForLoadState('networkidle').catch(() => undefined);
  await s.step('點「成員與權限」分頁', p.locator('main').getByRole('link', { name: '成員與權限', exact: true }), 'click');
  await s.step('按「＋ 新增成員」', p.getByRole('button', { name: '＋ 新增成員' }), 'click', { detail: '右側滑出「新增成員」面板。' });
  const mf = p.getByRole('dialog', { name: '新增成員' }).getByRole('form', { name: '設定專案成員' });
  await expect(mf).toBeVisible({ timeout: 30_000 });
  const mopt = (await mf.getByLabel('帳號', { exact: true }).locator('option').allInnerTexts()).map((x) => x.trim()).find((x) => x === 'md01' || x.startsWith('md01（'))!;
  await selectStep(s, '「帳號」選 md01', mf.getByLabel('帳號', { exact: true }), { label: mopt });
  await selectStep(s, '「角色」選 Medical Doctor', mf.getByLabel('角色', { exact: true }), { label: 'Medical Doctor' });
  await s.step('按「加入專案」', mf.getByRole('button', { name: '加入專案', exact: true }), 'click');
  const mok = p.locator('.ui-toast').filter({ hasText: '已將「md01」設定為' });
  await expect(mok).toBeVisible({ timeout: 30_000 });
  await s.step('右上角顯示「已將「md01」設定為…」', mok, undefined, { detail: '面板自動關閉。' });
  await s.step('「專案成員」出現 md01（Medical Doctor）', p.getByRole('table', { name: '目前的專案成員' }), undefined, { zoom: false });

  await s.switchUser('ra01', P_ALLOW);
  await p.goto('/');
  await p.waitForLoadState('networkidle').catch(() => undefined);
  await s.step('（ra01）按左側選單的「數據管理」', sideNav(p).getByRole('link', { name: SIDE.data, exact: true }), 'click');
  await s.step('按「匯入資料」', p.getByRole('link', { name: '匯入資料', exact: true }), 'click');
  const uf = p.getByRole('form', { name: '從電腦上傳' });
  await expect(uf).toBeVisible({ timeout: 30_000 });
  await addStep(s, uf, 'folder', '按「加入資料夾」，選 dicom-清單10', DICOM, {
    detail: '選範例檔 `範例檔/四-6/dicom-清單10`（12 個研究）。瀏覽器詢問是否上傳整個資料夾時按「上傳」。',
  });
  await planAndStart(s, uf, '預檢結果：清單外的影像標示「待審核」', {
    detail: '預檢只讀檔頭、還沒上傳。本專案設有檢查編號（Accession）清單，清單外的 ZZB0311、ZZB0312 會先列出「待審核」，上傳後要等計畫主持人或系統管理者審核通過才會出現在影像清單。',
  });
  const ur = uf.getByRole('region', { name: 'DICOM 匯入結果' });
  await s.wait('等待匯入完成', () => expect(ur).toContainText(/新增 \d+、(待審核 \d+、)?重複 \d+、失敗 \d+/, { timeout: 5 * 60_000 }), { manual: false });
  console.log(`[P04-06] ra01 匯入：${flat(await ur.innerText()).slice(0, 200)}`);
  await s.step('匯入結果：新增、待審核、重複、失敗的張數', ur, undefined, { zoom: false, detail: '清單內的 ZZB0301～ZZB0310 直接新增；清單外的 ZZB0311、ZZB0312 列為「待審核」：影像先存進平台，但要等本專案的計畫主持人或系統管理者審核通過，才會出現在影像清單（審核流程見本節後段「待審核」）。' });

  // 成員看到的樣子
  await s.switchUser('md01', P_ALLOW);
  await p.goto('/');
  await p.waitForLoadState('networkidle').catch(() => undefined);
  await s.step('（md01）按左側選單的「數據管理」', sideNav(p).getByRole('link', { name: SIDE.data, exact: true }), 'click');
  const list = p.getByRole('table', { name: '影像清單' });
  await expect(list.locator('tbody tr').first()).toBeVisible({ timeout: 30_000 });
  console.log(`[P04-06] 影像清單：${flat(await list.innerText()).slice(0, 400)}`);
  await expect(list).toContainText('ZZB0310');
  await expect(list).not.toContainText('ZZB0311');
  await expect(list).not.toContainText('ZZB0312');
  await s.step('影像清單只有清單內的 10 個研究', list, undefined, { zoom: false, detail: 'ZZB0311、ZZB0312 不在清單內、仍在待審核，所以不顯示。' });
  const acc = p.locator('#f-accession');
  await fillStep(s, '「檢查編號（Accession）」輸入 ZZB0311', acc, 'ZZB0311', { detail: 'ZZB0311 不在清單內（待審核中）；「檢查編號（Accession）」欄可輸入部分文字。' });
  await s.step('按「套用篩選」', p.getByRole('button', { name: /套用篩選/ }), 'click');
  await expect(list).not.toContainText('ZZB0301', { timeout: 30_000 });
  await p.waitForTimeout(800);
  console.log(`[P04-06] 篩選 ZZB0311：${flat(await p.locator('main').innerText()).slice(-200)}`);
  await s.note('查無影像（ZZB0311 不在清單內）');
  await fillStep(s, '改輸入 ZZB03（部分文字）', acc, 'ZZB03');
  await s.step('按「套用篩選」', p.getByRole('button', { name: /套用篩選/ }), 'click');
  await expect(list).toContainText('ZZB0310', { timeout: 30_000 });
  await expect(list).not.toContainText('ZZB0311');
  await s.step('只列出清單內的 ZZB0301～ZZB0310', list, undefined, { zoom: false, detail: 'ZZB0311、ZZB0312 也符合「ZZB03」，但不在檢查編號（Accession）清單內，所以不列出。' });

  // ---------- 待審核：清單外影像由計畫主持人或系統管理者通過／駁回 ----------
  sample('四-6', REVIEW_DATA);
  s.section('待審核', '專案設有檢查編號（Accession）清單時，上傳的影像若檢查編號不在清單內，不會直接出現在影像清單，而是列在「數據管理 → 醫療影像 → 待審核」：\n\n'
    + '- **誰能審核**：該專案的計畫主持人（Principal Investigator）或系統管理者（Admin），任一人審核即可。\n'
    + '- **通過**：檢查編號自動加入本專案的檢查編號（Accession）清單，影像出現在影像清單，專案成員都看得到。\n'
    + '- **駁回**：必須填寫原因；這批影像從本專案刪除，紀錄與原因保留在「已駁回」。之後重新上傳會再送審一次。\n'
    + '- **其他成員**：在「待審核」只看得到自己送審的紀錄（狀態與駁回原因），沒有通過、駁回按鈕；審核中的影像任何人都無法開啟。\n'
    + '- **管理者修改清單時**：系統管理者在專案設定縮小清單，或替已有影像的專案新設清單時，因此落到清單外的既有影像會自動送到「待審核」（送審人記為該管理者）；把審核中的檢查編號加進清單，或清空清單（不再限制），審核中的紀錄直接改為「審核通過」。儲存前會跳出確認視窗，列出受影響的檢查編號、檢查數與張數；不影響既有影像的修改不會跳視窗。\n\n'
    + '- **API 存取權杖不能審核**：通過、駁回只能登入平台操作；每次送審、通過、駁回都寫入稽核紀錄（動作 imaging.review_request／imaging.review_approve／imaging.review_reject）。\n\n'
    + `以下另建示範專案「${P_REV}」（清單 1 筆：ZZB0331；成員 pi01 為 Principal Investigator、ra01 為 Research Assistant），ra01 上傳 3 個合成研究：ZZB0331 在清單內，ZZB0332、ZZB0333 不在清單內。範例檔：\`範例檔/四-6/dicom-待審核\`。`);
  // 鏡頭外：重建示範專案、加成員、設定清單 1 筆
  await ensureProject(browser, P_REV, [['pi01', 'Principal Investigator'], ['ra01', 'Research Assistant']], true);
  {
    const { ctx, page } = await userPage(browser, 'admin01');
    const projs = await pageFetch(page, 'GET', '/api/admin/projects');
    const id = ((projs.body ?? []) as { id: number; name: string }[]).find((x) => x.name === P_REV)!.id;
    const put = await pageFetch(page, 'PUT', `/api/projects/${id}/imaging/accession-allowlist`, { accession_numbers: ['ZZB0331'] });
    console.log(`[P04-06] ${P_REV}（${id}）清單：HTTP ${put.status} ${JSON.stringify(put.body)}`);
    await ctx.close();
  }
  // ra01 上傳（稽核紀錄從這一分鐘開始篩）
  const since = new Date(Date.now() - 60_000).toLocaleString('sv-SE', { timeZone: 'Asia/Taipei' }).slice(0, 16).replace(' ', 'T');
  await s.switchUser('ra01', P_REV);
  await p.goto('/');
  await p.waitForLoadState('networkidle').catch(() => undefined);
  await s.step('（ra01）按左側選單的「數據管理」（待審核示範）', sideNav(p).getByRole('link', { name: SIDE.data, exact: true }), 'click');
  await s.step('再按一次「匯入資料」', p.getByRole('link', { name: '匯入資料', exact: true }), 'click');
  const uf2 = p.getByRole('form', { name: '從電腦上傳' });
  await expect(uf2).toBeVisible({ timeout: 30_000 });
  await addStep(s, uf2, 'folder', '按「加入資料夾」，選 dicom-待審核', REVIEW_DATA, {
    detail: '選範例檔 `範例檔/四-6/dicom-待審核`（3 個研究，各 4 張：ZZB0331 在清單內，ZZB0332、ZZB0333 不在）。',
  });
  await planAndStart(s, uf2, '預檢結果：待審核 8 張（ZZB0332、ZZB0333）');
  const ur2 = uf2.getByRole('region', { name: 'DICOM 匯入結果' });
  await s.wait('等待匯入完成（待審核示範）', () => expect(ur2).toContainText(/新增 \d+、待審核 \d+、重複 \d+、失敗 \d+/, { timeout: 5 * 60_000 }), { manual: false });
  console.log(`[P04-06] 待審核示範匯入：${flat(await ur2.innerText()).slice(0, 300)}`);
  await expect(ur2).toContainText('新增 4、待審核 8');
  await s.step('匯入結果：新增 4、待審核 8', ur2, undefined, { zoom: false, detail: '清單內的 ZZB0331（4 張）直接新增；ZZB0332、ZZB0333（8 張）不在清單內，列為「待審核」，結果下方說明要等計畫主持人或系統管理者審核通過。逐檔結果的「待審核」分頁列出這些檔案與原因。' });
  await s.step('關閉「匯入資料」面板', p.getByRole('button', { name: /關閉/ }).first(), 'click');
  const list2 = p.getByRole('table', { name: '影像清單' });
  await expect(list2).toContainText('ZZB0331', { timeout: 30_000 });
  await expect(list2).not.toContainText('ZZB0332');
  await s.step('影像清單只有 ZZB0331', list2, undefined, { zoom: false, detail: 'ZZB0332、ZZB0333 在審核通過前不會出現。' });
  const rv = () => p.getByRole('table', { name: '檢查編號審核紀錄' });
  await s.step('點「待審核」分頁', p.locator('main').getByRole('link', { name: '待審核', exact: true }), 'click');
  await expect(rv()).toContainText('ZZB0333', { timeout: 30_000 });
  await expect(rv().getByRole('button', { name: '通過', exact: true })).toHaveCount(0);
  await s.step('ra01 只看到自己送審的 2 筆，沒有審核按鈕', rv(), undefined, { zoom: false, detail: '「送審」欄是上傳者與時間；一般成員只看得到自己送審的紀錄，由計畫主持人或系統管理者審核。' });

  // pi01 審核
  await s.switchUser('pi01', P_REV);
  await p.goto('/data/imaging/reviews');
  await p.waitForLoadState('networkidle').catch(() => undefined);
  await expect(rv()).toContainText('ZZB0332', { timeout: 30_000 });
  await s.step('（pi01）「待審核」列出 2 筆審核中', rv(), undefined, { zoom: false, detail: '計畫主持人看得到本專案所有送審紀錄，每列有「通過」「駁回」。說明文字也寫明通過會把檢查編號加入清單、駁回會刪除這批影像。' });
  const row = (acc: string) => rv().locator('tbody tr', { hasText: acc });
  await s.step('ZZB0332 那一列按「通過」', row('ZZB0332').getByRole('button', { name: '通過', exact: true }), 'click');
  const dlg = p.getByRole('dialog');
  await expect(dlg).toContainText('請確認這個檢查在研究的核准範圍內');
  await s.step('確認視窗說明通過的影響', dlg, undefined, { zoom: false, detail: '通過後 ZZB0332 加入本專案的檢查編號（Accession）清單，4 張影像出現在影像清單，專案成員都看得到。' });
  await s.step('按視窗中的「通過」', dlg.getByRole('button', { name: '通過', exact: true }), 'click');
  const okA = p.getByRole('alert').or(p.getByRole('status')).filter({ hasText: '已通過 ZZB0332' });
  await expect(okA.first()).toBeVisible({ timeout: 30_000 });
  await s.step('右上角顯示「已通過 ZZB0332…」', okA.first(), undefined, { detail: '完整訊息：「已通過 ZZB0332：檢查編號已加入本專案的檢查編號（Accession）清單，影像已出現在影像清單。」約 5 秒後消失。' });
  await s.step('ZZB0333 那一列按「駁回」', row('ZZB0333').getByRole('button', { name: '駁回', exact: true }), 'click');
  const rf = p.getByRole('form', { name: '駁回 ZZB0333' });
  await s.step('不填原因直接按「確認駁回」', rf.getByRole('button', { name: '確認駁回' }), 'click');
  await expect(rf.getByRole('alert')).toContainText('請填寫駁回原因');
  await s.step('顯示「請填寫駁回原因」', rf, undefined, { detail: '駁回原因必填，送審人看得到。' });
  await fillStep(s, '「駁回原因」輸入 不在 IRB 核准的收案名單內', rf.getByLabel(/駁回原因/), '不在 IRB 核准的收案名單內');
  await s.step('按「確認駁回」', rf.getByRole('button', { name: '確認駁回' }), 'click');
  const okR = p.getByRole('alert').or(p.getByRole('status')).filter({ hasText: '已駁回 ZZB0333' });
  await expect(okR.first()).toBeVisible({ timeout: 30_000 });
  await s.step('右上角顯示「已駁回 ZZB0333…」', okR.first(), undefined, { detail: '完整訊息：「已駁回 ZZB0333：這批影像已從本專案刪除，紀錄保留在「已駁回」。」約 5 秒後消失。' });
  const grp = p.getByRole('group', { name: '審核狀態' });
  await s.step('按「全部」', grp.getByRole('button', { name: '全部', exact: true }), 'click');
  await expect(rv()).toContainText('原因：不在 IRB 核准的收案名單內');
  await s.step('ZZB0332 審核通過、ZZB0333 已駁回', rv(), undefined, { zoom: false, detail: '「審核」欄是 pi01 與時間；已駁回的列出原因。' });
  await s.step('點「影像清單」分頁', p.locator('main').getByRole('link', { name: '影像清單', exact: true }), 'click');
  const list3 = p.getByRole('table', { name: '影像清單' });
  await expect(list3).toContainText('ZZB0332', { timeout: 30_000 });
  await expect(list3).not.toContainText('ZZB0333');
  await s.step('影像清單出現 ZZB0331、ZZB0332', list3, undefined, { zoom: false, detail: '通過的 ZZB0332 已加入清單（「檢查編號（Accession）清單」分頁可看到 2 筆）；駁回的 ZZB0333 已刪除。' });

  // ra01 看駁回原因
  await s.switchUser('ra01', P_REV);
  await p.goto('/data/imaging/reviews');
  await p.waitForLoadState('networkidle').catch(() => undefined);
  await s.step('（ra01）待審核分頁按「已駁回」', p.getByRole('group', { name: '審核狀態' }).getByRole('button', { name: '已駁回', exact: true }), 'click');
  await expect(rv()).toContainText('原因：不在 IRB 核准的收案名單內', { timeout: 30_000 });
  await s.step('ra01 看到 ZZB0333 已駁回與原因', rv(), undefined, { zoom: false, detail: '依原因處理後若確實要使用，請計畫主持人確認核准範圍，再重新上傳送審。' });

  // admin01 稽核紀錄
  await s.switchUser('admin01');
  await p.goto('/admin');
  await p.waitForLoadState('networkidle').catch(() => undefined);
  await s.step('（admin01）按左側選單「稽核與審核」', sideNav(p).getByRole('link', { name: '稽核與審核', exact: true }), 'click');
  const af = p.getByRole('form', { name: '篩選稽核紀錄' });
  await fillStep(s, '「動作（開頭符合）」輸入 imaging.review', af.getByLabel('動作（開頭符合）'), 'imaging.review');
  await af.getByLabel('開始時間').fill(since);
  await s.step(`「開始時間」填 ${since.replace('T', ' ')}`, af.getByLabel('開始時間'));
  await s.step('按「查詢」（稽核紀錄）', af.getByRole('button', { name: '查詢' }), 'click');
  const at = p.getByRole('table', { name: '稽核紀錄' });
  await expect(at).toContainText('imaging.review_reject', { timeout: 30_000 });
  await s.step('列出送審、通過、駁回三種紀錄', at, undefined, { zoom: false, detail: '動作 imaging.review_request（ra01 送審）、imaging.review_approve、imaging.review_reject（pi01）。每次送審、通過、駁回都留紀錄（時間、操作者、對象專案、來源）；點一列可在右側看詳情（檢查編號、原因）。系統管理者也可以在任何專案的「待審核」分頁通過或駁回。' });
  await s.finish();
});
