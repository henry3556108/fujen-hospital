import { expect, test } from '@playwright/test';
import { PRJ_EXCL } from './acc-common-A';
import { MANUAL, computeTabs, openCompute, submitTestJob } from './acc-common-CR3';
import { startScenario } from './kit';
import { before as beforeStart } from './acc-common-CR6';

// 招標九-8：GPU Dashboard 顯示 Project ID、Job ID、Training ID、使用者。鏡頭前在「測試工作」送一件 60 秒示範 GPU 工作
// （ZZ素材_A獨占→獨占池；不是真的訓練），執行中拍 Dashboard。
test('P09-08 GPU Dashboard 對應專案與工作', async ({ browser }) => {
  test.setTimeout(6 * 60_000);
  const s = await startScenario(browser, { id: 'P09-08', title: 'GPU Dashboard 顯示專案、訓練與使用者', role: 'admin01', manual: MANUAL });
  const p = s.page;
  beforeStart(s, { user: 'admin01', admin: true, prep: ['需要專案 ZZ素材_A獨占（GPU 群組 gpu-exclusive；建立方式見九-3「開始前」）。', '獨占池一次只跑一件工作：若九-3 的示範工作還在執行，本節送出的工作會先「等待中」，約 1～2 分鐘後變「執行中」。'] });
  await p.goto('/admin');
  await p.waitForLoadState('networkidle').catch(() => undefined);
  await openCompute(s, '測試工作');
  const a = await submitTestJob(s, PRJ_EXCL, '訓練（GPU）', 60, { detail: '示範工作只占一個 GPU 時間片、執行 60 秒後結束，不是真的模型訓練。獨占池一次只跑一件；若九-3 的工作還在執行，這件先顯示「等待中」，約 1～2 分鐘後變「執行中」，再按下一步的「GPU Dashboard」。' });
  await s.wait('工作開始執行', () => expect(a.row).toContainText('執行中', { timeout: 180_000 }), { manual: false });
  await s.step('按「GPU Dashboard」分頁', computeTabs(p).getByRole('link', { name: 'GPU Dashboard' }), 'click');
  const board = p.getByRole('list', { name: 'GPU Dashboard' });
  const running = p.getByRole('table', { name: '執行中的 GPU 工作' });
  await expect(running.getByRole('cell', { name: String(a.id), exact: true }).first()).toBeVisible({ timeout: 30_000 });
  await expect(board).toContainText(`排程工作 ${a.id}`);
  const summary = (await p.getByLabel('GPU 份數', { exact: true }).innerText()).replace(/\s+/g, ' ').trim();
  console.log(`[P09-08] ${summary}`);
  const slots = (await board.locator('.sch-slot').allInnerTexts()).map((x) => `「${x.trim()}」`).join('');
  await s.step('GPU 卡片列出每一份時間片給誰用：常駐服務或排程工作（工作編號與使用者）', board, undefined, {
    zoom: false,
    detail: `上方「${summary}」。常駐服務（大型語言模型、自動影像標注）不經排程佇列，固定占前 2 份，卡片標「常駐服務：LLM」「常駐服務：自動影像標注」；經排程佇列送出的工作標「排程工作 編號（使用者）」，本例四格依序為${slots}，本示範送出的是工作 ${a.id}。GPU 份數的算法見一-2。`,
  });
  const row = running.locator('tbody tr').filter({ hasText: String(a.id) }).first();
  const txt = (await row.innerText()).replace(/\s+/g, ' ');
  console.log(`[P09-08] ${txt}`);
  await s.step('表格列出 Project ID、Job ID、Training ID、使用者與群組／佇列', running, undefined, {
    zoom: false,
    detail: `每列一件執行中的排程 GPU 工作：節點、GPU 編號、時間片、專案、Project ID、Job ID、Training ID、使用者、群組／佇列（工作進入的 GPU 群組與佇列）、Kubernetes Job 名稱與狀態（常駐服務不列在這張表）。本例：${txt}。示範用的是「測試工作」，沒有對應的訓練紀錄，Training ID 欄沿用工作編號；從「建模管理」送出的模型訓練，Training ID 是訓練紀錄的編號。`,
  });
  await s.finish();
});
