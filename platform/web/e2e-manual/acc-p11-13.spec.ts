import fs from 'node:fs';
import { expect, test } from '@playwright/test';
import { startScenario } from './kit';
import {
  FHIR_DATA, GW, MANUAL, addSource, bearerOf, curl, ensureFhirData, ensureRules, openFhir, withApi, writeEvidence,
} from './acc-common-D';

// 十一-13 設備數據對應：模擬生理監視器的一筆讀數（synth vitals 第 1 筆：心率 79、血氧 97，病人 SYN-42-0001），
// (1) 依 json-lab-observation 規則的欄位整理成 JSON，轉成 Observation；(2) 同一筆監視器原始格式直接套 json-lab-observation 的結果；
// (3) 平台另有內建規則 monitor-vitals（監視器原始格式）。鏡頭外：Observation 內容與即時介面 /fhir/vitals 的呼叫 → evidence/11/p11-13_C1.txt、_C2.txt。
const S_LAB = 'ZZ素材_監視器讀數（整理後）';
const S_RAW = 'ZZ素材_監視器讀數（原始格式）';

test('P11-13 生理監視器數據轉成 FHIR Observation', async ({ browser }) => {
  test.setTimeout(10 * 60_000);
  const pid = await ensureFhirData(browser);
  await withApi(browser, 'admin01', async (a) => {
    await ensureRules(a, pid, ['json-lab-observation', 'monitor-vitals']);
    await addSource(a, pid, S_RAW, 'json', `${FHIR_DATA}/zz_vitals_monitor_raw.json`);
  });
  const s = await startScenario(browser, { id: 'P11-13', title: '把生理監視器數據轉成 FHIR Observation', role: 'admin01', manual: MANUAL });
  const p = s.page;
  s.section('說明', `測試讀數（合成資料）：${fs.readFileSync(`${FHIR_DATA}/zz_vitals_monitor_raw.json`, 'utf8').replace(/\s+/g, ' ')}`);
  await openFhir(s, p, '資料接入與對應');
  // 來源（整理後的 JSON）
  await withApi(browser, 'admin01', async (a) => {
    for (const x of (await a.get<{ id: number; name: string }[]>(`/api/projects/${pid}/fhir/sources`)).filter((x) => x.name === S_LAB)) {
      await a.call('DELETE', `/api/projects/${pid}/fhir/sources/${x.id}`);
    }
  });
  await p.reload();
  const form = p.getByRole('form', { name: '新增來源' });
  await s.step(`「來源名稱」輸入 ${S_LAB}`.slice(0, 30), form.getByLabel('來源名稱（必填）'), { fill: S_LAB });
  await s.step('「來源類型」選「JSON」', form.getByLabel('來源類型'), { select: 'json' });
  await s.step('選 zz_vitals_as_lab.json（心率、血氧各一筆）', form.getByRole('button', { name: /選擇檔案/ }), { upload: `${FHIR_DATA}/zz_vitals_as_lab.json` }, {
    detail: `內容：${fs.readFileSync(`${FHIR_DATA}/zz_vitals_as_lab.json`, 'utf8').replace(/\s+/g, ' ')}`,
  });
  await expect(form.locator('#src-content')).not.toHaveValue('');
  await s.step('按「新增來源」', form.getByRole('button', { name: '新增來源' }), 'click');
  await expect(p.getByText(`已新增來源「${S_LAB}」`)).toBeVisible();

  await p.evaluate(() => window.scrollTo(0, 0));
  const run = p.getByRole('form', { name: '執行轉換' });
  const card = p.locator('.ui-card').filter({ has: p.getByRole('heading', { name: '轉換結果' }) });
  await s.step(`「來源」選 ${S_LAB}`.slice(0, 30), run.locator('#run-source'), { select: { label: S_LAB } });
  await s.step('「對應規則」選 json-lab-observation', run.locator('#run-mapping'), { select: { label: 'json-lab-observation' } });
  await s.step('按「執行轉換」', run.getByRole('button', { name: '執行轉換' }), 'click');
  await expect(p.getByText(/^執行 #\d+ 成功：讀取 2 筆，寫入 Observation/)).toBeVisible({ timeout: 60_000 });
  await s.step('轉換成功：讀取 2 筆，寫入 Observation', card, undefined, { detail: `畫面文字：${(await card.innerText()).replace(/\s+/g, ' ')}` });

  // 原始格式套 json-lab-observation
  await s.step(`改選來源 ${S_RAW}`.slice(0, 30), run.locator('#run-source'), { select: { label: S_RAW } }, {
    detail: '監視器原始格式（device_id、heart_rate、spo2、resp_rate、timestamp 等欄位），規則仍選 json-lab-observation。',
  });
  await run.locator('#run-mapping').selectOption({ label: 'json-lab-observation' });
  await s.step('按「執行轉換」', run.getByRole('button', { name: '執行轉換' }), 'click');
  await expect(p.getByRole('table', { name: /^失敗資料/ })).toBeVisible({ timeout: 60_000 });
  const rawFail = (await card.innerText()).replace(/\s+/g, ' ');
  console.log(`[P11-13] 原始格式＋json-lab-observation：${rawFail}`);
  await s.step('原始格式套 json-lab-observation 的結果', card, undefined, { detail: `畫面文字：${rawFail}` });
  // monitor-vitals
  await s.step('「對應規則」改選內建的 monitor-vitals', run.locator('#run-mapping'), { select: { label: 'monitor-vitals' } });
  await s.step('按「執行轉換」', run.getByRole('button', { name: '執行轉換' }), 'click');
  await expect(p.getByText(/^執行 #\d+ 成功：讀取 1 筆/)).toBeVisible({ timeout: 60_000 });
  await s.step('monitor-vitals：1 筆讀數轉成 Observation', card, undefined, { detail: `畫面文字：${(await card.innerText()).replace(/\s+/g, ' ')}` });

  // 看轉出的 Observation
  await s.step('按「FHIR Resource」分頁', p.getByRole('navigation', { name: 'FHIR 分頁' }).getByRole('link', { name: 'FHIR Resource', exact: true }), 'click');
  await s.step('「病歷號」輸入 SYN-42-0001', p.locator('#fhir-patient'), { fill: 'SYN-42-0001' });
  await s.step('按「查詢資源」', p.getByRole('button', { name: '查詢資源' }), 'click');
  const list = p.getByRole('table', { name: '病人 SYN-42-0001 的資源' });
  await expect(list).toContainText('ZZ-VS-');
  const rows = list.locator('tbody tr').filter({ hasText: /ZZ-VS-|MON-SYNTH-01/ });
  await rows.first().scrollIntoViewIfNeeded();
  await s.step('列出轉出的心率、血氧 Observation', list, undefined, { zoom: false, detail: `相關列：${(await rows.allInnerTexts()).map((x) => x.replace(/\s+/g, ' ')).join('；')}` });
  await s.finish();

  // 鏡頭外：Observation 完整內容（C1）、即時介面（C2）
  await withApi(browser, 'admin01', async (a) => {
    const auth = await bearerOf(a);
    const tok = auth.replace(/^Bearer\s+/i, '');
    const c1: { cmd: string; out: string; note?: string }[] = [];
    for (const id of ['ZZ-VS-MON-SYNTH-01-1-HR', 'ZZ-VS-MON-SYNTH-01-1-SPO2', 'MON-SYNTH-01-1-heart_rate']) {
      const r = curl(['-sk', `${GW}/fhir/projects/${pid}/Observation?identifier=${id}`, '-H', 'Accept: application/fhir+json'], `Authorization: ${auth}`);
      let out = r.out;
      try { out = JSON.stringify(JSON.parse(r.out), null, 2); } catch { /* 原樣 */ }
      c1.push({ note: `識別碼 ${id}${id.startsWith('MON') ? '（monitor-vitals 規則轉出）' : '（json-lab-observation 規則轉出）'}`, cmd: `${r.display} | jq .`, out });
    }
    writeEvidence('11/p11-13_C1.txt', c1, [tok]);
    const body = fs.readFileSync(`${FHIR_DATA}/zz_vitals_monitor_raw.json`, 'utf8').replace('"sequence": 1', '"sequence": 2');
    const r2 = curl(['-sk', '-X', 'POST', `${GW}/api/projects/${pid}/fhir/vitals`, '-H', 'Content-Type: application/json', '--data-binary', body, '-w', '\nHTTP %{http_code}\n'], `Authorization: ${auth}`);
    writeEvidence('11/p11-13_C2.txt', [{ note: '平台的監視器讀數接收介面 POST /api/projects/<專案>/fhir/vitals（admin01 的 OAuth2 access token，以 *** 遮住）；讀數為合成資料第 1 筆、sequence 改成 2', cmd: r2.display, out: r2.out }], [tok]);
    console.log(`[P11-13] /fhir/vitals → ${r2.out.slice(-9).trim()}`);
  });
});
