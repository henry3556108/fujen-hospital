import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { expect, test } from '@playwright/test';
import { sideNav } from '../e2e-acceptance/helpers';
import { psql } from '../e2e-acceptance/ops';
import { startScenario } from './kit';
import { termShot } from './acc-common-C2';
import { adminApi, browserToken } from './ops-common';

// 演示影片 14　HL7 FHIR 醫療資料交換（C-03）：admin01、ra01。院方尚未提供介接，用模擬資料（~/demo 的測試檔）。
// 一、admin01「HL7 FHIR 醫療資料交換」：租戶選本專案 → 新增 HL7 V2 來源（adt.hl7）→ 加入對應規則 hl7v2-adt → 排程每天 → 立即執行轉換。
// 二、HL7 MLLP：「院方介接」新增來源對應 → 終端機 mllp_send.py 送 adt.hl7 → AA → FHIR Resource 查得到病人。
// 三、經 Gateway 送 FHIR Patient（寫入需要 Admin；ra01 只能讀）：正確的 201、格式錯誤的被擋（OperationOutcome 說明原因）。
// 前置：demo-02 已建立專案 DEMO_PROJECT（預設 SMOKE-G1-肝癌 TACE 預後研究），ra01 是成員。

const NAME = process.env.DEMO_PROJECT || 'SMOKE-G1-肝癌 TACE 預後研究';
const TAG = process.env.DEMO_TAG || 'SMOKE-G1';
const DEMO = path.join(process.env.HOME || '/home/manager', 'demo');
const SRC = `${TAG}-模擬入院訊息`;
const SCH = `${TAG}-每日同步`;
const ROUTE = `${TAG}-模擬院方介面引擎`;
const HOST = '192.168.1.97';

export const SUBS = [
  { zh: '設定院內系統的 FHIR 資料來源（本片使用模擬資料）。', en: 'Configure a hospital FHIR data source (simulated data in this video).' },
  { zh: '選擇資料要寫入的研究專案。', en: 'Choose the research project that receives the data.' },
  { zh: '按「資料接入與對應」分頁。', en: 'Open the "Data ingestion & mapping" tab.' },
  { zh: '按「＋ 新增來源」，選模擬的 HL7 入院訊息檔。', en: 'Click "+ Add source" and choose the simulated HL7 admission file.' },
  { zh: '按「新增來源」。', en: 'Click "Add source".' },
  { zh: '設定 FHIR 欄位如何對應到研究用的欄位。', en: 'Map FHIR fields to research data fields.' },
  { zh: '按「排程任務」分頁，設定每天自動同步。', en: 'Open "Scheduled jobs" and sync automatically every day.' },
  { zh: '可以排程自動同步，也可以手動立即執行。', en: 'Sync on a schedule or run it immediately.' },
  { zh: '回到「資料接入與對應」，按「執行轉換」。', en: 'Back in "Data ingestion & mapping", click "Run conversion".' },
  { zh: '轉換完成，顯示讀取與寫入的筆數。', en: 'Conversion finished, showing records read and written.' },
  { zh: '平台也能接收 HL7 訊息，自動轉成 FHIR 格式。', en: 'The platform also receives HL7 messages and converts them to FHIR.' },
  { zh: '設定哪個院內系統送來的訊息歸到哪個專案。', en: 'Set which hospital system\'s messages go to which project.' },
  { zh: '院方介面引擎送出一則入院訊息，平台回覆 AA 已寫入。', en: 'The interface engine sends an admission message; the platform replies AA (stored).' },
  { zh: '在 FHIR Resource 查得到這位病人。', en: 'The patient now appears in FHIR Resources.' },
  { zh: '經平台的 FHIR API 送一筆正確的病人資料。', en: 'A valid patient record is sent through the platform FHIR API.' },
  { zh: '格式錯誤的資料會被擋下並記錄原因。', en: 'Invalid data is rejected and the reason is recorded.' },
];
const C = SUBS.map((x) => x.zh);

function sh(cmd: string, env: Record<string, string> = {}) {
  try {
    return execFileSync('bash', ['-c', cmd], { cwd: DEMO, env: { ...process.env, ...env }, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] });
  } catch (e) {
    const x = e as { stdout?: string; stderr?: string };
    return `${x.stdout ?? ''}${x.stderr ?? ''}`;
  }
}

