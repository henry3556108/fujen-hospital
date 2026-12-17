import { expect, test } from '@playwright/test';
import { startScenario } from './kit';
import { openFhir, selectStep, shEnv } from './acc-common-CR3';
import {
  FHIR_DATA, FHIR_PROJECT, MANUAL, addSource, ensureFhirData, ensureRules, withApi, writeEvidence,
} from './acc-common-D';
import { before, offToken, offTokenDelete, resetSamples, sample } from './acc-common-CR6';

// 十一-6 交易原子性：兩批各 5 筆的門診 CSV。
//   A 批：第 5 筆 status 不合格 → 轉換前檢查就整批拒絕；
//   B 批：欄位都合格，但第 5 筆的病歷號在 FHIR Server 找不到 → 寫入 FHIR 時失敗，整批（Transaction）不寫。
// 轉換前後以 Gateway 查 Encounter 總數與這兩批的識別碼（evidence/11/p11-06_C1.txt），並在畫面看資源筆數。
const A = 'ZZ素材_原子性A_欄位錯誤';
const B = 'ZZ素材_原子性B_病人不存在';

test('P11-06 有一筆錯誤時整批不寫入', async ({ browser }) => {
  test.setTimeout(10 * 60_000);
  const pid = await ensureFhirData(browser);
  await withApi(browser, 'admin01', async (a) => {
    await ensureRules(a, pid, ['csv-encounter']);
    await addSource(a, pid, A, 'csv', `${FHIR_DATA}/zz_batch_1bad_field.csv`);
    await addSource(a, pid, B, 'csv', `${FHIR_DATA}/zz_batch_1unknown_patient.csv`);
  });
  // 鏡頭外：轉換前後經 Gateway 查詢（admin01 的 API 存取權杖，唯讀；只在記憶體，輸出以 *** 遮住）
  const blocks: { cmd: string; out: string; note?: string }[] = [];
  const TOKEN_NAME = 'ZZ素材_FHIR計數_十一6';
  const raw = await offToken(browser, 'admin01', { projectId: pid, name: TOKEN_NAME, scope: 'read' });
  const query = async (when: string) => {
    const base = `https://192.168.1.97/fhir/projects/${pid}/Encounter`;
    const counts: Record<string, string> = {};
    for (const [label, url] of [
      ['Encounter 總數', `${base}?_summary=count`],
      ['A 批識別碼 ZZENC-A01～A05', `${base}?identifier=ZZENC-A01,ZZENC-A02,ZZENC-A03,ZZENC-A04,ZZENC-A05&_summary=count`],
      ['B 批識別碼 ZZENC-B01～B05', `${base}?identifier=ZZENC-B01,ZZENC-B02,ZZENC-B03,ZZENC-B04,ZZENC-B05&_summary=count`],
    ]) {
      const cmd = `curl -sk -H "Authorization: Bearer $TOKEN" -H 'Accept: application/fhir+json' '${url}' | jq .total`;
      const total = shEnv(cmd, { TOKEN: raw }).split(raw).join('***').trim();
      counts[label] = total;
      blocks.push({ note: `${when}：${label}`, cmd, out: total });
    }
    return counts;
  };
  const before0 = await query('轉換前');
  console.log(`[P11-06] 轉換前：${JSON.stringify(before0)}`);

  const s = await startScenario(browser, { id: 'P11-06', title: '有一筆錯誤時整批不寫入 FHIR', role: 'admin01', manual: MANUAL });
  const p = s.page;
  resetSamples('十一-6');
  const files = ['zz_batch_1bad_field.csv', 'zz_batch_1unknown_patient.csv'].map((x) => sample('十一-6', `${FHIR_DATA}/${x}`));
  before(s, {
    user: 'admin01', admin: true,
    prep: [
      '先完成十一-3（內建規則 csv-encounter 已加入；病人 SYN-42-0001～0020 已轉入）。',
      `新增兩個 CSV 來源（做法同十一-3：在「資料來源」按「＋ 新增來源」，在右側面板填寫後按「新增來源」）：「來源名稱」${A} 選範例檔 zz_batch_1bad_field.csv；${B} 選 zz_batch_1unknown_patient.csv。`,
      '本節最後「以指令比對轉換前後的筆數」是給資訊人員的終端機指令：admin01 在右上角帳號 →「API 存取權杖」申請（專案 ZZ素材_FHIR、權限範圍「唯讀」），複製後 `export TOKEN=<權杖>`；示範後在同一頁刪除。需要 curl 與 jq。',
    ],
    files,
  });
  await openFhir(s, p, 'FHIR Resource');
  const stats = p.getByRole('list', { name: '資源筆數' });
  await expect(stats).not.toContainText('…');
  const statsBefore = (await stats.innerText()).replace(/\s+/g, ' ');
  await s.step('轉換前：記下各類資源筆數', stats, undefined, { detail: `畫面文字：${statsBefore}` });

  await s.step('按「資料接入與對應」分頁', p.getByRole('navigation', { name: 'FHIR 分頁' }).getByRole('link', { name: '資料接入與對應', exact: true }), 'click');
  const run = p.getByRole('form', { name: '執行轉換' });
  // A 批
  await selectStep(s, `「來源」選 ${A}`, run.locator('#run-source'), { label: A }, { detail: '5 筆門診紀錄，第 5 筆的 status 是不允許的值 done-wrong。' });
  await selectStep(s, '「對應規則」選 csv-encounter', run.locator('#run-mapping'), { label: 'csv-encounter' });
  await s.step('按「執行轉換」', run.getByRole('button', { name: '執行轉換' }), 'click');
  const badA = p.getByRole('table', { name: /^失敗資料/ });
  await expect(badA).toBeVisible({ timeout: 60_000 });
  const resultCard = p.locator('.ui-card').filter({ has: p.getByRole('heading', { name: '轉換結果' }) });
  const textA = (await resultCard.innerText()).replace(/\s+/g, ' ');
  console.log(`[P11-06] A 批：${textA}`);
  const reasonA = /第 ?5 ?筆[^。]*?不在對照表（[^）]*）/.exec(textA)?.[0] ?? /欄位 status[^。]*?（[^）]*）/.exec(textA)?.[0] ?? '';
  const msA = /耗時 ?([\d.,]+ ?毫秒)/.exec(textA)?.[1] ?? '';
  console.log(`[P11-06] A 原因：${reasonA}`);
  await s.step('A 批：列出第 5 筆的原因，寫入 0 筆', resultCard, undefined, { detail: `畫面顯示「資料不合格，整批未寫入」，「失敗資料」列出：${reasonA || textA}。前 4 筆合格也沒有寫入。耗時${msA ? `例如 ${msA}` : '以實際畫面為準'}。` });
  // B 批
  await selectStep(s, `「來源」改選 ${B}`, run.locator('#run-source'), { label: B }, { detail: '5 筆欄位都合格，但第 5 筆的病歷號 SYN-ZZ-9999 在 FHIR Server 沒有這位病人。' });
  await run.locator('#run-mapping').selectOption({ label: 'csv-encounter' });
  await s.step('按「執行轉換」', run.getByRole('button', { name: '執行轉換' }), 'click');
  await expect(resultCard).toContainText(/執行 #\d+/, { timeout: 60_000 });
  await expect(async () => expect((await resultCard.innerText()).replace(/\s+/g, ' ')).not.toBe(textA)).toPass({ timeout: 60_000 });
  const textB = (await resultCard.innerText()).replace(/\s+/g, ' ');
  console.log(`[P11-06] B 批：${textB}`);
  const reasonB0 = /參照的 Patient[^。]*?不存在[^。]*/.exec(textB)?.[0]?.trim() ?? '';
  const reasonB = reasonB0.includes('（HAPI-') ? `${reasonB0.replace(/（HAPI-[\s\S]*$/, '')}（後面附 FHIR Server 的原始錯誤碼 ${/HAPI-\d+/.exec(reasonB0)?.[0]} 供資訊人員查詢）` : reasonB0;
  const msB = /耗時 ?([\d.,]+ ?毫秒)/.exec(textB)?.[1] ?? '';
  console.log(`[P11-06] B 原因：${reasonB}`);
  await s.step('B 批：寫入 FHIR 時失敗，整批未寫入', resultCard, undefined, { detail: `畫面顯示「寫入失敗，整批未寫入」，原因：${reasonB || textB}。耗時${msB ? `例如 ${msB}` : '以實際畫面為準'}。` });
  const runs = p.getByRole('table', { name: '執行紀錄' });
  const top2 = runs.locator('tbody tr');
  await expect(top2.first()).toContainText('原子性B');
  const top2Text = (await top2.evaluateAll((rs) => rs.slice(0, 2).map((r) => (r as HTMLElement).innerText.replace(/\s+/g, ' ')))).join('；');
  await s.step('「執行紀錄」最上面兩筆是這兩批，寫入都是「—」', top2.first(), undefined, { detail: `畫面文字：${top2Text}` });

  await s.step('回到「FHIR Resource」分頁', p.getByRole('navigation', { name: 'FHIR 分頁' }).getByRole('link', { name: 'FHIR Resource', exact: true }), 'click');
  await expect(stats).not.toContainText('…');
  const statsAfter = (await stats.innerText()).replace(/\s+/g, ' ');
  await s.step('轉換後：各類資源筆數不變', stats, undefined, { detail: `轉換前：${statsBefore}；轉換後：${statsAfter}` });
  await s.finish();

  const after = await query('轉換後');
  console.log(`[P11-06] 轉換後：${JSON.stringify(after)}`);
  await offTokenDelete(browser, 'admin01', TOKEN_NAME);
  writeEvidence('11/p11-06_C1.txt', [{ note: `admin01 在網頁右上角帳號 →「API 存取權杖」申請的唯讀權杖（專案 ${FHIR_PROJECT}，以 *** 遮住）`, cmd: 'export TOKEN=***', out: '' }, ...blocks], [raw]);
  expect(after).toEqual(before0);
  expect(statsAfter).toBe(statsBefore);
});
