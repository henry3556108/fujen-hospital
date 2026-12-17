import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, test } from '@playwright/test';
import { startScenario } from './kit';
import { FHIR_PROJECT, MANUAL, ensureFhirData, writeEvidence } from './acc-common-D';
import { deleteWebToken, maskRawTokens, openFhir, requestWebToken, shEnv, switchUser, term } from './acc-common-CR3';
import { before } from './acc-common-CR6';

// 十一-1 FHIR 平台：admin01「FHIR Resource」分頁（資料來源 FHIR R4、各類資源筆數、資源清單）；
// 再換 ra01（ZZ素材_FHIR 的成員）在網頁申請「API 存取權杖」（唯讀），在主機終端機經 API Gateway 查 metadata 與 Patient，
// 並示範繞過 Gateway 的三種方式都失敗（附件冊 C-03-2）。第四輪（20261203f）：不再用 port-forward 直連 hapi。
const TOKEN_NAME = 'ZZ素材_FHIR查詢';
const BASE = 'https://192.168.1.97';

test('P11-01 FHIR Resource 分頁與經 Gateway 查詢 FHIR R4', async ({ browser }) => {
  test.setTimeout(10 * 60_000);
  const pid = await ensureFhirData(browser);
  const s = await startScenario(browser, { id: 'P11-01', title: '查看 FHIR R4 資源', role: 'admin01', manual: MANUAL });
  const p = s.page;
  before(s, {
    user: 'admin01', admin: true,
    prep: [
      '**第十一節的事前準備**（十一-1～十一-13 共用，做一次即可）：① admin01 在管理後台「專案管理」按「新增專案 ＋」，在右側面板新增專案 **ZZ素材_FHIR**（「GPU 群組」不綁定）；② 在這個專案的「成員與權限」按「＋ 新增成員」，在右側面板加入 **ra01**，角色選 Research Assistant；③ 在「HL7 FHIR 醫療資料交換 → 資料接入與對應」的「對應規則」卡，「內建規則」依序選 sql-patient、csv-encounter、hl7v2-adt、json-lab-observation、monitor-vitals，每選一個按一次「加入」；④ 先做完十一-3、十一-4 的轉換——本節列出的病人與就診資料就是那兩節轉進來的（範例檔隨手冊交付，見十一-3「開始前」）。',
      `本節第 9 步起改用 **ra01** 登入（ZZ素材_FHIR 的成員），申請 API 存取權杖後在終端機查詢；終端機指令可在平台主機或院內任何能連到 https://192.168.1.97 的電腦執行，需要 curl 與 jq。專案編號：在「API 存取權杖」頁的「專案」欄選 ZZ素材_FHIR 後，欄位下方顯示「專案 ID：${pid}」。頁面上方「目前專案」卡顯示的是頂端「目前專案」所選專案的編號與 DICOMweb／FHIR 網址；先在頂端「目前專案」切到 ZZ素材_FHIR，卡片才會顯示 ${pid}。`,
    ],
  });
  await maskRawTokens(s.ctx);
  await openFhir(s, p, 'FHIR Resource');
  const badge = p.locator('.fhir-source');
  await expect(badge).toContainText('FHIR R4');
  await s.step('右上角標示「資料來源 FHIR R4」', badge);
  const stats = p.getByRole('list', { name: '資源筆數' });
  await expect(stats).not.toContainText('…');
  await s.step('上方列出各類 FHIR 資源的筆數', stats, undefined, { detail: `租戶 ${FHIR_PROJECT}（專案 ${pid}）。筆數依租戶已轉入的資料而定；資料來自十一-3、十一-4 的轉換，新租戶要先做完那兩節。` });
  const exportCard = p.locator('.ui-card').filter({ has: p.getByRole('heading', { name: '匯出成研究資料集' }) });
  await expect(exportCard).toBeVisible();
  await s.step('「匯出成研究資料集」卡（本節不操作）', exportCard, undefined, {
    detail: '按卡片右上角「匯出成結構式資料集」，可把本專案 FHIR 的病人、檢驗結果與就診整理成一位病人一列的表，建成「數據管理 → 結構式資料」的資料集，之後照一般資料集探索與建模。本節只查看，不匯出。',
  });
  await s.step('按「Patient」', p.getByRole('tab', { name: 'Patient', exact: true }), 'click');
  await expect(p.getByRole('table', { name: 'Patient 列表' }).locator('tbody tr').first()).not.toContainText('載入中');
  await s.step('「FHIR 資源列表」列出資源編號、識別碼與摘要', p.getByRole('table', { name: 'Patient 列表' }), undefined, { zoom: false });

  // 外部程式經 Gateway 存取：ra01 在網頁申請權杖
  await switchUser(s, 'ra01');
  const raw = await requestWebToken(s, 'ra01', {
    project: FHIR_PROJECT, name: TOKEN_NAME, scope: 'read', days: '1',
    detail: '查詢 FHIR 只需要讀取，權限範圍用「唯讀」。',
  });
  const env = { TOKEN: raw };
  const cmds = {
    meta: `curl -sk -H "Authorization: Bearer $TOKEN" ${BASE}/fhir/projects/${pid}/metadata | jq '{resourceType, fhirVersion, software, implementation, operation: [.rest[].operation[]?.definition][0]}'`,
    pat: `curl -sk -H "Authorization: Bearer $TOKEN" '${BASE}/fhir/projects/${pid}/Patient?_count=5' | jq -r '.resourceType, (.entry[].resource | [.id, .identifier[0].value, .gender, .birthDate] | @tsv)'`,
    page1: `curl -sk -H "Authorization: Bearer $TOKEN" '${BASE}/fhir/projects/${pid}/Patient?_count=2' -o page1.json && jq -r '"共 \\(.total) 位", (.link[] | "\\(.relation)\\t\\(.url)"), (.entry[].resource | [.id, .identifier[0].value] | @tsv)' page1.json`,
    next: `NEXT=$(jq -r '.link[] | select(.relation=="next") | .url' page1.json); echo "$NEXT"`,
    page2: `curl -sk -H "Authorization: Bearer $TOKEN" "$NEXT" | jq -r '(.link[] | "\\(.relation)\\t\\(.url)"), (.entry[].resource | [.id, .identifier[0].value] | @tsv)'`,
    noTok: `curl -sk ${BASE}/fhir/projects/${pid}/metadata -w '\\nHTTP %{http_code}\\n'`,
    direct: `for i in $(seq 10); do curl -sk -H "Authorization: Bearer $TOKEN" ${BASE}/fhir/${pid}/metadata -o /dev/null -w '%{http_code}\\n'; done | sort | uniq -c`,
    directMsg: `curl -sk -H "Authorization: Bearer $TOKEN" ${BASE}/fhir/${pid}/metadata`,
    hapi: `for i in $(seq 10); do curl -s --max-time 3 http://192.168.1.97:8080/fhir/metadata -o /dev/null -w '%{http_code}\\n'; done | sort | uniq -c`,
    hapiMsg: `curl -sS --max-time 3 http://192.168.1.97:8080/fhir/metadata`,
  };
  // 翻頁三行要在同一個資料夾接著執行（page1.json、NEXT）：在暫存資料夾依序跑，各自取輸出
  const pdir = fs.mkdtempSync(path.join(os.tmpdir(), 'p1101-'));
  const paging = new Set(['page1', 'next', 'page2']);
  const out = Object.fromEntries(Object.entries(cmds).filter(([k]) => !paging.has(k)).map(([k, c]) => [k, shEnv(c, env).split(raw).join('***')])) as Record<keyof typeof cmds, string>;
  out.page1 = shEnv(cmds.page1, env, { cwd: pdir }).split(raw).join('***');
  out.next = shEnv(cmds.next, env, { cwd: pdir }).trim();
  out.page2 = shEnv(cmds.page2, { ...env, NEXT: out.next }, { cwd: pdir }).split(raw).join('***');
  fs.rmSync(pdir, { recursive: true, force: true });
  expect(out.next).toMatch(/_offset=2/);
  expect(out.page2).toMatch(/previous\t/);
  expect(out.meta).not.toMatch(new RegExp(`/${pid}/${pid}/`));
  for (const [k, v] of Object.entries(out)) console.log(`[P11-01] ${k}: ${v.replace(/\s+/g, ' ').slice(0, 160)}`);
  expect(out.meta).toContain('4.0.1');
  expect(out.noTok).toContain('HTTP 401');
  expect(out.direct).toMatch(/10 404/);
  expect(out.hapi).toMatch(/10 000/);
  const setTok = { cmd: 'export TOKEN=fjp_****        # 貼上剛複製的權杖（本手冊以 **** 遮住）', out: '' };
  await term(s, '在主機終端機帶權杖，經 API Gateway 查詢 FHIR R4 的 metadata 與 Patient', [setTok, { cmd: cmds.meta, out: out.meta }, { cmd: cmds.pat, out: out.pat }], {
    cwd: '~/demo',
    detail: `經 Gateway 的路徑是 ${BASE}/fhir/projects/${pid}/（${pid} 是專案 ${FHIR_PROJECT} 的編號）；metadata 回 CapabilityStatement，fhirVersion 4.0.1（FHIR R4），implementation.url 與各項操作定義（OperationDefinition）的網址都是經 Gateway 的 ${BASE}/fhir/projects/${pid}/…；Patient 查詢回 searchset Bundle，列出 5 位病人（病人與順序依租戶資料而定）。`,
  });
  await term(s, '翻頁：取出回應中的 next 連結再 GET，得到第 2 頁', [
    { cmd: cmds.page1, out: out.page1 },
    { cmd: cmds.next, out: out.next },
    { cmd: cmds.page2, out: out.page2 },
  ], {
    cwd: '~/demo',
    detail: `每頁筆數用 _count 指定（本例 2）。回應的 link 列出 self（這一頁）與 next（下一頁）；next 連結形如 ${BASE}/fhir/projects/${pid}/Patient?_count=2&_offset=2&_total=accurate，帶同一張權杖 GET 這個網址就得到第 2 頁，第 2 頁的回應再多一個 previous（上一頁）。照 next 連結一直翻到沒有 next 為止，就取完全部資料。平台的翻頁一律用 _offset；FHIR Server 原生的 _getpages 分頁網址不開放（回 403）。`,
  });
  await term(s, '繞過 API Gateway 的三種方式都被拒絕', [
    { cmd: cmds.noTok, out: out.noTok },
    { cmd: cmds.direct, out: out.direct },
    { cmd: cmds.directMsg, out: out.directMsg },
    { cmd: cmds.hapi, out: out.hapi },
    { cmd: cmds.hapiMsg, out: out.hapiMsg },
  ], {
    cwd: '~/demo',
    detail: '①不帶權杖：Gateway 回 401。②帶權杖但不走 /fhir/projects/<專案編號>/，直接用 FHIR Server 的租戶路徑 /fhir/29/：10 次都回 404（Gateway 沒有這條路由）。③直接連 FHIR Server 的 8080 埠：10 次都連不上（FHIR Server 不對外開放，%{http_code} 為 000）。繞過 Gateway 存取後端 10 次，成功 0 次。',
  });
  writeEvidence('11/p11-01_C1.txt', [
    { note: `ra01 在網頁「API 存取權杖」申請的唯讀權杖（專案 ${FHIR_PROJECT}，以 *** 遮住），經 API Gateway 查詢`, cmd: 'export TOKEN=***', out: '' },
    { cmd: cmds.meta, out: out.meta },
    { cmd: cmds.pat, out: out.pat },
    { note: '翻頁：取出 next 連結再 GET（第 2 頁）', cmd: cmds.page1, out: out.page1 },
    { cmd: cmds.next, out: out.next },
    { cmd: cmds.page2, out: out.page2 },
    { note: '繞過 Gateway：不帶權杖', cmd: cmds.noTok, out: out.noTok },
    { note: '繞過 Gateway：不走 /fhir/projects/<專案編號>/，直接用 FHIR Server 的租戶路徑（10 次）', cmd: cmds.direct, out: out.direct },
    { cmd: cmds.directMsg, out: out.directMsg },
    { note: '繞過 Gateway：直接連 FHIR Server 的 8080 埠（10 次）', cmd: cmds.hapi, out: out.hapi },
    { cmd: cmds.hapiMsg, out: out.hapiMsg },
  ], [raw]);
  await p.goto('/api-tokens');
  await p.waitForLoadState('networkidle').catch(() => undefined);
  await deleteWebToken(p, TOKEN_NAME);
  await s.finish();
});
