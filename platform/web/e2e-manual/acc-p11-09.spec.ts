import { expect, test } from '@playwright/test';
import { sideNav } from '../e2e-acceptance/helpers';
import { startScenario } from './kit';
import { execFileSync } from 'node:child_process';
import { GW, HOOKLOG, MAILPIT, bearerOf, ensureFhirData, monitorAuth, withApi } from './acc-common-D';
import { MANUAL, openFhir, shEnv } from './acc-common-CR3';
import { before, offToken, offTokenDelete } from './acc-common-CR6';
import { chosen, filled, termShot } from './acc-common-C2';

// 十一-9 流量監測與告警：admin01 在「API Gateway 路由」把 fhir-rest 的「每人每分鐘門檻」暫時調低（記原值）→ 鏡頭外 1 分鐘內查詢 FHIR
// 超過門檻 →「流量監測與告警」告警紀錄與「通知狀態」→ Mailpit 收件匣的告警信 → Webhook 記錄器收到同一則（通訊軟體通知的接收端）
// → 門檻改回原值 →「系統監控」的「監控工具」卡。Mailpit、Webhook 記錄器的密碼由 MONITOR_UI_PASSWORD 帶入，不出現在畫面。
const LOW = 10;
const QUERIES = 15;
const FLOOD_USER = 'ra01';
const mask = (text: string, secrets: string[]) => secrets.filter(Boolean).reduce((t, x) => t.split(x).join('***'), text);
type Route = { id: string; alert_threshold_per_minute: number };

