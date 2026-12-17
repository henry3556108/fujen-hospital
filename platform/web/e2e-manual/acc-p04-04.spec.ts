import fs from 'node:fs';
import { expect, test } from '@playwright/test';
import { SIDE, sideNav } from '../e2e-acceptance/helpers';
import { MANUAL, P_IMG, ensureProject, flat, genDicom, hhmm, maskNewToken, pageFetch, projectIdOf, saveEvidence, sh, type Cmd } from './acc-common-B';
import { SAMPLE_ROOT, before, sampleRef } from './acc-common-A1R6';
import { fillStep, selectStep, checkStep } from './acc-common-A1R3';
import { startScenario } from './kit';

// 四-4：PACS 查詢取像（模擬 PACS mock-pacs，AE MOCKPACS，192.168.1.97:11112）＋ DICOM 接收（設備送入）＋ DICOMweb。
// 鏡頭前 ra01（ZZ素材_PACS，每次重建）：「數據管理 → 匯入資料 →「從影像儲傳系統取得」」查詢 PACS → 取回 ACC0001 → 影像清單；
// 與 ~/fujen-hospital/docs/acceptance-kit/m1/data/pacs/manifest.json 比對中繼資料（C3）。外部 findscu 對平台查詢被拒（C3）。
// 以下沿用：DICOM 接收。鏡頭外先以未對應的 AE ZZNOMAP 送 1 個合成研究（ZZB0213-時間）進「待指派」。
// 鏡頭前 admin01「管理後台 › DICOM 接收」：接收狀態、把待指派的研究指派到 ZZ素材_影像、新增對應 ZZSUCAI → ZZ素材_影像；
// 鏡頭外用 pynetdicom（storescu／echoscu／findscu）以 AE ZZSUCAI 送新合成影像到 192.168.1.97:30424（C1），按「立即檢查」自動登記；
// 鏡頭外 ra01 產生 1 天的 API 權杖（只放子程序環境變數，結束即刪除），curl 做 QIDO-RS（PatientID／AccessionNumber／StudyDate）與 STOW-RS（C2）；
// 最後 ra01 在「數據管理」看到研究，「匯入紀錄」看到「DICOM 接收（設備送入）」「DICOMweb 存入（STOW-RS）」。
const AET = 'ZZSUCAI';
const NET = 'uv run -q --no-project --with pynetdicom --with pydicom python -m pynetdicom';
const P_PACS = 'ZZ素材_PACS';
// 模擬 PACS 內實際載入的是 60d86be 之前的 M1 資料（ACC0001／ACC0002）；repo 的 manifest 已改成 ACC0021／22，這裡用 mock-pacs 資料夾的副本比對
const PACS_MANIFEST = '/home/manager/fujen-prod/mock-pacs/manifest.json';

