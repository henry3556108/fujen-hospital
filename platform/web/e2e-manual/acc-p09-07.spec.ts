import { expect, test } from '@playwright/test';
import { MANUAL, computeTabs, openCompute, sh, term } from './acc-common-CR3';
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
  const o2 = sh(c2).replace(/UUID: GPU-[0-9a-f-]+/g, 'UUID: GPU-…');
  console.log(`[P09-07] ${o1}${o2}`);
  expect(o1).toContain('[N/A]');
  await term(s, '在平台主機查詢 GPU 型號與 MIG 模式', [{ cmd: c1, out: o1 }, { cmd: c2, out: o2 }], {
    back: '/admin',
    detail: `這一步是給資訊人員的唯讀指令（只查詢、不變更；GPU 的 UUID 以 … 省略）：\`${c1}\`、\`${c2}\`。輸出：${o1.trim().split('\n').slice(-1)[0]}。mig.mode.current 與 mig.mode.pending 都是 [N/A]，表示目前尚未在此卡啟用 MIG；這不代表此型號不支援 MIG（說明見本節下方）。`,
  });
  await openCompute(s, 'GPU 群組');
  await s.step('GPU 以「GPU 群組」分配：獨占池與共享池', p.getByRole('table', { name: 'GPU 群組列表' }), undefined, {
    zoom: false,
    detail: 'gpu-exclusive（獨占）：一件工作用獨佔池的區塊（可申請多塊），依號碼牌排隊；gpu-shared（共享）：多件工作共用共享池的區塊，依 VRAM 需求與同時執行數上限放行。',
  });
  await s.step('按「GPU 容量與區塊」分頁', computeTabs(p).getByRole('link', { name: 'GPU 容量與區塊' }), 'click');
  await p.waitForLoadState('networkidle').catch(() => undefined);
  const blocks = p.getByRole('table', { name: '區塊' });
  await expect(blocks).toBeVisible();
  const blockRows = (await blocks.getByRole('row').allInnerTexts()).slice(1).map((r) => r.replace(/\s+/g, ' ').trim());
  await s.step('每張實體卡切成的「區塊」與指派到的池（獨佔池或共享池）在這裡設定', blocks, undefined, {
    detail: `目前 ${blockRows.length} 個區塊：${blockRows.join('；')}。指派到獨佔池的區塊一次只給一件工作；指派到共享池的區塊由多件工作共用，依 VRAM 需求放行，常駐服務（LLM、自動影像標注）的保留從第一個共享區塊扣除。本步只查看，未修改。`,
  });
  const note = p.getByText(/多個區塊在同一張卡時/);
  if (await note.count()) {
    await s.step('同一張卡切成多個區塊時（驗收模式）的說明', note.first(), undefined, {
      detail: '此卡不支援以 MIG 做硬體切割，所以同一張卡上的區塊是「記帳＋框架層上限」，不是硬體隔離；各區塊的工作只用到自己的 VRAM 上限，但同時執行時運算速度會互相影響。',
    });
  }
  await s.finish();
});
