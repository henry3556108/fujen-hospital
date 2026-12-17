import fs from 'node:fs';
import path from 'node:path';
import { expect, test } from '@playwright/test';
import { sideNav } from '../e2e-acceptance/helpers';
import { ROOT, startScenario } from './kit';
import {
  FHIR_DATA, FHIR_PROJECT, GW, MANUAL, RULES, SRC, curl, deleteSources, ensureFhirData, ensureRules, projectIdOf, withApi, writeEvidence, type FhirObj,
} from './acc-common-D';
import { chosen, dropRepeatedStepHeads, filled, run, termShot } from './acc-common-C2';
import { maskRawTokens, openFhir, shEnv } from './acc-common-CR3';
import { before, resetSamples, sample, sampleText } from './acc-common-CR6';

// 十一-3 資料接入與交換：
// 一、四種來源（SQL＝主機上示範用 MySQL、CSV、HL7 V2、JSON），SQL 來源執行轉換；
// 二、對應規則：新增自訂規則 → 檢查格式 → 儲存 → 編輯 → 刪除；內建規則「檢視」→「複製為自訂規則」；
// 三、上千筆 CSV（1,200 筆合成門診）示範處理筆數、耗時、吞吐量與各階段耗時；
// 四、HL7 V2 MLLP 即時接收（模擬院方介面引擎 mllp_send.py）：來源對應 → AA → 停用 → AR → 最近收到的訊息 → FHIR 資源；
// 五、整合用權杖：建立（只勾 HL7 V2 即時送入）→ curl 201／403／401 → 撤銷 → 401 → 稽核紀錄。
// 前置：主機以 docker 起 MySQL（只綁 192.168.1.97:13306，資料庫 his、表 patients 20 筆合成資料、唯讀帳號 zzreader），
// 唯讀帳號密碼由環境變數 ZZ_MYSQL_READER_PW 帶入，只填在平台的「密碼」欄（圓點顯示），檔案以 *** 取代。示範完刪除容器。
// 第四輪（20261203f）：連線字串不含密碼、密碼另欄；權杖代號（前綴＋4 碼）不再遮；終端機工作目錄 ~/demo；選檔步驟拍到已選檔名。
const MYSQL_PW = process.env.ZZ_MYSQL_READER_PW || '';
const MYSQL_DSN = 'mysql://zzreader@192.168.1.97:13306/his';
const DEMO_DIR = path.join(process.env.HOME || '/home/manager', 'demo');
const SQL_Q = 'SELECT patient_id, family_name, given_name, sex, birth_date, phone FROM patients';
const SRC_SQL = 'ZZ素材_病人MySQL';
const SRC_BIG = 'ZZ素材_門診CSV_1200筆';
const SRC_BIG_OLD = 'ZZ素材_門診CSV_2000筆';
const RULE = 'ZZ素材_自訂病人規則';
const RULE_COPY = 'ZZ素材_入院ADT複本';
const ROUTE = 'ZZ素材_模擬HIS介面引擎';
const MLLP_DIR = '/home/manager/demo'; // 平台隨附的 tools/mllp-send/mllp_send.py 複製到 ~/demo 執行
const MLLP_CWD = '~/demo';
const STAMP = new Date().toLocaleString('sv-SE', { timeZone: 'Asia/Taipei' }).slice(5, 16).replace(/[-: ]/g, '');
const ITOK = `ZZ素材_介面引擎_${STAMP}`;
const DEMO_SRC = `${FHIR_DATA}/../demo`; // 示範用 MySQL 腳本、HL7 範例訊息（合成資料）
const SEC = '十一-3';

const RULE_V1 = {
  resources: [{
    resourceType: 'Patient',
    key: { system: 'urn:ai-platform:mrn', from: 'patient_id' },
    fields: [
      { path: 'name[0].family', from: 'family_name' },
      { path: 'gender', from: 'sex', map: { M: 'male', F: 'female' } },
      { path: 'birthDate', from: 'birth_date', transform: 'date' },
    ],
  }],
};
const RULE_V2 = JSON.parse(JSON.stringify(RULE_V1));
RULE_V2.resources[0].fields.splice(1, 0, { path: 'name[0].given[0]', from: 'given_name', required: false });
const SAMPLE = [
  { patient_id: 'SYN-ZZ-9001', family_name: 'ZZTEST', given_name: 'ALPHA', sex: 'F', birth_date: '1990-01-01' },
  { patient_id: 'SYN-ZZ-9002', family_name: 'ZZTEST', given_name: 'BRAVO', sex: 'M', birth_date: '1991-02-02' },
];

