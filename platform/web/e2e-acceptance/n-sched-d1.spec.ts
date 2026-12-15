import { test, type BrowserContext, type Page } from '@playwright/test';
import { schedulingTab } from './ops';
import { KUBE, REPO, Scenario, apiOk, expect, openAs, shellRaw } from './n-sched-common';

// 新功能情境 D1：GPU 共享池扣除常駐服務（docs/05-新增功能使用情境.md；2026-12-15 起改為區塊，docs/specs/gpu-ticket-vram.md 第 2、3 節、9.3、9.7）。
// 常駐服務（Ollama、MONAI Label）的保留從第一個共享區塊扣：共享池任務上限＝共享區塊大小 − 常駐保留；
// Kueue ClusterQueue gpu-shared 的配額 platform/vram-mib＝共享池任務上限合計（layout.shared.total_mib）、platform/gpu-shared＝同時執行數上限。
// 本情境在「GPU 容量與區塊」把 MONAI Label 保留加 2 GB、同時執行數改 3，確認畫面與配額跟著變，最後改回原值。不改 api 環境變數、不重建容器。
// 執行：npx playwright test -c playwright.acceptance.config.ts n-sched-d1.spec.ts -g D1 --headed

const PATH_CAPACITY = '/api/admin/cluster/gpu-capacity';

interface Capacity {
  settings: { resident_reserve: Record<string, number>; max_concurrent_shared: number; job_timeout_minutes: number; driver_reserve_mib: number;
    safety_margin_pct: number; blocks: unknown[] };
  layout: { shared: { total_mib: number; resident_mib: number; max_concurrent: number } } | null;
}

const gb = (mib: number) => `${(mib / 1024).toFixed(1)} GB`;

function quota(resource: string): number {
  const out = shellRaw(
    `kubectl --context ${KUBE} get clusterqueue gpu-shared -o jsonpath='{range .spec.resourceGroups[*].flavors[*].resources[?(@.name=="${resource}")]}{.nominalQuota}{end}'`,
  ).out.trim();
  return Number(out);
}

/** 在編輯面板填常駐保留（GB）與同時執行數後儲存；回傳提示文字 */
async function save(page: Page, residentGb: Record<string, string>, concurrent: number) {
  await page.getByRole('button', { name: '編輯設定' }).click();
  const panel = page.getByRole('dialog', { name: '編輯 GPU 容量設定' });
  for (const [key, v] of Object.entries(residentGb)) await panel.locator(`#cap-res-${key}`).fill(v);
  await panel.getByLabel(/^共享池同時執行數上限/).fill(String(concurrent));
  await page.getByRole('button', { name: '儲存設定' }).click();
  const msg = page.getByRole('status').filter({ hasText: 'GPU 容量設定已儲存' });
  await expect(msg).toBeVisible({ timeout: 30_000 });
  await expect(page.getByTestId('current-concurrent')).toHaveText(`${concurrent} 件`);
  return (await msg.innerText()).trim();
}

