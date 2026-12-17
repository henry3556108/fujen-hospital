import fs from 'node:fs';
import { expect, test } from '@playwright/test';
import { startScenario } from './kit';
import {
  FHIR_DATA, GW, MANUAL, bearerOf, curl, deleteSources, ensureFhirData, ensureRules, withApi, writeEvidence,
} from './acc-common-D';
import { openFhir } from './acc-common-CR3';
import { chosen, filled, termShot } from './acc-common-C2';
import { shEnv } from './acc-common-CR3';
import { before, offToken, offTokenDelete, resetSamples, sample } from './acc-common-CR6';

// 十一-13 醫療設備即時數據：生理監視器原始讀數（合成資料，病人 SYN-42-0001）以內建規則 monitor-vitals 轉成
// FHIR Observation（category vital-signs，心率 8867-4、血氧 59408-5、呼吸速率 9279-1）。
// (1) 畫面：資料接入與對應新增 JSON 來源（2 筆讀數）→ 規則 monitor-vitals → 執行轉換；
// (2) 鏡頭外：監視器即時接收介面 POST /api/projects/<專案>/fhir/vitals 送 1 筆（C2），畫面「執行紀錄」看到觸發「生理監視器」；
// (3) FHIR Resource 依病歷號查到轉出的 Observation；鏡頭外 curl 查 Observation 內容（C1）。Token 只在記憶體，寫檔以 *** 遮住。
const SRC = 'ZZ素材_監視器即時讀數';
const OLD = ['ZZ素材_監視器讀數（整理後）', 'ZZ素材_監視器讀數（原始格式）'];
const FILE = `${FHIR_DATA}/zz_vitals_monitor_live.json`;
const LIVE = { device_id: 'MON-SYNTH-01', patient_id: 'SYN-42-0001', sequence: 13, timestamp: '2026-12-03T11:00:10+08:00', heart_rate: 86, spo2: 96, resp_rate: 18 };