test('demo-14 HL7 FHIR 醫療資料交換', async ({ browser }) => {
  test.setTimeout(12 * 60_000);
  const pid = Number(psql(`select id from projects where name='${NAME.replace(/'/g, "''")}'`));
  expect(pid, `找不到專案 ${NAME}，請先跑 demo-02`).toBeGreaterThan(0);
  // 鏡頭外：清掉上次留下的（只動本專案）
  psql(
    `delete from fhir_runs where project_id=${pid}; delete from fhir_schedules where project_id=${pid}; ` +
      `delete from fhir_sources where project_id=${pid}; delete from fhir_mappings where project_id=${pid}`,
  );
  const s = await startScenario(browser, { id: 'demo-14', title: 'HL7 FHIR 醫療資料交換', role: 'admin01', manual: 'demo' });
  const p = s.page;
  s.section('目的', '把院內系統的資料（本片為模擬資料）轉成 FHIR 寫進研究專案，並示範 HL7 V2 即時接收與錯誤資料被擋。');
  await p.goto('/admin');
  await p.waitForLoadState('networkidle').catch(() => undefined);
  for (const r of ((await adminApi(p, 'GET', '/api/admin/hl7-mllp/routes')).body as { id: number; name: string }[]) ?? []) {
    if (r.name === ROUTE) console.log(`[demo-14] 刪除上次的 MLLP 對應 → ${(await adminApi(p, 'DELETE', `/api/admin/hl7-mllp/routes/${r.id}`)).status}`);
  }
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
  await form.locator('#src-file').setInputFiles(path.join(DEMO, 'adt.hl7'));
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
  // 規則內容（欄位對應）在「檢視」裡；記錄有沒有這個按鈕
  const view = rules.getByRole('button', { name: /檢視/ });
  console.log(`[demo-14] 規則列表的檢視按鈕：${await view.count()} 個`);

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
  // 排程頁沒有「立即執行」：改到「資料接入與對應」執行轉換
  console.log(`[demo-14] 排程列的按鈕：${(await schRow.getByRole('button').allInnerTexts()).join('、')}；開關：${await schRow.getByRole('switch').count()}`);

  await tabs.getByRole('link', { name: '資料接入與對應' }).click();
  await expect(p.getByRole('heading', { level: 1, name: '資料接入與對應' })).toBeVisible();
  const run = p.getByRole('form', { name: '執行轉換' });
  await run.locator('#run-source').selectOption({ label: SRC });
  await run.locator('#run-mapping').selectOption({ label: 'hl7v2-adt' });
  await s.step(C[8], run.getByRole('button', { name: '執行轉換' }), 'click');
  const result = p.getByText(/^執行 #\d+ (成功|失敗)：/);
  await s.wait(C[9], () => expect(result).toBeVisible({ timeout: 90_000 }));
  console.log(`[demo-14] 執行轉換結果：${(await result.innerText()).replace(/\s+/g, ' ')}`);

  // ---------------------------------------------------------------- 二、HL7 MLLP
  await sideNav(p).getByRole('link', { name: '院方介接', exact: true }).click();
  await p.getByRole('navigation', { name: '院方介接分頁' }).getByRole('link', { name: 'HL7 MLLP 接收' }).click();
  await expect(p.getByRole('table', { name: 'MLLP 來源對應' })).toBeVisible();
  const how = p.getByRole('region', { name: '接收方式' });
  await s.step(C[10], how, undefined, { zoom: false, settle: 600 });
  // 鏡頭外：先送一則看平台看到的來源 IP（沒有對應 → AR）
  const probe = sh(`python3 mllp_send.py ${HOST} 30575 adt.hl7`);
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

  const send = sh(`python3 mllp_send.py ${HOST} 30575 adt.hl7`);
  console.log(`[demo-14] MLLP 送出：${send.trim()}`);
  await termShot(s, C[12], [{ cmd: `python3 mllp_send.py ${HOST} 30575 adt.hl7`, out: send }], { cwd: '~/demo', back: mllpUrl });
  expect(send).toContain('AA');

  await sideNav(p).getByRole('link', { name: 'HL7 FHIR 醫療資料交換', exact: true }).click();
  await p.locator('#fhir-tenant').selectOption({ label: NAME });
  await p.getByRole('navigation', { name: 'FHIR 分頁' }).getByRole('link', { name: 'FHIR Resource', exact: true }).click();
  const mrn = /PID\|1\|\|([^\^|]+)/.exec(fs.readFileSync(path.join(DEMO, 'adt.hl7'), 'utf8'))?.[1] ?? 'SYN-IT-0001';
  await p.locator('#fhir-patient').fill(mrn);
  await p.getByRole('button', { name: '查詢資源' }).click();
  const res = p.getByRole('table', { name: `病人 ${mrn} 的資源` });
  await expect(res).toContainText('Patient', { timeout: 30_000 });
  await s.step(C[13], res, undefined, { zoom: false, settle: 800 });

  // ---------------------------------------------------------------- 三、ra01 經 Gateway 送 FHIR（正確／錯誤）
  // 寫入 FHIR 需要 Admin（一般成員只能讀）：用 admin01 目前登入的 token 模擬院方系統送資料
  const raTok = await browserToken(p);
  const gw = `https://${HOST}/fhir/projects/${pid}`;
  const curl = (f: string) => `curl -sk -X POST ${gw}/Patient -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/fhir+json" --data @${f} -w "\\nHTTP %{http_code}\\n"`;
  const short = (out: string) => {
    const m = /HTTP \d+/.exec(out);
    const body = out.replace(/\nHTTP \d+\s*$/, '');
    let pretty = body;
    try {
      const j = JSON.parse(body);
      if (j.resourceType === 'OperationOutcome') pretty = (j.issue ?? []).map((i: { severity: string; diagnostics?: string; details?: { text?: string } }) => `${i.severity}: ${i.diagnostics ?? i.details?.text ?? ''}`).join('\n');
      else pretty = `${j.resourceType}/${j.id ?? ''}`;
    } catch {
      pretty = body.slice(0, 400);
    }
    return `${pretty}\n${m?.[0] ?? ''}`;
  };
  const okOut = sh(curl('zz_patient_valid.json'), { TOKEN: raTok });
  const badOut = sh(curl('zz_patient_invalid.json'), { TOKEN: raTok });
  console.log(`[demo-14] FHIR 正確：${okOut.replace(/\s+/g, ' ').slice(0, 300)}`);
  console.log(`[demo-14] FHIR 錯誤：${badOut.replace(/\s+/g, ' ').slice(0, 600)}`);
  const back = p.url();
  await termShot(s, C[14], [{ cmd: curl('zz_patient_valid.json'), out: short(okOut) }], { cwd: '~/demo', back });
  await termShot(s, C[15], [{ cmd: curl('zz_patient_invalid.json'), out: short(badOut) }], { cwd: '~/demo', back });
  // 錯誤資料有沒有記在稽核紀錄（不進影片）
  console.log(`[demo-14] 稽核（最近 5 筆 fhir.*）：${psql(`select id, actor, action, result, left(coalesce(target,''),60) from audit_log where action like 'fhir.%' order by id desc limit 5`).replace(/\n/g, ' ／ ')}`);
  expect(okOut).toMatch(/HTTP 20[01]/);
  expect(badOut).toMatch(/HTTP 4\d\d/);

  // 鏡頭外：MLLP 對應刪掉，不佔用 SIM_HIS／SIM_HOSP 這一組（別人送的示範訊息才不會寫進本專案）
  for (const r of ((await adminApi(p, 'GET', '/api/admin/hl7-mllp/routes')).body as { id: number; name: string }[]) ?? []) {
    if (r.name === ROUTE) console.log(`[demo-14] 鏡頭外刪除 MLLP 對應 → ${(await adminApi(p, 'DELETE', `/api/admin/hl7-mllp/routes/${r.id}`)).status}`);
  }

  s.section('完成後的樣子', '本專案的 FHIR 有模擬病人的 Patient、Encounter；格式錯誤的資料被擋下。');
  await s.finish();
});
