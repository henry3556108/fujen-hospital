import { expect, test } from '@playwright/test';
import { startScenario } from './kit';
import { fillStep, openFhir } from './acc-common-CR3';
import { MANUAL, ensureFhirData } from './acc-common-D';
import { before } from './acc-common-CR6';

// 十一-10 FHIR Resource 關聯圖：依病歷號查資源 → 病人關聯圖。第四輪改用資源較少的合成病人 SIM-0001（十一-3 經 HL7 MLLP 送入：
// 1 筆就診、數筆檢驗結果），關聯圖的標籤不會疊在一起；收合／展開改用 SYN-42-0001 的 Encounter 示範（R8）。
const MRN = 'SIM-0001';

test('P11-10 FHIR Resource 關聯圖', async ({ browser }) => {
  test.setTimeout(8 * 60_000);
  await ensureFhirData(browser);
  const s = await startScenario(browser, { id: 'P11-10', title: '依病歷號查詢資源與關聯圖', role: 'admin01', manual: MANUAL });
  const p = s.page;
  before(s, { user: 'admin01', admin: true, prep: ['先完成十一-3（病人 SIM-0001 是十一-3 第四部分經 HL7 MLLP 送入的合成病人）與十一-4（病人 SYN-42-0001 的就診與檢驗資料）。'] });
  await openFhir(s, p, 'FHIR Resource');
  await fillStep(s, `在「病歷號」輸入 ${MRN}`, p.locator('#fhir-patient'), MRN, { detail: `${MRN} 是十一-3 經 HL7 MLLP 送入的合成病人（入院訊息 ADT^A01 與檢驗結果 ORU^R01）。` });
  await s.step('按「查詢資源」', p.getByRole('button', { name: '查詢資源' }), 'click');
  const list = p.getByRole('table', { name: `病人 ${MRN} 的資源` });
  await expect(list).toBeVisible();
  const tree = p.getByRole('group', { name: `病人 ${MRN} 的資源關聯` });
  await tree.scrollIntoViewIfNeeded();
  await s.step('上方「病人關聯圖（Patient 中心）」顯示各類資源', tree);
  await list.scrollIntoViewIfNeeded();
  await s.step('下方「FHIR 資源列表」列出這位病人的所有資源', list, undefined, { zoom: false, detail: '列表每頁 20 筆，筆數多時用列表下方的分頁切換。' });
  await s.step('按關聯圖卡右上角「查看完整關聯圖」', p.getByRole('link', { name: /查看完整關聯圖/ }), 'click');
  await expect(p.getByRole('heading', { level: 1, name: 'FHIR Resource 關聯圖' })).toBeVisible();
  const input = p.locator('#graph-patient');
  if ((await input.inputValue()) !== MRN) await fillStep(s, `「病歷號」輸入 ${MRN}`, input, MRN);
  await s.step('按「顯示關聯圖」', p.getByRole('button', { name: '顯示關聯圖' }), 'click');
  await expect(p.getByTestId('fhir-graph')).toBeVisible();
  await s.step('圖上以病人為中心連到就醫與檢驗資源', p.getByTestId('fhir-graph'), undefined, { detail: '不同顏色代表不同資源類型，圖例在圖的上方。' });
  const rel = p.getByRole('table', { name: '關聯清單' });
  await rel.scrollIntoViewIfNeeded();
  await s.step('「關聯清單」列出每筆資源的參照', rel, undefined, { zoom: false });

  // 顯示的資源類型：勾選框與收合／展開
  const filter = p.getByRole('group', { name: '顯示的資源類型' });
  await filter.scrollIntoViewIfNeeded();
  const ftxt = (await filter.innerText()).replace(/\s+/g, ' ').trim();
  console.log(`[P11-10] ${MRN} 類型：${ftxt}`);
  await s.step('「顯示的資源類型」列出每類資源與筆數', filter, undefined, { detail: `例如 Encounter（1 筆）、Observation（2 筆）；筆數依租戶資料而定（本例畫面：${ftxt.replace(/^顯示的資源類型 /, "").replace(/ (展開|收合) \S+/g, '').replace(/） /g, '）、')}）。取消勾選的類型不畫在圖上；超過 1 筆的類型旁有「收合」或「展開」按鈕。` });
  const obsBox = filter.getByRole('checkbox', { name: /^Observation（/ });
  await s.step('取消勾選「Observation」', obsBox, 'click');
  await expect(obsBox).not.toBeChecked();
  await s.step('圖上只剩病人與就診，Observation 不畫', p.getByTestId('fhir-graph'), undefined, { detail: '下方「關聯清單」也只列出勾選的類型（本例變成 2 筆），再勾選即恢復。' });
  await s.step('再勾選「Observation」', obsBox, 'click');
  await expect(obsBox).toBeChecked();
  // 資源多的病人：同類超過 12 筆預設收合
  const BIG = 'SYN-42-0001';
  await input.scrollIntoViewIfNeeded();
  await fillStep(s, `「病歷號」改輸入 ${BIG}`, input, BIG, { detail: `${BIG} 是十一-3 示範資料中就診次數最多的合成病人（門診 CSV 與 HL7 入院訊息都有他的就診）。` });
  await s.step('按「顯示關聯圖」', p.getByRole('button', { name: '顯示關聯圖' }), 'click');
  await expect(filter).toContainText('Encounter（', { timeout: 30_000 });
  await expect(filter.getByRole('button', { name: '展開 Encounter' })).toBeVisible();
  const ftxt2 = (await filter.innerText()).replace(/\s+/g, ' ').trim();
  console.log(`[P11-10] ${BIG} 類型：${ftxt2}`);
  const hint = p.getByText(/同一類型超過 \d+ 筆時/);
  const shown2 = ftxt2.replace(/^顯示的資源類型 /, '').replace(/ (展開|收合) \S+/g, '').replace(/） /g, '）、');
  await s.step('Encounter 超過 12 筆，預設收合成虛線圈並標示筆數', p.getByTestId('fhir-graph'), undefined, {
    detail: `「顯示的資源類型」例如 ${shown2}（依租戶資料而定）。同類超過 12 筆時，圖上預設收合成一個虛線圈並標示筆數，標籤不會疊在一起；畫面提示「${(await hint.innerText()).trim()}」`,
  });
  const expEnc = filter.getByRole('button', { name: '展開 Encounter' });
  const colEnc = filter.getByRole('button', { name: '收合 Encounter' });
  await expEnc.evaluate((e) => e.scrollIntoView({ block: 'center' }));
  await p.waitForTimeout(500);
  await s.step('按「展開 Encounter」', expEnc, 'click');
  await expect(colEnc).toBeVisible();
  await p.waitForTimeout(1500);
  await s.step('Encounter 改為逐筆顯示', p.getByTestId('fhir-graph'), undefined, { detail: '逐筆顯示時資源一多，標籤會互相重疊，這是同類超過 12 筆預設收合的原因。' });
  await colEnc.evaluate((e) => e.scrollIntoView({ block: 'center' }));
  await p.waitForTimeout(500);
  await s.step('按「收合 Encounter」', colEnc, 'click');
  await expect(expEnc).toBeVisible();
  await p.waitForTimeout(1000);
  await s.step('Encounter 再合成一個虛線圈', p.getByTestId('fhir-graph'), undefined, { detail: '下方「關聯清單」仍逐筆列出全部資源。' });
  const rows = rel.locator('tbody tr');
  const vn = rows.filter({ hasText: /VN0001(?!\d)/ }).first();
  const enc = rows.filter({ hasText: /ENC0001(?!\d)/ }).first();
  console.log(`[P11-10] 關聯清單 ${await rows.count()} 列；含 0001：${(await rows.filter({ hasText: /0001/ }).allInnerTexts()).map((x) => x.replace(/\s+/g, ' ')).slice(0, 6).join(' ／ ')}`);
  expect(await vn.count()).toBeGreaterThan(0);
  expect(await enc.count()).toBeGreaterThan(0);
  {
    const vt = (await vn.innerText()).replace(/\s+/g, ' ');
    const et = (await enc.innerText()).replace(/\s+/g, ' ');
    console.log(`[P11-10] VN：${vt}／ENC：${et}`);
    await vn.scrollIntoViewIfNeeded();
    await s.step('「關聯清單」中 VN0001 與 ENC0001 是兩個來源各自的就診', vn, undefined, {
      detail: `VN0001 是 HL7 V2 入院訊息（ADT）的就診號（${vt}），ENC0001 是門診 CSV 的就診編號（${et}）；兩筆來自不同來源，不是同一筆就診被寫入兩次。平台以來源識別碼做條件式更新，同一個來源重跑轉換只會更新原有的資源，不會重複新增。`,
    });
  }
  await s.finish();
});
