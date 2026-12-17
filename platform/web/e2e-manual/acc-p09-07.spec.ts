import { expect, test } from '@playwright/test';
import { MANUAL, computeTabs, maskText, openCompute, sh, term } from './acc-common-CR3';
import { startScenario } from './kit';
import { before as beforeStart } from './acc-common-CR6';

// 招標九-7：GPU 是否支援 MIG（主機唯讀查詢，給資訊人員）與平台的 GPU 分配方式（GPU 群組、GPU 容量與區塊；只看不改）。
test('P09-07 MIG 查詢與 GPU 分配方式', async ({ browser }) => {
  test.setTimeout(4 * 60_000);
  const s = await startScenario(browser, { id: 'P09-07', title: 'GPU 是否支援 MIG 的查詢結果與 GPU 分配方式', role: 'admin01', manual: MANUAL });
  const p = s.page;
  beforeStart(s, { user: 'admin01', admin: true, prep: ['第 1 步是資訊人員在平台主機終端機執行的唯讀指令（需要 NVIDIA 驅動附的 nvidia-smi）。'] });
  await p.goto('/admin');
  await p.waitForLoadState('networkidle').catch(() => undefined);
  const c1 = 'nvidia-smi --query-gpu=name,driver_version,mig.mode.current,mig.mode.pending --format=csv';
  const o1 = sh(c1);
  const c2 = 'nvidia-smi -L';
  const raw2 = sh(c2);
  for (const u of raw2.match(/GPU-[0-9a-f-]{8,}/g) ?? []) await maskText(s.ctx, u, 'GPU-…'); // 實體卡表的 UUID 在畫面上也以 GPU-… 顯示
  const o2 = raw2.replace(/UUID: GPU-[0-9a-f-]+/g, 'UUID: GPU-…');
  console.log(`[P09-07] ${o1}${o2}`);
  expect(o1).toContain('[N/A]');
  await term(s, '在平台主機查詢 GPU 型號與 MIG 模式', [{ cmd: c1, out: o1 }, { cmd: c2, out: o2 }], {
    back: '/admin',
    detail: `這一步是給資訊人員的唯讀指令（只查詢、不變更；GPU 的 UUID 以 … 省略）：\`${c1}\`、\`${c2}\`。輸出：${o1.trim().split('\n').slice(-1)[0]}。mig.mode.current 與 mig.mode.pending 都是 [N/A]：目前這張卡無法啟用 MIG。本案依契約修訂版不採 MIG，改以獨佔池＋共享池（區塊）分配 GPU，設定在下面的「GPU 容量與區塊」分頁。`,
  });
  await openCompute(s, 'GPU 群組');
  await s.step('GPU 以「GPU 群組」分配：獨占池與共享池', p.getByRole('table', { name: 'GPU 群組列表' }), undefined, {
    zoom: false,
    detail: 'gpu-exclusive：獨佔池，一件工作占 1 個區塊，區塊都滿了就排隊；gpu-shared：共享池，多件工作宣告的 VRAM 加總不超過任務上限、且不超過同時執行數上限時一起執行。兩個池各自發號碼牌，照號碼依序放行。',
  });
  await s.step('按「GPU 容量與區塊」分頁', computeTabs(p).getByRole('link', { name: 'GPU 容量與區塊' }), 'click');
  await p.waitForLoadState('networkidle').catch(() => undefined);
  const blocks = p.getByRole('table', { name: '區塊' });
  await expect(blocks).toBeVisible();
  const blockRows = (await blocks.getByRole('row').allInnerTexts()).slice(1).map((r) => r.replace(/\s+/g, ' ').trim());
  console.log(`[P09-07] 區塊：${blockRows.join(' ／ ')}`);
  await s.step('「區塊」表：每個區塊指派到獨佔池或共享池', blocks, undefined, {
    detail: `目前 ${blockRows.length} 個區塊：${blockRows.join('；')}。指派到獨佔池的區塊一次只給一件工作；共享池的區塊由多件工作共用，依宣告的 VRAM 放行；常駐服務（LLM、自動影像標注）的 VRAM 保留從共享區塊扣除，不經排程佇列。本頁只查看，不要修改存檔。`,
  });
  const cardsT = p.getByRole('table', { name: '實體卡' });
  const cardRows = (await cardsT.getByRole('row').allInnerTexts()).slice(1).map((r) => r.replace(/\s+/g, ' ').trim());
  console.log(`[P09-07] 實體卡：${cardRows.join(' ／ ')}`);
  await s.step('「實體卡」表：卡號、總量、可分配與任務空間', cardsT, undefined, {
    detail: `${cardRows.join('；').replace(/GPU-[0-9a-f-]{8,}/g, 'GPU-…')}。「任務空間」是扣掉驅動保留與安全緩衝後，可以切給區塊的 VRAM。`,
  });
  const lim = p.locator('section, .ui-card').filter({ has: p.getByText('兩個池的上限', { exact: true }) }).last();
  await lim.scrollIntoViewIfNeeded();
  const limText = `獨佔池：${(await p.getByTestId('exclusive-limit').innerText()).trim()}；共享池：${(await p.getByTestId('shared-limit').innerText()).trim()}`;
  console.log(`[P09-07] ${limText}`);
  await s.step('「兩個池的上限」：獨佔池的區塊數、共享池的任務上限與同時執行數', lim, undefined, { detail: `${limText}。` });
  const note = p.getByText(/多個區塊在同一張卡時/);
  if (await note.count()) {
    await s.step('同一張卡切成多個區塊時（驗收模式）的說明', note.first(), undefined, {
      detail: '這張卡無法啟用 MIG，同一張卡上的區塊是「記帳＋框架層上限」，不是硬體隔離：各區塊的工作只用到自己的 VRAM 上限，但同時執行時運算速度會互相影響。日後改成三卡模式（GPU 0 整張共享，GPU 1、2 各一整張獨佔）就沒有這個限制。',
    });
  }
  await s.finish();
});
