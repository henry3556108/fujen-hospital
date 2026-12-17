import { expect, test } from '@playwright/test';
import { sideNav } from '../e2e-acceptance/helpers';
import { MANUAL } from './acc-common-A';
import { before } from './acc-common-A1R6';
import { startScenario } from './kit';

// 招標一-2：GUI 顯示伺服器的 CPU 與 GPU 資源。節點清單、GPU Dashboard、GPU 容量與區塊（2026-12-17：全書 GPU 說法改為「區塊＋VRAM」，本節「GPU 區塊說明」供各章引用）。只看不改。
const flat = (t: string) => t.replace(/\s+/g, ' ').trim();

test('P01-02 節點與 GPU 資源', async ({ browser }) => {
  test.setTimeout(5 * 60_000);
  const s = await startScenario(browser, { id: 'P01-02', title: '以網頁查看伺服器與 GPU 資源', role: 'admin01', manual: MANUAL });
  const p = s.page;
  before(s, [
    '以 **admin01** 登入，進入管理後台（登入後若停在某個專案的首頁，按左側選單下方「管理後台」）。',
    '只查看，不修改設定；不需要範例檔。',
  ]);
  // 鏡頭外：先讀「GPU 容量與區塊」的實際數字，說明一律以正式機畫面為準
  await p.goto('/admin/compute/capacity');
  await expect(p.getByRole('table', { name: '區塊' })).toBeVisible({ timeout: 30_000 });
  const capCard = flat(await p.getByRole('table', { name: '實體卡' }).locator('tbody tr').first().innerText());
  // 每列：區塊、所在卡、指派到、大小、常駐保留、任務上限 → 「區塊 1（GPU 0，獨佔池）24.0 GB」
  const blockRows = await p.getByRole('table', { name: '區塊' }).locator('tbody tr').evaluateAll((rs) =>
    rs.map((r) => {
      const c = [...r.children].map((x) => (x as HTMLElement).innerText.replace(/\s+/g, ' ').trim());
      const res = c[4] && c[4] !== '—' ? `，常駐保留 ${c[4]}、任務上限 ${c[5]}` : '';
      return `${c[0]}（${c[1]}，${c[2]}）大小 ${c[3]}${res}`;
    }));
  const exLimit = flat(await p.getByTestId('exclusive-limit').innerText());
  const shLimit = flat(await p.getByTestId('shared-limit').innerText());
  const resOllama = flat(await p.getByTestId('current-resident-ollama').innerText().catch(() => '?'));
  const resMonai = flat(await p.getByTestId('current-resident-monai-label').innerText().catch(() => '?'));
  const conc = flat(await p.getByTestId('current-concurrent').innerText());
  console.log(`[P01-02] 實體卡：${capCard}`);
  console.log(`[P01-02] 區塊：${blockRows.join(' / ')}`);
  console.log(`[P01-02] 獨佔池：${exLimit}；共享池：${shLimit}；常駐 Ollama ${resOllama}、MONAI ${resMonai}；同時 ${conc}`);
  const sharedTask = /任務上限合計 ([\d.]+ GB)/.exec(shLimit)?.[1] ?? '?';
  const resident = /已扣常駐保留 ([\d.]+ GB)/.exec(shLimit)?.[1] ?? '?';
  const exSize = /每張最多 ([\d.]+ GB)/.exec(exLimit)?.[1] ?? '?';
  const cardTotal = /GPU 0 \S+ \S+ ([\d.]+ GB)/.exec(capCard)?.[1] ?? '?';
  await p.goto('/admin');
  await p.waitForLoadState('networkidle').catch(() => undefined);
  s.section('說明', '平台可納管多台 GPU／CPU 伺服器（新增方式見下方與九-5）；依契約附件冊 C-01 第 6 項，甲方未提供第二節點者以節點納管設定儲存後重新載入一致率 100% 為準，目前環境由甲方提供一台 GPU 伺服器（MAIES），同時負責網頁、資料處理與 GPU 運算。');
  s.section('GPU 區塊說明（本手冊各節同一說法）', [
    `本機有 1 張實體 GPU（NVIDIA RTX PRO 6000 Blackwell，總量 ${cardTotal}）。平台以「區塊」分配 GPU，驗收時把這張卡切成 3 個區塊（驗收模式）：\n`,
    `- **獨佔池**（gpu-exclusive）：區塊 1、2，每塊 ${exSize}。一件工作占 1 個區塊，兩塊都在使用時，新工作排隊等候。`,
    `- **共享池**（gpu-shared）：區塊 3，是這張卡其餘的空間。多件工作宣告的 VRAM 加總不超過共享池任務上限（${sharedTask}）就同時執行，同時執行上限 ${conc}。`,
    `- **常駐服務**：大型語言模型（LLM，Ollama，保留 ${resOllama}）與自動影像標注（MONAI Label，保留 ${resMonai}）一直在執行，從共享區塊保留 VRAM（合計 ${resident}），不經排程佇列。`,
    '- **號碼牌**：每個池各自發號碼牌（#N），照號碼依序放行。',
    '- **VRAM 宣告**：送出訓練、推論等工作時，可在「進階設定：GPU 張數與 VRAM 需求」填寫需要的 VRAM；不填就用範本的預設值。',
    '- 同一張卡上的區塊不是硬體隔離：VRAM 分開記帳並由訓練框架限制上限，但運算單元共用，同時執行時速度會互相影響。',
    '- **正式三卡模式**（日後增設 GPU）：GPU 0 整張為共享池，GPU 1、GPU 2 各一整張為獨佔池，對應契約附件冊「獨佔池 2 張＋共享池 1 張」。',
    '- 同一說法出現在：「GPU／CPU 伺服器管理」的「節點」分頁（上方摘要卡片與節點列表）、「GPU Dashboard」、「GPU 容量與區塊」分頁，「系統監控」第一排，以及管理後台首頁「系統狀態」的「GPU 實體卡與區塊」。其他小節提到 GPU 區塊時，均依本說明。',
  ].join('\n'));
  await s.step('按左側選單「GPU／CPU 伺服器管理」', sideNav(p).getByRole('link', { name: 'GPU／CPU 伺服器管理', exact: true }), 'click');
  const tabs = p.getByRole('navigation', { name: 'GPU／CPU 伺服器管理分頁' });
  await s.step('按「節點」分頁', tabs.getByRole('link', { name: '節點', exact: true }), 'click');
  await expect(p.getByRole('table', { name: '叢集節點列表' })).toBeVisible();
  const sum = p.getByRole('list', { name: '叢集摘要' });
  await expect(sum).toContainText('GPU 區塊');
  await p.waitForTimeout(1500);
  const sumText = flat(await sum.innerText());
  console.log(`[P01-02] 叢集摘要：${sumText}`);
  const tile = async (label: string) => flat(await sum.locator('li').filter({ hasText: label }).first().innerText()).replace(label, '').trim();
  const tBlocks = await tile('GPU 區塊');
  const tEx = await tile('獨佔區塊使用中');
  const tSh = await tile('共享池 VRAM 使用中');
  const tRes = await tile('常駐服務保留');
  await s.step('上方摘要卡片：節點、實體 GPU、GPU 區塊與使用中', sum, undefined, {
    zoom: false,
    detail: `本例「實體 GPU」1、「GPU 區塊」${tBlocks}、「獨佔區塊使用中」${tEx}、「共享池 VRAM 使用中」${tSh}、「常駐服務保留」${tRes}（見本節「GPU 區塊說明」）。共享池顯示的是工作宣告的 VRAM，不是實際使用率。`,
  });
  const cpuTile = sum.locator('li').filter({ hasText: 'CPU 使用中／核心數' });
  const memTile = sum.locator('li').filter({ hasText: '記憶體使用中／總量' });
  await expect(cpuTile).toContainText('核');
  const cpuText = flat(await cpuTile.innerText()).replace('CPU 使用中／核心數 ', '');
  const memText = flat(await memTile.innerText()).replace('記憶體使用中／總量 ', '');
  console.log(`[P01-02] CPU：${cpuText}；記憶體：${memText}`);
  await s.step('「CPU 使用中／核心數」「記憶體使用中／總量」', cpuTile, undefined, {
    detail: `顯示全部節點的 CPU 與記憶體。本例 CPU ${cpuText}、記憶體 ${memText}（MAIES 共 28 核、251 GB）。總量讀自各節點的規格，使用中為即時用量（每幾十秒更新，來自 Kubernetes 的 metrics-server），按右上「重新整理」更新。`,
  });
  const nodeTable = p.getByRole('table', { name: '叢集節點列表' });
  const nodeRow = flat(await nodeTable.locator('tbody tr').first().innerText());
  console.log(`[P01-02] 節點列：${nodeRow}`);
  await s.step('「叢集節點」列出每台伺服器的 GPU 區塊與 CPU、記憶體', nodeTable, undefined, {
    zoom: false,
    detail: '節點清單直接讀取 Kubernetes 叢集，不需另外設定。每個節點列出節點池（下方小字是這台的卡與區塊，例如「GPU 0：區塊 1、2 獨佔，區塊 3 共享」）、用途、狀態、實體 GPU、GPU 區塊、常駐保留、排程工作使用中、可用，最後兩欄是「CPU（使用中／核心）」與「記憶體（使用中／總量）」。之後加入 CPU 資料處理伺服器時，表格多一列，GPU 欄為 0、CPU 與記憶體欄顯示該伺服器的資源。',
  });
  await s.step('「節點納管設定」列出每台伺服器的用途、所屬池與備註', p.getByRole('table', { name: '節點納管設定列表' }), undefined, {
    zoom: false,
    detail: '「節點納管設定」在「叢集節點」表下方、「工作負載路由檢查」上方。用途（GPU 運算或 CPU 資料處理）與所屬池可按「編輯」從右側滑出面板修改，存在平台資料庫（操作見九-5）。',
  });
  await s.step('按「GPU Dashboard」分頁', tabs.getByRole('link', { name: 'GPU Dashboard' }), 'click');
  const share = p.getByLabel('GPU 實體卡與區塊', { exact: true });
  await expect(share).toContainText('實體卡');
  const shareText = flat(await share.innerText());
  console.log(`[P01-02] GPU 實體卡與區塊：${shareText}`);
  await s.step('上方一行：實體卡、區塊數與各池使用中、可用', share, undefined, {
    detail: `本例「${shareText}」。與「節點」分頁、系統監控、管理後台首頁同一算法。`,
  });
  const grid = p.getByRole('list', { name: 'GPU Dashboard' }).locator(':scope > li').first();
  await expect(grid.locator('li[data-block]').first()).toBeVisible();
  const title = flat(await grid.locator('.sch-gpu__title').innerText());
  const nodeLine = flat(await grid.locator('.sch-gpu__node').innerText());
  const cBlocks = (await grid.locator('li[data-block]').allInnerTexts()).map(flat);
  console.log(`[P01-02] 卡片：${title}／${nodeLine}／${cBlocks.join('；')}`);
  await s.step('GPU 卡片：一張實體卡，下面列出 3 個區塊', grid, undefined, {
    zoom: false,
    detail: `卡片標題「${title}」（卡號與型號），下一行「${nodeLine}」。各區塊：${cBlocks.join('；')}。有排程工作時，「可用」改成號碼牌、工作編號、帳號與宣告的 VRAM（例如「#12 排程工作 231（admin01，4.0 GB）」），下方「執行中的 GPU 工作」表同時列出該工作、使用的區塊與「群組／佇列」（實例見二-4）。`,
  });
  await s.step('按「GPU 容量與區塊」分頁', tabs.getByRole('link', { name: 'GPU 容量與區塊' }), 'click', {
    detail: '這一頁是區塊的設定。驗收期間不要修改（會影響排隊中與之後送出的工作）；本手冊只查看，不按「編輯設定」。',
  });
  const blocks = p.getByRole('table', { name: '區塊' });
  await expect(blocks).toBeVisible();
  await blocks.evaluate((e) => e.scrollIntoView({ block: 'center' }));
  await s.step('「區塊」表：每塊所在的卡、指派的池與大小', blocks, undefined, {
    zoom: false,
    detail: `本例：${blockRows.join('；')}。下方「兩個池的上限」：獨佔池「${exLimit}」；共享池「${shLimit}」。`,
  });
  await s.finish();
});
