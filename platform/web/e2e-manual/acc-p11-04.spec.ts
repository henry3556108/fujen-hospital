import { expect, test } from '@playwright/test';
import { startScenario } from './kit';
import {
  FHIR_DATA, MANUAL, RULES, SQL_DSN, SQL_QUERY, SRC, addSource, deleteSources, ensureFhirZZ, openFhir, withApi, type FhirObj,
} from './acc-common-D';

// 十一-4 內建資料對應（Mapping）工具：加入內建規則 → 四種來源各執行一次轉換 → 含錯誤的 HL7 批次列出逐筆原因。
// FHIR Validator（$validate）的指令輸出另存 evidence/11/p11-04_C1.txt。
test('P11-04 對應規則與轉換失敗原因', async ({ browser }) => {
  test.setTimeout(12 * 60_000);
  const pid = await ensureFhirZZ(browser);
  await withApi(browser, 'admin01', async (a) => {
    const base = `/api/projects/${pid}/fhir`;
    // 只動 ZZ素材_FHIR：規則重新加入、補齊四種來源、含錯誤的 HL7 來源重建
    for (const m of await a.get<FhirObj[]>(`${base}/mappings`)) if (RULES.includes(m.name)) await a.call('DELETE', `${base}/mappings/${m.id}`);
    const have = (await a.get<FhirObj[]>(`${base}/sources`)).map((x) => x.name);
    if (!have.includes(SRC.sql)) await addSource(a, pid, SRC.sql, 'sql', undefined, { dsn: SQL_DSN, query: SQL_QUERY });
    if (!have.includes(SRC.csv)) await addSource(a, pid, SRC.csv, 'csv', `${FHIR_DATA}/zz_encounters.csv`);
    if (!have.includes(SRC.hl7)) await addSource(a, pid, SRC.hl7, 'hl7v2', `${FHIR_DATA}/zz_adt_20.hl7`);
    if (!have.includes(SRC.json)) await addSource(a, pid, SRC.json, 'json', `${FHIR_DATA}/zz_labs.json`);
    await deleteSources(a, pid, [SRC.hl7Bad]);
    await addSource(a, pid, SRC.hl7Bad, 'hl7v2', `${FHIR_DATA}/zz_adt_with_errors.hl7`);
  });
  const s = await startScenario(browser, { id: 'P11-04', title: '用內建對應規則轉成 FHIR 並查看失敗原因', role: 'admin01', manual: MANUAL });
  const p = s.page;
  await openFhir(s, p, '資料接入與對應');

  const builtin = p.locator('#builtin-mapping');
  const addRule = p.getByRole('button', { name: '加入', exact: true });
  const rules = p.getByRole('table', { name: '對應規則列表' });
  const opts = (await builtin.locator('option').allInnerTexts()).map((x) => x.trim()).filter((x) => x && x !== '請選擇');
  console.log(`[P11-04] 內建規則選項：${opts.join('、')}`);
  await builtin.scrollIntoViewIfNeeded();
  await s.step('「內建規則」下拉列出平台內建的對應規則', builtin, undefined, { detail: `選項：${opts.join('、')}。` });
  for (const r of RULES) {
    if (await rules.getByRole('rowheader', { name: r }).count()) continue; // 被執行紀錄引用而刪不掉的規則就沿用
    await s.step(`選 ${r} 後按「加入」`, builtin, { select: r });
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
    [SRC.sql, 'sql-patient'],
  ] as const) {
    await s.step(`「來源」選 ${src}`, run.locator('#run-source'), { select: { label: src } });
    await s.step(`「對應規則」選 ${rule}`, run.locator('#run-mapping'), { select: { label: rule } });
    await s.step('按「執行轉換」', run.getByRole('button', { name: '執行轉換' }), 'click');
    const ok = p.getByText(/^執行 #\d+ 成功：/);
    await expect(ok).toBeVisible({ timeout: 60_000 });
    await expect(ok).toContainText(src === SRC.sql ? '讀取 3 筆' : '讀取 20 筆');
    await s.step('「轉換結果」顯示讀取與寫入筆數', p.locator('.ui-card').filter({ has: p.getByRole('heading', { name: '轉換結果' }) }), undefined, { detail: `畫面文字：${(await ok.innerText()).trim()}` });
  }

  // 失敗資料
  await s.step(`「來源」選 ${SRC.hl7Bad}`, run.locator('#run-source'), { select: { label: SRC.hl7Bad } }, {
    detail: '這個來源有 3 則入院訊息，其中 2 則有錯（缺病歷號、性別代碼錯誤）。',
  });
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
  await s.finish();
});
