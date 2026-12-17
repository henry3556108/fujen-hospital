import fs from 'node:fs';
import { expect, test, type Page } from '@playwright/test';
import { SIDE, sideNav } from '../e2e-acceptance/helpers';
import { EVIDENCE, MANUAL, flat, pageFetch, projectIdOf, saveEvidence, sh, type Cmd } from './acc-common-B';
import { userPage } from '../e2e-acceptance/ops';
import { C_PROJECT as P_IMG, confirmSettings } from './acc-common-C';
import { waitJobsIdle } from './acc-common-A2R7';
import { startScenario } from './kit';
import { C_PREP_IMG, IMPORT_DIR, prep } from './acc-common-A2R6';

// FHIR 準備用的合成診斷（病歷號對到 ZZ素材_建模 的 ZZC-0001～ZZC-0015；不含真實病人資料）
const FHIR_DIAG: [string, 'Condition' | 'DiagnosticReport', string][] = Array.from({ length: 15 }, (_, i) => [
  `ZZC-${String(i + 1).padStart(4, '0')}`, i < 10 ? 'Condition' : 'DiagnosticReport', i % 2 === 0 ? 'abnormal' : 'normal',
]);
/** 診斷表（合成）：影像編號對照 15 列（ZZC0001～ZZC0015）、病歷號對照 6 列（ZZC-0001～ZZC-0006） */
const C_DIR = '/home/manager/fujen-prod/manual/資料/zz素材/C建模';
const DIAG_ACC = `${C_DIR}/診斷結果-影像編號.csv`;
const DIAG_PID = `${C_DIR}/診斷結果-病歷號.csv`;function bundle() {
  const MRN = 'urn:ai-platform:mrn';
  const DIAG_ID = 'urn:zz-sucai:diagnosis'; // 合成診斷的識別碼：重跑時已存在就不重複建立
  const entry: unknown[] = [];
  for (const [pid, kind, label] of FHIR_DIAG) {
    entry.push({
      fullUrl: `urn:uuid:${crypto.randomUUID()}`,
      resource: { resourceType: 'Patient', identifier: [{ system: MRN, value: pid }], name: [{ family: 'ZZ', given: ['SYNTH'] }] },
      request: { method: 'POST', url: 'Patient', ifNoneExist: `identifier=${MRN}|${pid}` },
    });
    const subject = { reference: `Patient?identifier=${MRN}|${pid}` };
    entry.push(kind === 'Condition'
      ? { fullUrl: `urn:uuid:${crypto.randomUUID()}`, resource: { resourceType: 'Condition', identifier: [{ system: DIAG_ID, value: pid }], subject, code: { text: label }, verificationStatus: { coding: [{ system: 'http://terminology.hl7.org/CodeSystem/condition-ver-status', code: 'confirmed' }] } }, request: { method: 'POST', url: 'Condition', ifNoneExist: `identifier=${DIAG_ID}|${pid}` } }
      : { fullUrl: `urn:uuid:${crypto.randomUUID()}`, resource: { resourceType: 'DiagnosticReport', identifier: [{ system: DIAG_ID, value: pid }], status: 'final', subject, code: { text: 'CT 報告（合成）' }, conclusion: label }, request: { method: 'POST', url: 'DiagnosticReport', ifNoneExist: `identifier=${DIAG_ID}|${pid}` } });
  }
  return { resourceType: 'Bundle', type: 'transaction', entry };
}