test('P11-09 流量監測、告警與通知', async ({ browser }) => {
  test.setTimeout(15 * 60_000);
  const pid = await ensureFhirData(browser);
  const original = await withApi(browser, 'admin01', async (a) => (await a.get<Route[]>('/api/admin/gateway/routes')).find((r) => r.id === 'fhir-rest')!.alert_threshold_per_minute);
  console.log(`[P11-09] fhir-rest 原門檻 ${original}`);
  const s = await startScenario(browser, { id: 'P11-09', title: 'FHIR 流量監測、告警與 Email／Webhook 通知', role: 'admin01', manual: MANUAL });
  const p = s.page;
  before(s, {
    user: 'admin01', admin: true,
    prep: [
      '先完成第十一節的事前準備（見十一-1「開始前」）。',
      '「終端機在 1 分鐘內查詢 FHIR」那一步的指令用 ra01 的唯讀 API 存取權杖（申請方式同十一-1：ra01 在右上角帳號 →「API 存取權杖」，專案 ZZ素材_FHIR、權限範圍「唯讀」），複製後 `export TOKEN=<權杖>`；示範後在同一頁刪除。',
      'Mailpit 與 Webhook 記錄器的帳號 ops 與密碼由資訊人員在平台主機查詢後提供：`kubectl -n monitoring get secret monitoring-ui-password -o jsonpath=\'{.data.username}\' | base64 -d`；密碼把 username 換成 password。手冊不寫出密碼。',
    ],
  });
  await monitorAuth(p);
  const restore = async () =>
    withApi(browser, 'admin01', async (a) => {
      const now = (await a.get<Route[]>('/api/admin/gateway/routes')).find((r) => r.id === 'fhir-rest')!.alert_threshold_per_minute;
      if (now !== original) console.log(`[P11-09] 鏡頭外還原門檻 ${now} → ${original}：HTTP ${(await a.call('PATCH', '/api/admin/gateway/routes/fhir-rest', { alert_threshold_per_minute: original })).status}`);
      else console.log(`[P11-09] 門檻已是原值 ${original}`);
    });

  let codes = '';
  try {
    // 調低門檻
    await openFhir(s, p, 'API Gateway 路由');
    const routes = p.getByRole('table', { name: 'API Gateway 路由' });
    await s.step('按路由「fhir-rest」', routes.getByRole('button', { name: 'fhir-rest', exact: true }), 'click', { detail: '右側滑出「編輯路由設定」面板。' });
    const form = p.getByRole('form', { name: '修改路由 fhir-rest' });
    const th = form.getByLabel('每人每分鐘門檻（流量告警，次／分鐘）');
    await expect(th).toHaveValue(String(original));
    await s.step(`「每人每分鐘門檻」原值 ${original}`, th, undefined, { detail: `示範前先記下原值 ${original}，示範後改回。` });
    await filled(s, `示範時暫時改成 ${LOW}`, th, String(LOW));
    await s.step('按面板下方的「儲存路由設定」', form.getByRole('button', { name: '儲存路由設定' }), 'click', { detail: '面板提示「變更會立即生效，影響全平台所有專案與使用中的服務」。' });
    const saved1 = p.getByRole('status').filter({ hasText: '已儲存路由「fhir-rest」' });
    await expect(saved1).toBeVisible();
    await s.step('面板關閉，右上角顯示「已儲存路由「fhir-rest」…」', saved1, undefined, { zoom: false, detail: `完整訊息：${(await saved1.innerText()).trim()}` });

    // 1 分鐘內查詢 FHIR 超過門檻：ra01 的唯讀 API 存取權杖（鏡頭外申請，只在記憶體；畫面與檔案以 $TOKEN 表示）
    const shownUrl = `https://192.168.1.97/fhir/projects/${pid}/Patient?_count=1`;
    const shownCmd = `for i in $(seq 1 ${QUERIES}); do curl -sk -H "Authorization: Bearer $TOKEN" -o /dev/null -w "第 $i 次 HTTP %{http_code}\\n" '${shownUrl}'; done`;
    const TOKEN_NAME = 'ZZ素材_流量示範';
    const raw = await offToken(browser, FLOOD_USER, { projectId: pid, name: TOKEN_NAME, scope: 'read' });
    let loopOut = '';
    try {
      loopOut = shEnv(shownCmd, { TOKEN: raw }).split(raw).join('***');
    } finally {
      await offTokenDelete(browser, FLOOD_USER, TOKEN_NAME);
    }
    const counts = loopOut.trim().split('\n').reduce<Record<string, number>>((m, l) => { const c = l.split('HTTP ')[1]; m[c] = (m[c] ?? 0) + 1; return m; }, {});
    codes = Object.entries(counts).map(([k, v]) => `${v} 次 HTTP ${k}`).join('、');
    console.log(`[P11-09] 模擬查詢：${codes}`);
    const back = p.url();
    await termShot(s, `終端機在 1 分鐘內查詢 FHIR ${QUERIES} 次`, [{ cmd: 'export TOKEN=fjp_****        # ra01 的唯讀 API 存取權杖（本手冊以 **** 遮住）', out: '' }, { cmd: shownCmd, out: loopOut }], {
      back,
      detail: `以 ${FLOOD_USER}（ZZ素材_FHIR 的成員）的唯讀 API 存取權杖經 Gateway 連續查詢 FHIR Patient ${QUERIES} 次：${codes}。門檻 ${LOW} 次／分鐘，第 ${LOW + 1} 次起超過門檻。指令：${shownCmd}`,
    });

    // 告警紀錄
    await s.step('按「流量監測與告警」分頁', p.getByRole('navigation', { name: 'FHIR 分頁' }).getByRole('link', { name: '流量監測與告警', exact: true }), 'click');
    await expect(p.getByRole('heading', { level: 1, name: 'FHIR 流量監測與告警' })).toBeVisible();
    const tenant = p.locator('#fhir-tenant');
    if ((await tenant.locator('option:checked').innerText()).trim() !== 'ZZ素材_FHIR') await tenant.selectOption({ label: 'ZZ素材_FHIR' });
    const filter = p.getByRole('form', { name: '篩選流量告警' });
    const table = p.getByRole('table', { name: '流量告警' });
    const first = table.locator('tbody tr').first();
    await expect.poll(async () => (await filter.locator('#alert-actor option').allInnerTexts()).includes(FLOOD_USER), { timeout: 60_000, intervals: [3000] })
      .toBe(true)
      .catch(async () => { await p.reload(); });
    await chosen(s, `「使用者」選 ${FLOOD_USER}`, filter.locator('#alert-actor'), FLOOD_USER, '只看這次示範的使用者。');
    await s.step('按「查詢」', filter.getByRole('button', { name: '查詢' }), 'click');
    await s.wait('告警紀錄出現新的一筆', async () => {
      for (let i = 0; i < 12; i++) {
        if ((await first.innerText().catch(() => '')).includes('已寄出') && (await first.innerText()).includes(String(LOW))) return;
        await p.waitForTimeout(5000);
        await p.reload();
        await filter.locator('#alert-actor').selectOption(FLOOD_USER).catch(() => undefined);
        await filter.getByRole('button', { name: '查詢' }).click();
      }
      await expect(first).toContainText('已寄出');
    }, { manual: false });
    await s.step('「告警紀錄」最新一筆，通知「已寄出」', first, undefined, {
      detail: `每筆列出時間、使用者、60 秒請求數、門檻與通知。告警於第 ${LOW + 1} 次超過門檻時觸發，故記 ${LOW + 1}；同一使用者在同一專案每分鐘只通知一次，之後的請求不再產生新告警。`,
    });
    await s.step('按這筆右側的箭頭看詳情', first.getByRole('button', { name: /的告警詳情$/ }), 'click', { detail: '右側滑出「流量告警詳情」面板。' });
    const panel = p.getByRole('dialog', { name: '流量告警詳情' });
    await expect(panel).toContainText('已寄出');
    const detailText = (await panel.innerText()).replace(/\s+/g, ' ');
    console.log(`[P11-09] 詳情：${detailText}`);
    await s.step('「流量告警詳情」的「通知狀態」為「已寄出」', panel, undefined, { detail: `畫面文字：${detailText.slice(0, 200).replace(/。$/, '')}。告警於第 ${LOW + 1} 次超過門檻時觸發，故詳情記 ${LOW + 1}；同一分鐘只通知一次。` });
    await s.step('按面板右上角的「✕」關閉', panel.getByRole('button', { name: '關閉' }), 'click');
    await expect(panel).toHaveCount(0);

    // 門檻改回原值
    await s.step('按「API Gateway 路由」分頁', p.getByRole('navigation', { name: 'FHIR 分頁' }).getByRole('link', { name: 'API Gateway 路由', exact: true }), 'click');
    await s.step('按路由「fhir-rest」', routes.getByRole('button', { name: 'fhir-rest', exact: true }), 'click', { detail: '右側滑出「編輯路由設定」面板。' });
    await filled(s, `「每人每分鐘門檻」改回原值 ${original}`, th, String(original));
    await s.step('按面板下方的「儲存路由設定」', form.getByRole('button', { name: '儲存路由設定' }), 'click', { detail: '面板關閉，右上角顯示「已儲存路由「fhir-rest」…」。' });
    await expect(p.getByText('已儲存路由「fhir-rest」')).toBeVisible();
    await expect(routes.locator('tbody tr').filter({ hasText: 'fhir-rest' })).toContainText(String(original));
    await s.step(`路由清單「告警門檻」回到 ${original}`, routes.locator('tbody tr').filter({ hasText: 'fhir-rest' }));
  } finally {
    await restore();
  }

  // 從平台「系統監控」的「監控工具」開啟 Mailpit 與 Webhook 記錄器（實際使用時開新分頁；錄影維持同一個分頁）
  const openTool = async (name: RegExp, caption: string) => {
    await p.goto('/admin');
    await p.waitForLoadState('networkidle').catch(() => undefined);
    await s.step('按左側選單的「系統監控」', sideNav(p).getByRole('link', { name: '系統監控', exact: true }), 'click');
    const tl = p.getByRole('list', { name: '監控工具' });
    await tl.scrollIntoViewIfNeeded();
    const link = tl.getByRole('link', { name }).first();
    await link.evaluate((a) => a.removeAttribute('target'));
    await s.step(caption, link, 'click', { detail: '在新分頁開啟，帳號 ops。' });
  };
  // Email：Mailpit
  await openTool(/^Mailpit（開新分頁）/, '「監控工具」的 Mailpit 按「開啟」');
  const search = p.getByPlaceholder(/Search/i).first();
  await search.fill('FHIR 流量異常');
  await s.step('上方搜尋框輸入「FHIR 流量異常」', search, undefined, { detail: '收件匣也收著其他告警（例如十-4 的工作失敗告警），先用搜尋只列出流量告警。' });
  await search.press('Enter');
  await p.waitForTimeout(2500);
  const mail = p.getByText(new RegExp(`\\[AI 平台\\] FHIR 流量異常：專案 ${pid}、使用者 ${FLOOD_USER}`)).first();
  await expect(mail).toBeVisible({ timeout: 60_000 });
  await s.step('收件匣收到「[AI 平台] FHIR 流量異常」，點這封信', mail, 'click', {
    detail: `Mailpit（${MAILPIT}，帳號 ops）是平台內建的告警信收件匣；寄件者 ai-platform@ai-platform.local，收件者 ops@ai-platform.local。收件時間為台灣時間。最上面一封是這次示範的告警信（標框）；下面幾封是同日稍早的示範留下的舊信，信中時間仍是更新前的格式（UTC，+00:00）。`,
  });
  await p.waitForTimeout(2500);
  await s.note('信件內容列出專案、使用者、請求數、門檻與發生時間（台灣時間）');

  // 通訊軟體：Webhook 記錄器
  await openTool(/^告警 Webhook 記錄器（開新分頁）/, '「監控工具」的告警 Webhook 記錄器按「開啟」');
  const hook = p.getByRole('table', { name: '收到的通知' }).locator('tbody tr').filter({ hasText: `使用者 ${FLOOD_USER}` }).filter({ hasText: 'FHIR 流量異常' }).first();
  await expect(hook).toBeVisible({ timeout: 30_000 });
  await s.step('Webhook 記錄器收到同一則（來源「平台 API」）', hook, undefined, {
    detail: `告警 Webhook 記錄器（${HOOKLOG}）是通訊軟體通知的示範接收端；平台以 Webhook（JSON）送出，格式可設定為 generic、Slack、Teams 或 LINE。`,
  });
  await s.finish();
});
