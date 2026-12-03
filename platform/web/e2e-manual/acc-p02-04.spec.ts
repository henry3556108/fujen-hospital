import { expect, test } from '@playwright/test';
import { sideNav } from '../e2e-acceptance/helpers';
import { submitJob } from '../e2e-acceptance/ops';
import { MANUAL, PRJ_EXCL, PRJ_SHARED, ensureProject } from './acc-common-A';
import { startScenario } from './kit';

// 招標二-4：獨占與共享兩種 GPU 使用方式同時執行。用「測試工作」（只占 GPU、不計算）在 ZZ素材_A獨占（gpu-exclusive）
// 與 ZZ素材_A共享（gpu-shared）各送 1 件訓練（GPU）工作，兩件同時執行時截 GPU Dashboard。共享排程設定只看不存。
// 本機只有 1 張 GPU，time-slicing 4 份：Ollama 1、MONAI Label 1、獨占池 1、共享池 1。
export const RUN_SEC = Number(process.env.ACC_RUN_SEC || 480);

test('P02-04 獨占與共享 GPU', async ({ browser }) => {
  test.setTimeout(20 * 60_000);
  const s = await startScenario(browser, { id: 'P02-04', title: '獨占與共享兩種方式使用 GPU', role: 'admin01', manual: MANUAL });
  const p = s.page;
  await ensureProject(p, PRJ_EXCL, 'gpu-exclusive', '招標逐點素材：獨占 GPU（組 A）');
  await ensureProject(p, PRJ_SHARED, 'gpu-shared', '招標逐點素材：共享 GPU（組 A）');
  await p.goto('/admin');
  await p.waitForLoadState('networkidle').catch(() => undefined);
  s.section('說明', '本案目前只有一台主機、一張 GPU（NVIDIA RTX PRO 6000 Blackwell），以 time-slicing 切成 4 份：大型語言模型與 MONAI Label 常駐各 1 份，獨占池（gpu-exclusive）1 份、共享池（gpu-shared）1 份。');

  await s.step('按左側選單「GPU／CPU 伺服器管理」', sideNav(p).getByRole('link', { name: 'GPU／CPU 伺服器管理', exact: true }), 'click');
  const tabs = p.getByRole('navigation', { name: 'GPU／CPU 伺服器管理分頁' });
  await s.step('按「GPU 群組」分頁', tabs.getByRole('link', { name: 'GPU 群組', exact: true }), 'click');
  const groups = p.getByRole('table', { name: 'GPU 群組列表' });
  await expect(groups.getByRole('rowheader', { name: 'gpu-shared', exact: true })).toBeVisible();
  await s.step('gpu-exclusive 為「獨占」、gpu-shared 為「共享（時間片）」', groups, undefined, { zoom: false });
  await s.step('按「共享排程設定」分頁', tabs.getByRole('link', { name: '共享排程設定' }), 'click');
  await expect(p.getByRole('region', { name: '目前設定' })).toBeVisible();
  await s.step('「目前設定」顯示時間片份數與工作時限', p.getByRole('region', { name: '目前設定' }), undefined, { detail: '本步只查看，未修改設定。' });

  await s.step('按「測試工作」分頁', tabs.getByRole('link', { name: '測試工作' }), 'click', {
    detail: '「測試工作」送出只占用 GPU、不做計算的示範工作，執行指定秒數後結束。',
  });
  const picker = p.locator('#jobs-project');
  const jform = p.getByRole('form', { name: '送出工作' });
  await s.step(`「送出到專案」選 ${PRJ_EXCL}（綁 gpu-exclusive）`, picker, { select: { label: PRJ_EXCL } });
  await s.step('「工作種類」選 訓練（GPU）', jform.getByLabel('工作種類'), { select: { label: '訓練（GPU）' } });
  await s.step(`「執行秒數」輸入 ${RUN_SEC}`, jform.getByLabel('執行秒數（1–3600）'), { fill: String(RUN_SEC) });
  await s.step('按「送出工作」', jform.getByRole('button', { name: '送出工作' }), 'click');
  await expect(p.getByRole('status').filter({ hasText: /已送出工作 \d+，進入佇列 gpu-exclusive/ })).toBeVisible();
  await s.note('畫面顯示已送出、進入佇列 gpu-exclusive');
  await p.waitForTimeout(2000);
  await s.step(`改選 ${PRJ_SHARED}（綁 gpu-shared），同樣送出`, picker, { select: { label: PRJ_SHARED } });
  await expect(p.getByText(`專案「${PRJ_SHARED}」的排程工作`)).toBeVisible();
  const sh = await submitJob(p, { seconds: RUN_SEC });
  expect(sh.queue).toBe('gpu-shared');
  await s.note('畫面顯示已送出、進入佇列 gpu-shared');

  await tabs.getByRole('link', { name: 'GPU Dashboard' }).click();
  const running = p.getByRole('table', { name: '執行中的 GPU 工作' });
  await s.wait('等兩件工作都開始執行', () =>
    expect(async () => {
      await p.getByRole('button', { name: '重新整理' }).first().click();
      await expect(running.getByRole('cell', { name: PRJ_EXCL, exact: true })).toHaveCount(1, { timeout: 3000 });
      await expect(running.getByRole('cell', { name: PRJ_SHARED, exact: true })).toHaveCount(1, { timeout: 3000 });
    }).toPass({ timeout: 8 * 60_000, intervals: [5000] }),
  );
  await s.step('「GPU Dashboard」：GPU 0 的時間片同時有兩件工作', p.getByRole('list', { name: 'GPU Dashboard' }), undefined, { zoom: false });
  await s.step('「執行中的 GPU 工作」列出兩件工作的專案與時間片', running, undefined, { zoom: false });
  await s.step('按「佇列排程」分頁', tabs.getByRole('link', { name: '佇列排程' }), 'click');
  await s.note('「佇列排程」：獨占池與共享池各有 1 件執行中');
  await s.finish();
});
