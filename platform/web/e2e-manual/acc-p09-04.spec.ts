import { expect, test } from '@playwright/test';
import { PRJ_EXCL } from './acc-common-A';
import { MANUAL, computeTabs, openCompute, submitTestJob } from './acc-common-CR3';
import { startScenario } from './kit';
import { before as beforeStart } from './acc-common-CR6';

// 招標九-4（C-01-5 路由測試 5 次）：「測試工作」送一件資料清洗（CPU）示範工作 →「節點」分頁「工作負載路由檢查」按「重新檢查」共 5 次。
// 只讀檢查，不改設定。單節點：宣告 cpu-web 的網頁功能由導向政策導到主機的池（gpu-shared）。
test('P09-04 網頁功能與資料清洗的路由檢查', async ({ browser }) => {
  test.setTimeout(8 * 60_000);
  const s = await startScenario(browser, { id: 'P09-04', title: '網頁功能與資料清洗的負載分配與路由檢查', role: 'admin01', manual: MANUAL });
  const p = s.page;
  beforeStart(s, { user: 'admin01', admin: true, prep: ['需要專案 ZZ素材_A獨占（建立方式見九-3「開始前」）。', '本節只讀檢查，不改任何設定；「補充」段的 kubectl 指令給資訊人員在平台主機執行。'] });
  await p.goto('/admin');
  await p.waitForLoadState('networkidle').catch(() => undefined);
  s.section('說明', '網頁功能（平台各服務）宣告在 cpu-web 池，資料清洗工作經 Kueue 佇列 cpu-data 宣告在 cpu-data 池，GPU 工作在 gpu-exclusive／gpu-shared 池。「工作負載路由檢查」列出每個工作負載應去的池、Pod 實際要求的池與所在節點，只讀，不改任何設定。');
  await openCompute(s, '測試工作');
  const job = await submitTestJob(s, PRJ_EXCL, '資料清洗（CPU）', 150, { detail: '資料清洗工作不使用 GPU，進入 CPU 資料處理佇列（cpu-data）。示範工作執行 150 秒後結束。' });
  await expect(job.row).toContainText('cpu-data');
  await s.wait('工作開始執行', () => expect(job.row).toContainText('執行中', { timeout: 180_000 }), { manual: false });
  await s.step('資料清洗工作進入「cpu-data」佇列，狀態「執行中」', job.row, undefined, { zoom: false });
  await s.step('按「節點」分頁', computeTabs(p).getByRole('link', { name: '節點', exact: true }), 'click');
  const table = p.getByRole('table', { name: '工作負載路由檢查' });
  await expect(table).toBeVisible({ timeout: 30_000 });
  const summary = p.locator('p').filter({ hasText: /第 \d+ 次檢查/ });
  const btn = p.getByRole('button', { name: '重新檢查' });
  const results: string[] = [];
  for (let n = 1; n <= 5; n++) {
    if (n > 1) {
      await s.step(`按「重新檢查」（第 ${n} 次）`, btn, 'click');
    }
    await expect(summary).toContainText(`第 ${n} 次檢查：`, { timeout: 20_000 });
    await expect(btn).toBeEnabled();
    const t = (await summary.innerText()).replace(/\s+/g, ' ');
    const r = /第 \d+ 次檢查：.*$/.exec(t)?.[0] ?? t;
    results.push(r);
    console.log(`[P09-04] ${r}`);
    await s.step(`第 ${n} 次檢查結果`, summary, undefined, { detail: n === 1 ? `畫面文字：${r}（例如；筆數依當時服務副本數與工作數而變，重點是每一類都是「N／N 符合」）` : `畫面文字：${r}` });
  }
  await table.scrollIntoViewIfNeeded();
  const webRow = table.locator('tbody tr').filter({ hasText: '網頁功能' }).filter({ has: p.getByRole('rowheader', { name: 'web', exact: true }) }).first();
  await webRow.scrollIntoViewIfNeeded();
  await s.step('網頁功能（web）：應去 cpu-web，結果「符合」', webRow, undefined, {
    zoom: false,
    detail: `列內容：${(await webRow.innerText()).replace(/\s+/g, ' ')}。目前只有一台主機（MAIES，池 gpu-shared），宣告 cpu-web 的網頁功能由單節點導向政策導到主機所在的池，說明欄顯示「單節點導向」；加入 CPU 伺服器並貼上 cpu-web／cpu-data 標籤後，同一份宣告會讓工作負載排到對應的伺服器。`,
  });
  const webNames = (await table.locator('tbody tr').filter({ hasText: '網頁功能' }).getByRole('rowheader').allInnerTexts()).map((x) => x.trim());
  const platRows = table.locator('tbody tr').filter({ hasText: '平台基礎服務' });
  const platNames = (await platRows.getByRole('rowheader').allInnerTexts()).map((x) => x.trim());
  console.log(`[P09-04] 網頁功能：${webNames.join('、')}；平台基礎服務：${platNames.join('、')}`);
  expect(platNames.length).toBeGreaterThan(0);
  await platRows.first().scrollIntoViewIfNeeded();
  await s.step('「平台基礎服務」：資料庫、物件儲存、身分驗證等背後的服務', platRows.first(), undefined, {
    zoom: false,
    detail: `「網頁功能」只列使用者直接操作的服務：${[...new Set(webNames)].join('、')}；「平台基礎服務」列背後的服務：${[...new Set(platNames)].join('、')}（服務有多個副本時同名會出現多列，本例共 ${platNames.length} 列）。每列同樣列出應去的池、Pod 要求的池、所在節點與結果。`,
  });
  const jobRow = table.locator('tbody tr').filter({ hasText: '資料清洗' }).filter({ hasText: 'cpu-data' }).first();
  await jobRow.scrollIntoViewIfNeeded();
  const jr = (await jobRow.innerText()).replace(/\s+/g, ' ');
  console.log(`[P09-04] 資料清洗列：${jr}`);
  await s.step('資料清洗工作：應去 cpu-data，列出所在節點', jobRow, undefined, {
    zoom: false,
    detail: `列內容：${jr}。工作 ${job.id} 宣告池 cpu-data、進入佇列 cpu-data；目前只有一台主機，由單節點導向政策導到主機所在的池，在 maies 上執行。`,
  });
  s.section('檢查結果', `5 次檢查：\n\n${results.map((r) => `- ${r}`).join('\n')}`);
  await s.finish();
});
