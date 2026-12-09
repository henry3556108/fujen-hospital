import { expect, test } from '@playwright/test';
import { MANUAL, computeTabs, openCompute, sh, term } from './acc-common-CR3';
import { startScenario } from './kit';
import { before as beforeStart } from './acc-common-CR6';

// 招標九-7：GPU 是否支援 MIG（主機唯讀查詢，給資訊人員）與平台的 GPU 分配方式（GPU 群組、共享排程設定；只看不改）。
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
    detail: 'gpu-exclusive（獨占）：一件工作占一整張卡，工作依序排隊；gpu-shared（共享（時間片））：同一張卡以時間片同時放多個工作。',
  });
  await s.step('按「共享排程設定」分頁', computeTabs(p).getByRole('link', { name: '共享排程設定' }), 'click');
  await p.waitForLoadState('networkidle').catch(() => undefined);
  const slices = p.getByLabel(/時間片份數/);
  await expect(slices).toBeVisible();
  await s.step('共享池的「時間片份數」在這裡調整', slices, undefined, {
    detail: `目前 ${await slices.inputValue()} 份；欄位下方說明「每件工作輪流使用 1 / ${await slices.inputValue()} 的時間片；一張共享 GPU 同時可排入的工作數」。本步只查看，未修改。`,
  });
  await s.finish();
});
