import { expect, test } from '@playwright/test';
import { startScenario } from './kit';
import { FHIR_PROJECT, MANUAL, ensureFhirData, writeEvidence } from './acc-common-D';
import { openFhir, shEnv } from './acc-common-CR3';
import { before, offToken, offTokenDelete } from './acc-common-CR6';

// 十一-2 統一 API Gateway：路由清單、fhir-rest 編輯畫面（只開不存）、FHIR 資源（資料模型）檢視；
// 鏡頭外經 Gateway 呼叫 FHIR API（admin01 網頁登入取得的 OAuth2 access token，輸出以 *** 遮住）→ evidence/11/p11-02_C1.txt。
test('P11-02 API Gateway 路由與經 Gateway 呼叫 FHIR', async ({ browser }) => {
  test.setTimeout(8 * 60_000);
  const pid = await ensureFhirData(browser);
  const s = await startScenario(browser, { id: 'P11-02', title: 'API Gateway 路由與資料模型檢視', role: 'admin01', manual: MANUAL });
  const p = s.page;
  before(s, {
    user: 'admin01', admin: true,
    prep: [
      '先完成第十一節的事前準備（見十一-1「開始前」）。',
      `本節最後「外部系統經 API Gateway 呼叫 FHIR API」是給資訊人員的終端機指令：權杖用十一-1 申請的方式（ra01 在右上角帳號 →「API 存取權杖」申請，專案 ${FHIR_PROJECT}、權限範圍「唯讀」），複製後在終端機 \`export TOKEN=<權杖>\`；示範後在同一頁刪除。需要 curl 與 jq。`,
    ],
  });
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
  await s.step('右側滑出「編輯路由設定」：可改啟用、方法與門檻', form, undefined, {
    zoom: false,
    detail: '本例只開啟編輯畫面，未修改、未儲存（全平台設定）。',
  });
  const routePanel = p.getByRole('dialog', { name: '編輯路由設定' });
  await s.step('不儲存，按面板右上角的「✕」關閉', routePanel.getByRole('button', { name: '關閉' }), 'click', { detail: '也可以按 Esc 或點面板外的灰色區域；沒有修改時直接關閉。' });
  await expect(routePanel).toHaveCount(0);
  await s.step('按「FHIR Resource」分頁', p.getByRole('navigation', { name: 'FHIR 分頁' }).getByRole('link', { name: 'FHIR Resource', exact: true }), 'click');
  await s.step('按「Encounter」', p.getByRole('tab', { name: 'Encounter', exact: true }), 'click');
  await expect(p.getByRole('table', { name: 'Encounter 列表' })).toBeVisible();
  await s.note('網頁上檢視 FHIR 資源（資料模型）', { detail: '資源型別分頁：Patient、Encounter、Observation 等；上方說明外部系統經 Gateway 存取的路徑 /fhir/projects/<專案編號>/。' });
  await s.finish();

  // 鏡頭外：經 Gateway 呼叫（C1）。權杖＝ra01 的「API 存取權杖」（唯讀，同十一-1 的申請方式），只在記憶體
  const TOKEN_NAME = 'ZZ素材_FHIR查詢_十一2';
  const raw = await offToken(browser, 'ra01', { projectId: pid, name: TOKEN_NAME, scope: 'read' });
  try {
    const H = 'https://192.168.1.97';
    const cmds = [
      { note: '不帶權杖：Gateway 拒絕', cmd: `curl -sk '${H}/fhir/projects/${pid}/Patient?_count=1' -w '\\nHTTP %{http_code}\\n'` },
      { note: `帶 ra01 的 API 存取權杖（以 *** 遮住）；${pid} 是 ${FHIR_PROJECT} 的專案編號（租戶）`, cmd: `curl -sk -H "Authorization: Bearer $TOKEN" '${H}/fhir/projects/${pid}/metadata' | jq '{resourceType, fhirVersion, software, implementation}'` },
      { cmd: `curl -sk -H "Authorization: Bearer $TOKEN" -H 'Accept: application/fhir+json' '${H}/fhir/projects/${pid}/Patient?_count=2' -o /dev/null -w 'HTTP %{http_code}\\n'` },
    ];
    const blocks = cmds.map((c) => ({ ...c, out: shEnv(c.cmd, { TOKEN: raw }).split(raw).join('***') }));
    const f = writeEvidence('11/p11-02_C1.txt', [{ note: 'export TOKEN=<權杖>', cmd: 'export TOKEN=***', out: '' }, ...blocks], [raw]);
    console.log(`[P11-02] 已寫 ${f}：${blocks.map((b) => b.out.replace(/\s+/g, ' ').slice(0, 140)).join(' ｜ ')}`);
    expect(blocks[0].out).toContain('HTTP 401');
    expect(blocks[1].out).toContain(`/fhir/projects/${pid}`);
    expect(blocks[2].out).toContain('HTTP 200');
  } finally {
    await offTokenDelete(browser, 'ra01', TOKEN_NAME);
  }
});