test('P11-03 資料接入與交換：SQL（MySQL）、CSV、HL7 V2、JSON、對應規則、吞吐量、MLLP 與整合用權杖', async ({ browser }) => {
  test.setTimeout(30 * 60_000);
  expect(MYSQL_PW, '請先以 zz-mysql.sh 起示範用 MySQL，並以 ZZ_MYSQL_READER_PW 帶入唯讀帳號密碼').not.toBe('');
  const pid = await ensureFhirData(browser);
  const otherPid = projectIdOf('ZZ素材_LLM');
  expect(otherPid, '需要另一個 ZZ素材_ 專案示範跨專案拒絕').toBeGreaterThan(0);
  // 鏡頭外：清掉上次留下的（只動 ZZ素材_ 開頭）
  await withApi(browser, 'admin01', async (a) => {
    const base = `/api/projects/${pid}/fhir`;
    await deleteSources(a, pid, [SRC_SQL, SRC_BIG, SRC_BIG_OLD, SRC.sql, SRC.csv, SRC.hl7, SRC.json]);
    for (const m of await a.get<FhirObj[]>(`${base}/mappings`)) {
      if (m.name.startsWith('ZZ素材_') || /-自訂\d*$/.test(m.name)) console.log(`[P11-03] 刪除規則 ${m.name} → ${(await a.call('DELETE', `${base}/mappings/${m.id}`)).status}`);
    }
    await ensureRules(a, pid, RULES);
    // 第 31 步後在鏡頭前示範「內建規則 → 加入」sql-patient：先在鏡頭外從專案移除（過去的執行紀錄不受影響）
    const sp = (await a.get<FhirObj[]>(`${base}/mappings`)).find((m) => m.builtin === 'sql-patient' || m.name === 'sql-patient');
    if (sp) console.log(`[P11-03] 鏡頭外移除內建規則 sql-patient → ${(await a.call('DELETE', `${base}/mappings/${sp.id}`)).status}`);
    for (const r of await a.get<{ id: number; name: string }[]>('/api/admin/hl7-mllp/routes')) {
      if (r.name.startsWith('ZZ素材_')) console.log(`[P11-03] 刪除 MLLP 對應 ${r.name} → ${(await a.call('DELETE', `/api/admin/hl7-mllp/routes/${r.id}`)).status}`);
    }
  });

  const s = await startScenario(browser, { id: 'P11-03', title: '多種格式資料接入與高效能資料交換', role: 'admin01', manual: MANUAL });
  const p = s.page;
  resetSamples(SEC);
  const files = [
    ...['zz_encounters.csv', 'zz_adt_20.hl7', 'zz_labs.json', 'zz_encounters_1200.csv'].map((x) => sample(SEC, `${FHIR_DATA}/${x}`)),
    sample(SEC, `${DEMO_SRC}/zz-mysql-start.sh`), sample(SEC, `${DEMO_SRC}/his_patients.sql`),
    sampleText(SEC, 'zz_rule_patient.json', `${JSON.stringify(RULE_V1, null, 2)}\n`), sampleText(SEC, 'zz_rule_sample.json', `${JSON.stringify(SAMPLE)}\n`),
    sample(SEC, `${DEMO_SRC}/mllp_send.py`), sample(SEC, `${DEMO_SRC}/adt.hl7`),
  ];
  before(s, {
    user: 'admin01', admin: true,
    prep: [
      '先完成第十一節的事前準備（見十一-1「開始前」①～③：租戶專案 ZZ素材_FHIR、成員 ra01、加入內建規則）。第一部分第 37～39 步示範從「內建規則」加入 sql-patient；已照十一-1 ③ 加入時，按「加入」會顯示「資料衝突：對應規則名稱 sql-patient 已存在」，表示已在列表中，直接做下一步。',
      '**示範用 MySQL（給資訊人員，在平台主機執行）**：把範例檔資料夾 `範例檔/十一-3/` 複製到平台主機，在該資料夾執行 `bash zz-mysql-start.sh`（需要 Docker；約 10～60 秒）。腳本以 Docker 起 MySQL 8.4，只綁 192.168.1.97:13306、資料放記憶體，建立資料庫 his、表 patients（20 筆合成病人，內容見 his_patients.sql）與只有 SELECT 權限的帳號 zzreader，最後顯示一次 zzreader 的密碼——第一部分「密碼」欄填這個密碼。示範完（含十一-4）執行 `docker rm -f zz-mysql` 刪除。',
      '**模擬院方介面引擎（第四部分）**：平台原始碼 `platform/tools/mllp-send/mllp_send.py`（範例檔也附一份，只用 Python 3 標準函式庫），放到平台主機的 `~/demo` 資料夾。',
      '**整合用權杖的呼叫（第五部分）**：在 `~/demo` 放範例檔 `adt.hl7`，指令見本節最後「給資訊人員：終端機指令」。',
    ],
    files,
  });
  await maskRawTokens(s.ctx);
  s.section('說明', `示範資料全部為合成資料，租戶專案 ${FHIR_PROJECT}。SQL 來源連的是在平台主機上以 Docker 起的示範用 MySQL 8.4（192.168.1.97:13306，資料庫 his、表 patients 20 筆），以只有 SELECT 權限的帳號 zzreader 連線；連線字串不含密碼，密碼填在另一個「密碼」欄（以圓點顯示），存入後列表只顯示 ****。`);

  // 除錯用：P1103_FROM=4 只跑第四、五部分（正式重拍不設）
  if (Number(process.env.P1103_FROM || 1) <= 3) {
  // ---------------------------------------------------------------- 一、四種來源
  s.section('一、新增 SQL、CSV、HL7 V2、JSON 四種資料來源', '');
  await openFhir(s, p, '資料接入與對應');
  const form = p.getByRole('form', { name: '新增來源' });
  const kind = form.getByLabel('來源類型');
  const srcCard = p.locator('.ui-card').filter({ has: p.getByRole('table', { name: '來源列表' }) });
  const openAdd = srcCard.getByRole('button', { name: /新增來源/ });
  await openAdd.scrollIntoViewIfNeeded();
  await s.step('在「資料來源」按「＋ 新增來源」', openAdd, 'click', { detail: '右側滑出「新增來源」面板；每新增一個來源都要先按一次。' });
  await expect(form).toBeVisible();
  const labels = (await kind.locator('option').allInnerTexts()).map((x) => x.trim());
  await kind.evaluate((el) => el.setAttribute('size', String((el as HTMLSelectElement).options.length)));
  await s.step('「來源類型」的選項', kind, undefined, { detail: `選項：${labels.join('、')}。` });
  await kind.evaluate((el) => el.removeAttribute('size'));
  const name = form.getByLabel('來源名稱（必填）');
  const submit = form.getByRole('button', { name: '新增來源' });

  await filled(s, `「來源名稱」輸入 ${SRC_SQL}`, name, SRC_SQL);
  await chosen(s, '「來源類型」選「SQL 資料庫」', kind, 'sql');
  const dbType = form.getByLabel('資料庫種類');
  const dbOpts = (await dbType.locator('option').allInnerTexts()).map((x) => x.trim());
  await dbType.evaluate((el) => el.setAttribute('size', String((el as HTMLSelectElement).options.length)));
  await s.step('「資料庫種類」的選項', dbType, undefined, { detail: `選項：${dbOpts.join('、')}。` });
  await dbType.evaluate((el) => el.removeAttribute('size'));
  await chosen(s, '「資料庫種類」選「MySQL／MariaDB」', dbType, 'mysql');
  const dsn = form.getByLabel('連線字串');
  await filled(s, '「連線字串」輸入 MySQL 位址與唯讀帳號（不含密碼）', dsn, MYSQL_DSN,
    `輸入 ${MYSQL_DSN}。平台服務在叢集內，連線主機填平台主機 IP 192.168.1.97；帳號 zzreader 只有 SELECT 權限。欄位下方提示其他資料庫的寫法，並提醒密碼填在下方「密碼」欄。`);
  const pwField = form.getByLabel('密碼', { exact: true });
  await pwField.fill(MYSQL_PW);
  await expect(pwField).toHaveAttribute('type', 'password');
  await s.step('「密碼」輸入唯讀帳號的密碼（以圓點顯示）', pwField, undefined, { detail: '欄位下方提示「存入後不會再顯示，列表與稽核都只顯示 ****。」' });
  await filled(s, '「查詢」輸入 SELECT 查詢', form.getByLabel('查詢（只能是 SELECT）'), SQL_Q, `查詢內容：${SQL_Q}`);
  await s.step('按面板下方的「新增來源」', submit, 'click');
  const sqlToast = p.getByRole('status').filter({ hasText: `已新增來源「${SRC_SQL}」` });
  await expect(sqlToast).toBeVisible();
  await s.step(`面板關閉，右上角顯示「已新增來源「${SRC_SQL}」」`, sqlToast, undefined, { zoom: false, detail: '提示約 5 秒後自動消失。' });
  const sqlRow = p.getByRole('table', { name: '來源列表' }).locator('tbody tr').filter({ hasText: SRC_SQL });
  await sqlRow.scrollIntoViewIfNeeded();
  await expect(sqlRow).toContainText('（密碼：****）');
  expect(await sqlRow.innerText()).not.toContain(MYSQL_PW);
  await s.step('來源列表顯示連線字串與「（密碼：****）」，不顯示密碼', sqlRow, undefined, { detail: `列內容：${(await sqlRow.innerText()).replace(/\s+/g, ' ').trim()}` });
  await p.evaluate(() => window.scrollTo(0, 0));

  for (const [n, k, label, file] of [
    [SRC.csv, 'csv', 'CSV', 'zz_encounters.csv'],
    [SRC.hl7, 'hl7v2', 'HL7 V2', 'zz_adt_20.hl7'],
    [SRC.json, 'json', 'JSON', 'zz_labs.json'],
    [SRC_BIG, 'csv', 'CSV', 'zz_encounters_1200.csv'],
  ] as const) {
    await openAdd.scrollIntoViewIfNeeded();
    await s.step('按「＋ 新增來源」', openAdd, 'click');
    await expect(form).toBeVisible();
    await filled(s, `「來源名稱」輸入 ${n}`, name, n);
    await chosen(s, `「來源類型」選「${label}」`, kind, k);
    await form.locator('#src-file').setInputFiles(`${FHIR_DATA}/${file}`);
    await expect(form.locator('#src-file-chosen')).toHaveText(file);
    await expect(form.locator('#src-content')).not.toHaveValue('');
    await s.step(`按「選擇檔案」，選 ${file}（按鈕旁顯示檔名）`, form.locator('.file-picker'), undefined, {
      detail: file === 'zz_encounters_1200.csv' ? '1,200 筆合成門診紀錄（第三部分示範吞吐量用）。選好後檔案內容帶進「內容」欄。' : '選好後檔案內容帶進「內容」欄；也可以直接貼上內容。',
    });
    await s.step('「內容」帶入檔案後，按面板下方的「新增來源」', submit, 'click', { detail: `面板關閉，右上角顯示「已新增來源「${n}」」。` });
    await expect(p.getByText(`已新增來源「${n}」`)).toBeVisible();
  }
  const table = p.getByRole('table', { name: '來源列表' });
  for (const n of [SRC_SQL, SRC.csv, SRC.hl7, SRC.json, SRC_BIG]) await expect(table).toContainText(n);
  await table.scrollIntoViewIfNeeded();
  await s.step('「資料來源」列出 SQL、CSV、HL7 V2、JSON 來源', table, undefined, { zoom: false });

  // 新租戶沒有任何對應規則：先從「內建規則」加入 sql-patient（其他內建規則同樣做法）
  {
    const rc = p.locator('.ui-card').filter({ has: p.getByRole('heading', { name: '對應規則', exact: true }) });
    const bi = rc.locator('#builtin-mapping');
    const rl = p.getByRole('table', { name: '對應規則列表' });
    if (!(await rl.getByRole('rowheader', { name: /^sql-patient/ }).count())) {
      await bi.scrollIntoViewIfNeeded();
      const lab = (await bi.locator('option').filter({ hasText: /^sql-patient（/ }).first().innerText()).trim();
      await chosen(s, '「對應規則」卡的「內建規則」選 sql-patient', bi, { label: lab }, `選項文字「${lab}」。新的租戶專案沒有任何對應規則，要先從「內建規則」加入（十一-1 ③）；本節用到的 csv-encounter、hl7v2-adt、json-lab-observation 也用同樣方式各加入一次（本租戶已加入）。`);
      const n0 = (s as unknown as { stepNo: number }).stepNo;
      await s.step('按「加入」', rc.getByRole('button', { name: '加入', exact: true }), 'click', { detail: `已照十一-1 ③ 加入過時，畫面顯示「資料衝突：對應規則名稱 sql-patient 已存在」，表示已在列表中，跳過第 ${n0 + 2} 步，直接做第 ${n0 + 3} 步「「來源」選 ZZ素材_病人MySQL」。` });
      const ok = p.getByText('已加入對應規則「sql-patient」');
      await expect(ok).toBeVisible();
      await s.step('右上角顯示「已加入對應規則「sql-patient」」', ok);
    }
  }

  // SQL 來源執行轉換
  await p.evaluate(() => window.scrollTo(0, 0));
  const runForm = p.getByRole('form', { name: '執行轉換' });
  const card = p.locator('.ui-card').filter({ has: p.getByRole('heading', { name: '轉換結果' }) });
  await chosen(s, `「來源」選 ${SRC_SQL}`, runForm.locator('#run-source'), { label: SRC_SQL });
  await chosen(s, '「對應規則」選 sql-patient', runForm.locator('#run-mapping'), { label: 'sql-patient' });
  await s.step('按「執行轉換」', runForm.getByRole('button', { name: '執行轉換' }), 'click');
  const okSql = p.getByText(/^執行 #\d+ 成功：/);
  await expect(okSql).toBeVisible({ timeout: 120_000 });
  await expect(okSql).toContainText('讀取 20 筆');
  const sqlText = (await okSql.innerText()).replace(/\s+/g, ' ');
  console.log(`[P11-03] MySQL：${(await card.innerText()).replace(/\s+/g, ' ')}`);
  await s.step('從 MySQL 讀取 20 筆並寫入 FHIR Patient', card, undefined, { detail: `畫面文字：${sqlText}` });

  // ---------------------------------------------------------------- 二、對應規則
  s.section('二、對應規則：自訂、檢查格式、儲存、編輯、刪除，複製與移除內建規則', '');
  const rulesCard = p.locator('.ui-card').filter({ has: p.getByRole('heading', { name: '對應規則', exact: true }) });
  const rules = p.getByRole('table', { name: '對應規則列表' });
  const addRule = rulesCard.getByRole('button', { name: '新增自訂規則' });
  await addRule.scrollIntoViewIfNeeded();
  await s.step('「對應規則」卡按「新增自訂規則」', addRule, 'click', {
    detail: '卡片說明：自訂規則可編輯與刪除；內建規則唯讀，按「複製」建立自訂規則後再修改。',
  });
  const editor = p.getByRole('form', { name: '新增自訂規則' });
  await expect(editor).toBeVisible();
  await filled(s, `「規則名稱」輸入 ${RULE}`, editor.getByLabel('規則名稱（必填）'), RULE);
  await chosen(s, '「適用來源類型」選「CSV」', editor.getByLabel('適用來源類型'), 'csv', '建立後不能更改。');
  await filled(s, '「規則內容（JSON）」填入對應規則', editor.getByLabel('規則內容（JSON）'), JSON.stringify(RULE_V1, null, 2),
    `表單已預填一份 Patient 規則範例，可以直接使用；本例改貼範例檔 zz_rule_patient.json 的內容：一個 Patient 資源，識別碼取 patient_id，姓取 family_name，性別 M／F 對照成 male／female，生日轉成日期。內容：${JSON.stringify(RULE_V1)}`);
  await filled(s, '「試算資料」貼上 2 筆測試資料', editor.getByLabel(/^試算資料/), JSON.stringify(SAMPLE), `只試算、不寫入。貼上範例檔 zz_rule_sample.json 的內容：${JSON.stringify(SAMPLE)}`);
  await s.step('按「檢查格式」', editor.getByRole('button', { name: '檢查格式' }), 'click');
  const checkRes = editor.getByRole('list', { name: '檢查結果' });
  await expect(checkRes).toBeVisible();
  const checkText = (await checkRes.innerText()).replace(/\s+/g, ' ');
  console.log(`[P11-03] 檢查格式：${checkText}`);
  await s.step('顯示「檢查通過」與試算結果', checkRes, undefined, { detail: `畫面文字：${checkText}` });
  await s.step('按「儲存規則」', editor.getByRole('button', { name: '儲存規則' }), 'click');
  await expect(p.getByText(`已新增對應規則「${RULE}」`)).toBeVisible();
  const ruleRow = rules.locator('tbody tr').filter({ hasText: RULE });
  await expect(ruleRow).toBeVisible();
  await s.step('面板關閉，規則列表多一筆「自訂」規則', ruleRow, undefined, { detail: `右上角顯示「已新增對應規則「${RULE}」」。` });

  await s.step('按這一列的「編輯」，右側滑出編輯面板', ruleRow.getByRole('button', { name: `編輯 ${RULE}` }), 'click');
  const edit = p.getByRole('form', { name: `編輯對應規則「${RULE}」` });
  await expect(edit).toBeVisible();
  await filled(s, '在規則內容加上「名」欄位', edit.getByLabel('規則內容（JSON）'), JSON.stringify(RULE_V2, null, 2),
    '加入 { "path": "name[0].given[0]", "from": "given_name", "required": false }。');
  await s.step('按「檢查格式」', edit.getByRole('button', { name: '檢查格式' }), 'click');
  await expect(edit.getByRole('list', { name: '檢查結果' })).toContainText('規則格式正確');
  await s.step('按「儲存規則」', edit.getByRole('button', { name: '儲存規則' }), 'click');
  await expect(p.getByText(`已儲存對應規則「${RULE}」`)).toBeVisible();
  await s.step('面板關閉，右上角顯示「已儲存對應規則」', p.getByText(`已儲存對應規則「${RULE}」`));

  await s.step('按這一列的「刪除」', ruleRow.getByRole('button', { name: `刪除 ${RULE}` }), 'click');
  const dlg = p.getByRole('dialog');
  await expect(dlg).toContainText(RULE);
  await s.step('確認視窗按「確認刪除」', dlg.getByRole('button', { name: '確認刪除' }), 'click', { detail: '過去的執行紀錄會保留；仍有排程使用時無法刪除。' });
  await expect(p.getByText(`已刪除對應規則「${RULE}」`)).toBeVisible();
  await expect(ruleRow).toHaveCount(0);
  await s.step('右上角顯示「已刪除對應規則」', p.getByText(`已刪除對應規則「${RULE}」`));
  await rules.scrollIntoViewIfNeeded();
  await s.step(`規則列表不再有 ${RULE}`, rules, undefined, { zoom: false });

  const adtRow = rules.locator('tbody tr').filter({ has: p.getByRole('rowheader', { name: /^hl7v2-adt/ }) }).first();
  await s.step('內建規則 hl7v2-adt 按「檢視」', adtRow.getByRole('button', { name: '檢視 hl7v2-adt' }), 'click');
  const view = p.getByRole('form', { name: '檢視內建規則「hl7v2-adt」' });
  await expect(view).toBeVisible();
  await s.step('右側滑出面板：內建規則唯讀，顯示完整規則內容', view, undefined, { zoom: false, detail: '畫面提示「內建規則唯讀。要修改請按下方「複製為自訂規則」。」' });
  await s.step('按「複製為自訂規則」', view.getByRole('button', { name: '複製為自訂規則' }), 'click');
  const copy = p.getByRole('form', { name: '新增自訂規則' });
  await expect(copy.getByLabel('規則名稱（必填）')).toHaveValue(/hl7v2-adt-自訂/);
  await filled(s, `複本的「規則名稱」改成 ${RULE_COPY}`, copy.getByLabel('規則名稱（必填）'), RULE_COPY, '複製後自動帶入名稱 hl7v2-adt-自訂 與內建規則的內容，可再修改。');
  await s.step('按「儲存規則」', copy.getByRole('button', { name: '儲存規則' }), 'click');
  await expect(p.getByText(`已新增對應規則「${RULE_COPY}」`)).toBeVisible();
  await rules.scrollIntoViewIfNeeded();
  await s.step('面板關閉，規則列表：內建規則與自訂複本', rules, undefined, { zoom: false });

  // 內建規則從專案「移除」（內建規則本身不刪），再從「內建規則」選單加回。選沒有排程使用的 json-lab-observation。
  const BI = 'json-lab-observation';
  const biRow = rules.locator('tbody tr').filter({ has: p.getByRole('rowheader', { name: new RegExp(`^${BI}`) }) }).first();
  await biRow.scrollIntoViewIfNeeded();
  await s.step(`內建規則 ${BI} 按「移除」`, biRow.getByRole('button', { name: `移除 ${BI}` }), 'click', {
    detail: '內建規則的按鈕是「移除」（從這個專案移除），自訂規則的按鈕是「刪除」。',
  });
  const rmDlg = p.getByRole('dialog');
  await expect(rmDlg).toContainText('從專案移除內建規則');
  const rmText = (await rmDlg.innerText()).replace(/\s+/g, ' ');
  await s.step('確認視窗按「確認移除」', rmDlg.getByRole('button', { name: '確認移除' }), 'click', { detail: `確認視窗：${rmText.replace(/ (取消|確認移除)/g, '').trim()}` });
  const rmOk = p.getByText(`已從專案移除內建規則「${BI}」`);
  await expect(rmOk).toBeVisible();
  await expect(biRow).toHaveCount(0);
  await s.step(`右上角顯示「已從專案移除內建規則「${BI}」」`, rmOk);
  const biSel = rulesCard.locator('#builtin-mapping');
  await biSel.scrollIntoViewIfNeeded();
  const biLabel = (await biSel.locator('option').filter({ hasText: new RegExp(`^${BI}（`) }).first().innerText()).trim();
  await chosen(s, `「內建規則」選 ${BI}`, biSel, { label: biLabel }, `選項文字「${biLabel}」。`);
  await s.step('按「加入」', rulesCard.getByRole('button', { name: '加入', exact: true }), 'click');
  await expect(p.getByText(`已加入對應規則「${BI}」`)).toBeVisible();
  await expect(biRow).toBeVisible();
  await s.step(`內建規則回到列表`, biRow, undefined, { detail: `右上角顯示「已加入對應規則「${BI}」」。移除後可隨時從「內建規則」選單加回；過去的執行紀錄不受影響。` });

  // ---------------------------------------------------------------- 三、吞吐量
  s.section('三、上千筆資料的交換：處理筆數、耗時與吞吐量', '1,200 筆門診紀錄引用病人 SYN-42-0001～0020，要先把這 20 位病人轉進 FHIR（來源 ZZ素材_入院HL7、規則 hl7v2-adt）；已轉過的病人以識別碼更新，不會重複。');
  await p.evaluate(() => window.scrollTo(0, 0));
  await chosen(s, `「來源」選 ${SRC.hl7}`, runForm.locator('#run-source'), { label: SRC.hl7 });
  await chosen(s, '「對應規則」選 hl7v2-adt', runForm.locator('#run-mapping'), { label: 'hl7v2-adt' });
  await s.step('按「執行轉換」', runForm.getByRole('button', { name: '執行轉換' }), 'click');
  const okAdt = p.getByText(/^執行 #\d+ 成功：讀取 20 筆/);
  await expect(okAdt).toBeVisible({ timeout: 120_000 });
  await s.step('20 位病人轉入 FHIR', card, undefined, { detail: `畫面文字：${(await okAdt.innerText()).replace(/\s+/g, ' ').trim()}` });
  await p.evaluate(() => window.scrollTo(0, 0));
  await chosen(s, `「來源」選 ${SRC_BIG}`, runForm.locator('#run-source'), { label: SRC_BIG });
  await chosen(s, '「對應規則」選 csv-encounter', runForm.locator('#run-mapping'), { label: 'csv-encounter' });
  await s.step('按「執行轉換」', runForm.getByRole('button', { name: '執行轉換' }), 'click');
  const okBig = p.getByText(/^執行 #\d+ 成功：讀取 1200 筆/);
  await s.wait('轉換完成', async () => {
    // 主機上其他容器起落時，Chrome 偶爾回 ERR_NETWORK_CHANGED（伺服器端照常完成）；遇到就在鏡頭外重送一次
    const netErr = p.getByText(/無法連線到伺服器|連線中斷/).first();
    for (let i = 0; i < 3; i++) {
      await expect(okBig.or(netErr).first()).toBeVisible({ timeout: 120_000 });
      if (await okBig.isVisible()) return;
      console.log('[P11-03] 1200 筆：瀏覽器連線中斷（ERR_NETWORK_CHANGED），重送');
      await runForm.getByRole('button', { name: '執行轉換' }).click();
    }
    await expect(okBig).toBeVisible({ timeout: 120_000 });
  }, { manual: false });
  const tp = p.locator('[aria-label="處理筆數與吞吐量"]');
  const tpText = (await tp.innerText()).replace(/\s+/g, ' ');
  console.log(`[P11-03] 1200 筆：${(await card.innerText()).replace(/\s+/g, ' ')}`);
  const num = (re: RegExp) => re.exec(tpText)?.[1] ?? '—';
  await s.step('「處理筆數」「耗時」「吞吐量」「寫入資源」', tp, undefined, { detail: `${(await okBig.innerText()).trim()} 本次處理 ${num(/處理筆數 ([\d,]+) 筆/)} 筆、耗時 ${num(/耗時 ([\d.,]+ ?(?:毫秒|秒))/)}、吞吐量 ${num(/吞吐量 (\d+ 筆／秒)/)}、寫入資源 ${num(/寫入資源 (\d+ 個／秒)/)}。耗時與吞吐量依主機負載而變：例如 1,200 筆約 3～6 秒、200～430 筆／秒；新租戶（或平台的 FHIR 寫入服務剛啟動）的第一、二次較慢，約 8～25 秒；同一批資料未變再重跑，只做比對更新，通常比第一次快（約 2～7 秒）。按下「執行轉換」後若瀏覽器與伺服器的連線中斷，畫面標題顯示「連線中斷」，並自動重新讀取執行紀錄顯示結果（轉換在伺服器端照常進行）；看執行紀錄確認後再決定是否重跑，不要重複按。` });
  const stages = card.locator('.ui-infolist');
  const stageText = (await stages.locator('.ui-infolist__row').filter({ hasText: '各階段耗時' }).innerText()).replace(/\s+/g, ' ');
  await s.step('「各階段耗時」：讀取、對應與驗證、整批寫入', stages, undefined, {
    detail: `畫面文字：${stageText}。寫入方式為一個 FHIR Transaction Bundle 整批寫入（全部成功或全部不寫）。`,
  });
  const perf = p.locator('[aria-label="資料交換通道效能"]');
  await perf.scrollIntoViewIfNeeded();
  await s.step('「執行紀錄」上方合計最近成功執行的吞吐量', perf, undefined, { detail: `畫面文字：${(await perf.innerText()).replace(/\s+/g, ' ').replace(/。\s*$/, '')}。合計依租戶的執行紀錄而定。` });
  await s.step('「執行紀錄」每次轉換的耗時與吞吐量', p.getByRole('table', { name: '執行紀錄' }), undefined, { zoom: false });

  }

  // ---------------------------------------------------------------- 四、HL7 MLLP
  s.section('四、HL7 V2 MLLP 即時接收', '院方介面引擎以 MLLP（TCP）連平台主機 192.168.1.97 的 30575 埠送 HL7 V2 訊息。本例在平台主機的 ~/demo 資料夾，以隨平台提供的模擬送端 mllp_send.py（平台原始碼 platform/tools/mllp-send/mllp_send.py，只用 Python 3 標準函式庫）模擬介面引擎；示範訊息的病人為合成資料（病歷號 SIM-0001）。');
  await p.goto('/admin');
  await p.waitForLoadState('networkidle').catch(() => undefined);
  await s.step('按左側選單的「院方介接」', sideNav(p).getByRole('link', { name: '院方介接', exact: true }), 'click');
  const itabs = p.getByRole('navigation', { name: '院方介接分頁' });
  await s.step('按「HL7 MLLP 接收」分頁', itabs.getByRole('link', { name: 'HL7 MLLP 接收' }), 'click');
  await expect(p.getByRole('table', { name: 'MLLP 來源對應' })).toBeVisible();
  const how = p.locator('.ui-card').filter({ has: p.getByRole('heading', { name: '接收方式' }) });
  await s.step('「接收方式」：連線位置、支援的訊息與回覆', how, undefined, { zoom: false });
  const mllpUrl = p.url();
  // 設定對應前先送一則（沒有對應 → AR），看平台收到的來源 IP
  const probe = run('python3', ['mllp_send.py', '192.168.1.97', '30575', '--sample', 'adt'], { cwd: MLLP_DIR });
  const srcIp = /來源 (\d+\.\d+\.\d+\.\d+)/.exec(probe)?.[1] ?? '192.168.1.97';
  console.log(`[P11-03] MLLP 探測：${probe.trim()}；來源 IP ${srcIp}`);
  expect(probe).toContain('AR');
  await termShot(s, '設定對應前，在主機送一則測試訊息，平台回 AR', [
    { cmd: 'python3 mllp_send.py 192.168.1.97 30575 --sample adt', out: probe },
  ], { cwd: MLLP_CWD, back: mllpUrl, detail: '在平台主機的 ~/demo 執行 python3 mllp_send.py 192.168.1.97 30575 --sample adt（送一則示範入院訊息 ADT^A01，傳送端 MSH-3 SIM_HIS、MSH-4 SIM_HOSP）。還沒有對應，平台回 AR，原因「沒有對應：來源 …、傳送端 SIM_HIS／SIM_HOSP 未在平台登錄」；若已有同一組但停用的對應，原因是「對應已停用：…」。' });
  const events = p.getByRole('table', { name: '最近收到的訊息' });
  await p.locator('.ui-card').filter({ has: p.getByRole('heading', { name: '最近收到的訊息' }) }).getByRole('button', { name: '重新整理' }).click();
  await p.waitForTimeout(1500);
  const probeRow = events.locator('tbody tr').first();
  await expect(probeRow).toContainText('AR');
  await probeRow.scrollIntoViewIfNeeded();
  await s.step(`「最近收到的訊息」：來源 ${srcIp} 被拒收（AR）`, probeRow, undefined, {
    detail: `顯示回覆 AR、原因與平台看到的來源 IP（本例 ${srcIp}；在平台主機上送往本機的 HL7 連接埠時經叢集網路轉送）。下一步依這個位址設定來源對應；院方介面引擎從其他電腦送入時填那台電腦的 IP。`,
  });
  const routesTable = p.getByRole('table', { name: 'MLLP 來源對應' });
  await routesTable.scrollIntoViewIfNeeded();
  const n1 = (s as unknown as { stepNo: number }).stepNo;
  await s.step(`新增前先看「來源對應」列表有沒有 ${srcIp}／SIM_HIS／SIM_HOSP 這一組`, routesTable, undefined, {
    zoom: false,
    detail: `同一組「來源 IP＋MSH-3＋MSH-4」只能有一筆對應（停用的也算），重複新增會顯示「資料驗證失敗：相同來源與傳送端的對應已存在」；對應建立後不能改專案。依列表判斷：① 沒有這一組（本例）→ 照下面步驟新增。② 有這一組，「專案」欄是你要用的租戶（本例 ${FHIR_PROJECT}）→ 不必新增，按該列「啟用」後跳到第 ${n1 + 10} 步「主機執行 mllp_send.py，平台回 AA 已寫入」。③ 有這一組，但「專案」欄是別的專案 → 不要按「啟用」（啟用後訊息會寫進那個專案），改用自訂傳送端：在 ~/demo 執行 python3 -c "import mllp_send as m; [open(f'my_{k}.hl7', 'w').write(v.replace('|SIM_HIS|', '|MY_HIS|')) for k, v in m.samples().items()]" 產生 MSH-3 為 MY_HIS 的 my_adt.hl7、my_oru.hl7（MY_HIS 換成沒人用過的代號），下面「傳送端應用程式（MSH-3）」改填同一個代號，之後送出的指令改成 python3 mllp_send.py 192.168.1.97 30575 my_adt.hl7 my_oru.hl7（停用後再送一次用 my_adt.hl7）。`,
  });
  const rf = p.getByRole('form', { name: '新增 MLLP 對應' });
  await s.step('「來源對應」卡按「新增對應 ＋」', p.getByRole('button', { name: /^新增對應\s*＋/ }), 'click', { detail: '右側滑出「新增 MLLP 對應」面板。' });
  await expect(rf).toBeVisible();
  await filled(s, `「名稱」輸入 ${ROUTE}`, rf.getByLabel('名稱', { exact: true }), ROUTE, '名稱不能和已有的對應重複。');
  await filled(s, `「來源 IP 或網段」輸入 ${srcIp}`, rf.getByLabel('來源 IP 或網段'), srcIp);
  await filled(s, '「傳送端應用程式（MSH-3）」輸入 SIM_HIS', rf.getByLabel('傳送端應用程式（MSH-3）'), 'SIM_HIS');
  await filled(s, '「傳送端機構（MSH-4，選填）」輸入 SIM_HOSP', rf.getByLabel(/傳送端機構（MSH-4/), 'SIM_HOSP');
  await chosen(s, `「專案」選 ${FHIR_PROJECT}`, rf.getByLabel('專案', { exact: true }), { label: FHIR_PROJECT });
  await s.step('按面板下方的「新增對應」', rf.getByRole('button', { name: '新增對應' }), 'click');
  const routeRow = p.getByRole('table', { name: 'MLLP 來源對應' }).locator('tbody tr').filter({ hasText: ROUTE });
  await expect(routeRow).toContainText('啟用');
  const routeToast = p.getByRole('status').filter({ hasText: '已新增對應：' });
  await expect(routeToast).toBeVisible();
  const routeMsg = (await routeToast.innerText()).replace(/\s+/g, ' ').trim();
  await s.step('面板關閉，「來源對應」多一筆，狀態「啟用」', routeRow, undefined, { detail: `右上角顯示「${routeMsg}」。` });
  const routeUrl = p.url();

  const send1 = run('python3', ['mllp_send.py', '192.168.1.97', '30575', '--sample', 'adt', '--sample', 'oru'], { cwd: MLLP_DIR });
  console.log(`[P11-03] MLLP 送出（啟用）：${send1.trim()}`);
  expect(send1).toContain('AA');
  await termShot(s, '主機執行 mllp_send.py，平台回 AA 已寫入', [
    { cmd: 'python3 mllp_send.py 192.168.1.97 30575 --sample adt --sample oru', out: send1 },
  ], { cwd: MLLP_CWD, back: routeUrl, detail: '在平台主機的 ~/demo 執行 python3 mllp_send.py 192.168.1.97 30575 --sample adt --sample oru：送入院（ADT^A01）與檢驗結果（ORU^R01，血糖與血色素兩個 OBX）各一則；MSA-1 為 AA 表示已寫入 FHIR。' });

  await s.step('按這一列的「停用」', routeRow.getByRole('button', { name: '停用' }), 'click');
  await expect(routeRow).toContainText('停用');
  await s.step('狀態變成「停用」', routeRow, undefined, { detail: `右上角顯示「已停用「${ROUTE}」：之後這個來源送來的訊息回 AR 拒收。」` });
  const send2 = run('python3', ['mllp_send.py', '192.168.1.97', '30575', '--sample', 'adt'], { cwd: MLLP_DIR });
  console.log(`[P11-03] MLLP 送出（停用）：${send2.trim()}`);
  expect(send2).toContain('AR');
  await termShot(s, '對應停用後再送一次，平台回 AR 拒收', [
    { cmd: 'python3 mllp_send.py 192.168.1.97 30575 --sample adt', out: send2 },
  ], { cwd: MLLP_CWD, back: routeUrl, detail: '執行 python3 mllp_send.py 192.168.1.97 30575 --sample adt。' });
  await p.locator('.ui-card').filter({ has: p.getByRole('heading', { name: '最近收到的訊息' }) }).getByRole('button', { name: '重新整理' }).click();
  await p.waitForTimeout(1500);
  await events.scrollIntoViewIfNeeded();
  console.log(`[P11-03] 最近收到的訊息：${(await events.locator('tbody tr').allInnerTexts()).slice(0, 5).map((x) => x.replace(/\s+/g, ' ')).join(' ／ ')}`);
  await s.step('「最近收到的訊息」列出每則的回覆與原因', events, undefined, { zoom: false });
  writeEvidence('11/p11-03_C2.txt', [
    { note: '設定對應前（平台回 AR，列出平台看到的來源 IP）', cmd: `cd ${MLLP_CWD} && python3 mllp_send.py 192.168.1.97 30575 --sample adt`, out: probe },
    { note: `新增對應 ${ROUTE}（來源 ${srcIp}、MSH-3 SIM_HIS、MSH-4 SIM_HOSP → ${FHIR_PROJECT}）後`, cmd: 'python3 mllp_send.py 192.168.1.97 30575 --sample adt --sample oru', out: send1 },
    { note: '對應停用後', cmd: 'python3 mllp_send.py 192.168.1.97 30575 --sample adt', out: send2 },
  ]);

  await openFhir(s, p, 'FHIR Resource');
  await filled(s, '「病歷號」輸入 SIM-0001', p.locator('#fhir-patient'), 'SIM-0001');
  await s.step('按「查詢資源」', p.getByRole('button', { name: '查詢資源' }), 'click');
  const res = p.getByRole('table', { name: '病人 SIM-0001 的資源' });
  await expect(res).toContainText('Observation', { timeout: 30_000 });
  console.log(`[P11-03] SIM-0001 資源：${(await res.innerText()).replace(/\s+/g, ' ').slice(0, 500)}`);
  await s.step('經 MLLP 送入的病人、就診與檢驗結果', res, undefined, { zoom: false, detail: '檢驗結果（ORU^R01）每個 OBX 轉成一筆 Observation。' });
  // 鏡頭外：示範用對應刪掉，不留給照手冊操作的人（避免同一組來源與傳送端已被佔用）
  await withApi(browser, 'admin01', async (a) => {
    for (const r of await a.get<{ id: number; name: string }[]>('/api/admin/hl7-mllp/routes')) {
      if (r.name === ROUTE) console.log(`[P11-03] 鏡頭外刪除 MLLP 對應 ${r.name} → ${(await a.call('DELETE', `/api/admin/hl7-mllp/routes/${r.id}`)).status}`);
    }
  });

  // ---------------------------------------------------------------- 五、整合用權杖
  s.section('五、整合用權杖', '整合用權杖給院方介面引擎、監視器閘道器等系統長期送資料進平台用：只有 Admin 能建立與撤銷，綁一個專案，只能呼叫建立時勾選的送入端點，不能讀取資料。');
  await p.goto('/admin');
  await p.waitForLoadState('networkidle').catch(() => undefined);
  await s.step('按左側選單的「院方介接」', sideNav(p).getByRole('link', { name: '院方介接', exact: true }), 'click');
  await s.step('按「整合用權杖」分頁', p.getByRole('navigation', { name: '院方介接分頁' }).getByRole('link', { name: '整合用權杖' }), 'click');
  const tf = p.getByRole('form', { name: '建立整合用權杖' });
  await s.step('按「建立整合用權杖 ＋」', p.getByRole('button', { name: /^建立整合用權杖\s*＋/ }), 'click', { detail: '右側滑出「建立整合用權杖」面板。' });
  await expect(tf).toBeVisible();
  await filled(s, `「名稱（必填）」輸入 ${ITOK}`, tf.getByLabel('名稱（必填）'), ITOK);
  await chosen(s, `「專案」選 ${FHIR_PROJECT}`, tf.getByLabel('專案'), { label: FHIR_PROJECT });
  const chans = tf.getByRole('group', { name: /可用端點/ });
  for (const c of await chans.getByRole('checkbox').all()) {
    const isHl7 = await c.evaluate((el) => (el.parentElement?.textContent ?? '').includes('HL7 V2 即時送入'));
    if (isHl7 !== (await c.isChecked())) await c.click();
  }
  const chanText = (await chans.innerText()).replace(/\s+/g, ' ');
  await s.step('「可用端點」只勾「HL7 V2 即時送入」', chans, undefined, { detail: `畫面：${chanText}。` });
  await chosen(s, '「有效期限」選 30 天', tf.getByLabel('有效期限'), '30');
  await s.step('「限定來源 IP（選填）」本例留空', tf.getByLabel('限定來源 IP（選填）'), undefined, {
    detail: '填院方介面引擎的 IP 或網段後，其他位址拿到權杖也不能用；留空＝不限。',
  });
  // 權杖原文從建立 API 的回應取得（畫面上已由 maskTokens 遮住，截圖與錄影都看不到原文）
  const resp = p.waitForResponse((r) => r.request().method() === 'POST' && /\/api\/admin\/integration-tokens$/.test(r.url()));
  await s.step('按面板下方的「建立權杖」', tf.getByRole('button', { name: '建立權杖' }), 'click');
  const raw = String(((await (await resp).json()) as { token: string }).token);
  expect(raw.startsWith('fji_')).toBe(true);
  const created = p.locator('section[aria-label="新的整合用權杖"]');
  await expect(created).toBeVisible();
  await expect(created).not.toContainText(raw);
  await s.step('面板顯示權杖原文（本圖已遮住）與使用方式', created, undefined, {
    zoom: false,
    detail: '面板標題改成「新的整合用權杖」，提示「這是唯一一次顯示完整權杖，請立即複製並交給院方設定在介面引擎；離開後無法再查看，遺失只能撤銷後重新建立。」本手冊截圖與錄影以 fji_**** 遮住權杖。這時點面板外的遮罩不會關閉面板。',
  });
  await s.step('複製權杖後，按「我已複製，關閉」', created.getByRole('button', { name: '我已複製，關閉' }), 'click', { detail: '面板關閉，回到整合用權杖列表。' });
  await expect(created).toHaveCount(0);
  const tokUrl = p.url();

  // 終端機（~/demo，放範例檔 adt.hl7）：整合用權杖以環境變數 ITOKEN 帶入，指令文字與手冊相同；輸出遮住權杖
  fs.mkdirSync(DEMO_DIR, { recursive: true });
  fs.copyFileSync(`${DEMO_SRC}/adt.hl7`, path.join(DEMO_DIR, 'adt.hl7'));
  const H = 'https://192.168.1.97';
  const cmdOk = `curl -sk -X POST -H "Authorization: Bearer $ITOKEN" -H 'Content-Type: text/plain' --data-binary @adt.hl7 ${H}/api/projects/${pid}/fhir/hl7v2 -o resp.json -w 'HTTP %{http_code}\\n'; jq -c '{status, records_read, resources_written}' resp.json`;
  const vit = '[{"device_id":"MON-SYNTH-01","patient_id":"SYN-42-0001","sequence":99,"timestamp":"2026-12-03T14:00:00+08:00","heart_rate":80,"spo2":98,"resp_rate":16}]';
  const cmdVit = `curl -sk -X POST -H "Authorization: Bearer $ITOKEN" -H 'Content-Type: application/json' --data-binary '${vit}' ${H}/api/projects/${pid}/fhir/vitals -w '\\nHTTP %{http_code}\\n'`;
  const cmdOther = `curl -sk -X POST -H "Authorization: Bearer $ITOKEN" -H 'Content-Type: text/plain' --data-binary @adt.hl7 ${H}/api/projects/${otherPid}/fhir/hl7v2 -w '\\nHTTP %{http_code}\\n'`;
  const cmdGet = `curl -sk -H "Authorization: Bearer $ITOKEN" ${H}/api/projects/${pid}/fhir/sources -w '\\nHTTP %{http_code}\\n'`;
  const runT = (c: string) => shEnv(c, { ITOKEN: raw }, { cwd: DEMO_DIR }).split(raw).join('***');
  const o1 = runT(cmdOk);
  const o2 = runT(cmdVit);
  const o3 = runT(cmdOther);
  const o4 = runT(cmdGet);
  const code = (o: string) => /HTTP (\d+)/.exec(o)?.[1] ?? '';
  console.log(`[P11-03] 權杖：hl7v2 ${code(o1)}、vitals ${code(o2)}、別專案 ${code(o3)}、GET ${code(o4)}`);
  expect(code(o1)).toBe('201');
  expect(code(o4)).toBe('403');
  expect(o4).toContain('整合用權杖只能呼叫送入端點，不能讀取資料');
  const setI = { cmd: 'export ITOKEN=fji_****        # 貼上剛複製的整合用權杖（本手冊以 **** 遮住）', out: '' };
  await termShot(s, '權杖送 HL7 V2 回 201；其他端點、別專案、讀取被拒', [
    setI,
    { cmd: cmdOk, out: o1 },
    { cmd: cmdVit, out: o2 },
    { cmd: cmdOther, out: o3 },
    { cmd: cmdGet, out: o4 },
  ], {
    cwd: '~/demo',
    back: tokUrl,
    detail: `在 ~/demo（放範例檔 adt.hl7）依序執行，指令全文見本節最後「給資訊人員：終端機指令」：送 HL7 V2 到 ${FHIR_PROJECT}（專案 ${pid}，HTTP ${code(o1)}）；送監視器讀數（未勾選的端點，HTTP ${code(o2)}）；送到另一個專案 ${otherPid}（HTTP ${code(o3)}）；讀取來源清單（HTTP ${code(o4)}「整合用權杖只能呼叫送入端點，不能讀取資料」）。`,
  });
  const itable = p.getByRole('table', { name: '整合用權杖' });
  const irow = itable.locator('tbody tr').filter({ hasText: ITOK });
  await expect(irow).toBeVisible();
  await s.step('列表：專案、可用端點、代號、到期與最後使用', irow, undefined, { detail: `列內容：${(await irow.innerText()).replace(/\s+/g, ' ')}。「代號」欄只顯示前綴 fji_ 與 4 碼，用來辨識是哪一張權杖，不能拿來呼叫。` });
  await s.step('按這一列的「撤銷」', irow.getByRole('button', { name: `撤銷 ${ITOK}` }), 'click');
  await s.step('確認視窗按「確認撤銷」', p.getByRole('dialog').getByRole('button', { name: '確認撤銷' }), 'click');
  await expect(p.getByText(`已撤銷「${ITOK}」`)).toBeVisible();
  await expect(irow).toContainText('已撤銷');
  await s.step('狀態變成「已撤銷」', irow, undefined, { detail: `右上角顯示「已撤銷「${ITOK}」。之後用這張權杖送來的資料一律拒收。」` });
  const o5 = runT(cmdOk.replace(/; jq .*$/, '; cat resp.json; echo'));
  const cmd5 = cmdOk.replace(/; jq .*$/, '; cat resp.json; echo');
  console.log(`[P11-03] 撤銷後：${o5.replace(/\s+/g, ' ')}`);
  expect(code(o5)).toBe('401');
  await termShot(s, '撤銷後再送，回 401', [{ cmd: cmd5, out: o5 }], { cwd: '~/demo', back: tokUrl, detail: `執行 ${cmd5}` });
  writeEvidence('11/p11-03_C3.txt', [
    { note: `整合用權杖 ${ITOK}（專案 ${FHIR_PROJECT}=${pid}、只勾 HL7 V2 即時送入、30 天；權杖以 *** 遮住）；工作目錄 ~/demo，範例檔 adt.hl7（合成病人 SYN-IT-0001）`, cmd: 'export ITOKEN=***', out: '' },
    { cmd: cmdOk, out: o1 },
    { note: '同一張權杖送監視器讀數（未勾選的端點）', cmd: cmdVit, out: o2 },
    { note: `同一張權杖送到另一個專案（${otherPid}）`, cmd: cmdOther, out: o3 },
    { note: '同一張權杖讀取來源清單（GET）', cmd: cmdGet, out: o4 },
    { note: '在畫面「撤銷」後再送一次', cmd: cmd5, out: o5 },
    { note: '送出的 HL7 V2 訊息內容（adt.hl7，合成資料）', cmd: "tr '\\r' '\\n' < adt.hl7", out: fs.readFileSync(`${DEMO_SRC}/adt.hl7`, 'utf8').replace(/\r/g, '\n') },
  ], [raw]);
  fs.rmSync(path.join(DEMO_DIR, 'resp.json'), { force: true });

  // 稽核
  await p.goto('/admin');
  await p.waitForLoadState('networkidle').catch(() => undefined);
  await s.step('按左側選單的「稽核與審核」', sideNav(p).getByRole('link', { name: '稽核與審核', exact: true }), 'click');
  const af = p.getByRole('form', { name: '篩選稽核紀錄' });
  await expect(af).toBeVisible();
  await filled(s, '「動作（開頭符合）」輸入 integration_token', af.getByLabel('動作（開頭符合）'), 'integration_token');
  await s.step('按「查詢」', af.getByRole('button', { name: /查詢/ }), 'click');
  const audit = p.getByRole('table', { name: '稽核紀錄' });
  await expect(audit).toContainText('integration_token_revoke', { timeout: 20_000 });
  console.log(`[P11-03] 稽核：${(await audit.locator('tbody tr').allInnerTexts()).slice(0, 6).map((x) => x.replace(/\s+/g, ' ')).join(' ／ ')}`);
  await s.step('建立、拒絕、撤銷都有稽核紀錄', audit, undefined, {
    zoom: false,
    detail: '動作 integration_token_create（建立）、integration_token_denied（被拒，內容記路徑與原因）、integration_token_revoke（撤銷）。',
  });
  await af.getByLabel('動作（開頭符合）').fill('');
  await filled(s, '「操作者」輸入權杖的操作者名稱', af.getByLabel('操作者'), `integration:${ITOK}`, `輸入 integration:${ITOK}。整合用權杖送入資料時，稽核紀錄的操作者為 integration:<權杖名稱>。`);
  await s.step('按「查詢」', af.getByRole('button', { name: /查詢/ }), 'click');
  const okRow = audit.locator('tbody tr').filter({ hasText: 'fhir.hl7v2.receive' }).first();
  await expect(okRow).toBeVisible({ timeout: 20_000 });
  console.log(`[P11-03] 稽核（權杖操作者）：${(await audit.locator('tbody tr').allInnerTexts()).slice(0, 5).map((x) => x.replace(/\s+/g, ' ')).join(' ／ ')}`);
  await s.step('列出這張權杖的送入（fhir.hl7v2.receive）與被拒紀錄', audit, undefined, { zoom: false });
  await s.step('點送入成功的那一筆', okRow, 'click');
  const detailPanel = p.getByRole('dialog', { name: '操作詳情' });
  await expect(detailPanel).toContainText('fhir.hl7v2.receive');
  await s.step('右側滑出「操作詳情」：操作者、對象與寫入結果', detailPanel, undefined, { zoom: false, detail: `畫面文字：${(await detailPanel.innerText()).replace(/\s+/g, ' ').slice(0, 300)}` });
  await s.step('按面板右上角的「✕」關閉', detailPanel.getByRole('button', { name: '關閉' }), 'click');
  await expect(detailPanel).toHaveCount(0);
  await s.finish();
  dropRepeatedStepHeads(path.join(ROOT, '手冊/md/片段', MANUAL, 'P11-03.md'));
});
