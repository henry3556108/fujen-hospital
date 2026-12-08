import { expect, test } from '@playwright/test';
import { sideNav } from '../e2e-acceptance/helpers';
import { GRAFANA, GRAFANA_PW } from './acc-common-A';
import { DASH_NOTE, MANUAL } from './acc-common-CR3';
import { startScenario } from './kit';
import { before as beforeStart } from './acc-common-CR6';
import { filled } from './acc-common-C2';

// 招標十-2：網頁式圖形介面即時監控 Kubernetes 資源：平台「系統監控」頁、Grafana「平台叢集總覽」的記憶體與 GPU 面板。只看不改。
test('P10-02 系統監控與 Grafana 儀表板', async ({ browser }) => {
  test.setTimeout(6 * 60_000);
  expect(GRAFANA_PW, '請以環境變數 GRAFANA_PASSWORD 帶入 Grafana 密碼').not.toBe('');
  const s = await startScenario(browser, { id: 'P10-02', title: '以網頁監控叢集資源', role: 'admin01', manual: MANUAL });
  const p = s.page;
  beforeStart(s, { user: 'admin01', admin: true, prep: ['Grafana 用自己的管理帳號登入（不是平台帳號）。帳密由資訊人員在平台主機查詢後提供：帳號 `kubectl -n monitoring get secret grafana-admin -o jsonpath=\'{.data.user}\' | base64 -d`，密碼把指令中的 user 換成 password。'] });
  await p.goto('/admin');
  await p.waitForLoadState('networkidle').catch(() => undefined);
  await s.step('按左側選單「系統監控」', sideNav(p).getByRole('link', { name: '系統監控', exact: true }), 'click', { detail: DASH_NOTE });
  await expect(p.getByRole('heading', { level: 1, name: '系統監控' })).toBeVisible();
  const tiles = p.locator('[aria-label="叢集狀態"]');
  await expect(tiles).toContainText('常駐服務占用', { timeout: 20_000 });
  const tileText = (await tiles.locator('> *').allInnerTexts()).map((x) => x.replace(/\s+/g, ' ').trim());
  console.log(`[P10-02] 叢集狀態：${tileText.join('、')}`);
  await s.step('第一排：就緒節點、GPU 總份數、常駐服務占用、排程工作使用中、可用份數', tiles, undefined, {
    zoom: false,
    detail: `畫面數字：${tileText.join('、')}。1 張實體 GPU 以時間片切成 4 份；大型語言模型（Ollama）與自動影像標注（MONAI Label）兩個常駐服務各占 1 份、不經排程佇列；其餘份數給排程工作。與「GPU／CPU 伺服器管理」的節點頁、GPU Dashboard、管理後台 Dashboard 同一個算法（見一-2）。`,
  });
  await s.note('「系統監控」頁：叢集狀態、告警分類與監控工具');
  const tools = p.getByRole('list', { name: '監控工具' });
  await tools.scrollIntoViewIfNeeded();
  await s.step('「監控工具」卡列出 Grafana 等工具與網址', tools, undefined, { zoom: false, detail: '各工具按「開啟」在新分頁開啟，以各工具自己的帳號登入。' });
  const all = p.getByRole('link', { name: '在 Grafana 瀏覽所有儀表板（開新分頁）' });
  await all.evaluate((a) => a.removeAttribute('target')); // 錄影維持同一個分頁（實際使用時開新分頁）
  await s.step('「預設儀表板」按「在 Grafana 瀏覽所有儀表板」', all, 'click', { detail: '在新分頁開啟 Grafana；尚未登入 Grafana 時先出現 Grafana 登入頁。' });
  await expect(p.locator('input[name="user"]')).toBeVisible({ timeout: 30_000 });
  await filled(s, '輸入 Grafana 帳號', p.locator('input[name="user"]'), 'admin');
  // 密碼先在鏡頭外填入，截圖時欄位以圓點顯示（不是空白）
  await p.locator('input[name="password"]').fill(GRAFANA_PW);
  await s.step('輸入 Grafana 密碼（以圓點顯示）', p.locator('input[name="password"]'));
  await s.step('按「Log in」', p.getByRole('button', { name: /^Log in$/ }), 'click');
  await expect(p).not.toHaveURL(/\/login/, { timeout: 20_000 });
  await p.waitForTimeout(3000);
  await s.step('在 Dashboards 按資料夾「平台」', p.getByRole('link', { name: '平台', exact: true }).first(), 'click');
  await p.waitForTimeout(1500);
  await s.step('按「平台叢集總覽」', p.getByRole('link', { name: '平台叢集總覽' }).first(), 'click');
  await p.waitForTimeout(8000);
  await expect(p.getByText('各節點記憶體使用').first()).toBeVisible({ timeout: 30_000 });
  await s.note('「平台叢集總覽」：CPU、記憶體與 GPU 的即時圖表');
  const panel = (t: string) =>
    p.getByTestId(`data-testid Panel header ${t}`).or(p.locator('section').filter({ has: p.getByRole('heading', { name: t, exact: true }) })).first();
  const shots: [string, string, string?][] = [
    ['各節點池 CPU 使用（核）', '「各節點池 CPU 使用（核）」'],
    ['各節點記憶體使用', '「各節點記憶體使用」：每個節點的記憶體用量'],
    ['各服務記憶體使用', '「各服務記憶體使用」：平台各服務的記憶體用量'],
    ['GPU 份數：已配置／總共', '「GPU 份數：已配置／總共」', '1 張實體 GPU 以時間片切成 4 份；「已配置」＝常駐服務（大型語言模型、自動影像標注各 1 份）＋排程工作使用中，與平台「系統監控」第一排的「常駐服務占用」加「排程工作使用中」相同（見一-2）。'],
    ['GPU 使用率（%）', '「GPU 使用率（%）」'],
    ['GPU 顯示記憶體使用', '「GPU 顯示記憶體使用」'],
    ['GPU 溫度（°C）', '「GPU 溫度（°C）」'],
    ['GPU 功耗（W）', '「GPU 功耗（W）」'],
  ];
  for (const [t, cap, detail] of shots) {
    const el = panel(t);
    await el.scrollIntoViewIfNeeded();
    await p.waitForTimeout(2500); // 等圖表載入
    await s.step(cap, el, undefined, { zoom: false, detail });
  }
  await s.finish();
});
