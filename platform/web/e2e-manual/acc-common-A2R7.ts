import { execSync } from 'node:child_process';

// 組 A2 第七輪：送出訓練前確認 platform-jobs 沒有執行中的工作（一次只送一個 GPU 工作）。
export async function waitJobsIdle(tag: string) {
  for (;;) {
    const out = execSync('kubectl -n platform-jobs get pods --no-headers 2>/dev/null || true').toString();
    const busy = out.split('\n').filter((l) => l.trim() && !/\s(Completed|Error|Failed|OOMKilled)\s/.test(l));
    if (!busy.length) {
      console.log(`[${tag}] 送出前確認：platform-jobs 沒有執行中的工作`);
      return;
    }
    console.log(`[${tag}] platform-jobs 有工作在跑（${busy.map((l) => l.split(/\s+/).slice(0, 3).join(' ')).join('；')}），15 秒後再查`);
    await new Promise((r) => setTimeout(r, 15_000));
  }
}