test('D1 GPU 共享池扣除常駐服務（GPU 容量與區塊與 Kueue 配額）', async ({ browser }) => {
  test.setTimeout(10 * 60_000);
  const s = new Scenario('D1', 'GPU 共享池同時跑常駐服務與訓練');
  const ctxs: BrowserContext[] = [];
  let original: Capacity['settings'] | null = null;
  await s.run(
    async () => {
      const cap0 = (await apiOk('admin01', 'GET', PATH_CAPACITY)) as Capacity;
      original = cap0.settings;
      expect(cap0.layout).not.toBeNull();
      const shared0 = cap0.layout!.shared;
      s.log(`目前設定（API）：常駐保留 ${JSON.stringify(original.resident_reserve)} MiB、共享池任務上限合計 ${shared0.total_mib} MiB、同時執行數 ${shared0.max_concurrent}`);
      s.shell('kind：ClusterQueue gpu-shared 目前配額', `kubectl --context ${KUBE} get clusterqueue gpu-shared -o jsonpath='{.spec.resourceGroups[0].flavors[0].resources}{"\\n"}'`);
      expect.soft(quota('platform/vram-mib')).toBe(shared0.total_mib);
      expect.soft(quota('platform/gpu-shared')).toBe(shared0.max_concurrent);

      // 管理區 › 運算資源 › GPU 容量與區塊（原「共享排程設定」）：目前設定
      const ad = await openAs(browser, 'admin01');
      ctxs.push(ad.ctx);
      await schedulingTab(ad.page, 'GPU 容量與區塊');
      await expect(ad.page.getByTestId('current-concurrent')).toHaveText(`${original.max_concurrent_shared} 件`);
      await expect(ad.page.getByTestId('shared-limit')).toContainText(`任務上限合計 ${gb(shared0.total_mib)}（已扣常駐保留 ${gb(shared0.resident_mib)}）`);
      await s.step(ad.page, '運算資源-GPU容量與區塊-目前設定', `共享池任務上限合計 ${gb(shared0.total_mib)}，已扣常駐保留 ${gb(shared0.resident_mib)}`, { full: true });

      // MONAI Label 保留加 2 GB、同時執行數改 3（原本是 3 就改 4）
      const monai = original.resident_reserve['monai-label'] ?? 0;
      const nextConcurrent = original.max_concurrent_shared === 3 ? 4 : 3;
      const residentGb = Object.fromEntries(
        Object.entries(original.resident_reserve).map(([k, v]) => [k, ((k === 'monai-label' ? v + 2048 : v) / 1024).toFixed(1)]),
      );
      const msg = await save(ad.page, residentGb, nextConcurrent);
      await s.step(ad.page, '儲存設定-已儲存', msg, { full: true });
      const cap1 = (await apiOk('admin01', 'GET', PATH_CAPACITY)) as Capacity;
      const shared1 = cap1.layout!.shared;
      s.log(`儲存後：MONAI Label 保留 ${monai} → ${cap1.settings.resident_reserve['monai-label']} MiB；共享池任務上限合計 ${shared0.total_mib} → ${shared1.total_mib} MiB`);
      expect.soft(shared1.total_mib).toBe(shared0.total_mib - 2048);
      expect.soft(shared1.resident_mib).toBe(shared0.resident_mib + 2048);
      await expect(ad.page.getByTestId('shared-limit')).toContainText(`任務上限合計 ${gb(shared1.total_mib)}（已扣常駐保留 ${gb(shared1.resident_mib)}）`);

      // 平台同步佇列配額：platform/vram-mib＝共享池任務上限合計、platform/gpu-shared＝同時執行數
      let q1 = 0;
      for (let i = 0; i < 12 && q1 !== shared1.total_mib; i++) {
        q1 = quota('platform/vram-mib');
        if (q1 !== shared1.total_mib) await ad.page.waitForTimeout(5000);
      }
      s.shell('kind：儲存後 ClusterQueue gpu-shared 配額', `kubectl --context ${KUBE} get clusterqueue gpu-shared -o jsonpath='{.spec.resourceGroups[0].flavors[0].resources}{"\\n"}'`);
      s.log(`儲存後配額 platform/vram-mib ${q1}（預期 ${shared1.total_mib}）、platform/gpu-shared ${quota('platform/gpu-shared')}（預期 ${nextConcurrent}）`);
      expect.soft(q1).toBe(shared1.total_mib);
      expect.soft(quota('platform/gpu-shared')).toBe(nextConcurrent);
      s.psql('稽核：GPU 容量設定修改', `select id, actor, category, action, result, detail from audit_log where action = 'gpu_capacity.update' order by id desc limit 1`);

      // 容量計算（常駐從共享區塊扣）的單元測試
      const unit = s.shell(
        '單元測試：GPU 容量計算（常駐服務從共享區塊扣）',
        `uv run pytest -q tests -k capacity 2>&1 | tail -5`,
        { cwd: `${REPO}/platform/api`, timeout: 300_000 },
      );
      expect.soft(unit.out).toMatch(/passed/);

      // 還原原本的設定
      const back = await save(
        ad.page,
        Object.fromEntries(Object.entries(original.resident_reserve).map(([k, v]) => [k, (v / 1024).toFixed(1)])),
        original.max_concurrent_shared,
      );
      await s.step(ad.page, '還原原本設定', back, { full: true });
      original = null;
      return '常駐服務保留從共享區塊扣除，儲存後 Kueue 配額依共享池任務上限同步';
    },
    async () => {
      if (original) {
        await apiOk('admin01', 'PUT', PATH_CAPACITY, { ...original, confirm: false });
        s.log('清理：以 API 還原 GPU 容量設定');
      }
      for (const c of ctxs) await c.close().catch(() => undefined);
    },
  );
});
