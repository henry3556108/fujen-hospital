import path from 'node:path';
import { expect, test } from '@playwright/test';
import { startScenario } from './kit';
import { FHIR_DATA, FHIR_PROJECT, MANUAL, RULES, SRC, addSource, deleteSources, ensureFhirZZ, withApi, type FhirObj } from './acc-common-D';
import { deleteWebToken, maskRawTokens, openFhir, requestWebToken, shEnv, switchUser, term } from './acc-common-CR3';
import { writeEvidence } from './acc-common-D';
import os from 'node:os';
import { chosen } from './acc-common-C2';
import { before, resetSamples, sample } from './acc-common-CR6';

// SQL 來源沿用十一-3 建立的「ZZ素材_病人MySQL」（主機上示範用 MySQL，20 筆合成病人）；先跑 acc-p11-03 且 MySQL 仍在。
const SRC_SQL = 'ZZ素材_病人MySQL';

// 十一-4 內建資料對應（Mapping）工具：加入內建規則 → 四種來源各執行一次轉換 → 含錯誤的 HL7 批次列出逐筆原因。
// 最後換 ra01 在網頁申請「API 存取權杖」（同我在專案的角色），在主機終端機經 API Gateway 呼叫 Patient/$validate（正確與錯誤各一筆），
// 輸出另存 evidence/11/p11-04_C1.txt。第四輪（20261203f）：不再用 port-forward 直連 hapi。
test('P11-04 對應規則與轉換失敗原因', async ({ browser }) => {
  test.setTimeout(12 * 60_000);
  const pid = await ensureFhirZZ(browser);
  await withApi(browser, 'admin01', async (a) => {
    const base = `/api/projects/${pid}/fhir`;
    // 只動 ZZ素材_FHIR：規則重新加入、補齊四種來源、含錯誤的 HL7 來源重建
    for (const m of await a.get<FhirObj[]>(`${base}/mappings`)) if (RULES.includes(m.name)) await a.call('DELETE', `${base}/mappings/${m.id}`);
    const have = (await a.get<FhirObj[]>(`${base}/sources`)).map((x) => x.name);
    if (!have.includes(SRC_SQL)) throw new Error(`找不到 ${SRC_SQL}：請先跑 acc-p11-03（示範用 MySQL 要在）`);
    if (!have.includes(SRC.csv)) await addSource(a, pid, SRC.csv, 'csv', `${FHIR_DATA}/zz_encounters.csv`);
    if (!have.includes(SRC.hl7)) await addSource(a, pid, SRC.hl7, 'hl7v2', `${FHIR_DATA}/zz_adt_20.hl7`);
    if (!have.includes(SRC.json)) await addSource(a, pid, SRC.json, 'json', `${FHIR_DATA}/zz_labs.json`);
    await deleteSources(a, pid, [SRC.hl7Bad]);
    await addSource(a, pid, SRC.hl7Bad, 'hl7v2', `${FHIR_DATA}/zz_adt_with_errors.hl7`);
  });
  const s = await startScenario(browser, { id: 'P11-04', title: '用內建對應規則轉成 FHIR 並查看失敗原因', role: 'admin01', manual: MANUAL });
  const p = s.page;
  resetSamples('十一-4');
  const files = ['zz_adt_with_errors.hl7', 'zz_patient_valid.json', 'zz_patient_invalid.json'].map((x) => sample('十一-4', `${FHIR_DATA}/${x}`));
  before(s, {
    user: 'admin01', admin: true,
    prep: [
      '先完成第十一節的事前準備（十一-1「開始前」①～③，含加入內建規則）與十一-3（四種資料來源 ZZ素材_病人MySQL、ZZ素材_門診CSV、ZZ素材_入院HL7、ZZ素材_檢驗JSON 已新增；示範用 MySQL 仍在執行，十一-3「開始前」的 zz-mysql-start.sh）。',
      `含錯誤的 HL7 來源：在「資料接入與對應」的「資料來源」按「＋ 新增來源」，在右側面板「來源名稱」輸入 ${SRC.hl7Bad}、「來源類型」選「HL7 V2」、「選擇檔案」選範例檔 zz_adt_with_errors.hl7，按面板下方的「新增來源」（做法同十一-3）。`,
      '最後一段改用 **ra01** 登入申請 API 存取權杖（權限範圍「同我在專案的角色」，因為 $validate 是 POST），在終端機把範例檔 zz_patient_valid.json、zz_patient_invalid.json 放在 `~/demo` 後執行；需要 curl 與 jq。',
    ],
    files,
  });
  await maskRawTokens(s.ctx);
  await openFhir(s, p, '資料接入與對應');

  const builtin = p.locator('#builtin-mapping');
  const addRule = p.getByRole('button', { name: '加入', exact: true });
  const rules = p.getByRole('table', { name: '對應規則列表' });
  const opts = (await builtin.locator('option').allInnerTexts()).map((x) => x.trim()).filter((x) => x && x !== '請選擇');
  console.log(`[P11-04] 內建規則選項：${opts.join('、')}`);
  await builtin.scrollIntoViewIfNeeded();
  await s.step('「內建規則」下拉列出平台內建的對應規則', builtin, undefined, { detail: `選項：${opts.join('、')}。` });
  await expect(rules.getByRole('rowheader').first()).toBeVisible({ timeout: 20_000 }); // 等列表載入再判斷是否已有
  for (const r of RULES) {
    if (await rules.getByRole('rowheader', { name: r }).count()) continue; // 被執行紀錄引用而刪不掉的規則就沿用
    await chosen(s, `選 ${r} 後按「加入」`, builtin, r, r === RULES[0] ? '已照十一-1 ③ 或在十一-3 加入過的規則，再按「加入」會顯示「資料衝突：對應規則名稱 … 已存在」，表示已在列表中，直接選下一條（後面幾條同）。' : undefined);
    await addRule.click();
    await expect(rules.getByRole('rowheader', { name: r })).toBeVisible();
  }
  await rules.scrollIntoViewIfNeeded();
  await s.step('「對應規則」列出已加入的規則', rules, undefined, { zoom: false, detail: '每條規則列出適用的來源類型與轉出的 FHIR 資源。' });

  // 轉換
  await p.evaluate(() => window.scrollTo(0, 0));
  const run = p.getByRole('form', { name: '執行轉換' });
  for (const [src, rule] of [
    [SRC.hl7, 'hl7v2-adt'],
    [SRC.csv, 'csv-encounter'],
    [SRC.json, 'json-lab-observation'],
    [SRC_SQL, 'sql-patient'],
  ] as const) {
    await chosen(s, `「來源」選 ${src}`, run.locator('#run-source'), { label: src });
    await chosen(s, `「對應規則」選 ${rule}`, run.locator('#run-mapping'), { label: rule });
    await s.step('按「執行轉換」', run.getByRole('button', { name: '執行轉換' }), 'click');
    const ok = p.getByText(/^執行 #\d+ 成功：/);
    await expect(ok).toBeVisible({ timeout: 60_000 });
    await expect(ok).toContainText('讀取 20 筆');
    await s.step('「轉換結果」顯示讀取與寫入筆數', p.locator('.ui-card').filter({ has: p.getByRole('heading', { name: '轉換結果' }) }), undefined, { detail: `畫面文字：${(await ok.innerText()).trim()}` });
  }

  // 失敗資料
  await chosen(s, `「來源」選 ${SRC.hl7Bad}`, run.locator('#run-source'), { label: SRC.hl7Bad }, '這個來源有 3 則入院訊息，其中 2 則有錯（缺病歷號、性別代碼錯誤）。');
  await run.locator('#run-mapping').selectOption({ label: 'hl7v2-adt' });
  await s.step('「對應規則」選 hl7v2-adt，按「執行轉換」', run.getByRole('button', { name: '執行轉換' }), 'click');
  const bad = p.getByRole('table', { name: /^失敗資料/ });
  await expect(bad).toBeVisible({ timeout: 60_000 });
  console.log(`[P11-04] 失敗資料：${(await bad.innerText()).replace(/\s+/g, ' ')}`);
  await s.step('「失敗資料」逐筆列出訊息與原因', bad, undefined, {
    detail: `畫面註明「整批寫入：任何一筆不合格或寫入中斷，整批都不會寫進 FHIR。」。失敗資料內容：${(await bad.innerText()).replace(/\s+/g, ' ')}`,
  });
  const runs = p.getByRole('table', { name: '執行紀錄' });
  await runs.scrollIntoViewIfNeeded();
  await s.step('「執行紀錄」列出每次轉換的結果', runs, undefined, { zoom: false });

  // FHIR Validator（$validate）：ra01 以網頁申請的權杖經 Gateway 呼叫
  await switchUser(s, 'ra01');
  const TOKEN_NAME = 'ZZ素材_FHIR驗證';
  const raw = await requestWebToken(s, 'ra01', {
    project: FHIR_PROJECT, name: TOKEN_NAME, scope: 'full', days: '1',
    detail: '$validate 是 POST 呼叫，唯讀權杖不能用；權限範圍選「同我在專案的角色」（ra01 在 ZZ素材_FHIR 是研究助理）。',
  });
  const demo = path.join(os.homedir(), 'demo');
  const runValidate = (file: string) => shEnv(`curl -sk -X POST -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/fhir+json' --data-binary @${file} 'https://192.168.1.97/fhir/projects/${pid}/Patient/$validate' -w '\nHTTP %{http_code}\n'`, { TOKEN: raw }, { cwd: demo }).split(raw).join('***');
  const okOut = runValidate('zz_patient_valid.json');
  const badOut = runValidate('zz_patient_invalid.json');
  console.log(`[P11-04] $validate 正確：${okOut.slice(-9).trim()}；錯誤：${badOut.slice(-9).trim()}`);
  expect(okOut).toContain('HTTP 200');
  expect(badOut).toMatch(/HTTP 4\d\d/);
  const brief = (o: string) => {
    const code = /HTTP \d+/.exec(o)?.[0] ?? '';
    try {
      const j = JSON.parse(o.replace(/\nHTTP \d+\s*$/, '')) as { issue?: { severity: string; diagnostics: string; expression?: string[] }[] };
      return [...(j.issue ?? []).map((i) => `${i.severity}\t${i.diagnostics.slice(0, 110)}${i.expression?.length ? `\t${i.expression.join(',')}` : ''}`), code].join('\n');
    } catch {
      return o;
    }
  };
  const cmdOf = (file: string) => `curl -sk -X POST -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/fhir+json' --data-binary @${file} 'https://192.168.1.97/fhir/projects/${pid}/Patient/$validate' -w '\nHTTP %{http_code}\n'`;
  await term(s, '在主機終端機經 API Gateway 呼叫 FHIR Validator（$validate）：格式正確的 Patient', [
    { cmd: 'export TOKEN=fjp_****        # 貼上剛複製的權杖（本手冊以 **** 遮住）', out: '' },
    { cmd: 'cat zz_patient_valid.json | jq -c \'{resourceType, gender, birthDate}\'', out: shEnv("jq -c '{resourceType, gender, birthDate}' zz_patient_valid.json", {}, { cwd: demo }) },
    { cmd: `${cmdOf('zz_patient_valid.json')}   # 回應的 OperationOutcome 摘要如下`, out: brief(okOut) },
  ], { cwd: '~/demo', detail: '回 HTTP 200，OperationOutcome 只有 warning／information（例如建議加上 narrative），沒有 error。$validate 只驗證、不寫入。' });
  await term(s, '再送一筆錯誤的 Patient（gender 為 woman、birthDate 為 1980-13-45）', [
    { cmd: 'cat zz_patient_invalid.json | jq -c \'{resourceType, gender, birthDate}\'', out: shEnv("jq -c '{resourceType, gender, birthDate}' zz_patient_invalid.json", {}, { cwd: demo }) },
    { cmd: `${cmdOf('zz_patient_invalid.json')}   # 回應的 OperationOutcome 摘要如下`, out: brief(badOut) },
  ], { cwd: '~/demo', detail: '回 HTTP 422，逐項列出 error：Patient.gender 不是合法代碼、Patient.birthDate 不是合法日期。' });
  writeEvidence('11/p11-04_C1.txt', [
    { note: `ra01 在網頁「API 存取權杖」申請的權杖（專案 ${FHIR_PROJECT}、同我在專案的角色，以 *** 遮住），經 API Gateway 呼叫；工作目錄 ~/demo`, cmd: 'export TOKEN=***', out: '' },
    { note: '格式正確的 Patient', cmd: cmdOf('zz_patient_valid.json'), out: okOut },
    { note: '錯誤的 Patient（gender 為 woman、birthDate 為 1980-13-45）', cmd: cmdOf('zz_patient_invalid.json'), out: badOut },
  ], [raw]);
  await p.goto('/api-tokens');
  await p.waitForLoadState('networkidle').catch(() => undefined);
  await deleteWebToken(p, TOKEN_NAME);
  await s.finish();
});
