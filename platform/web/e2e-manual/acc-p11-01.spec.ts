import { expect, test } from '@playwright/test';
import { startScenario } from './kit';
import { FHIR_PROJECT, MANUAL, ensureFhirData, openFhir } from './acc-common-D';

// 十一-1 FHIR 平台：「FHIR Resource」分頁（資料來源 FHIR R4、各類資源筆數、資源清單）。metadata 的指令輸出另存 evidence/11/p11-01_C1.txt。
test('P11-01 FHIR Resource 分頁', async ({ browser }) => {
  test.setTimeout(8 * 60_000);
  await ensureFhirData(browser);
  const s = await startScenario(browser, { id: 'P11-01', title: '查看 FHIR R4 資源', role: 'admin01', manual: MANUAL });
  const p = s.page;
  await openFhir(s, p, 'FHIR Resource');
  const badge = p.locator('.fhir-source');
  await expect(badge).toContainText('FHIR R4');
  await s.step('右上角標示「資料來源 FHIR R4」', badge);
  const stats = p.getByRole('list', { name: '資源筆數' });
  await expect(stats).not.toContainText('…');
  await s.step('上方列出各類 FHIR 資源的筆數', stats, undefined, { detail: `租戶 ${FHIR_PROJECT}。` });
  await s.step('按「Patient」', p.getByRole('tab', { name: 'Patient', exact: true }), 'click');
  await expect(p.getByRole('table', { name: 'Patient 列表' }).locator('tbody tr').first()).not.toContainText('載入中');
  await s.step('「FHIR 資源列表」列出資源編號、識別碼與摘要', p.getByRole('table', { name: 'Patient 列表' }), undefined, { zoom: false });
  await s.finish();
});