// 五-6（ra01）：在 ZZ素材_建模（ZZC0001～ZZC0020 合成胸部影像）「匯入診斷結果」：用檢查編號（Accession）與病歷號各匯入一次 CSV，各建一份標註資料集（只含這次匯入的標註），看類別統計；
// 再用「從 FHIR Server 取得診斷結果」查平台 FHIR Server 建一份資料集。鏡頭外 admin01 先以 Transaction Bundle 把合成 Patient／Condition／DiagnosticReport 寫入專案的 FHIR（C1）。
// 資料集名稱加執行時間，重跑不撞名。最後 pi01 用影像編號建立的資料集送出一次影像分類訓練並完成。
test('P05-06 匯入診斷結果 CSV 建立標註資料集', async ({ browser }) => {
  test.setTimeout(60 * 60_000);
  const s = await startScenario(browser, { id: 'P05-06', title: '匯入診斷結果 CSV，建立影像分類標註資料集', role: 'ra01', manual: MANUAL, project: P_IMG });
  const p = s.page;
  const t = new Date().toLocaleString('sv-SE', { timeZone: 'Asia/Taipei' }).slice(5, 16).replace(/[-: ]/g, '');
  const DS_ACC = `ZZ素材_診斷-影像編號_${t}`;
  const DS_PID = `ZZ素材_診斷-病歷號_${t}`;
  const DS_FHIR = `ZZ素材_診斷-FHIR_${t}`;
  const head = (f: string) => fs.readFileSync(f, 'utf8').trim().split('\n').join('\n');
  prep(s, 'ra01', P_IMG, [
    C_PREP_IMG.replace('影像編號 ', '檢查編號（Accession）'),
    IMPORT_DIR('範例檔/五-6/影像DICOM', '這些研究'),
    '診斷表範例檔（隨手冊交付）：`範例檔/五-6/診斷結果-影像編號.csv`、`範例檔/五-6/診斷結果-病歷號.csv`（內容見下方說明）。',
    '「從 FHIR Server 取得診斷結果」之前，FHIR Server 要先有這些病人的診斷（見下方說明「給資訊人員」）。',
    '最後送出訓練的部分改以 **pi01** 登入（同一個專案）。',
  ]);
  s.section('說明', `診斷表是 CSV，第一列是欄名。本節用兩份合成診斷表：\n\n「診斷結果-影像編號.csv」（15 列，檢查編號（Accession）對照）：\n\n\`\`\`\n${head(DIAG_ACC)}\n\`\`\`\n\n「診斷結果-病歷號.csv」（6 列，病歷號對照）：\n\n\`\`\`\n${head(DIAG_PID)}\n\`\`\`` + `\n\n從 FHIR Server 取得診斷之前，院內系統或系統管理者先以 FHIR Transaction Bundle 寫入病人（\`identifier\` 為 \`urn:ai-platform:mrn|\` 加病歷號，例如 \`urn:ai-platform:mrn|ZZC-0001\`，與專案影像的病歷號相同）與診斷。本例 15 位合成病人（病歷號 ZZC-0001～ZZC-0015）：10 筆 Condition（\`code.text\`）、5 筆 DiagnosticReport（\`conclusion\`），診斷的 \`subject\` 用 \`Patient?identifier=urn:ai-platform:mrn|ZZC-0001\` 這種寫法指到病人。寫入的回應為 HTTP 200，已存在的資料不重複建立。

（給資訊人員）寫入 FHIR 需要 Admin 帳號。以 admin01 登入 → 右上角帳號 →「API 存取權杖」→ 在「申請新權杖」的「專案」選 ZZ素材_建模（欄位下方會寫「專案 ID：19」，下面指令的 PID 就填這個數字；頁面上方「目前專案」卡顯示的是登入後所在的專案，admin01 預設是驗收示範專案，不要用那裡的專案 ID）→「名稱」輸入用途，例如 FHIR診斷匯入 →「權限範圍」選「同我在專案的角色」→ 按「產生權杖」並複製；同一頁下方可「下載院內 CA 憑證（ca.crt）」。範例檔（隨手冊交付）：\`範例檔/五-6/FHIR診斷-bundle.json\`。在放這兩個檔案的資料夾執行：

\`\`\`bash
export TOKEN='<貼上剛複製的權杖>'
export PID=19   # 申請表單「專案」選 ZZ素材_建模 後顯示的專案 ID
curl -sS --cacert ca.crt -X POST -H "Authorization: Bearer $TOKEN" \\
  -H "Content-Type: application/fhir+json" --data-binary @FHIR診斷-bundle.json \\
  -w '\\nHTTP %{http_code}\\n' "https://192.168.1.97/fhir/projects/$PID" | tail -c 120
# …
# HTTP 200
\`\`\`

用完到「API 存取權杖」把這張權杖刪除。`);

  async function importCsv(pg: Page, file: string, key: 'accession_number' | 'patient_id', keyText: string, name: string) {
    await s.step('按左側選單的「影像標註」', sideNav(pg).getByRole('link', { name: SIDE.labeling, exact: true }), 'click');
    await s.step('點上方分頁「標註資料集」', pg.locator('main').getByRole('link', { name: '標註資料集', exact: true }), 'click');
    await s.step('按「全部資料集」右上「匯入診斷結果」', pg.getByRole('button', { name: '匯入診斷結果', exact: true }), 'click', {
      detail: '右側滑出「匯入診斷結果」面板，上方分頁「CSV 診斷表」「FHIR Server」切換來源，預設是 CSV 診斷表。',
    });
    const dlg = pg.getByRole('dialog', { name: '匯入診斷結果' });
    const form = dlg.getByRole('form', { name: '匯入診斷結果' });
    await expect(form).toBeVisible({ timeout: 30_000 });
    await s.step('「CSV 檔」按「選擇檔案」，選診斷表 CSV', form.getByRole('button', { name: '選擇檔案' }), { upload: file });
    const fname = file.split('/').pop()!;
    const picked = form.getByText(fname, { exact: true });
    await expect(picked).toBeVisible();
    await s.step(`按鈕旁顯示已選的檔名「${fname}」`, picked, undefined);
    await form.locator('#csv-key').selectOption(key);
    await s.step(`「用哪一種編號對照影像」選「${keyText}」`, form.locator('#csv-key'), undefined, {
      detail: '「編號在哪一欄」「診斷在哪一欄」預設自動辨識，欄名不同時可手動指定。',
    });
    const preview = dlg.getByTestId('csv-preview');
    await expect(preview).toBeVisible({ timeout: 15_000 });
    console.log(`[P05-06] ${keyText} 預覽：${flat(await preview.innerText()).slice(0, 300)}`);
    await s.step('預覽：對照到幾筆影像、各診斷幾筆', preview, undefined, { zoom: false });
    await form.getByRole('radio', { name: /建立新資料集/ }).check();
    await s.step('選「建立新資料集（只含這次匯入的標註）」', form.getByRole('radio', { name: /建立新資料集/ }).locator('xpath=ancestor::label[1]').or(form.getByRole('radio', { name: /建立新資料集/ })).first(), undefined);
    await form.locator('#csv-dataset-name').fill(name);
    await s.step(`「新資料集名稱」輸入 ${name}`, form.locator('#csv-dataset-name'), undefined);
    await s.step('按「匯入」', form.getByRole('button', { name: /^匯入/ }), 'click');
    const result = dlg.getByTestId('csv-result');
    await expect(result).toBeVisible({ timeout: 60_000 });
    const txt = flat(await result.innerText());
    console.log(`[P05-06] ${keyText} 結果：${txt.slice(0, 400)}`);
    await s.step('匯入結果：對照到的研究與標註筆數', result, undefined, {
      zoom: false,
      detail: '結果留在面板裡。「新增」是這次新建立的分類標註；「未變動」是研究原本就有相同診斷的標註（例如之前匯入過同一份診斷表），不重複建立。兩者都會放進新資料集。',
    });
    return txt;
  }

  const r1 = await importCsv(p, DIAG_ACC, 'accession_number', '檢查編號（Accession）', DS_ACC);
  await s.step('按「查看這份標註資料集」', p.getByRole('dialog', { name: '匯入診斷結果' }).getByTestId('csv-result').getByRole('link', { name: '查看這份標註資料集' }), 'click');
  const sum = p.getByTestId('dataset-summary');
  await expect(sum).toBeVisible({ timeout: 30_000 });
  console.log(`[P05-06] 資料集摘要：${flat(await sum.innerText()).slice(0, 400)}`);
  await s.step('資料集摘要：類別與各類別筆數', sum, undefined);
  const detail = p.getByRole('table', { name: '資料集內的標註' });
  if (await detail.count()) {
    await detail.scrollIntoViewIfNeeded();
    await s.step('下方明細列出每一筆影像與診斷', detail, undefined, { zoom: false });
  }
  const url1 = p.url();

  const r2 = await importCsv(p, DIAG_PID, 'patient_id', '病歷號', DS_PID);
  await s.step('按「查看這份標註資料集」', p.getByRole('dialog', { name: '匯入診斷結果' }).getByTestId('csv-result').getByRole('link', { name: '查看這份標註資料集' }), 'click');
  await expect(sum).toBeVisible({ timeout: 30_000 });
  console.log(`[P05-06] 資料集摘要（病歷號）：${flat(await sum.innerText()).slice(0, 400)}`);
  await s.step('資料集摘要：類別與各類別筆數', sum, undefined);

  // ---- 從 FHIR Server 取得診斷結果 ----
  // 鏡頭外：admin01 把合成診斷寫入專案的 FHIR（Transaction Bundle）
  const pid = await projectIdOf(p, P_IMG);
  const adm = await userPage(browser, 'admin01');
  await adm.page.goto('/');
  await adm.page.waitForLoadState('networkidle').catch(() => undefined);
  const WORK = `${process.env.MANUAL_OUT || '/tmp'}/五-6`;
  fs.mkdirSync(WORK, { recursive: true });
  fs.writeFileSync(`${WORK}/bundle.json`, JSON.stringify(bundle(), null, 1));
  // 鏡頭外：admin01 以「API 存取權杖」（專案 ZZ素材_建模、同我在專案的角色）寫入，與手冊寫給資訊人員的作法相同；用完刪除
  const tk = await pageFetch(adm.page, 'POST', '/api/me/api-tokens', { name: 'ZZ素材_五-6FHIR寫入', project_id: pid, days: 1, scope: 'full' });
  if (tk.status !== 201) throw new Error(`申請權杖失敗：HTTP ${tk.status}`);
  const env = { ...process.env, ADMIN_TOKEN: tk.body.token as string };
  const tokId = tk.body.api_token.id as number;
  fs.copyFileSync(`${WORK}/bundle.json`, '/home/manager/fujen-prod/manual/交付/範例檔/五-6/FHIR診斷-bundle.json');
  const CURL = 'curl -sS --cacert ~/fujen-prod/tls/ai-platform-internal-ca.crt -H "Authorization: Bearer $ADMIN_TOKEN"';
  const c1: Cmd[] = [];
  c1.push(sh(`jq -c '.entry[] | {method: .request.method, url: .request.url, ifNoneExist: .request.ifNoneExist, resource: (.resource | {resourceType, identifier, subject, code, conclusion})} | del(..|nulls)' '${WORK}/bundle.json'`, env));
  c1.push(sh(`${CURL} -X POST -H "Content-Type: application/fhir+json" --data-binary @'${WORK}/bundle.json' -w '\nHTTP %{http_code}\n' https://192.168.1.97/fhir/projects/${pid} | tee '${WORK}/resp.txt' | tail -c 200; echo; head -n -1 '${WORK}/resp.txt' | jq -c '.entry[] | .response | {status, location}'`, env));
  for (const [mrn] of FHIR_DIAG.slice(0, 1)) {
    c1.push(sh(`${CURL} "https://192.168.1.97/fhir/projects/${pid}/Patient?identifier=urn:ai-platform:mrn|${mrn}" | jq -c '.entry[]?.resource | {id, identifier}'`, env));
  }
  console.log(`[P05-06] 刪除權杖 #${tokId}：HTTP ${(await pageFetch(adm.page, 'DELETE', `/api/api-tokens/${tokId}`)).status}`);
  await adm.ctx.close();
  for (const c of c1) c.cmd = c.cmd.split(WORK).join('<暫存資料夾>');
  saveEvidence('05', 'p05-06_C1.txt', c1, [
    `# 專案 ${P_IMG}（ID ${pid}）的 FHIR 端點 https://192.168.1.97/fhir/projects/${pid}；ADMIN_TOKEN＝admin01 在「API 存取權杖」申請的權杖（專案 ZZ素材_建模、同我在專案的角色；只放環境變數，不印出，用完刪除）`,
    '# bundle.json：15 位合成病人（病歷號 ZZC-0001～ZZC-0015，對到專案影像的病歷號），10 筆 Condition、5 筆 DiagnosticReport',
  ]);
  console.log(`[P05-06] FHIR C1：\n${c1.map((c) => `$ ${c.cmd.slice(0, 140)}\n${c.out.slice(0, 1200)}`).join('\n')}`);

  await s.step('按左側選單的「影像標註」', sideNav(p).getByRole('link', { name: SIDE.labeling, exact: true }), 'click');
  await s.step('點上方分頁「標註資料集」', p.locator('main').getByRole('link', { name: '標註資料集', exact: true }), 'click');
  await s.step('按「全部資料集」右上「匯入診斷結果」', p.getByRole('button', { name: '匯入診斷結果', exact: true }), 'click');
  const fdlg = p.getByRole('dialog', { name: '匯入診斷結果' });
  await s.step('面板上方點「FHIR Server」分頁', fdlg.getByRole('tab', { name: 'FHIR Server' }), 'click');
  const ff = fdlg.getByRole('form', { name: '從 FHIR Server 取得診斷結果' });
  await expect(ff).toBeVisible({ timeout: 30_000 });
  const fsec = fdlg.getByRole('tabpanel');
  await s.step('FHIR Server 分頁：依病歷號查詢診斷的表單', fsec, undefined, {
    zoom: false,
    detail: '依專案內影像的病歷號查詢平台整合的 FHIR Server，取得診斷（Condition）或檢查報告結論（DiagnosticReport）。',
  });
  for (const name of ['診斷（Condition）', '檢查報告結論（DiagnosticReport）']) {
    const cb = ff.getByRole('checkbox', { name });
    if (!(await cb.isChecked())) await s.step(`勾選「${name}」`, cb, 'click');
  }
  await s.step('「要查詢的診斷資料」兩種都勾選', ff.getByRole('group', { name: '要查詢的診斷資料' }), undefined);
  await ff.getByRole('radio', { name: /建立新資料集/ }).check();
  await s.step('選「建立新資料集（只含這次取得的標註）」', ff.getByRole('radio', { name: /建立新資料集/ }).locator('xpath=ancestor::label[1]').or(ff.getByRole('radio', { name: /建立新資料集/ })).first(), undefined);
  await ff.getByLabel('資料集名稱').fill(DS_FHIR);
  await s.step(`「資料集名稱」輸入 ${DS_FHIR}`, ff.getByLabel('資料集名稱'), undefined);
  await s.step('按「查詢並匯入」', ff.getByRole('button', { name: '查詢並匯入' }), 'click');
  const fr = fdlg.getByTestId('fhir-result');
  const ferr = fsec.locator('[role=alert]');
  await expect(fr.or(ferr).first()).toBeVisible({ timeout: 120_000 });
  const r3 = flat(await fsec.innerText());
  console.log(`[P05-06] FHIR 結果：${r3.slice(0, 600)}`);
  if (!(await fr.count())) throw new Error(`FHIR 取得失敗：${r3}`);
  if (/已標註 0 個研究/.test(r3)) throw new Error(`FHIR 沒有標註任何研究：${r3}`);
  await s.step('結果摘要：查詢幾位病人、標註幾個研究', fr.locator('.alert').first(), undefined, {
    detail: '「共查詢」是專案內所有影像的病歷號人數；有診斷的病人其研究都會放進新資料集。研究若已有之前從 FHIR Server 取得的相同診斷，摘要記為「未變動」，仍會列入這份新資料集；從 CSV 匯入的標註是另一筆，不影響這裡的數字。',
  });
  const miss = fr.getByRole('table', { name: '未標註的病人' });
  if (await miss.count()) {
    await miss.scrollIntoViewIfNeeded();
    const missTitle = flat(await fr.getByText(/^未標註的病人（\d+ 筆）$/).first().innerText().catch(() => '未標註的病人'));
    await s.step(`「${missTitle}」列出查無診斷的病歷號與原因`, miss, undefined, { zoom: false });
  }
  await s.step('按「查看這份標註資料集」', fr.getByRole('link', { name: '查看這份標註資料集' }), 'click');
  await expect(sum).toBeVisible({ timeout: 30_000 });
  const r4 = flat(await sum.innerText());
  console.log(`[P05-06] 資料集摘要（FHIR）：${r4.slice(0, 400)}`);
  await s.step('資料集摘要：類別與各類別筆數', sum, undefined, { detail: '只包含這次從 FHIR Server 取得的標註。' });

  // ---- 用建立的標註資料集送出訓練（pi01） ----
  const RUN = `ZZ素材_影像分類_診斷匯入_${t}`;
  await s.switchUser('pi01', P_IMG);
  await p.goto('/');
  await p.waitForLoadState('networkidle').catch(() => undefined);
  await s.step('（以 pi01 登入）按左側選單的「建模管理」', sideNav(p).getByRole('link', { name: SIDE.training, exact: true }), 'click');
  await s.step('按右上角「建立訓練任務」', p.getByRole('link', { name: '建立訓練任務', exact: true }).first(), 'click');
  await s.step('訓練種類選「影像分類」', p.locator('label.ui-option').filter({ hasText: '影像分類' }), 'click');
  await s.step('按「下一步：確認資料」', p.getByRole('button', { name: '下一步：確認資料' }), 'click');
  const dsSel = p.getByLabel('標註資料集', { exact: true });
  await expect(dsSel).toBeVisible();
  const opt = (await dsSel.locator('option').allInnerTexts()).find((o) => o.includes(DS_ACC));
  if (!opt) throw new Error(`找不到標註資料集 ${DS_ACC}`);
  await dsSel.selectOption({ label: opt });
  const card = p.getByTestId('label-dataset-summary');
  await expect(card).toBeVisible();
  await s.step(`「標註資料集」選 ${DS_ACC}`, dsSel, undefined, { detail: '就是前面用檢查編號（Accession）匯入診斷結果建立的資料集。' });
  console.log(`[P05-06] 訓練資料集：${flat(await card.innerText()).slice(0, 300)}`);
  await s.step('右側列出筆數與各 Label 的分布', card, undefined);
  await s.step('按「下一步：確認並送出」', p.getByRole('button', { name: '下一步：確認並送出' }), 'click');
  const tform = p.getByRole('form', { name: '確認並送出' });
  await expect(tform).toBeVisible();
  await s.step('展開「進階設定：訓練回合、學習率、資料增強與其他超參數」', tform.locator('summary', { hasText: /^進階設定：訓練回合/ }), 'click');
  const epochs = tform.getByLabel('訓練回合數', { exact: true });
  await epochs.fill('15');
  await s.step('「訓練回合數」填 15', epochs, undefined, { detail: '其餘參數用預設值。' });
  const cdlg = await confirmSettings(s, tform, RUN);
  await waitJobsIdle('P05-06');
  await s.step('按面板裡的「開始訓練」', cdlg.getByRole('button', { name: '開始訓練', exact: true }), 'click');
  await expect(p).toHaveURL(/\/training\/runs\/\d+$/, { timeout: 60_000 });
  const runUrl = p.url();
  const st = p.getByTestId('run-status');
  await s.wait('等待訓練完成（自動更新）', () => expect(st).toHaveText(/目前狀態：(已完成|失敗|已取消)/, { timeout: 40 * 60_000 }), { manual: false });
  const runStatus = flat(await st.innerText());
  console.log(`[P05-06] 訓練 ${runUrl}：${runStatus}`);
  expect(runStatus).toContain('已完成');
  await p.evaluate(() => window.scrollTo(0, 0));
  const mainBox = p.locator('main');
  console.log(`[P05-06] 結果頁：${flat(await mainBox.innerText()).slice(0, 900)}`);
  await s.note('訓練完成：目前狀態「已完成」', {
    detail: '結果頁上方列出這次訓練的狀態與主要指標；各資料集的完整指標與圖表見六-10。',
  });

  fs.mkdirSync(`${EVIDENCE}/05`, { recursive: true });
  fs.writeFileSync(`${EVIDENCE}/05/p05-06_datasets.json`, JSON.stringify({ DS_ACC, DS_PID, DS_FHIR, url_acc: url1, r1, r2, r3, r4, RUN, runUrl, runStatus }, null, 2));
  await s.finish();
});
