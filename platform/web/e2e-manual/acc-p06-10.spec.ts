import { expect, test } from '@playwright/test';
import { SIDE, sideNav } from '../e2e-acceptance/helpers';
import { C_PROJECT, MANUAL, RUN_TCLS, flat } from './acc-common-C';
import { pageFetch, projectIdOf } from './acc-common-B';
import { waitJobsIdle } from './acc-common-A2R7';
import { startScenario } from './kit';
import { prep } from './acc-common-A2R6';

// 六-10（pi01）：訓練紀錄清單、單次訓練結果、歷次訓練結果比較（同一份設定「ZZ素材_結構式分類」訓練多次）；第五輪加「名稱關鍵字」篩選＋刪除訓練紀錄示範。
test('P06-10 訓練紀錄與比較', async ({ browser }) => {
  test.setTimeout(30 * 60_000);
  const s = await startScenario(browser, { id: 'P06-10', title: '訓練紀錄、單次結果與歷次比較', role: 'pi01', manual: MANUAL, project: C_PROJECT });
  const p = s.page;
  const DEL_KW = process.env.P0610_KW || '試參';
  // 鏡頭外：沒有名稱含「試參」的已結束訓練時，用「ZZ素材_結構式分類」的設定另存「ZZ素材_試參-結構式」並送出一次（結構式，CPU），等它完成
  {
    const TRY = 'ZZ素材_試參-結構式';
    const root = `/api/projects/${await projectIdOf(p, C_PROJECT)}/training`;
    const runs = (await pageFetch(p, 'GET', `${root}/runs`)).body as { id: number; name: string; status: string }[];
    const done = (r: { status: string }) => ['succeeded', 'failed', 'cancelled'].includes(r.status);
    if (!runs.some((r) => r.name.includes(DEL_KW) && done(r))) {
      const settings = (await pageFetch(p, 'GET', `${root}/settings`)).body as { id: number; name: string; config: Record<string, unknown> }[];
      let st = settings.find((x) => x.name === TRY);
      if (!st) {
        const src = settings.find((x) => x.name === RUN_TCLS)!;
        const { executor: _e, ...config } = src.config;
        const r = await pageFetch(p, 'POST', `${root}/settings`, { name: TRY, config });
        console.log(`[P06-10] 鏡頭外建立設定「${TRY}」：HTTP ${r.status}`);
        st = r.body;
      }
      await waitJobsIdle('P06-10');
      const run = (await pageFetch(p, 'POST', `${root}/settings/${st!.id}/runs`, { executor: 'template' })).body as { id: number };
      console.log(`[P06-10] 鏡頭外送出試參訓練 #${run.id}`);
      for (let i = 0; i < 120; i++) {
        const r = (await pageFetch(p, 'GET', `${root}/runs/${run.id}`)).body as { status: string };
        if (done(r)) { console.log(`[P06-10] 試參訓練 #${run.id}：${r.status}`); break; }
        await p.waitForTimeout(10_000);
      }
    }
  }
  prep(s, 'pi01', C_PROJECT, [
    `刪除示範以自己不需要的訓練為例；本例刪除名稱含「${DEL_KW}」的試參數訓練（「ZZ素材_試參-結構式」，事先用最小設定訓練完成）。刪除後無法復原，請確認是自己不需要的訓練。`,
    `後半段的「歷次訓練結果比較」看「${RUN_TCLS}」：六-7、六-8 各訓練過一次，至少有兩次訓練才看得到比較。`,
  ]);
  await s.step('按左側選單的「建模管理」', sideNav(p).getByRole('link', { name: SIDE.training, exact: true }), 'click');
  const table = p.getByRole('table', { name: '訓練清單' });
  await expect(table.locator('tbody tr').first()).toBeVisible({ timeout: 30_000 });
  console.log(`[P06-10] 訓練紀錄：${flat(await table.innerText()).slice(0, 800)}`);
  await s.step('「訓練紀錄」列出每次訓練', table, undefined, { zoom: false, detail: '每次送出的訓練都會留下一筆，列出名稱、任務、狀態、主要分數、建立者與時間，可依名稱關鍵字、狀態、任務、建立者、日期篩選。' });
  // 管理功能示範：名稱關鍵字篩選＋刪除不再需要的訓練紀錄（示範用的試參數訓練）
  await s.step(`「名稱關鍵字」輸入 ${DEL_KW}`, p.getByLabel('名稱關鍵字'), { fill: DEL_KW });
  const hit = table.locator('tbody tr').filter({ hasText: DEL_KW }).first();
  await expect(hit).toBeVisible({ timeout: 30_000 });
  await expect(table.locator('tbody tr').filter({ hasNotText: DEL_KW })).toHaveCount(0, { timeout: 30_000 });
  const delId = /#(\d+)/.exec(await hit.locator('td').first().innerText())![1];
  const delName = flat(await hit.locator('td').nth(1).innerText());
  console.log(`[P06-10] 篩選：${flat(await table.innerText())}`);
  await s.step(`清單只剩名稱含「${DEL_KW}」的訓練`, table, undefined, {
    zoom: false,
    detail: `「${delName}」是先前試參數用的訓練，已不需要。已完成、失敗或已取消的訓練，「操作」欄有紅色「刪除 #編號」。`,
  });
  const READER = process.env.P0610_READER; // 拍攝後另外留給讀者練習的那一筆試參訓練編號
  await s.step(`按「刪除 #${delId}」`, hit.getByRole('button', { name: `刪除 #${delId}`, exact: true }), 'click', {
    detail: READER
      ? `編號以自己清單上的為準：畫面上的 #${delId} 是拍攝時刪掉的那一筆；交付時清單上留給讀者練習的是 #${READER}，請按「刪除 #${READER}」。`
      : '編號以自己清單上的為準。',
  });
  const dlg = p.getByRole('dialog', { name: '刪除訓練紀錄' });
  await expect(dlg).toContainText(`#${delId}`);
  console.log(`[P06-10] 確認窗：${flat(await dlg.innerText())}`);
  await s.step('確認窗「刪除訓練紀錄」按「刪除」', dlg.getByRole('button', { name: '刪除', exact: true }), 'click', {
    detail: '確認窗寫明這次訓練產生的模型、推論服務歷史紀錄與訓練的日誌、指標與產出檔案會一併刪除，刪除後無法復原；模型部署中時無法刪除，要先到「模型部署」停止部署。不刪就按「取消」。',
  });
  const done = p.getByText(new RegExp(`已刪除訓練 #${delId}`)).first();
  await expect(done).toBeVisible({ timeout: 30_000 });
  console.log(`[P06-10] 訊息：${flat(await done.innerText())}`);
  await s.step(`出現「已刪除訓練 #${delId}「${delName}」與它產生的模型。」`, done, undefined, { detail: '清單不再列出這筆訓練。' });
  await s.step('按「清除篩選」', p.getByRole('button', { name: '清除篩選', exact: true }), 'click');
  await expect(p.getByLabel('名稱關鍵字')).toHaveValue('');
  const row = table.locator('tbody tr').filter({ has: p.getByRole('cell', { name: RUN_TCLS, exact: true }) }).first();
  await s.step(`按「${RUN_TCLS}」的「查看結果」`, row.getByRole('link', { name: /^查看結果 #\d+$/ }), 'click');
  await expect(p).toHaveURL(/\/training\/runs\/\d+$/);
  const runId = /\/training\/runs\/(\d+)/.exec(p.url())![1];
  const good = p.getByRole('region', { name: '模型好不好？' });
  await expect(good).toBeVisible();
  await s.step(`訓練 #${runId} 的結果`, good, undefined, { zoom: false });
  await s.step('按「前往模型部署與推論服務」', p.getByRole('link', { name: '前往模型部署與推論服務' }), 'click');
  const cmp = p.getByRole('region', { name: /^歷次訓練結果比較/ });
  await expect(cmp).toBeVisible({ timeout: 30_000 });
  await expect(p.getByRole('table', { name: '訓練比較' }).locator('tbody tr').nth(1)).toBeVisible({ timeout: 30_000 });
  console.log(`[P06-10] 比較：${flat(await cmp.innerText())}`);
  await cmp.scrollIntoViewIfNeeded();
  await s.step('「歷次訓練結果比較」並列同一設定的歷次訓練', cmp, undefined, { zoom: false, detail: '同一份訓練設定的每次訓練並排列出完成日期、資料版本、測試筆數與主要指標。' });
  await s.finish();
});
