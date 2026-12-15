import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { expect, test } from '@playwright/test';
import { sideNav } from '../e2e-acceptance/helpers';
import { psql } from '../e2e-acceptance/ops';
import { startScenario } from './kit';
import { termShot } from './acc-common-C2';
import { adminApi, browserToken } from './ops-common';

// 演示影片 14　HL7 FHIR 醫療資料交換（C-03）：admin01、ra01。院方尚未提供介接，用模擬資料（~/demo-data/fhir，病人 SYN-42-10xx）。
// 平台的方向：院內資料（HL7 V2／CSV／JSON／SQL）→ 對應規則 → 本專案的 FHIR；做研究時再把 FHIR「匯出成結構式資料集」。
// 一、admin01「HL7 FHIR 醫療資料交換」：租戶選本專案 → 新增 HL7 V2 來源（20 位訓練病人的入院訊息）→ 規則 hl7v2-adt → 排程每天 → 執行轉換。
// 二、HL7 MLLP：「院方介接」新增來源對應 → 終端機送 1021～1024 的入院＋AFP 檢驗（AA）→ 送一則生日錯誤的訊息（AE＋原因）。
// 三、經 Gateway 送 FHIR Patient（寫入需要 Admin）：正確的 201、格式錯誤的 422 被擋，稽核記「FHIR 資料被拒」與中文原因。
// 四、FHIR Resource 查 SYN-42-1021 → 匯出成結構式資料集（一位病人一列，含 AFP）。
// 五、ra01（研究助理，專案成員）經 FHIR API 只能讀：查得到病人，寫入被拒。
// 前置：demo-02 已建立專案 DEMO_PROJECT（預設「肝癌 TACE 預後研究」），ra01 是成員；~/demo-data/fhir 已產生（產生模擬資料.py）。
// 平台還沒部署「稽核記錄 FHIR 被拒原因」「匯出成結構式資料集」時，相關步驟在鏡頭外略過並 console.warn（smoke 不失敗）。

const NAME = process.env.DEMO_PROJECT || '肝癌 TACE 預後研究';
const TAG = process.env.DEMO_TAG || 'DEMO';
const DATA = process.env.DEMO_FHIR_DATA || path.join(process.env.HOME || '/home/manager', 'demo-data', 'fhir');
const SRC = `${TAG}-院內 HIS 入院訊息（模擬）`;
const SCH = `${TAG}-每日同步`;
const ROUTE = `${TAG}-模擬院方介面引擎`;
const HOST = process.env.DEMO_HOST || '192.168.1.97';
const LIVE = ['1021', '1022', '1023', '1024'];
const BAD_HL7 = 'adt-SYN-42-1025-格式錯誤.hl7';
const OK_JSON = 'patient-SYN-42-1025-valid.json';
const BAD_JSON = 'patient-SYN-42-1025-invalid.json';

