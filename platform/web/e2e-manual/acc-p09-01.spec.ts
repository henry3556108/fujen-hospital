import { expect, test } from '@playwright/test';
import { MANUAL, openCompute } from './acc-common-CR3';
import { startScenario } from './kit';
import { before as beforeStart } from './acc-common-CR6';

// 招標九-1：「節點」分頁：叢集摘要與叢集節點清單（只看不改）。20261217 重拍：摘要改成實體 GPU＋區塊＋VRAM。
test('P09-01 節點清單', async ({ browser }) => {
  test.setTimeout(4 * 60_000);
  const s = await startScenario(browser, { id: 'P09-01', title: '管理中的伺服器節點', role: 'admin01', manual: MANUAL });
  const p = s.page;
  beforeStart(s, { user: 'admin01', admin: true });
  await p.goto('/admin');
  await p.waitForLoadState('networkidle').catch(() => undefined);
  s.section('說明', '平台可納管多台 GPU／CPU 伺服器。目前甲方環境為單台主機（MAIES），GPU 與 CPU 工作負載在同一台主機上，由節點池標籤與導向機制區分；附件冊 C-01 第 1 項的多台伺服器實測，待甲方提供第二台主機後補做。');
  await openCompute(s, '節點');
  const tiles = p.getByRole('list', { name: '叢集摘要' });
  await expect(tiles).toContainText('GPU 區塊');
  await expect(tiles).toContainText('常駐服務保留');
  const tileText = (await tiles.locator('> li').allInnerTexts()).map((x) => x.replace(/\s+/g, ' ').trim());
  console.log(`[P09-01] 叢集摘要：${tileText.join('、')}`);
  await s.step('上方摘要：節點、實體 GPU、區塊、VRAM、CPU 與記憶體', tiles, undefined, {
    zoom: false,
    settle: 2500,
    detail: `畫面數字：${tileText.join('、')}。驗收模式下，1 張實體 GPU 切成 3 個區塊：區塊 1、2 屬獨佔池（gpu-exclusive），一件工作占 1 塊；區塊 3 屬共享池（gpu-shared），多件工作依宣告的 VRAM 加總不超過上限同時執行。「常駐服務保留」是大型語言模型（Ollama）與自動影像標注（MONAI Label）從共享池保留的 VRAM，不經排程佇列。「CPU 使用中／核心數」「記憶體使用中／總量」為全部節點的合計，使用中來自 Kubernetes 的 metrics-server 即時用量。`,
  });
  await expect(p.getByRole('table', { name: '叢集節點列表' })).toBeVisible();
  const nodeRow = (await p.getByRole('table', { name: '叢集節點列表' }).locator('tbody tr').first().innerText()).replace(/\s+/g, ' ').trim();
  console.log(`[P09-01] 節點列：${nodeRow}`);
  await s.step('「叢集節點」列出叢集中的伺服器', p.getByRole('table', { name: '叢集節點列表' }), undefined, {
    zoom: false,
    settle: 2500,
    detail: `本例：${nodeRow}。每台伺服器列出節點池（下方註明每張卡切成的區塊）、用途、狀態、實體 GPU、GPU 區塊、常駐保留（VRAM）、排程工作使用中與可用（獨佔區塊數與共享池 VRAM），以及「CPU（使用中／核心）」「記憶體（使用中／總量）」；右上方註明「節點清單直接讀取叢集，不需另外設定」。之後加入 CPU 資料處理伺服器時，這張表多一列（GPU 欄為 0），GPU 伺服器與 CPU 伺服器在同一張表並列管理。`,
  });
  await s.finish();
});
