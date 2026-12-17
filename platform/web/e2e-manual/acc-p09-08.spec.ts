import { expect, test } from '@playwright/test';
import { PRJ_EXCL } from './acc-common-A';
import { MANUAL, computeTabs, openCompute, submitTestJob } from './acc-common-CR3';
import { startScenario } from './kit';
import { before as beforeStart } from './acc-common-CR6';

// 招標九-8：GPU Dashboard 顯示 Project ID、Job ID、Training ID、使用者。鏡頭前在「測試工作」送一件 60 秒示範 GPU 工作
// （ZZ素材_A獨占→獨佔池的區塊；不是真的訓練），執行中拍 Dashboard。
test('P09-08 GPU Dashboard 對應專案與工作', async ({ browser }) => {
  test.setTimeout(6 * 60_000);
  const s = await startScenario(browser, { id: 'P09-08', title: 'GPU Dashboard 顯示專案、訓練與使用者', role: 'admin01', manual: MANUAL });
  const p = s.page;
  beforeStart(s, { user: 'admin01', admin: true, prep: ['需要專案 ZZ素材_A獨占（GPU 群組 gpu-exclusive；建立方式見九-3「開始前」）。', '獨佔池有 2 個區塊，一件工作占 1 塊；兩塊都在使用中時，本節送出的工作會先「等待中」，等有區塊空出來才變「執行中」。'] });
  await p.goto('/admin');
  await p.waitForLoadState('networkidle').catch(() => undefined);
  await openCompute(s, '測試工作');
  const a = await submitTestJob(s, PRJ_EXCL, '訓練（GPU）', 60, { detail: '示範工作執行 60 秒後結束，不是真的模型訓練，占獨佔池的 1 個區塊。兩個獨佔區塊都在使用中時，這件先顯示「等待中」，有區塊空出來才變「執行中」，再按下一步的「GPU Dashboard」。' });
  await s.wait('工作開始執行', () => expect(a.row).toContainText('執行中', { timeout: 180_000 }), { manual: false });
  await s.step('按「GPU Dashboard」分頁', computeTabs(p).getByRole('link', { name: 'GPU Dashboard' }), 'click');
  const board = p.getByRole('list', { name: 'GPU Dashboard' });
  const running = p.getByRole('table', { name: '執行中的 GPU 工作' });
  await expect(running.getByRole('cell', { name: String(a.id), exact: true }).first()).toBeVisible({ timeout: 30_000 });
  await expect(board).toContainText(`排程工作 ${a.id}`);
  const summary = (await p.getByLabel('GPU 實體卡與區塊', { exact: true }).innerText()).replace(/\s+/g, ' ').trim();
  console.log(`[P09-08] ${summary}`);
  const slots = (await board.locator('.sch-slot').allInnerTexts()).map((x) => `「${x.replace(/\s+/g, ' ').trim()}」`).join('');
  console.log(`[P09-08] 區塊：${slots}`);
  await s.step('GPU 卡片列出每個區塊給誰用：號碼牌、工作編號、使用者與 VRAM', board, undefined, {
    zoom: false,
    detail: `上方「${summary}」。卡片的區塊依序為${slots}。經排程佇列送出的工作標「#號碼牌 排程工作 編號（使用者，VRAM）」，本示範送出的是工作 ${a.id}；共享區塊另列常駐服務（LLM、自動影像標注）保留的 VRAM，常駐服務不經排程佇列。`,
  });
  const row = running.locator('tbody tr').filter({ hasText: String(a.id) }).first();
  const txt = (await row.innerText()).replace(/\s+/g, ' ');
  console.log(`[P09-08] ${txt}`);
  await s.step('表格列出區塊、Project ID、Job ID、Training ID、使用者與 VRAM', running, undefined, {
    zoom: false,
    detail: `每列一件執行中的排程 GPU 工作（用到幾個區塊就幾列）：節點、GPU 編號、區塊、專案、Project ID、Job ID、Training ID、使用者、群組／佇列（工作進入的 GPU 群組與佇列）、VRAM（宣告）、Kubernetes Job 名稱與狀態（常駐服務不列在這張表）。本例：${txt}。示範用的是「測試工作」，沒有對應的訓練紀錄，Training ID 欄沿用工作編號；從「建模管理」送出的模型訓練，Training ID 是訓練紀錄的編號。`,
  });
  await s.finish();
});