export const SUBS = [
  { zh: '設定院內系統的資料來源（本片使用模擬資料）。', en: 'Configure a hospital data source (simulated data in this video).' },
  { zh: '選擇資料要寫入的研究專案。', en: 'Choose the research project that receives the data.' },
  { zh: '按「資料接入與對應」分頁。', en: 'Open the "Data ingestion & mapping" tab.' },
  { zh: '按「＋ 新增來源」，選 20 位病人的入院訊息檔。', en: 'Click "+ Add source" and choose the admission messages of 20 patients.' },
  { zh: '按「新增來源」。', en: 'Click "Add source".' },
  { zh: '設定院內資料的欄位如何對應成 FHIR 格式。', en: 'Map hospital data fields to the FHIR format.' },
  { zh: '按「排程任務」分頁，設定每天自動同步。', en: 'Open "Scheduled jobs" and sync automatically every day.' },
  { zh: '可以排程自動同步，也可以手動立即執行。', en: 'Sync on a schedule or run it immediately.' },
  { zh: '回到「資料接入與對應」，按「執行轉換」。', en: 'Back in "Data ingestion & mapping", click "Run conversion".' },
  { zh: '轉換完成：20 位病人和入院紀錄寫進 FHIR。', en: 'Done: 20 patients and their admissions are now in FHIR.' },
  { zh: '平台也能即時接收 HL7 訊息，自動轉成 FHIR。', en: 'The platform also receives HL7 messages in real time and converts them to FHIR.' },
  { zh: '設定哪個院內系統送來的訊息歸到哪個專案。', en: "Set which hospital system's messages go to which project." },
  { zh: '院方送出 4 位病人的入院與 AFP 檢驗，平台回 AA。', en: 'The hospital sends admissions and AFP results of 4 patients; the platform replies AA.' },
  { zh: '生日寫錯的訊息被擋下，回覆 AE 並說明原因。', en: 'A message with an invalid birth date is rejected with AE and the reason.' },
  { zh: '經平台的 FHIR API 送一筆正確的病人資料。', en: 'A valid patient record is sent through the platform FHIR API.' },
  { zh: '性別、生日格式錯誤的資料被擋下。', en: 'A record with an invalid gender and birth date is rejected.' },
  { zh: '稽核紀錄寫下被拒的原因。', en: 'The audit log records why it was rejected.' },
  { zh: '用病歷號查得到病人、入院和檢驗資料。', en: 'Search by medical record number to see the patient, admission and lab results.' },
  { zh: '把 FHIR 資料匯出成研究用的結構式資料集。', en: 'Export the FHIR data as a structured research dataset.' },
  { zh: '一位病人一列，接著就能在研究中使用。', en: 'One row per patient, ready for research.' },
  { zh: '研究助理經 FHIR API 只能讀取，不能寫入。', en: 'A research assistant can read through the FHIR API, but not write.' },
];
const C = SUBS.map((x) => x.zh);

function sh(cmd: string, env: Record<string, string> = {}) {
  try {
    return execFileSync('bash', ['-c', cmd], { cwd: DATA, env: { ...process.env, ...env }, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] });
  } catch (e) {
    const x = e as { stdout?: string; stderr?: string };
    return `${x.stdout ?? ''}${x.stderr ?? ''}`;
  }
}

/** curl 輸出 → 終端機畫面：OperationOutcome 只留 error（不顯示 dom-6 之類的 warning）；Bundle 顯示筆數；其他顯示 型別/編號 */
function short(out: string) {
  const m = /HTTP \d+/.exec(out);
  const body = out.replace(/\nHTTP \d+\s*$/, '');
  let pretty = body;
  try {
    const j = JSON.parse(body);
    if (j.resourceType === 'OperationOutcome')
      pretty = (j.issue ?? [])
        .filter((i: { severity: string }) => i.severity === 'error' || i.severity === 'fatal')
        .map((i: { severity: string; diagnostics?: string; details?: { text?: string } }) => `${i.severity}: ${i.diagnostics ?? i.details?.text ?? ''}`)
        .join('\n');
    else if (j.resourceType === 'Bundle')
      pretty = `Bundle（找到 ${j.total ?? (j.entry ?? []).length} 筆）${(j.entry ?? [])
        .map((e: { resource: { resourceType: string; id: string } }) => `\n  ${e.resource.resourceType}/${e.resource.id}`)
        .join('')}`;
    else if (j.detail) pretty = typeof j.detail === 'string' ? j.detail : JSON.stringify(j.detail);
    else pretty = `${j.resourceType}/${j.id ?? ''}`;
  } catch {
    pretty = body.slice(0, 400);
  }
  return `${pretty}\n${m?.[0] ?? ''}`;
}

