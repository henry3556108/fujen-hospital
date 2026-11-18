import { expect, test } from '@playwright/test';
import { sideNav } from '../e2e-acceptance/helpers';
import { startScenario } from './kit';
import { adminApi } from './ops-common';

// F3 設定 API Gateway 路由（admin01）：HL7 FHIR 醫療資料交換 › API Gateway 路由。
// 看路由清單（受管路由與部署設定檔的靜態路由）→ 啟用／停用開關（只示範切換、不儲存停用）→ 勾選允許的方法 → 告警門檻 → 儲存 → 改回原設定。
// 這是全平台設定（正式機）：示範後一定還原成 GET HEAD POST PUT DELETE、啟用、門檻 120；finally 再用 API 確認一次。
const ROUTE = 'fhir-rest';
const ORIGINAL = { enabled: true, methods: ['GET', 'HEAD', 'POST', 'PUT', 'DELETE'], alert_threshold_per_minute: 120 };

type Route = { id: string; enabled: boolean; methods: string[]; alert_threshold_per_minute: number | null };

test('F3 設定 API Gateway 路由', async ({ browser }) => {
  test.setTimeout(8 * 60_000);
  const s = await startScenario(browser, { id: 'F3', title: '設定 API Gateway 路由', role: 'admin01', manual: '01-系統管理者' });
  const p = s.page;
  // 鏡頭外：開始前必須是原設定，否則不示範（避免把別人改過的設定覆蓋掉）
  const start = (await adminApi(p, 'GET', '/api/admin/gateway/routes')).body as Route[];
  const cur = start.find((r) => r.id === ROUTE);
  expect(cur, `找不到路由 ${ROUTE}`).toBeTruthy();
  expect({ enabled: cur!.enabled, methods: cur!.methods, alert_threshold_per_minute: cur!.alert_threshold_per_minute }).toEqual(ORIGINAL);

  try {
    s.section(
      '目的',
      '查看平台 API Gateway 的路由清單，並調整 FHIR 對外介面（fhir-rest）的啟用狀態、允許的 HTTP 方法與流量告警門檻。',
    );
    s.section(
      '開始前準備',
      [
        '- 使用系統管理者帳號登入。',
        '- 這是全平台設定，會影響所有專案與正在呼叫 FHIR 介面的外部系統；修改前先和資訊室、使用單位確認。',
        '- 本節示範把 FHIR 介面暫時改成不允許 DELETE、門檻改為 150，最後改回原設定（GET HEAD POST PUT DELETE、啟用、門檻 120）。',
      ].join('\n'),
    );

    await p.goto('/admin');
    await p.waitForLoadState('networkidle').catch(() => undefined);
    await s.step('按左側選單的「HL7 FHIR 醫療資料交換」', sideNav(p).getByRole('link', { name: 'HL7 FHIR 醫療資料交換', exact: true }), 'click');
    const tabs = p.getByRole('navigation', { name: 'FHIR 分頁' });
    await s.step('按「API Gateway 路由」分頁', tabs.getByRole('link', { name: 'API Gateway 路由' }), 'click', {
      detail: '也可以從「流量監測與告警」分頁的「調整告警門檻」進入。這頁是全平台設定，不需要選租戶專案。',
    });
    await expect(p.getByRole('heading', { level: 1, name: 'API Gateway 路由與流量門檻' })).toBeVisible();
    const table = p.getByRole('table', { name: 'API Gateway 路由' });
    await expect(table.getByRole('button', { name: ROUTE })).toBeVisible();
    await s.step('「路由清單」列出每條 API 路由', table, undefined, {
      zoom: false,
      detail: '每條路由列出路徑、允許的方法、上游服務、來源、外掛、狀態與告警門檻。「來源」為「可在此修改」的是 FHIR 介面（fhir-rest）；顯示「部署設定檔」的是靜態路由。外掛內的認證資訊不會顯示。',
    });

    // 靜態路由：唯讀
    const staticRow = table.getByRole('row', { name: /\/api\/\*/ });
    await s.step('按一條「靜態路由」可查看設定', staticRow.getByRole('button', { name: '靜態路由' }), 'click');
    const side = p.getByRole('complementary');
    await expect(side.getByText('這條路由由部署設定檔控制')).toBeVisible();
    await s.step('右側顯示路由內容，但不能修改', side, undefined, {
      detail: '畫面註明「這條路由由部署設定檔控制，要改設定檔後重新部署，這裡不能修改。」',
    });

    // 受管路由 fhir-rest
    await s.step(`按「${ROUTE}」開啟編輯`, table.getByRole('button', { name: ROUTE }), 'click');
    const form = p.getByRole('form', { name: `修改路由 ${ROUTE}` });
    await expect(form).toBeVisible();
    await s.step('右側「編輯路由設定」列出路由名稱、API 路徑與上游服務', form, undefined, { zoom: false });
    const sw = form.getByRole('switch', { name: '啟用這條路由' });
    await s.step('「啟用這條路由」開關可停用整條路由', sw, 'click', {
      detail: '關閉並儲存後，外部系統經 Gateway 呼叫 /fhir/projects/… 都會被拒絕。本節只示範開關，不儲存停用。',
    });
    await expect(sw).toHaveAttribute('aria-checked', 'false');
    await s.step('再按一次開關回到啟用', sw, 'click');
    await expect(sw).toHaveAttribute('aria-checked', 'true');

    const methods = form.getByRole('group', { name: '允許的方法' });
    await s.step('在「允許的方法」取消勾選 DELETE', methods.getByRole('checkbox', { name: 'DELETE' }), 'click', {
      detail: '可勾選 GET、HEAD、POST、PUT、PATCH、DELETE。取消的方法外部系統就不能使用，例如不允許 DELETE 時無法刪除 FHIR 資源。至少要保留一個方法。',
    });
    await s.step('「每人每分鐘門檻」改成 150', form.locator('#route-threshold'), { fill: '150' }, {
      detail: '同一使用者在一個專案 60 秒內的 FHIR 請求數超過門檻時，會在「流量監測與告警」建立告警並寄信。',
    });
    await s.step('確認下方提醒後按「儲存路由設定」', form.getByRole('button', { name: '儲存路由設定' }), 'click', {
      detail: '提醒內容：「變更會立即生效，影響全平台所有專案與使用中的服務，請確認後再儲存。」並列出上次修改的人與時間。',
    });
    await expect(p.getByText(`已儲存路由「${ROUTE}」：啟用，方法 GET HEAD POST PUT`)).toBeVisible();
    const row = table.getByRole('row', { name: new RegExp(`^${ROUTE} `) });
    await expect(row).toContainText('150');
    await s.step('上方顯示已儲存，清單的方法與門檻隨即更新', row, undefined, { zoom: false });

    // 改回原設定
    await s.step('示範完改回原設定：重新勾選 DELETE', methods.getByRole('checkbox', { name: 'DELETE' }), 'click');
    await s.step('門檻改回 120', form.locator('#route-threshold'), { fill: '120' });
    await s.step('按「儲存路由設定」', form.getByRole('button', { name: '儲存路由設定' }), 'click');
    await expect(p.getByText(`已儲存路由「${ROUTE}」：啟用，方法 GET HEAD POST PUT DELETE`)).toBeVisible();
    await expect(row).toContainText('GET HEAD POST PUT DELETE');
    await expect(row).toContainText('120');
    await s.step('路由回到 GET HEAD POST PUT DELETE、啟用、門檻 120', row, undefined, { zoom: false });

    s.section(
      '完成後的樣子',
      '「路由清單」的 fhir-rest 顯示目前允許的方法、狀態與告警門檻；儲存後立即生效，外部系統依新的方法限制存取，流量告警依新門檻判斷。每次修改都會記在「稽核與審核」（類別：資料交換，動作 fhir.gateway.route.update）。',
    );
    s.section(
      '常見問題',
      [
        '- 靜態路由（例如 /api/*、/dicomweb/projects/*）不能在這裡改：畫面顯示「這條路由由部署設定檔控制，要改設定檔後重新部署，這裡不能修改。」，請由資訊室修改部署設定。',
        '- 外部系統呼叫 FHIR 介面被拒絕：先確認 fhir-rest 的狀態是「啟用」、所用的方法有勾選，再確認呼叫的帳號是該專案成員。',
        '- 告警太多或太少：調整「每人每分鐘門檻」，範圍 1～100000。門檻影響所有專案。',
        '- 儲存時出現錯誤「methods 至少一個」：允許的方法至少要勾一個；不想開放時改用「啟用這條路由」開關停用。',
      ].join('\n'),
    );
  } finally {
    // 不論成功與否都確認還原（鏡頭外）
    const now = ((await adminApi(p, 'GET', '/api/admin/gateway/routes')).body as Route[]).find((r) => r.id === ROUTE);
    if (!now || now.enabled !== true || now.methods.join(' ') !== ORIGINAL.methods.join(' ') || now.alert_threshold_per_minute !== 120) {
      const r = await adminApi(p, 'PATCH', `/api/admin/gateway/routes/${ROUTE}`, ORIGINAL);
      console.log(`[F3] 已用 API 還原 ${ROUTE}：HTTP ${r.status}`);
    }
  }
  const end = ((await adminApi(p, 'GET', '/api/admin/gateway/routes')).body as Route[]).find((r) => r.id === ROUTE)!;
  expect({ enabled: end.enabled, methods: end.methods, alert_threshold_per_minute: end.alert_threshold_per_minute }).toEqual(ORIGINAL);
  await s.finish();
});
