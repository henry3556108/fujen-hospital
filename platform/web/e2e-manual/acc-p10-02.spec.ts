import './acc-env-G5'; // 先帶入 Grafana 密碼（acc-common-A 載入時就讀）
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
  await expect(tiles).toContainText('常駐服務保留', { timeout: 20_000 });
  const tileText = (await tiles.locator('> *').allInnerTexts()).map((x) => x.replace(/\s+/g, ' ').trim());
  console.log(`[P10-02] 叢集狀態：${tileText.join('、')}`);
  await s.step('第一排：就緒節點、實體 GPU、獨佔區塊、共享池 VRAM、常駐保留', tiles, undefined, {
    zoom: false,
    detail: `畫面數字：${tileText.join('、')}。驗收模式下 1 張實體 GPU 切成 3 個區塊：獨佔池 2 塊（一件工作占 1 塊）、共享池 1 塊（依宣告的 VRAM 放行）；大型語言模型（Ollama）與自動影像標注（MONAI Label）兩個常駐服務從共享池保留 VRAM，不經排程佇列。與「GPU／CPU 伺服器管理」的節點頁、GPU Dashboard 同一份資料。`,
  });
  const svc = p.locator('section, .ui-card').filter({ has: p.getByText('服務狀態', { exact: true }) }).last();
  await expect(svc).toBeVisible({ timeout: 20_000 });
  await svc.scrollIntoViewIfNeeded();
  const svcHead = (await svc.innerText()).split('\n').slice(0, 2).join(' ').replace(/\s+/g, ' ');
  console.log(`[P10-02] 服務狀態：${svcHead}`);
  await s.step('「服務狀態」卡：平台各服務是否正常', svc, undefined, { zoom: false, detail: `卡片右上角顯示正常的服務數，每 15 秒更新（本例「${svcHead}」）。` });
  const act = p.locator('section, .ui-card').filter({ has: p.getByText('目前的告警', { exact: true }) }).last();
  await act.scrollIntoViewIfNeeded();
  await s.step('「目前的告警」卡：觸發中的告警', act, undefined, { zoom: false, detail: '讀自 Alertmanager，告警解除後自動移除；沒有告警時顯示「目前沒有觸發中的告警」。告警的分類與通知見十-4。' });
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
  await expect(p.getByText('GPU 使用率（%）').first()).toBeVisible({ timeout: 30_000 });
  await s.note('「平台叢集總覽」：第一屏是 GPU 使用率、顯示記憶體與功耗', { detail: '往下依序是獨佔區塊、共享池 VRAM、共享池同時執行，以及 CPU、記憶體等即時圖表。' });
  const panel = (t: string) =>
    p.getByTestId(`data-testid Panel header ${t}`).or(p.locator('section').filter({ has: p.getByRole('heading', { name: t, exact: true }) })).first();
  const shots: [string, string, string?][] = [
    ['GPU 使用率（%）', '「GPU 使用率（%）」'],
    ['GPU 顯示記憶體使用', '「GPU 顯示記憶體使用」'],
    ['GPU 功耗（W）', '「GPU 功耗（W）」', '主機功耗上限設在 350 W。'],
    ['獨佔區塊：使用中／總共', '「獨佔區塊：使用中／總共」', '獨佔池的區塊數與使用中的塊數，與平台「系統監控」第一排的「獨佔區塊使用中」相同。'],
    ['共享池 VRAM：已配置／任務上限', '「共享池 VRAM：已配置／任務上限」', '共享池工作宣告的 VRAM 合計與任務上限（已扣常駐服務保留）。'],
    ['共享池同時執行：件數／上限', '「共享池同時執行：件數／上限」'],
    ['各節點池 CPU 使用（核）', '「各節點池 CPU 使用（核）」'],
    ['GPU 溫度（°C）', '「GPU 溫度（°C）」'],
    ['各節點記憶體使用', '「各節點記憶體使用」：每個節點的記憶體用量'],
    ['各服務記憶體使用', '「各服務記憶體使用」：平台各服務的記憶體用量'],
    ['執行中的 GPU 工作（依 Job 標籤）', '「執行中的 GPU 工作（依 Job 標籤）」', '依工作的專案、工作編號標籤列出正在使用 GPU 的排程工作；沒有工作時是空的。'],
  ];
  for (const [t, cap, detail] of shots) {
    const el = panel(t);
    await el.scrollIntoViewIfNeeded();
    await p.waitForTimeout(2500); // 等圖表載入
    await s.step(cap, el, undefined, { zoom: false, detail });
  }
  await s.finish();
});