test('demo-14 HL7 FHIR 醫療資料交換', async ({ browser }) => {
  test.setTimeout(12 * 60_000);
  for (const f of ['adt-SYN-42-1001-1020.hl7', BAD_HL7, OK_JSON, BAD_JSON, 'mllp_send.py', ...LIVE.map((n) => `hl7/adt-SYN-42-${n}.hl7`)])
    expect(fs.existsSync(path.join(DATA, f)), `缺少演示資料 ${DATA}/${f}（python3 ~/demo-data/fhir/產生模擬資料.py）`).toBe(true);
  const pid = Number(psql(`select id from projects where name='${NAME.replace(/'/g, "''")}'`));
  expect(pid, `找不到專案 ${NAME}，請先跑 demo-02`).toBeGreaterThan(0);
  // 鏡頭外：清掉上次留下的（只動本專案）
  psql(
    `delete from fhir_runs where project_id=${pid}; delete from fhir_schedules where project_id=${pid}; ` +
      `delete from fhir_sources where project_id=${pid}; delete from fhir_mappings where project_id=${pid}`,
  );
  const s = await startScenario(browser, { id: 'demo-14', title: 'HL7 FHIR 醫療資料交換', role: 'admin01', manual: 'demo' });
  const p = s.page;
  s.section(
    '目的',
    '把院內系統的資料（本片為模擬資料）轉成 FHIR 寫進研究專案，示範 HL7 V2 即時接收、錯誤資料被擋並記錄原因，最後把 FHIR 資料匯出成研究用的結構式資料集。',
  );
  await p.goto('/admin');
  await p.waitForLoadState('networkidle').catch(() => undefined);
  for (const r of ((await adminApi(p, 'GET', '/api/admin/hl7-mllp/routes')).body as { id: number; name: string }[]) ?? []) {
    if (r.name === ROUTE) console.log(`[demo-14] 刪除上次的 MLLP 對應 → ${(await adminApi(p, 'DELETE', `/api/admin/hl7-mllp/routes/${r.id}`)).status}`);
  }
  // 上次經 FHIR API 建立的 1025（院內病歷號 urn:fjuh:mrn）先刪掉，重跑才不會累積重複的病人
  const gwBase = `https://${HOST}/fhir/projects/${pid}`;
  const old = await adminApi(p, 'GET', `${gwBase}/Patient?identifier=${encodeURIComponent('urn:fjuh:mrn|SYN-42-1025')}&_count=50`);
  for (const e of (old.body as { entry?: { resource: { id: string } }[] })?.entry ?? [])
    console.log(`[demo-14] 刪除上次 API 建立的 Patient/${e.resource.id} → ${(await adminApi(p, 'DELETE', `${gwBase}/Patient/${e.resource.id}`)).status}`);
  await p.reload();
  await p.waitForLoadState('networkidle').catch(() => undefined);

  // ---------------------------------------------------------------- 一、來源、對應、排程、立即執行
  await s.step(C[0], sideNav(p).getByRole('link', { name: 'HL7 FHIR 醫療資料交換', exact: true }), 'click');
  await s.step(C[1], p.locator('#fhir-tenant'), { select: { label: NAME } });
  await expect(p.getByText(`目前租戶：${NAME}`)).toBeVisible();
  const tabs = p.getByRole('navigation', { name: 'FHIR 分頁' });
  await s.step(C[2], tabs.getByRole('link', { name: '資料接入與對應' }), 'click');
  await expect(p.getByRole('heading', { level: 1, name: '資料接入與對應' })).toBeVisible();

  await s.step(C[3], p.getByRole('button', { name: /新增來源/ }), 'click');
  const form = p.getByRole('form', { name: '新增來源' });
  await expect(form).toBeVisible();
  await form.getByLabel('來源名稱（必填）').fill(SRC);
  await form.getByLabel('來源類型').selectOption('hl7v2');
  await form.locator('#src-file').setInputFiles(path.join(DATA, 'adt-SYN-42-1001-1020.hl7'));
  await expect(form.locator('#src-content')).not.toHaveValue('');
  await s.step(C[4], form.getByRole('button', { name: '新增來源' }), 'click');
  await expect(p.getByText(`已新增來源「${SRC}」`)).toBeVisible();

  const builtin = p.locator('#builtin-mapping');
  await builtin.scrollIntoViewIfNeeded();
  await builtin.selectOption('hl7v2-adt');
  await p.getByRole('button', { name: '加入', exact: true }).click();
  await expect(p.getByText('已加入對應規則「hl7v2-adt」')).toBeVisible();
  const rules = p.getByRole('table', { name: '對應規則列表' });
  await s.step(C[5], rules, undefined, { zoom: false, settle: 800 });

  await s.step(C[6], tabs.getByRole('link', { name: '排程任務' }), 'click');
  await expect(p.getByRole('heading', { level: 1, name: 'FHIR 排程任務' })).toBeVisible();
  const openSch = p.getByRole('button', { name: /^＋\s*新增排程/ });
  if (await openSch.count()) await openSch.click();
  const sch = p.getByRole('form', { name: '新增排程' });
  await sch.getByLabel('排程名稱（必填）').fill(SCH);
  await sch.locator('#sch-source').selectOption({ label: SRC });
  await sch.locator('#sch-mapping').selectOption({ label: 'hl7v2-adt' });
  await sch.locator('#sch-interval').fill('1440');
  await sch.getByRole('button', { name: '新增排程' }).click();
  await expect(p.getByText(`已新增排程「${SCH}」`)).toBeVisible();
  const schRow = p.getByRole('table', { name: '排程列表' }).getByRole('row', { name: new RegExp(SCH) });
  await expect(schRow).toContainText('每天');
  await s.step(C[7], schRow, undefined, { settle: 800 });

  await tabs.getByRole('link', { name: '資料接入與對應' }).click();
  await expect(p.getByRole('heading', { level: 1, name: '資料接入與對應' })).toBeVisible();
  const run = p.getByRole('form', { name: '執行轉換' });
  await run.locator('#run-source').selectOption({ label: SRC });
  await run.locator('#run-mapping').selectOption({ label: 'hl7v2-adt' });
  await s.step(C[8], run.getByRole('button', { name: '執行轉換' }), 'click');
  const result = p.getByText(/^執行 #\d+ (成功|失敗)：/);
  await s.wait(C[9], () => expect(result).toBeVisible({ timeout: 90_000 }));
  const resultText = (await result.innerText()).replace(/\s+/g, ' ');
  console.log(`[demo-14] 執行轉換結果：${resultText}`);
  expect(resultText).toContain('成功');

  // ---------------------------------------------------------------- 二、HL7 MLLP
  await sideNav(p).getByRole('link', { name: '院方介接', exact: true }).click();
  await p.getByRole('navigation', { name: '院方介接分頁' }).getByRole('link', { name: 'HL7 MLLP 接收' }).click();
  await expect(p.getByRole('table', { name: 'MLLP 來源對應' })).toBeVisible();
  const how = p.getByRole('region', { name: '接收方式' });
  await s.step(C[10], how, undefined, { zoom: false, settle: 600 });
  // 鏡頭外：先送一則看平台看到的來源 IP（沒有對應 → AR，不會寫入）
  const probe = sh(`python3 mllp_send.py ${HOST} 30575 hl7/adt-SYN-42-${LIVE[0]}.hl7`);
  const srcIp = /來源 (\d+\.\d+\.\d+\.\d+)/.exec(probe)?.[1] ?? HOST;
  console.log(`[demo-14] MLLP 探測：${probe.trim()}；來源 IP ${srcIp}`);
  const mllpUrl = p.url();
  await p.getByRole('button', { name: /新增對應/ }).click();
  const rf = p.getByRole('form', { name: '新增 MLLP 對應' });
  await expect(rf).toBeVisible();
  await rf.getByLabel('名稱', { exact: true }).fill(ROUTE);
  await rf.getByLabel('來源 IP 或網段').fill(srcIp);
  await rf.getByLabel('傳送端應用程式（MSH-3）').fill('SIM_HIS');
  await rf.getByLabel(/傳送端機構（MSH-4/).fill('SIM_HOSP');
  await rf.getByLabel('專案', { exact: true }).selectOption({ label: NAME });
  await s.step(C[11], rf, undefined, { zoom: false });
  await rf.getByRole('button', { name: '新增對應' }).click();
  const routeRow = p.getByRole('table', { name: 'MLLP 來源對應' }).locator('tbody tr').filter({ hasText: ROUTE });
  await expect(routeRow).toContainText('啟用');

  // 萬用字元依檔名排序：adt-…（入院，建立病人）都在 oru-…（檢驗）前面；畫面上的指令就是實際執行的指令
  const sendCmd = `python3 mllp_send.py ${HOST} 30575 hl7/*-SYN-42-102[1-4].hl7`;
  const send = sh(sendCmd);
  console.log(`[demo-14] MLLP 送出：${send.trim()}`);
  await termShot(s, C[12], [{ cmd: sendCmd, out: send }], {
    cwd: '~/demo-data/fhir',
    back: mllpUrl,
  });
  expect((send.match(/\bAA\b/g) ?? []).length, send).toBeGreaterThanOrEqual(LIVE.length * 2);

  const bad = sh(`python3 mllp_send.py ${HOST} 30575 ${BAD_HL7}`);
  console.log(`[demo-14] 錯誤 HL7：${bad.trim()}`);
  await termShot(s, C[13], [{ cmd: `python3 mllp_send.py ${HOST} 30575 ${BAD_HL7}`, out: bad }], { cwd: '~/demo-data/fhir', back: mllpUrl });
  expect(bad).toContain('AE');
  expect(bad).toContain('19801345');

  // ---------------------------------------------------------------- 三、經 Gateway 送 FHIR（正確／錯誤）
  // 寫入 FHIR 需要 Admin（一般成員只能讀）：用 admin01 目前登入的 token 模擬院方系統送資料
  const adminTok = await browserToken(p);
  const curl = (f: string) =>
    `curl -sk -X POST ${gwBase}/Patient -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/fhir+json" --data @${f} -w "\\nHTTP %{http_code}\\n"`;
  const okOut = sh(curl(OK_JSON), { TOKEN: adminTok });
  const badOut = sh(curl(BAD_JSON), { TOKEN: adminTok });
  console.log(`[demo-14] FHIR 正確：${okOut.replace(/\s+/g, ' ').slice(0, 300)}`);
  console.log(`[demo-14] FHIR 錯誤：${badOut.replace(/\s+/g, ' ').slice(0, 600)}`);
  const back = p.url();
  await termShot(s, C[14], [{ cmd: curl(OK_JSON), out: short(okOut) }], { cwd: '~/demo-data/fhir', back });
  await termShot(s, C[15], [{ cmd: curl(BAD_JSON), out: short(badOut) }], { cwd: '~/demo-data/fhir', back });
  expect(okOut).toMatch(/HTTP 20[01]/);
  expect(badOut).toMatch(/HTTP 4\d\d/);

  // 稽核：本專案的 fhir.gateway.response（Gateway 的 http-logger 非同步回報，最多等 20 秒）
  let audited = false;
  for (let i = 0; i < 10 && !audited; i++) {
    const r = await adminApi(p, 'GET', `/api/admin/audit?action=fhir.gateway.response&page_size=5`);
    audited = ((r.body as { items?: { target: string; result: string }[] })?.items ?? []).some(
      (x) => x.target === `project:${pid}/Patient` && x.result === 'rejected',
    );
    if (!audited) await p.waitForTimeout(2000);
  }
  await sideNav(p).getByRole('link', { name: '稽核與審核', exact: true }).click();
  const auditForm = p.getByRole('form', { name: '篩選稽核紀錄' });
  await expect(auditForm).toBeVisible();
  const projectFilter = auditForm.getByLabel('專案', { exact: true });
  if (audited && (await projectFilter.count())) {
    await projectFilter.selectOption({ label: NAME });
    await auditForm.getByLabel('動作（開頭符合）').fill('fhir.gateway.response');
    await auditForm.getByRole('button', { name: '查詢' }).click();
    const row = p.getByRole('table', { name: '稽核紀錄' }).locator('tbody tr').filter({ hasText: '已拒絕' }).first();
    await expect(row).toBeVisible({ timeout: 15_000 });
    await s.step(C[16], row, 'click', { settle: 600 });
    const detail = p.getByRole('dialog', { name: '操作詳情' });
    await expect(detail).toContainText('woman');
    console.log(`[demo-14] 稽核詳情：${(await detail.innerText()).replace(/\s+/g, ' ').slice(0, 400)}`);
    await s.step(C[16], detail, undefined, { zoom: false, settle: 1200 });
    await p.keyboard.press('Escape');
  } else {
    console.warn('[demo-14] 稽核還沒有「FHIR 資料被拒」紀錄或沒有專案篩選（平台尚未部署 G1-17／G1-22，或 Gateway 未設 http-logger），略過稽核畫面');
  }

  // ---------------------------------------------------------------- 四、查病人 → 匯出成結構式資料集
  await sideNav(p).getByRole('link', { name: 'HL7 FHIR 醫療資料交換', exact: true }).click();
  await p.locator('#fhir-tenant').selectOption({ label: NAME });
  await p.getByRole('navigation', { name: 'FHIR 分頁' }).getByRole('link', { name: 'FHIR Resource', exact: true }).click();
  const mrn = `SYN-42-${LIVE[0]}`;
  await p.locator('#fhir-patient').fill(mrn);
  await p.getByRole('button', { name: '查詢資源' }).click();
  const res = p.getByRole('table', { name: `病人 ${mrn} 的資源` });
  await expect(res).toContainText('Patient', { timeout: 30_000 });
  await expect(res).toContainText('Observation');
  await s.step(C[17], res, undefined, { zoom: false, settle: 800 });
  await p.getByRole('button', { name: '清除' }).click();

  const exportBtn = p.getByRole('button', { name: '匯出成結構式資料集' });
  if (await exportBtn.count()) {
    // 鏡頭外：同名資料集（同一天重跑）先刪掉
    const d = new Date();
    const dsName = `FHIR 病人與檢驗 ${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    for (const ds of ((await adminApi(p, 'GET', `/api/projects/${pid}/tabular/datasets`)).body as { id: number; name: string }[]) ?? [])
      if (ds.name === dsName) console.log(`[demo-14] 刪除同名資料集 ${ds.id} → ${(await adminApi(p, 'DELETE', `/api/projects/${pid}/tabular/datasets/${ds.id}`)).status}`);
    await s.step(C[18], exportBtn, 'click');
    const ef = p.getByRole('form', { name: '匯出成結構式資料集' });
    await expect(ef.getByLabel('資料集名稱（必填）')).toHaveValue(dsName);
    await ef.getByRole('button', { name: '開始匯出' }).click();
    const done = p.getByRole('status').filter({ hasText: /最近一次：/ });
    await expect(done).toBeVisible({ timeout: 60_000 });
    console.log(`[demo-14] 匯出：${(await done.innerText()).replace(/\s+/g, ' ')}`);
    await s.step(C[19], done, undefined, { zoom: false, settle: 1200 });
  } else {
    console.warn('[demo-14] 平台沒有「匯出成結構式資料集」（G1-14 尚未部署），略過匯出');
  }

  // 鏡頭外：MLLP 對應刪掉，不佔用 SIM_HIS／SIM_HOSP 這一組（別人送的示範訊息才不會寫進本專案）
  for (const r of ((await adminApi(p, 'GET', '/api/admin/hl7-mllp/routes')).body as { id: number; name: string }[]) ?? []) {
    if (r.name === ROUTE) console.log(`[demo-14] 鏡頭外刪除 MLLP 對應 → ${(await adminApi(p, 'DELETE', `/api/admin/hl7-mllp/routes/${r.id}`)).status}`);
  }

  // ---------------------------------------------------------------- 五、ra01：成員經 FHIR API 只能讀
  await s.switchUser('ra01', NAME);
  const raReq = p.waitForRequest((r) => /\/api\//.test(r.url()) && !!r.headers()['authorization'], { timeout: 30_000 });
  await p.goto('/');
  const raTok = (await raReq).headers()['authorization'].replace(/^Bearer\s+/i, '');
  const read = `curl -sk "${gwBase}/Patient?identifier=urn:ai-platform:mrn|${mrn}" -H "Authorization: Bearer $TOKEN" -w "\\nHTTP %{http_code}\\n"`;
  const readOut = sh(read, { TOKEN: raTok });
  const writeOut = sh(curl(OK_JSON), { TOKEN: raTok });
  console.log(`[demo-14] ra01 讀：${readOut.replace(/\s+/g, ' ').slice(0, 200)}；寫：${writeOut.replace(/\s+/g, ' ').slice(0, 200)}`);
  await termShot(
    s,
    C[20],
    [
      { cmd: read, out: short(readOut) },
      { cmd: curl(OK_JSON), out: short(writeOut) },
    ],
    { cwd: '~/demo-data/fhir' },
  );
  expect(readOut).toMatch(/HTTP 200/);
  expect(writeOut).toMatch(/HTTP 403/);

  s.section(
    '完成後的樣子',
    '本專案的 FHIR 有 SYN-42-1001～1024 的病人與入院紀錄、1021～1024 的 AFP 檢驗，以及經 FHIR API 建立的 1025；生日或性別格式錯誤的資料被擋下，原因記在 MLLP 回覆與稽核紀錄；FHIR 資料可以匯出成結構式資料集供研究使用；研究助理只能讀取。',
  );
  await s.finish();
});
