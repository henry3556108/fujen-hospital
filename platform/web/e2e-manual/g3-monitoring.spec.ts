import { expect, test } from '@playwright/test';
import { sideNav } from '../e2e-acceptance/helpers';
import { startScenario } from './kit';

// G3 看系統狀態、處理告警（admin01）：系統監控頁 → Grafana 平台叢集總覽 → Grafana「Alert rules」看 Prometheus 告警規則。
// 只看不觸發告警（平台介面沒有「測試告警」功能）。監控工具在新分頁開啟，錄影時改在同一分頁開，畫面相同。
// 正式機只對外開放 Grafana；Prometheus、Alertmanager 只在叢集內（系統監控頁標示「僅限資訊室於叢集內存取」、沒有「開啟」），
// Mailpit 只有開發環境有、正式機不列出。所以告警規則改在 Grafana 裡看（資料來源 Prometheus），Alertmanager 的分類、抑制與通知設定以文字說明。
// Grafana 密碼由執行者以環境變數 GRAFANA_PASSWORD 帶入（從 monitoring/grafana-admin 取出，不落地）。
const GRAFANA_PW = process.env.GRAFANA_PASSWORD || '';

test('G3 看系統狀態、處理告警', async ({ browser }) => {
  test.setTimeout(8 * 60_000);
  expect(GRAFANA_PW, '請以環境變數 GRAFANA_PASSWORD 帶入 Grafana 密碼').not.toBe('');
  const s = await startScenario(browser, { id: 'G3', title: '看系統狀態、處理告警', role: 'admin01', manual: '01-系統管理者' });
  const p = s.page;
  s.section('目的', '每天確認平台是否正常：看節點、GPU、CPU、記憶體狀態；收到告警時知道是什麼問題、從哪裡處理。');
  s.section(
    '開始前準備',
    [
      '- 使用系統管理者帳號登入。',
      '- Grafana 有自己的帳號，與平台帳號分開（帳號向資訊室取得）。',
      '- Prometheus、Alertmanager 在系統監控頁標示「僅限資訊室於叢集內存取」，沒有對外網址；告警規則改在 Grafana 查看，Alertmanager 設定由資訊室在叢集內操作。',
    ].join('\n'),
  );

  await p.goto('/admin');
  await p.waitForLoadState('networkidle').catch(() => undefined);
  await s.step('按左側選單的「系統監控」', sideNav(p).getByRole('link', { name: '系統監控', exact: true }), 'click');
  await expect(p.getByRole('heading', { level: 1, name: '系統監控' })).toBeVisible();
  const tiles = p.locator('[aria-label="叢集狀態"]');
  await expect(tiles).toBeVisible();
  await s.step('上方顯示就緒節點、執行中 GPU 工作與可排程 GPU 份數', tiles, undefined, {
    zoom: false,
    detail: '點「就緒節點」可到「GPU／CPU 伺服器管理」的「節點」分頁；點「執行中 GPU 工作」可到「GPU Dashboard」。',
  });
  const tools = p.getByRole('list', { name: '監控工具' });
  const prom = tools.getByRole('listitem').filter({ hasText: 'Prometheus' });
  await expect(prom).toContainText('僅限資訊室於叢集內存取');
  await expect(tools).not.toContainText('Mailpit');
  await s.step('「監控工具」列出三個工具與存取方式', tools, undefined, {
    zoom: false,
    detail: 'Grafana 按「開啟」在新分頁開啟，需使用 Grafana 自己的帳號登入，日常查看以 Grafana 為主。Prometheus、Alertmanager 標示「僅限資訊室於叢集內存取」、沒有「開啟」按鈕：告警規則可在 Grafana 查看（見下方步驟），告警分類、抑制與通知設定由資訊室在叢集內操作。',
  });

  // Grafana
  const gLink = tools.getByRole('link', { name: /^Grafana/ });
  const GRAFANA = String(await gLink.getAttribute('href')).replace(/\/$/, '');
  await s.step('在「Grafana」按「開啟」', gLink, undefined);
  await p.goto(GRAFANA);
  await p.waitForLoadState('load');
  if (/\/login/.test(p.url())) {
    await s.step('輸入 Grafana 帳號', p.locator('input[name="user"]'), { fill: 'admin' });
    await s.step('輸入 Grafana 密碼', p.locator('input[name="password"]'), { fill: GRAFANA_PW });
    await s.step('按「Log in」', p.getByRole('button', { name: /^Log in$/ }), 'click');
    await p.getByRole('button', { name: /^Skip$/ }).click({ timeout: 3000 }).catch(() => undefined);
    await expect(p).not.toHaveURL(/\/login/);
  }
  await p.goto(`${GRAFANA}/dashboards`);
  await p.waitForLoadState('load');
  await s.step('在 Dashboards 按資料夾「平台」', p.getByRole('link', { name: '平台', exact: true }).first(), 'click');
  await s.step('按「平台叢集總覽」', p.getByRole('link', { name: '平台叢集總覽' }).first(), 'click');
  await p.waitForTimeout(5000);
  await s.note('儀表板顯示各節點池 CPU、GPU 使用', {
    detail: '右上角可調整時間範圍與自動更新頻率；按「Edit」可新增圖表、選資料來源與圖表類型。',
    hold: 1500,
  });

  // 告警規則（在 Grafana 看 Prometheus 的規則）
  await p.goto(`${GRAFANA}/alerting/list`);
  await p.waitForLoadState('load');
  await p.waitForTimeout(4000);
  await s.note('Grafana「Alert rules」列出告警規則', {
    detail: '從 Grafana 左側選單「Alerting」→「Alert rules」進入。上方「Grafana-managed」是 Grafana 自建的規則（目前沒有）；平台的規則在下方資料來源「Prometheus」底下。',
    hold: 1000,
  });
  const grp = p.getByText('platform', { exact: true }).last();
  await grp.scrollIntoViewIfNeeded();
  await s.step('在「Prometheus」底下按「platform」展開規則', grp, 'click');
  await p.waitForTimeout(2000);
  await p.mouse.wheel(0, 400);
  await p.waitForTimeout(1000);
  await s.note('列出平台的告警規則與目前狀態', {
    detail: '平台規則有 PlatformJobFailed（平台工作失敗）、NodeNotReady（節點失聯）、HighPodCpu（Pod CPU 使用率過高），每條顯示目前是正常（Normal）、等待中（Pending）或觸發中（Firing）。',
    hold: 1500,
  });

  s.section(
    '完成後的樣子',
    '平台「系統監控」頁可以看到節點與 GPU 狀態；Grafana 儀表板顯示 CPU、記憶體、GPU 的即時曲線；告警規則觸發時由 Alertmanager 依類別分組，並依設定寄出通知信（目前通知信的限制見附錄二）。',
  );
  s.section(
    '常見問題',
    [
      '- Prometheus、Alertmanager 沒有「開啟」按鈕、只顯示「僅限資訊室於叢集內存取」：這兩個工具只在叢集內，沒有對外網址。要看告警規則請用 Grafana「Alerting › Alert rules」；要調整告警或暫停通知（Silence）請洽資訊室。',
      '- 按監控工具後要求登入：工具使用自己的帳號，與平台帳號分開（頁面註明「在新分頁開啟，需使用各工具自己的帳號登入」）。',
      '- 告警分三類送出：工作失敗（job-failure）、資源異常（resource）、節點失聯（node）。同一告警 4 小時內不重複寄信；節點失聯時，同一節點的一般警告會被抑制，避免信件過多。這些設定在 Alertmanager，修改請由資訊室依維運文件進行。',
      '- 收到「工作失敗」類告警：到「GPU／CPU 伺服器管理」的「GPU Dashboard」或「Dashboard」的「失敗工作」查看是哪個專案、哪件工作。',
      '- 收到「節點失聯」類告警：到「GPU／CPU 伺服器管理」的「節點」分頁看哪個節點不是「就緒」，通知資訊室檢查伺服器。',
      '- 平台介面沒有「測試告警」按鈕；要測試通知管道請由資訊室依維運文件操作。',
    ].join('\n'),
  );
  await s.finish();
});
