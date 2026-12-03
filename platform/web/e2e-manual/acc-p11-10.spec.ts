import { expect, test } from '@playwright/test';
import { startScenario } from './kit';
import { MANUAL, ensureFhirData, openFhir } from './acc-common-D';

// 十一-10 FHIR Resource 關聯圖：依病歷號查資源 → 病人關聯圖（ZZ素材_FHIR 的合成病人 SYN-42-0001）。
const MRN = 'SYN-42-0001';

test('P11-10 FHIR Resource 關聯圖', async ({ browser }) => {
  test.setTimeout(8 * 60_000);
  await ensureFhirData(browser);
  const s = await startScenario(browser, { id: 'P11-10', title: '依病歷號查詢資源與關聯圖', role: 'admin01', manual: MANUAL });
  const p = s.page;
  await openFhir(s, p, 'FHIR Resource');
  await s.step(`在「病歷號」輸入 ${MRN}`, p.locator('#fhir-patient'), { fill: MRN }, { detail: `${MRN} 為合成測試資料的病歷號。` });
  await s.step('按「查詢資源」', p.getByRole('button', { name: '查詢資源' }), 'click');
  const list = p.getByRole('table', { name: `病人 ${MRN} 的資源` });
  await expect(list).toBeVisible();
  await s.step('列出這位病人的所有 FHIR 資源', list, undefined, { zoom: false });
  const tree = p.getByRole('group', { name: `病人 ${MRN} 的資源關聯` });
  await tree.scrollIntoViewIfNeeded();
  await s.step('「病人關聯圖（Patient 中心）」顯示各類資源', tree);
  await s.step('按「查看完整關聯圖」', p.getByRole('link', { name: /查看完整關聯圖/ }), 'click');
  await expect(p.getByRole('heading', { level: 1, name: 'FHIR Resource 關聯圖' })).toBeVisible();
  const input = p.locator('#graph-patient');
  if ((await input.inputValue()) !== MRN) await s.step(`「病歷號」輸入 ${MRN}`, input, { fill: MRN });
  await s.step('按「顯示關聯圖」', p.getByRole('button', { name: '顯示關聯圖' }), 'click');
  await expect(p.getByTestId('fhir-graph')).toBeVisible();
  await s.step('圖上以病人為中心連到就醫與檢驗資源', p.getByTestId('fhir-graph'), undefined, { detail: '不同顏色代表不同資源類型，圖例在圖的上方。' });
  const rel = p.getByRole('table', { name: '關聯清單' });
  await rel.scrollIntoViewIfNeeded();
  await s.step('「關聯清單」列出每筆資源的參照', rel, undefined, { zoom: false });
  await s.finish();
});
