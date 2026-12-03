import { expect, test } from '@playwright/test';
import { startScenario } from './kit';
import { FHIR_DATA, FHIR_PROJECT, MANUAL, SQL_DSN, SQL_QUERY, SRC, deleteSources, ensureFhirZZ, openFhir, withApi } from './acc-common-D';

// 十一-3 資料接入：來源類型（SQL 資料庫、CSV、HL7 V2、JSON）各新增一個來源（合成測試資料）。
// SQL 來源以 API 容器內建的 SQLite 記憶體資料庫示範（連線字串 sqlite://，查詢本身產生 3 筆合成病人），不連院內或平台資料庫。
test('P11-03 資料接入：四種來源類型', async ({ browser }) => {
  test.setTimeout(10 * 60_000);
  const pid = await ensureFhirZZ(browser);
  await withApi(browser, 'admin01', (a) => deleteSources(a, pid, [SRC.sql, SRC.csv, SRC.hl7, SRC.json]));
  const s = await startScenario(browser, { id: 'P11-03', title: '以 SQL、CSV、HL7 V2、JSON 四種格式接入資料', role: 'admin01', manual: MANUAL });
  const p = s.page;
  await openFhir(s, p, '資料接入與對應');
  const form = p.getByRole('form', { name: '新增來源' });
  const kind = form.getByLabel('來源類型');
  await form.scrollIntoViewIfNeeded();
  const labels = (await kind.locator('option').allInnerTexts()).map((x) => x.trim());
  console.log(`[P11-03] 來源類型：${labels.join('、')}`);
  // 原生下拉選單展開時無法截圖：暫時以 size 屬性把選項攤開成清單，截完恢復
  await kind.evaluate((el) => el.setAttribute('size', String((el as HTMLSelectElement).options.length)));
  await s.step('「來源類型」的選項', kind, undefined, {
    detail: `選項：${labels.join('、')}。（下拉選單以清單方式攤開截圖）`,
  });
  await kind.evaluate((el) => el.removeAttribute('size'));

  const name = form.getByLabel('來源名稱（必填）');
  const submit = form.getByRole('button', { name: '新增來源' });
  // SQL
  await s.step(`「來源名稱」輸入 ${SRC.sql}`, name, { fill: SRC.sql });
  await s.step('「來源類型」選「SQL 資料庫」', kind, { select: 'sql' });
  await s.step(`「連線字串」輸入 ${SQL_DSN}`, form.getByLabel('連線字串'), { fill: SQL_DSN }, {
    detail: '本例用平台內建的 SQLite 記憶體資料庫示範，不連院內資料庫。院內資料庫的寫法見欄位提示，例如 postgresql+psycopg://帳號:密碼@主機:5432/his。',
  });
  await s.step('「查詢」輸入 SELECT 查詢', form.getByLabel('查詢（只能是 SELECT）'), { fill: SQL_QUERY }, {
    detail: `查詢內容：${SQL_QUERY}`,
  });
  await s.step('按「新增來源」', submit, 'click');
  await expect(p.getByText(`已新增來源「${SRC.sql}」`)).toBeVisible();
  await s.step('出現「已新增來源」', p.getByText(`已新增來源「${SRC.sql}」`));
  // CSV、HL7 V2、JSON
  for (const [n, k, label, file] of [
    [SRC.csv, 'csv', 'CSV', 'zz_encounters.csv'],
    [SRC.hl7, 'hl7v2', 'HL7 V2', 'zz_adt_20.hl7'],
    [SRC.json, 'json', 'JSON', 'zz_labs.json'],
  ] as const) {
    await s.step(`「來源名稱」輸入 ${n}`, name, { fill: n });
    await s.step(`「來源類型」選「${label}」`, kind, { select: k });
    await s.step(`按「或選擇檔案」，選 ${file}`, form.getByRole('button', { name: /選擇檔案/ }), { upload: `${FHIR_DATA}/${file}` }, {
      detail: '選好後檔案內容帶進「內容」欄；也可以直接貼上內容。',
    });
    await expect(form.locator('#src-content')).not.toHaveValue('');
    await s.step('按「新增來源」', submit, 'click');
    await expect(p.getByText(`已新增來源「${n}」`)).toBeVisible();
  }
  const table = p.getByRole('table', { name: '來源列表' });
  for (const n of [SRC.sql, SRC.csv, SRC.hl7, SRC.json]) await expect(table).toContainText(n);
  await table.scrollIntoViewIfNeeded();
  await s.step('「資料來源」列出四種類型的來源', table, undefined, { zoom: false, detail: `租戶 ${FHIR_PROJECT}。` });
  await s.finish();
});
