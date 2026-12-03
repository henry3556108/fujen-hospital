import { expect, test } from '@playwright/test';
import { sideNav } from '../e2e-acceptance/helpers';
import { startScenario } from './kit';
import { GW, MANUAL, bearerOf, ensureFhirData, openFhir, withApi } from './acc-common-D';

// 十一-9 流量監測與告警：鏡頭外以 admin01 經 Gateway 在 60 秒內對 ZZ素材_FHIR 送 130 次唯讀查詢（門檻 120，與既有手冊 F2 相同做法），
// 產生一筆告警；畫面看告警紀錄、詳情與通知狀態；再看「系統監控」頁對通知管道的說明。通知設定的實際值見 evidence/11/p11-09_C1.txt。
test('P11-09 流量監測與告警', async ({ browser }) => {
  test.setTimeout(10 * 60_000);
  const pid = await ensureFhirData(browser);
  let codes = '';
  await withApi(browser, 'admin01', async (a) => {
    const auth = await bearerOf(a);
    const count: Record<number, number> = {};
    for (let i = 0; i < 130; i++) {
      const r = await a.page.request.get(`${GW}/fhir/projects/${pid}/Patient?_count=1`, { headers: { Authorization: auth }, failOnStatusCode: false });
      count[r.status()] = (count[r.status()] ?? 0) + 1;
    }
    codes = Object.entries(count).map(([k, v]) => `${v} 次 HTTP ${k}`).join('、');
  });
  console.log(`[P11-09] 模擬查詢：${codes}`);
  const s = await startScenario(browser, { id: 'P11-09', title: '流量監測、告警紀錄與通知設定', role: 'admin01', manual: MANUAL });
  const p = s.page;
  await openFhir(s, p, '流量監測與告警');
  await expect(p.getByRole('heading', { level: 1, name: 'FHIR 流量監測與告警' })).toBeVisible();
  await s.note('「流量監測與告警」頁', { detail: `本例在畫面外以 admin01 於 1 分鐘內查詢 130 次（${codes}），門檻為每人每分鐘 120 次。` });
  const table = p.getByRole('table', { name: '流量告警' });
  await expect(table.getByRole('button', { name: /的告警詳情$/ }).first()).toBeVisible({ timeout: 60_000 });
  await s.step('「告警紀錄」列出超過門檻的使用者', table, undefined, { zoom: false, detail: '每筆列出時間、使用者、60 秒內請求數、門檻與通知狀態。' });
  await s.step('按告警右側的箭頭看詳情', table.getByRole('button', { name: /的告警詳情$/ }).first(), 'click');
  await expect(p.getByText('流量告警詳情')).toBeVisible();
  const panel = p.getByRole('complementary').filter({ hasText: '流量告警詳情' });
  const detailText = (await panel.innerText().catch(() => '')).replace(/\s+/g, ' ');
  console.log(`[P11-09] 詳情：${detailText}`);
  await s.note('「流量告警詳情」顯示請求數、門檻與通知狀態', { detail: `畫面文字：${detailText}` });
  const unsent = p.getByText(/「未寄出」表示平台尚未設定寄信伺服器/);
  if (await unsent.count()) await s.step('頁面說明「未寄出」的意義', unsent.first(), undefined, { detail: `畫面文字：${(await unsent.first().innerText()).trim()}` });
  await p.keyboard.press('Escape');
  await s.step('門檻設定在「調整告警門檻」', p.getByRole('link', { name: '調整告警門檻' }), undefined, { detail: '連到「API Gateway 路由」分頁的 fhir-rest「每人每分鐘門檻」。' });

  // 通知管道
  await p.goto('/admin');
  await p.waitForLoadState('networkidle').catch(() => undefined);
  await s.step('按左側選單的「系統監控」', sideNav(p).getByRole('link', { name: '系統監控', exact: true }), 'click');
  const note = p.getByText(/通知管道在 Alertmanager 設定/);
  await expect(note).toBeVisible();
  await note.scrollIntoViewIfNeeded();
  await s.step('頁面說明通知管道在 Alertmanager 設定', note, undefined, { detail: `畫面文字：${(await note.innerText()).trim()}` });
  await s.finish();
});