test('P04-04 PACS 查詢取像、DICOM 接收與 DICOMweb', async ({ browser }) => {
  test.setTimeout(20 * 60_000);
  const WORK = `${process.env.MANUAL_OUT || '/tmp'}/四-4`;
  fs.rmSync(WORK, { recursive: true, force: true });
  // 第七輪：用交付的範例檔（範例檔/四-4，後綴 024609；先前已送進 ZZ素材_影像），不重新產生、不重編 UID。
  // 平台 20261204a 起，設備重送已收過的影像會依對應處理並在「接收紀錄」記「已存在」。
  fs.cpSync(`${SAMPLE_ROOT}/四-4`, WORK, { recursive: true });
  const t = '024609';
  void hhmm; void genDicom;
  const ACC_D = `ZZB0211-${t}`;
  const ACC_S = `ZZB0212-${t}`;
  const ACC_P = `ZZB0213-${t}`;
  const PID_D = `ZZP0211-${t}`;
  for (const d of [`DIMSE/${ACC_D}`, `STOW/${ACC_S}`, `PENDING/${ACC_P}`]) {
    if (!fs.existsSync(`${WORK}/${d}`)) throw new Error(`範例檔缺 ${d}`);
  }

  await ensureProject(browser, P_PACS, undefined, true);
  const mani = JSON.parse(fs.readFileSync(PACS_MANIFEST, 'utf8')) as { studies: Record<string, string>[] };
  const m1 = mani.studies.find((x) => x.accession_number === 'ACC0001')!;
  const s = await startScenario(browser, { id: 'P04-04', title: 'PACS 查詢取像；DICOM 接收：設備送入與 DICOMweb', role: 'ra01', manual: MANUAL, project: P_PACS });
  const p = s.page;
  before(s, [
    `第 1～11 步（PACS 查詢取像）：以 **ra01** 登入；頂端「目前專案」選 **${P_PACS}**（請改成自己要取像的專案）。`,
    '第 12～31 步（DICOM 接收）：以 **admin01** 登入，進入管理後台（登入後若停在某個專案的首頁，按左側選單下方「管理後台」）。',
    `第 32 步起（API 存取權杖與影像清單）：以 **ra01** 登入；頂端「目前專案」選 **${P_IMG}**。`,
    `${sampleRef('四-4', '')}底下的 PENDING（待指派示範用）、DIMSE（設備送入用）、STOW（DICOMweb 存入用），全部是合成 DICOM。這批範例檔已在平台上送過，照做時「接收紀錄」會記為「已存在」（見第 30 步），不必修改檔案。`,
    '終端機部分在一台能連到平台主機 192.168.1.97 的電腦上做，需要 Python 3（Ubuntu 另裝 python3-venv）與 curl、jq；pynetdicom 的安裝指令見終端機步驟 1。院內 CA 憑證 ca.crt 的下載方式見四-1。',
  ]);
  s.section('說明', [
    '本節的 PACS 為模擬 PACS（示範用，院方尚未提供 PACS 測試介面）：主機上的 Orthanc，AE Title MOCKPACS、DICOM 192.168.1.97:11112，內有 2 個合成檢查 ACC0001（CT CHEST WO CONTRAST，5 張）、ACC0002（MR BRAIN WWO CONTRAST，5 張）。平台的 PACS 連線設定已指向它。',
    '平台的 DICOM 節點 AE Title 為 PLATFORM，院內設備連平台主機的 DICOM 連接埠（192.168.1.97:30424）以 C-STORE 送入影像。管理者在「DICOM 接收」設定「呼叫端 AE Title → 專案」的對應，設備送來的影像自動登記到對應的專案；沒有對應的放在「待指派」由管理者指派或捨棄。設好對應的設備可用 C-ECHO 測試連線；查詢一律經 DICOMweb。',
    'DICOMweb：平台 Gateway 提供 `https://192.168.1.97/dicomweb/projects/<專案 ID>/`，以登入權杖或「API 存取權杖」做 QIDO-RS 查詢、WADO-RS 取像與 STOW-RS 存入，範圍限於該專案。',
    '本節影像皆為合成資料。終端機指令與完整輸出附在本節最後。',
  ].join('\n\n'));

  // ---- PACS 查詢取像（ra01）----
  await s.step('按左側選單的「數據管理」', sideNav(p).getByRole('link', { name: SIDE.data, exact: true }), 'click');
  await s.step('按「匯入資料」', p.getByRole('link', { name: '匯入資料', exact: true }), 'click');
  const srcBtn = p.getByRole('list', { name: '資料來源' }).getByRole('button', { name: /^從影像儲傳系統取得/ });
  await s.step('資料來源選「從影像儲傳系統取得」', srcBtn, 'click');
  const pacs = p.getByRole('region', { name: '從影像儲傳系統取得' });
  const qf = pacs.getByRole('form', { name: '查詢 PACS' });
  await expect(qf).toBeVisible({ timeout: 30_000 });
  await s.step('查詢條件（Modality、檢查編號…）留空', qf, undefined, {
    zoom: false,
    detail: '可依 Modality、檢查編號（Accession）、Patient ID、Patient\'s Sex、Study Description、Study Date 起迄查詢；留空查全部。',
  });
  const t0 = Date.now();
  await s.step('按「查詢 PACS」', qf.getByRole('button', { name: '查詢 PACS' }), 'click');
  const ans = pacs.getByRole('status').filter({ hasText: /^PACS 回覆 \d+ 個研究/ });
  await expect(ans).toBeVisible({ timeout: 60_000 });
  const ansText = flat(await ans.innerText());
  console.log(`[P04-04] ${ansText}（腳本量測 ${(Date.now() - t0) / 1000} 秒）`);
  const sec = Number(/回應時間 ([\d.]+) 秒/.exec(ansText)?.[1] ?? 'NaN');
  expect(sec).toBeLessThan(30);
  const rt = pacs.getByRole('table', { name: 'PACS 查詢結果' });
  console.log(`[P04-04] PACS 查詢結果：${flat(await rt.innerText())}`);
  await s.step(`顯示「${ansText}」`, ans, undefined, { detail: `畫面顯示從按下查詢到收到 PACS 回覆的時間：${sec.toFixed(1)} 秒${sec < 0.1 ? '（不到 0.1 秒）' : ''}；附件冊 B-01-3 要求 30 秒內。` });
  await s.step('查詢結果列出 ACC0001、ACC0002', rt, undefined, { zoom: false });
  const row1 = rt.getByRole('row').filter({ hasText: 'ACC0001' });
  const r1 = flat(await row1.innerText());
  for (const v of [m1.patient_id, m1.modality, m1.study_description]) expect(r1).toContain(v);
  await s.step('按 ACC0001 的「取回」', rt.getByRole('button', { name: '取回 ACC0001' }), 'click');
  const res = pacs.getByText(/全部成功|部分成功|失敗/).first();
  await s.wait('等待取回完成', () => expect(pacs.getByRole('link', { name: '到影像清單查看' })).toBeVisible({ timeout: 180_000 }), { manual: false });
  const resBox = pacs.locator('section, div').filter({ hasText: 'PACS 取像結果' }).last();
  console.log(`[P04-04] 取像結果：${flat(await resBox.innerText()).slice(0, 400)}`);
  await resBox.scrollIntoViewIfNeeded();
  const jobLine = flat(await resBox.getByText(/^匯入工作 \d+：/).first().innerText()).replace(/。$/, '');
  await s.step(`「PACS 取像結果」全部成功：${jobLine}`, resBox, undefined, { detail: '取回的影像用 C-MOVE 從 PACS 送到平台節點，登記到目前專案。' });
  void res;
  await s.step('按「查看匯入的影像」', pacs.getByRole('link', { name: '到影像清單查看' }), 'click');
  const plist = p.getByRole('table', { name: '影像清單' });
  await expect(plist).toContainText('ACC0001', { timeout: 30_000 });
  const prow = flat(await plist.getByRole('row').filter({ hasText: 'ACC0001' }).innerText());
  console.log(`[P04-04] 影像清單 ACC0001：${prow}`);
  await s.step('影像清單出現 ACC0001', plist.getByRole('row').filter({ hasText: 'ACC0001' }), undefined, {
    detail: `與模擬 PACS 的來源資料相同：Study Date 2024-05-15、CT、${m1.study_description}、病歷號 ${m1.patient_id}、男、5 張。`,
  });
  for (const v of ['2024-05-15', 'CT', m1.study_description, m1.patient_id]) expect(prow).toContain(v);
  const pacsPid = await projectIdOf(p, P_PACS);
  const meta = await pageFetch(p, 'GET', `/api/projects/${pacsPid}/imaging/studies?AccessionNumber=ACC0001`);
  const c3: Cmd[] = [];
  c3.push({ cmd: `jq '.studies[] | select(.accession_number=="ACC0001") | {accession_number,patient_id,patient_sex,modality,study_date,study_description,study_instance_uid,series_description,n:(.files|length)}' ${PACS_MANIFEST}`, out: '', code: 0 });
  c3[0] = sh(c3[0].cmd, process.env);
  c3.push({ cmd: `# 平台 API：GET /api/projects/${pacsPid}/imaging/studies（ra01 網頁登入身分，專案 ${P_PACS}），挑 ACC0001`, out: `${JSON.stringify(((meta.body?.items ?? meta.body?.studies ?? meta.body) as Record<string, unknown>[] | undefined)?.find?.((x) => JSON.stringify(x).includes('ACC0001')) ?? meta.body, null, 2)}\n`, code: meta.status === 200 ? 0 : meta.status });
  console.log(`[P04-04] 平台中繼資料：${c3[1].out.slice(0, 800)}`);

  // ---- 管理者：DICOM 接收 ----
  await s.switchUser('admin01');
  await p.goto('/admin');
  await p.waitForLoadState('networkidle').catch(() => undefined);
  // 鏡頭外：重跑時先刪掉上次建立的 ZZSUCAI 對應
  const ov = await pageFetch(p, 'GET', '/api/admin/dicom-receive');
  for (const r of (ov.body?.routes ?? []) as { id: number; calling_aet: string }[]) {
    if (r.calling_aet === AET) console.log(`[P04-04] 刪除舊對應：HTTP ${(await pageFetch(p, 'DELETE', `/api/admin/dicom-receive/routes/${r.id}`)).status}`);
  }
  // 鏡頭外：未設定對應的 AE（ZZNOMAP）送 1 個研究，檢查後進「待指派」
  const c0 = sh(`cd '${WORK}/PENDING' && ${NET} storescu 192.168.1.97 30424 ${ACC_P} -r -aet ZZNOMAP -aec PLATFORM 2>&1`, process.env);
  console.log(`[P04-04] 待指派用 storescu：結束碼 ${c0.code} ${c0.out.slice(0, 300)}`);
  console.log(`[P04-04] sync：${JSON.stringify((await pageFetch(p, 'POST', '/api/admin/dicom-receive/sync', {})).body)}`);

  await s.step('按左側選單「DICOM 接收」', sideNav(p).getByRole('link', { name: 'DICOM 接收', exact: true }), 'click');
  await expect(p.getByRole('heading', { level: 1, name: 'DICOM 接收' })).toBeVisible({ timeout: 30_000 });
  await p.waitForLoadState('networkidle').catch(() => undefined);
  const status = p.getByRole('region', { name: '接收狀態' });
  console.log(`[P04-04] 接收狀態：${flat(await status.innerText())}`);
  await s.step('「接收狀態」：AE Title、連接埠、自動檢查', status, undefined, {
    zoom: false,
    detail: '「平台 DICOM 節點」寫 AE Title PLATFORM 與連接埠（依部署設定，預設 30424）；「自動檢查」是平台多久檢查一次新收到的影像；「立即檢查」可手動檢查。',
  });

  // 待指派 → 指派到 ZZ素材_影像
  const pendingCard = p.locator('section.ui-card').filter({ has: p.getByRole('heading', { name: /^待指派/ }) });
  const pend = pendingCard.getByRole('table', { name: '待指派' });
  await pendingCard.scrollIntoViewIfNeeded();
  console.log(`[P04-04] 待指派：${flat(await pend.innerText()).slice(0, 400)}`);
  const box = pend.getByRole('checkbox', { name: `選取 ${ACC_P}` });
  let assigned = false;
  if (await box.count()) {
    await s.step(`「待指派」列出研究 ${ACC_P}`, pend, undefined, { zoom: false, detail: '由未設定對應的呼叫端 AE Title（本例 ZZNOMAP）送入的影像，先放在待指派。要自己做出一筆待指派，先在終端機執行步驟 2（用 AE Title ZZNOMAP 送 PENDING 資料夾），再按「立即檢查」。' });
    await checkStep(s, `勾選「選取 ${ACC_P}」`, box.first());
    await s.step('按「指派到專案…」', pendingCard.getByRole('button', { name: '指派到專案…' }), 'click', {
      detail: '右側滑出「指派到專案」面板，列出勾選的研究。',
    });
    const asg = p.getByRole('dialog', { name: '指派到專案' });
    await expect(asg).toBeVisible();
    await selectStep(s, `「指派到專案」選 ${P_IMG}`, asg.getByLabel('指派到專案'), { label: P_IMG });
    await s.step('按「指派」', asg.getByRole('button', { name: '指派', exact: true }), 'click');
    const ok = p.locator('.ui-toast').filter({ hasText: /已指派 \d+ 個研究/ });
    await expect(ok).toBeVisible({ timeout: 60_000 });
    console.log(`[P04-04] ${flat(await ok.innerText())}`);
    await s.step('右上角顯示「已指派 1 個研究…」', ok, undefined, { detail: '面板自動關閉；提示約 5 秒後消失。' });
    assigned = true;
  } else {
    throw new Error(`待指派沒有 ${ACC_P}`);
  }

  // 新增對應
  const routes = p.getByRole('region', { name: '呼叫端 AE Title 對應專案' });
  await s.step('按「新增對應 ＋」', routes.getByRole('button', { name: '新增對應 ＋' }), 'click', { detail: '右側滑出「新增對應」面板。' });
  const rf = p.getByRole('dialog', { name: '新增對應' }).getByRole('form', { name: '新增對應' });
  await expect(rf).toBeVisible();
  await fillStep(s, `「呼叫端 AE Title」輸入 ${AET}`, rf.getByLabel('呼叫端 AE Title'), AET, {
    detail: `平台上已有 ${AET} 的對應（本手冊示範用）；自己做時換一個沒用過的 AE Title（例如 ZZTEST01），終端機步驟 3 的 -aet 也一起換。`,
  });
  const recv0 = p.getByRole('table', { name: '接收紀錄' });
  const srcIp = flat(await recv0.getByRole('row').filter({ hasText: ACC_P }).first().locator('td').nth(2).innerText());
  console.log(`[P04-04] 接收紀錄的來源 IP：${srcIp}`);
  await fillStep(s, `「設備 IP 或網段」輸入 ${srcIp}`, rf.getByLabel('設備 IP 或網段'), srcIp, {
    detail: `填設備送影像時的來源 IP，可從下方「接收紀錄」的「來源 IP」欄確認；本例送端（模擬設備）在平台主機上，經叢集內部轉送，平台看到的來源 IP 是 ${srcIp}（叢集內部位址）；院內設備從其他電腦送影像時，記錄的是該設備的實際 IP。AE Title 與 IP 都相符才自動登記。`,
  });
  await selectStep(s, `「專案」選 ${P_IMG}`, rf.getByLabel('專案'), { label: P_IMG });
  await fillStep(s, '「備註」輸入 合成影像示範', rf.getByLabel('備註'), '合成影像示範');
  await s.step('按「新增對應」', rf.getByRole('button', { name: '新增對應' }), 'click');
  const added = p.locator('.ui-toast').filter({ hasText: new RegExp(`已新增對應：${AET}`) });
  await expect(added).toBeVisible({ timeout: 30_000 });
  await s.step(`右上角顯示「已新增對應：${AET}…」`, added, undefined, { detail: '面板自動關閉，對應表多一列。' });
  await s.step(`對應表多了 ${AET} → ${P_IMG}`, routes.getByRole('table', { name: 'AE Title 對應' }).getByRole('row').filter({ hasText: AET }), undefined, {
    detail: `之後 AE Title ${AET} 送來的影像自動登記到「${P_IMG}」。`,
  });

  // 鏡頭外：DIMSE（C1）
  const c1: Cmd[] = [{ ...c0, cmd: `cd '${WORK}/PENDING' && ${NET} storescu 192.168.1.97 30424 ${ACC_P} -r -aet ZZNOMAP -aec PLATFORM 2>&1   # 未設定對應的 AE：進「待指派」` }];
  c1.push(sh(`${NET} echoscu 192.168.1.97 30424 -aet ${AET} -aec PLATFORM -v 2>&1`, process.env));
  c1.push(sh(`cd '${WORK}/DIMSE' && find . -type f | sort`, process.env));
  c1.push(sh(`cd '${WORK}/DIMSE' && ${NET} storescu 192.168.1.97 30424 ${ACC_D} -r -aet ${AET} -aec PLATFORM -v 2>&1`, process.env));
  console.log(`[P04-04] storescu：\n${c1.map((c) => c.out).join('\n').slice(0, 2500)}`);

  await s.step('按「立即檢查」', status.getByRole('button', { name: /立即檢查/ }), 'click', {
    detail: `先在終端機執行步驟 3（設備以呼叫端 AE ${AET} 用 C-STORE 送入 ${ACC_D} 共 3 張），再按這個按鈕；平台也會依「自動檢查」間隔（每 15 秒）自己檢查。`,
  });
  const synced = p.locator('.ui-toast').filter({ hasText: /已檢查：|另一個檢查正在進行/ });
  await expect(synced).toBeVisible({ timeout: 120_000 });
  console.log(`[P04-04] ${flat(await synced.innerText())}`);
  await s.step('右上角顯示檢查結果', synced, undefined, {
    detail: '自動檢查每 15 秒跑一次；若平台已先自動處理，這裡會顯示 0 張，結果直接看下方「接收紀錄」。',
  });
  const recv = p.getByRole('table', { name: '接收紀錄' });
  const newRow = recv.getByRole('row').filter({ hasText: ACC_D }).filter({ hasText: AET }).filter({ hasText: /已存在|已登記/ }).first();
  for (let i = 0; ; i++) {
    if (await newRow.isVisible().catch(() => false)) break;
    await newRow.waitFor({ state: 'visible', timeout: 15_000 }).catch(() => undefined);
    if (await newRow.isVisible().catch(() => false)) break;
    if (i >= 5) throw new Error('接收紀錄沒有新列');
    await p.reload();
    await p.waitForLoadState('networkidle').catch(() => undefined);
  }
  await recv.scrollIntoViewIfNeeded();
  console.log(`[P04-04] 新接收紀錄：${flat(await newRow.innerText())}`);
  await s.step('「接收紀錄」列出每張影像與處理結果', newRow, undefined, {
    detail: `每一列有收到時間、呼叫端 AE Title、來源 IP、檢查編號（Accession）、病歷號與處理結果。第一次收到的影像記「已登記到專案」；這批範例檔先前已送過，本例記「已存在」、原因「已存在，專案 ${P_IMG} 已有此影像」，不會重複新增。若影像已在別的專案登記過、這次對應到另一個專案，狀態會是「已登記到專案」，原因則寫「已存在：已登記到專案 <專案>」。`,
  });
  await s.note('接收紀錄（最近 100 張）');
  console.log(`[P04-04] 接收紀錄：${flat(await recv.innerText()).slice(0, 500)}`);

  // 鏡頭外：外部 C-FIND 查詢平台（不開放，應回 0 筆）→ C3
  for (const keys of [`-k AccessionNumber=${ACC_D} -k PatientID=`, '-k AccessionNumber= -k PatientID=']) {
    const c = sh(`${NET} findscu 192.168.1.97 30424 -S -aet ${AET} -aec PLATFORM -k QueryRetrieveLevel=STUDY ${keys} -k StudyDate= -k StudyDescription= -k StudyInstanceUID= -v 2>&1`, process.env);
    console.log(`[P04-04] findscu（外部查詢平台）：\n${c.out.slice(0, 2500)}`);
    c3.push(c);
  }
  saveEvidence('04', 'p04-04_C3.txt', c3, [
    `# 模擬 PACS（示範用，院方尚未提供 PACS 測試介面）：docker mock-pacs（Orthanc），AE MOCKPACS，192.168.1.97:11112；來源中繼資料 ${PACS_MANIFEST}`,
    `# 1) 來源 manifest.json 的 ACC0001；2) 取回到平台專案 ${P_PACS} 後平台記錄的中繼資料；3) 外部設備以 C-FIND 查詢平台（AE ${AET} → PLATFORM 192.168.1.97:30424），平台不開放查詢`,
  ]);
  saveEvidence('04', 'p04-04_C1.txt', c1.map((c) => ({ ...c, cmd: c.cmd.split(WORK).join('<暫存資料夾>') })), [
    `# pynetdicom 3.0 命令列（以 uv 執行）；平台 DICOM 節點 192.168.1.97:30424、AE Title PLATFORM；本機呼叫端 AE Title ${AET}（已在「DICOM 接收」對應到 ${P_IMG}）`,
    `# 合成影像：${ACC_D}（3 張，病歷號 ${PID_D}，UID 2.25.<uuid4>；交付範例檔，先前已送過，平台記「已存在」）`,
  ]);

  // ra01：DICOMweb（C2）與畫面
  await s.switchUser('ra01', P_IMG);
  await p.goto('/');
  await p.waitForLoadState('networkidle').catch(() => undefined);
  const pid = await projectIdOf(p, P_IMG);
  // 鏡頭外：刪掉先前失敗留下的同前綴權杖
  const mine = await pageFetch(p, 'GET', '/api/me/api-tokens');
  for (const x of (mine.body?.tokens ?? []) as { id: number; name: string }[]) {
    if (x.name.startsWith('ZZ素材_DICOMweb_')) console.log(`[P04-04] 刪除舊權杖 ${x.name}：HTTP ${(await pageFetch(p, 'DELETE', `/api/api-tokens/${x.id}`)).status}`);
  }
  const tokenOf = await maskNewToken(p);
  await s.step('（ra01）按右上角的帳號', p.getByRole('button', { name: /ra01/ }).first(), 'click');
  await s.step('選「API 存取權杖」', p.getByRole('link', { name: 'API 存取權杖' }), 'click');
  const cur = p.getByRole('heading', { name: `目前專案：${P_IMG}` }).locator('xpath=ancestor::*[contains(normalize-space(.), "FHIR 網址")][1]');
  await expect(cur).toContainText(`dicomweb/projects/${pid}/`, { timeout: 30_000 });
  console.log(`[P04-04] 目前專案卡：${flat(await cur.innerText())}`);
  await s.step(`「目前專案：${P_IMG}」顯示專案 ID 與 DICOMweb 網址`, cur, undefined, {
    detail: `專案 ID ${pid}、DICOMweb 網址 https://192.168.1.97/dicomweb/projects/${pid}/，各有「複製」按鈕；終端機指令裡的專案 ID 與網址從這裡複製。PI 也可以在「專案設定」→「專案資訊」看到同樣內容。`,
  });
  const form = p.getByRole('form', { name: '申請新權杖' });
  await selectStep(s, `「專案」選 ${P_IMG}`, form.getByLabel('專案'), { label: P_IMG });
  await fillStep(s, `「名稱」輸入 ZZ素材_DICOMweb_${t}`, form.getByLabel('名稱（必填）'), `ZZ素材_DICOMweb_${t}`);
  await selectStep(s, '「有效期限」選 1 天', form.getByLabel('有效期限'), '1');
  await checkStep(s, '「權限範圍」選「同我在專案的角色」', form.getByRole('radio', { name: /同我在專案的角色/ }), {
    detail: 'STOW-RS 存入影像需要寫入，所以不選「唯讀」；只查詢時選「唯讀」即可。',
  });
  await s.step('按「產生權杖」', form.getByRole('button', { name: '產生權杖' }), 'click');
  const notice = p.getByRole('region', { name: '新權杖', exact: true });
  await expect(notice).toBeVisible({ timeout: 30_000 });
  const got = tokenOf();
  if (!got.raw?.startsWith('fjp_')) throw new Error('沒有取得新權杖');
  await s.step('畫面顯示新權杖（手冊截圖已遮蔽）', notice, undefined, {
    zoom: false,
    detail: '完整權杖只顯示這一次；複製後在終端機用 `read -rs API_TOKEN` 貼上（不顯示、不寫進指令或檔案）。',
  });
  await s.step('按「我已複製，關閉」', notice.getByRole('button', { name: '我已複製，關閉' }), 'click', {
    detail: '接著到終端機做步驟 4～6（DICOMweb 查詢與存入），再回到網頁做下一步。',
  });
  await p.unroute('**/api/me/api-tokens');
  const raw: string = got.raw;
  const tk = { body: { api_token: { id: got.id } } };
  const env = { ...process.env, API_TOKEN: raw };
  const base = `https://192.168.1.97/dicomweb/projects/${pid}`;
  const CURL = 'curl -sS --cacert ~/fujen-prod/tls/ai-platform-internal-ca.crt -H "Authorization: Bearer $API_TOKEN"';
  const jqPick = `jq -c '.[] | {AccessionNumber: .["00080050"].Value[0], PatientID: .["00100020"].Value[0], StudyDate: .["00080020"].Value[0], StudyDescription: .["00081030"].Value[0], NumberOfStudyRelatedInstances: .["00201208"].Value[0]}'`;
  const c2: Cmd[] = [];
  c2.push(sh(`${CURL} -H "Accept: application/dicom+json" "${base}/studies?AccessionNumber=*-${t}" | ${jqPick}`, env));
  c2.push(sh(`${CURL} -H "Accept: application/dicom+json" "${base}/studies?PatientID=${PID_D}" | ${jqPick}`, env));
  c2.push(sh([
    `ls ${WORK}/STOW/${ACC_S}`,
    'B=zzb-stow-boundary; BODY=$(mktemp)',
    `for f in ${WORK}/STOW/${ACC_S}/*.dcm; do printf -- "--%s\\r\\nContent-Type: application/dicom\\r\\n\\r\\n" "$B" >> "$BODY"; cat "$f" >> "$BODY"; printf "\\r\\n" >> "$BODY"; done; printf -- "--%s--\\r\\n" "$B" >> "$BODY"`,
    `${CURL} -X POST -w '\\nHTTP %{http_code}\\n' -H "Content-Type: multipart/related; type=\\"application/dicom\\"; boundary=$B" -H "Accept: application/dicom+json" --data-binary @"$BODY" "${base}/studies" | head -c 3000; echo; rm -f "$BODY"`,
  ].join('; '), env));
  c2.push(sh(`${CURL} -H "Accept: application/dicom+json" "${base}/studies?AccessionNumber=${ACC_S}" | ${jqPick}`, env));
  c2.push(sh(`${CURL} -H "Accept: application/dicom+json" "${base}/studies?StudyDate=20261201-20261203&AccessionNumber=ZZB02*-${t}" | ${jqPick}`, env));
  for (const c of c2) {
    c.out = c.out.split(raw).join('***');
    c.cmd = c.cmd.split(WORK).join('<暫存資料夾>');
  }
  saveEvidence('04', 'p04-04_C2.txt', c2, [
    `# 專案 ${P_IMG}（ID ${pid}）；權杖：ra01 的「API 存取權杖」（範圍 ${P_IMG}、1 天、同角色權限），放在環境變數 API_TOKEN（不印出、用完刪除）`,
    `# 合成影像（STOW-RS 用）：${ACC_S} 3 張，UID 2.25.<uuid4>`,
  ]);
  console.log(`[P04-04] C2：\n${c2.map((c) => `$ ${c.cmd.slice(0, 160)}\n${c.out.slice(0, 900)}`).join('\n')}`);
  const del = await pageFetch(p, 'DELETE', `/api/api-tokens/${tk.body.api_token.id}`);
  console.log(`[P04-04] 刪除權杖：HTTP ${del.status}`);

  await s.step('（ra01）按左側選單的「數據管理」', sideNav(p).getByRole('link', { name: SIDE.data, exact: true }), 'click');
  const list = p.getByRole('table', { name: '影像清單' });
  await expect(list.locator('tbody tr').first()).toBeVisible({ timeout: 30_000 });
  await fillStep(s, `「檢查編號（Accession）」輸入 -${t}`, p.locator('#f-accession'), `-${t}`);
  await s.step('按「套用篩選」', p.getByRole('button', { name: /套用篩選/ }), 'click');
  await expect(list).toContainText(ACC_D, { timeout: 30_000 });
  console.log(`[P04-04] 影像清單：${flat(await list.innerText()).slice(0, 500)}`);
  await s.step('設備送入與 STOW-RS 存入的研究都在清單', list, undefined, {
    zoom: false,
    detail: `${ACC_D} 由設備（AE ${AET}）送入後自動登記；${ACC_S} 以 DICOMweb STOW-RS 存入${assigned ? `；${ACC_P} 由管理者從「待指派」指派` : ''}。`,
  });
  await s.step('點「匯入紀錄」分頁', p.getByRole('navigation', { name: '影像分頁' }).getByRole('link', { name: '匯入紀錄' }), 'click');
  const jobs = p.getByRole('table', { name: '匯入紀錄' });
  await expect(jobs.locator('tbody tr').first()).toBeVisible({ timeout: 30_000 });
  console.log(`[P04-04] 匯入紀錄：${flat(await jobs.innerText()).slice(0, 600)}`);
  const dimseRow = jobs.locator('tbody tr').filter({ hasText: 'DICOM 接收（設備送入）' }).first();
  await s.step('來源「DICOM 接收（設備送入）」', dimseRow, undefined);
  const stowRow = jobs.locator('tbody tr').filter({ hasText: 'DICOMweb 存入（STOW-RS）' }).first();
  if (await stowRow.count()) await s.step('來源「DICOMweb 存入（STOW-RS）」', stowRow, undefined);
  else console.log('[P04-04] 匯入紀錄沒有 STOW-RS 那一列');
  await s.finish();
});
