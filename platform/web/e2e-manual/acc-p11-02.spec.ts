import { expect, test } from '@playwright/test';
import { startScenario } from './kit';
import { GW, MANUAL, bearerOf, curl, ensureFhirData, openFhir, withApi, writeEvidence } from './acc-common-D';

// 十一-2 統一 API Gateway：路由清單、fhir-rest 編輯畫面（只開不存）、FHIR 資源（資料模型）檢視；
// 鏡頭外經 Gateway 呼叫 FHIR API（admin01 網頁登入取得的 OAuth2 access token，輸出以 *** 遮住）→ evidence/11/p11-02_C1.txt。
test('P11-02 API Gateway 路由與經 Gateway 呼叫 FHIR', async ({ browser }) => {
  test.setTimeout(8 * 60_000);
  const pid = await ensureFhirData(browser);
  const s = await startScenario(browser, { id: 'P11-02', title: 'API Gateway 路由與資料模型檢視', role: 'admin01', manual: MANUAL });
  const p = s.page;
  await openFhir(s, p, 'API Gateway 路由');
  await expect(p.getByRole('heading', { level: 1, name: 'API Gateway 路由與流量門檻' })).toBeVisible();
  const table = p.getByRole('table', { name: 'API Gateway 路由' });
  await expect(table.getByRole('button', { name: 'fhir-rest' })).toBeVisible();
  await s.step('「路由清單」列出平台所有 API 路由', table, undefined, {
    zoom: false,
    detail: '每條路由列出路徑、允許的方法、上游服務、來源、外掛、狀態與告警門檻。',
  });
  await s.step('按「fhir-rest」開啟編輯', table.getByRole('button', { name: 'fhir-rest' }), 'click');
  const form = p.getByRole('form', { name: '修改路由 fhir-rest' });
  await expect(form).toBeVisible();
  await s.step('右側「編輯路由設定」可改啟用、方法與門檻', form, undefined, {
    zoom: false,
    detail: '本例只開啟編輯畫面，未修改、未儲存（全平台設定）。',
  });
  await p.keyboard.press('Escape');
  await s.step('按「FHIR Resource」分頁', p.getByRole('navigation', { name: 'FHIR 分頁' }).getByRole('link', { name: 'FHIR Resource', exact: true }), 'click');
  await s.step('按「Encounter」', p.getByRole('tab', { name: 'Encounter', exact: true }), 'click');
  await expect(p.getByRole('table', { name: 'Encounter 列表' })).toBeVisible();
  await s.note('網頁上檢視 FHIR 資源（資料模型）', { detail: '資源型別分頁：Patient、Encounter、Observation 等；上方說明外部系統經 Gateway 存取的路徑 /fhir/projects/<專案編號>/。' });
  await s.finish();

  // 鏡頭外：經 Gateway 呼叫（C1）
  await withApi(browser, 'admin01', async (a) => {
    const auth = await bearerOf(a);
    const tok = auth.replace(/^Bearer\s+/i, '');
    const blocks = [];
    const noTok = curl(['-sk', `${GW}/fhir/projects/${pid}/Patient?_count=1`, '-w', '\nHTTP %{http_code}\n']);
    blocks.push({ note: '不帶 Token：Gateway 拒絕', cmd: noTok.display, out: noTok.out });
    const meta = curl(['-sk', `${GW}/fhir/projects/${pid}/metadata`], `Authorization: ${auth}`);
    const m = JSON.parse(meta.out);
    blocks.push({ note: `帶 admin01 的 OAuth2 access token（瀏覽器登入取得，以 *** 遮住）；${pid} 是 ZZ素材_FHIR 的專案編號（租戶）`, cmd: `${meta.display} | jq '{resourceType, fhirVersion, software, implementation}'`, out: JSON.stringify({ resourceType: m.resourceType, fhirVersion: m.fhirVersion, software: m.software, implementation: m.implementation }, null, 2) });
    const pat = curl(['-sk', `${GW}/fhir/projects/${pid}/Patient?_count=2`, '-H', 'Accept: application/fhir+json', '-w', '\nHTTP %{http_code}\n'], `Authorization: ${auth}`);
    blocks.push({ cmd: pat.display, out: pat.out });
    const f = writeEvidence('11/p11-02_C1.txt', blocks, [tok]);
    console.log(`[P11-02] 已寫 ${f}：${noTok.out.slice(-10).trim()}、${pat.out.slice(-10).trim()}`);
    expect(pat.out).toContain('HTTP 200');
  });
});