test('P11-13 生理監視器即時讀數轉成 FHIR Observation（vital-signs）', async ({ browser }) => {
  test.setTimeout(10 * 60_000);
  const pid = await ensureFhirData(browser);
  await withApi(browser, 'admin01', async (a) => {
    await ensureRules(a, pid, ['monitor-vitals']);
    await deleteSources(a, pid, [SRC, ...OLD]);
  });
  const s = await startScenario(browser, { id: 'P11-13', title: '把生理監視器即時讀數轉成 FHIR Observation', role: 'admin01', manual: MANUAL });
  const p = s.page;
  resetSamples('十一-13');
  before(s, {
    user: 'admin01', admin: true,
    prep: [
      '先完成十一-3、十一-4（病人 SYN-42-0001 已轉入；內建規則 monitor-vitals 已加入，見十一-1「開始前」③）。',
      '「監視器閘道器以 API 即時送入 1 筆讀數」那一步是給資訊人員的終端機指令：admin01 在右上角帳號 →「API 存取權杖」申請（專案 ZZ素材_FHIR、權限範圍「同我在專案的角色」——送入資料是 POST，唯讀權杖不能用），複製後 `export TOKEN=<權杖>`；示範後在同一頁刪除。需要 curl 與 jq。',
    ],
    files: [sample('十一-13', FILE)],
  });
  s.section('說明', `測試讀數為合成資料（裝置 MON-SYNTH-01、病歷號 SYN-42-0001）：${fs.readFileSync(FILE, 'utf8').replace(/\s+/g, ' ')}`);
  await openFhir(s, p, '資料接入與對應');

  // 內建規則
  const rules = p.getByRole('table', { name: '對應規則列表' });
  const rule = rules.locator('tbody tr').filter({ hasText: 'monitor-vitals' });
  await expect(rule).toBeVisible();
  await rule.scrollIntoViewIfNeeded();
  await s.step('「對應規則」有內建規則 monitor-vitals', rule, undefined, {
    detail: 'monitor-vitals 直接讀生理監視器的原始欄位（device_id、patient_id、sequence、timestamp、heart_rate、spo2、resp_rate），每筆讀數轉成心率、血氧、呼吸速率三個 Observation（category vital-signs，LOINC 8867-4、59408-5、9279-1）。',
  });

  // 新增來源
  const srcCard = p.locator('.ui-card').filter({ has: p.getByRole('table', { name: '來源列表' }) });
  await srcCard.scrollIntoViewIfNeeded();
  await s.step('在「資料來源」按「＋ 新增來源」', srcCard.getByRole('button', { name: /新增來源/ }), 'click', { detail: '右側滑出「新增來源」面板。' });
  const form = p.getByRole('form', { name: '新增來源' });
  await filled(s, `「來源名稱」輸入 ${SRC}`, form.getByLabel('來源名稱（必填）'), SRC);
  await chosen(s, '「來源類型」選「JSON」', form.getByLabel('來源類型'), 'json');
  await form.locator('#src-file').setInputFiles(FILE);
  await expect(form.locator('#src-file-chosen')).toHaveText('zz_vitals_monitor_live.json');
  await expect(form.locator('#src-content')).not.toHaveValue('');
  await s.step('按「選擇檔案」，選 zz_vitals_monitor_live.json（按鈕旁顯示檔名）', form.locator('.file-picker'), undefined, {
    detail: '監視器原始讀數 2 筆（心率 82／84、血氧 98／97、呼吸 17／18），選好後檔案內容帶進「內容」欄。',
  });
  await s.step('按面板下方的「新增來源」', form.getByRole('button', { name: '新增來源' }), 'click');
  const toast = p.getByRole('status').filter({ hasText: `已新增來源「${SRC}」` });
  await expect(toast).toBeVisible();
  await s.step(`面板關閉，右上角顯示「已新增來源「${SRC}」」`, toast, undefined, { zoom: false, detail: '提示約 5 秒後自動消失；新來源出現在「資料來源」列表。' });

  // 執行轉換
  await p.evaluate(() => window.scrollTo(0, 0));
  const run = p.getByRole('form', { name: '執行轉換' });
  const card = p.locator('.ui-card').filter({ has: p.getByRole('heading', { name: '轉換結果' }) });
  await chosen(s, `「來源」選 ${SRC}`, run.locator('#run-source'), { label: SRC });
  await chosen(s, '「對應規則」選 monitor-vitals', run.locator('#run-mapping'), { label: 'monitor-vitals' });
  await s.step('按「執行轉換」', run.getByRole('button', { name: '執行轉換' }), 'click');
  await expect(p.getByText(/^執行 #\d+ 成功：讀取 2 筆/)).toBeVisible({ timeout: 60_000 });
  const result = (await card.innerText()).replace(/\s+/g, ' ');
  console.log(`[P11-13] monitor-vitals：${result}`);
  await s.step('轉換成功：2 筆讀數寫入 Observation', card, undefined, { detail: `畫面文字：${result}` });

  // 設備即時接收介面（C2）：主機終端機以 curl 模擬監視器閘道器送 1 筆讀數。權杖＝admin01 的 API 存取權杖（同我在專案的角色），只在記憶體
  const TOKEN_NAME = 'ZZ素材_監視器閘道';
  const raw = await offToken(browser, 'admin01', { projectId: pid, name: TOKEN_NAME, scope: 'full' });
  const liveCmd = `curl -sk -X POST https://192.168.1.97/api/projects/${pid}/fhir/vitals -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' --data-binary '${JSON.stringify([LIVE])}' -w '\\nHTTP %{http_code}\\n'`;
  const qCmd = (id: string) => `curl -sk -H "Authorization: Bearer $TOKEN" -H 'Accept: application/fhir+json' 'https://192.168.1.97/fhir/projects/${pid}/Observation?identifier=${id}' | jq .`;
  const runT = (c: string) => shEnv(c, { TOKEN: raw }).split(raw).join('***');
  const liveOut = runT(liveCmd);
  const q13 = runT(qCmd('MON-SYNTH-01-13-heart_rate'));
  writeEvidence('11/p11-13_C2.txt', [
    { note: `監視器即時接收介面（admin01 的 API 存取權杖，專案 ZZ素材_FHIR、同我在專案的角色，以 *** 遮住）；讀數為合成資料（sequence 13）`, cmd: 'export TOKEN=***', out: '' },
    { cmd: liveCmd, out: liveOut },
    { note: '查詢這筆讀數轉出的心率 Observation（識別碼 <device_id>-<sequence>-heart_rate）', cmd: qCmd('MON-SYNTH-01-13-heart_rate'), out: q13 },
  ], [raw]);
  console.log(`[P11-13] /fhir/vitals → ${liveOut.replace(/\s+/g, ' ').slice(0, 300)}`);
  expect(liveOut).toContain('HTTP 201');

  await termShot(s, '監視器閘道器以 API 即時送入 1 筆讀數', [{ cmd: 'export TOKEN=fjp_****        # admin01 的 API 存取權杖（本手冊以 **** 遮住）', out: '' }, { cmd: liveCmd, out: liveOut }], {
    back: p.url(),
    detail: `在主機終端機以 curl 模擬監視器閘道器呼叫即時接收介面 POST /api/projects/${pid}/fhir/vitals，回 HTTP 201。讀數為合成資料（sequence 13：心率 86、血氧 96、呼吸 18）。指令全文見本節最後「設備以 API 即時送入讀數」。`,
  });
  await p.reload();
  await p.waitForLoadState('networkidle').catch(() => undefined);
  const log = p.getByRole('table', { name: '執行紀錄' });
  const liveId = Number(/"id":\s*(\d+)/.exec(liveOut)?.[1] ?? 0);
  console.log(`[P11-13] API 回應 id=${liveId}`);
  const liveRow = log.locator('tbody tr').filter({ hasText: '生理監視器' }).filter({ hasText: `#${liveId}` }).first();
  await expect(liveRow).toBeVisible({ timeout: 30_000 });
  await liveRow.scrollIntoViewIfNeeded();
  await s.step('「執行紀錄」出現觸發方式「生理監視器」的一筆', liveRow, undefined, {
    detail: `這筆是上一步經即時接收介面送入的讀數，平台收到後立即以 monitor-vitals 規則轉成 Observation。執行編號 #${liveId} 就是上一步 API 回應中的 "id":${liveId}。列內容：${(await liveRow.innerText()).replace(/\s+/g, ' ')}`,
  });

  // FHIR Resource
  await p.evaluate(() => window.scrollTo(0, 0));
  await s.step('按「FHIR Resource」分頁', p.getByRole('navigation', { name: 'FHIR 分頁' }).getByRole('link', { name: 'FHIR Resource', exact: true }), 'click');
  await filled(s, '「病歷號」輸入 SYN-42-0001', p.locator('#fhir-patient'), 'SYN-42-0001');
  await s.step('按「查詢資源」', p.getByRole('button', { name: '查詢資源' }), 'click');
  const list = p.getByRole('table', { name: '病人 SYN-42-0001 的資源' });
  await expect(list).toBeVisible();
  const graphCard = p.locator('.ui-card').filter({ has: p.getByRole('heading', { name: '病人關聯圖（Patient 中心）' }) });
  await s.step('上方先顯示「病人關聯圖」，下方是「FHIR 資源列表」', graphCard, undefined, { zoom: false, detail: '關聯圖以病人為中心列出各類資源的筆數；逐筆資源在下方列表，每頁 20 筆。' });
  const resCard = p.locator('.ui-card').filter({ has: list });
  const rows = list.locator('tbody tr').filter({ hasText: /MON-SYNTH-01-1[123]-/ });
  const total = (await resCard.locator('.ui-card__title, h2, h3').first().innerText()).replace(/\s+/g, ' ');
  console.log(`[P11-13] 資源列表：${total}`);
  if (!(await rows.count())) {
    await resCard.getByLabel('每頁顯示').scrollIntoViewIfNeeded();
    await chosen(s, '列表下方「每頁顯示」改成 50 筆', resCard.getByLabel('每頁顯示'), '50');
  }
  // 監視器讀數排在後面：一頁 50 筆仍不在第 1 頁就翻頁
  for (let n = 2; !(await rows.count()) && n <= 10; n++) {
    await s.step(`翻到第 ${n} 頁（找識別碼 MON-SYNTH-01-… 的 Observation；頁數依租戶資料而定）`, resCard.getByRole('button', { name: `第 ${n} 頁`, exact: true }), 'click');
  }
  await expect(rows.first()).toBeVisible();
  await rows.first().scrollIntoViewIfNeeded();
  const texts = (await rows.allInnerTexts()).map((x) => x.replace(/\s+/g, ' '));
  await s.step('列表中找到監視器讀數轉出的 Observation', list, undefined, { zoom: false, detail: `識別碼 MON-SYNTH-01-11／12（畫面轉換）、-13（即時介面）。相關列：${texts.join('；')}` });
  await s.finish();

  // 鏡頭外：Observation 完整內容（C1）
  const c1 = ['MON-SYNTH-01-11-heart_rate', 'MON-SYNTH-01-11-spo2', 'MON-SYNTH-01-11-resp_rate'].map((id) => ({ note: `識別碼 ${id}（畫面以 monitor-vitals 規則轉出）`, cmd: qCmd(id), out: runT(qCmd(id)) }));
  writeEvidence('11/p11-13_C1.txt', c1, [raw]);
  await offTokenDelete(browser, 'admin01', TOKEN_NAME);
});
