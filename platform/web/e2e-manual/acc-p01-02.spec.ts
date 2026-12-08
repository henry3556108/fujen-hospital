import { expect, test } from '@playwright/test';
import { sideNav } from '../e2e-acceptance/helpers';
import { MANUAL } from './acc-common-A';
import { before } from './acc-common-A1R6';
import { startScenario } from './kit';

// 招標一-2：GUI 顯示伺服器的 CPU 與 GPU 資源（20261206j 起節點頁有 CPU／記憶體）。節點清單與 GPU Dashboard（第四輪：統一 GPU 份數說法）。只看不改。
test('P01-02 節點與 GPU 資源', async ({ browser }) => {
  test.setTimeout(5 * 60_000);
  const s = await startScenario(browser, { id: 'P01-02', title: '以網頁查看伺服器與 GPU 資源', role: 'admin01', manual: MANUAL });
  const p = s.page;
  before(s, [
    '以 **admin01** 登入，進入管理後台（登入後若停在某個專案的首頁，按左側選單下方「管理後台」）。',
    '只查看，不修改設定；不需要範例檔。',
  ]);
  await p.goto('/admin');
  await p.waitForLoadState('networkidle').catch(() => undefined);
  s.section('說明', '平台可納管多台 GPU／CPU 伺服器（新增方式見下方與九-5）；依契約附件冊 C-01 第 6 項，甲方未提供第二節點者以節點納管設定儲存後重新載入一致率 100% 為準，目前環境由甲方提供一台 GPU 伺服器（MAIES），同時負責網頁、資料處理與 GPU 運算。');
  s.section('GPU 份數說明（本手冊各節同一說法）', [
    '本機有 1 張實體 GPU（NVIDIA RTX PRO 6000 Blackwell），以時間片（time-slicing）切成 4 份，平台各頁面一律以「總份數 4＝常駐服務 2＋排程工作使用中＋可用」表示：\n',
    '- 常駐服務 2 份：大型語言模型（LLM，Ollama）與自動影像標注（MONAI Label）兩個服務一直在執行，各固定占 1 份，不經排程佇列。畫面上標「常駐服務：LLM」「常駐服務：自動影像標注」。',
    '- 排程工作 2 份：訓練、推論等經排程佇列送出的工作使用其餘 2 份；GPU 群組 gpu-exclusive（獨占）與 gpu-shared（共享）各 1 份。沒有工作時這 2 格標「可用」，有工作時改標工作編號與送出帳號，例如「排程工作 231（admin01）」（見二-4）。',
    '- 同一說法出現在：「GPU／CPU 伺服器管理」的「節點」分頁（上方摘要卡片與節點列表）與「GPU Dashboard」分頁、「系統監控」第一排、管理後台首頁「系統狀態」的「GPU 份數」。其他小節提到 GPU 份數時，均依本說明。',
  ].join('\n'));
  await s.step('按左側選單「GPU／CPU 伺服器管理」', sideNav(p).getByRole('link', { name: 'GPU／CPU 伺服器管理', exact: true }), 'click');
  const tabs = p.getByRole('navigation', { name: 'GPU／CPU 伺服器管理分頁' });
  await s.step('按「節點」分頁', tabs.getByRole('link', { name: '節點', exact: true }), 'click');
  await expect(p.getByRole('table', { name: '叢集節點列表' })).toBeVisible();
  const sum = p.getByRole('list', { name: '叢集摘要' });
  await expect(sum).toContainText('常駐服務占用');
  await p.waitForTimeout(1500);
  const sumText = (await sum.innerText()).replace(/\s+/g, ' ');
  console.log(`[P01-02] 叢集摘要：${sumText}`);
  await s.step('上方摘要卡片顯示節點數、就緒節點、實體 GPU、GPU 總份數、常駐服務占用、排程工作使用中與可用份數', sum, undefined, {
    zoom: false,
    detail: '實體 GPU 1 張；「GPU 總份數」4＝「常駐服務占用」2＋「排程工作使用中」＋「可用份數」（見本節「GPU 份數說明」）。',
  });
  const cpuTile = sum.locator('li').filter({ hasText: 'CPU 使用中／核心數' });
  const memTile = sum.locator('li').filter({ hasText: '記憶體使用中／總量' });
  await expect(cpuTile).toContainText('核');
  const cpuText = (await cpuTile.innerText()).replace(/\s+/g, ' ').replace('CPU 使用中／核心數 ', '');
  const memText = (await memTile.innerText()).replace(/\s+/g, ' ').replace('記憶體使用中／總量 ', '');
  console.log(`[P01-02] CPU：${cpuText}；記憶體：${memText}`);
  await s.step('摘要卡片「CPU 使用中／核心數」「記憶體使用中／總量」顯示全部節點的 CPU 與記憶體', cpuTile, undefined, {
    detail: `本例 CPU ${cpuText}、記憶體 ${memText}（MAIES 共 28 核、251 GB）。總量讀自各節點的規格，使用中為即時用量（每幾十秒更新，來自 Kubernetes 的 metrics-server），按右上「重新整理」更新。`,
  });
  const nodeTable = p.getByRole('table', { name: '叢集節點列表' });
  await s.step('「叢集節點」列出節點、節點池、用途、狀態、GPU 份數與 CPU、記憶體', nodeTable, undefined, {
    zoom: false,
    detail: '節點清單直接讀取 Kubernetes 叢集，不需另外設定。每個節點列出實體 GPU、總份數、常駐服務、排程工作使用中與可用份數（算法與上方摘要相同），最後兩欄是這台伺服器的「CPU（使用中／核心）」與「記憶體（使用中／總量）」。之後加入 CPU 資料處理伺服器時，表格多一列，GPU 欄為 0、CPU 與記憶體欄顯示該伺服器的資源。',
  });
  await s.step('「節點納管設定」列出每台伺服器的用途、所屬池與備註', p.getByRole('table', { name: '節點納管設定列表' }), undefined, {
    zoom: false,
    detail: '「節點納管設定」在「叢集節點」表下方、「工作負載路由檢查」上方。用途（GPU 運算或 CPU 資料處理）與所屬池可按「編輯」修改，存在平台資料庫（操作見九-5）。',
  });
  await s.step('按「GPU Dashboard」分頁', tabs.getByRole('link', { name: 'GPU Dashboard' }), 'click');
  const share = p.getByLabel('GPU 份數', { exact: true });
  await expect(share).toContainText('總份數');
  console.log(`[P01-02] GPU 份數：${(await share.innerText()).replace(/\s+/g, ' ')}`);
  await s.step('上方「GPU 份數」：總份數、常駐服務、排程工作使用中與可用', share, undefined, {
    detail: '與「節點」分頁、系統監控、管理後台首頁同一算法。',
  });
  const grid = p.getByRole('list', { name: 'GPU Dashboard' }).locator(':scope > li').first();
  await expect(grid).toContainText('常駐服務：LLM');
  const title = (await grid.locator('.sch-gpu__title').innerText()).trim();
  const nodeLine = (await grid.locator('.sch-gpu__node').innerText()).replace(/\s+/g, ' ').trim();
  console.log(`[P01-02] 卡片：${title}／${nodeLine}`);
  await s.step('GPU 卡片：標題為卡號與型號、下一行為節點與 GPU 池，4 格為「常駐服務：LLM」「常駐服務：自動影像標注」與 2 格「可用」', grid, undefined, {
    zoom: false,
    detail: `卡片標題「${title}」，下一行「${nodeLine}」。卡片下方寫「總份數 4：常駐服務 2・排程工作使用中…・可用…」；有排程工作時，「可用」格改成工作編號與帳號（例如「排程工作 231（admin01）」），下方「執行中的 GPU 工作」表同時列出該工作與其「群組／佇列」（實例見二-4）。`,
  });
  await s.finish();
});
