import { expect, test, type Page } from '@playwright/test';
import { startsWith } from '../e2e-acceptance/helpers';
import { startScenario } from './kit';
import { llmTabLink, rowOf, sideLink } from './llm-common';
import { LLM_MEMBERS, LLM_PROJECT, MANUAL, ZZ_FILES, ZZ_MODEL, ZZ_REPO, cleanZZModel, ensureZZProject } from './acc-common-D';

// 八-1 LLM Model 管理：預載清單 → 輸入 Hugging Face 名稱（Token 欄）→ 檢查 → 加入白名單 → 申請 → 核准 → 下載 → 刪除。
// 測試模型用小模型 unsloth/SmolLM2-135M-Instruct-GGUF，只取 Q4_K_M 與 Q8_0（約 250 MB），做完刪除並移出白名單。
// 不碰預設模型 gemma-3-4b-it／embeddinggemma-300m，也不碰背景重跑的 gemma-3-270m-it-GGUF。
async function retryUntil(p: Page, ok: () => Promise<boolean>, retry: () => Promise<unknown>, what: string, tries = 6) {
  for (let i = 0; i < tries; i++) {
    if (await ok()) return;
    console.log(`[P08-01] ${what}失敗，35 秒後重試（第 ${i + 1} 次）`);
    await p.waitForTimeout(35_000);
    await retry();
  }
  if (!(await ok())) throw new Error(`${what}一直失敗`);
}

test('P08-01 LLM 模型管理：下載與刪除', async ({ browser }) => {
  test.setTimeout(40 * 60_000);
  const pid = await ensureZZProject(browser, LLM_PROJECT, '招標逐點素材：大型語言模型（組 D）', LLM_MEMBERS);
  await cleanZZModel(browser, pid);
  const s = await startScenario(browser, { id: 'P08-01', title: '從 Hugging Face 下載與刪除 LLM 模型', role: 'admin01', manual: MANUAL, project: LLM_PROJECT });
  const p = s.page;

  await s.step('按左側選單的「大型語言模型」', sideLink(p, '大型語言模型'), 'click');
  await s.step('按上方分頁「LLM 模型管理」', llmTabLink(p, 'LLM 模型管理'), 'click');
  const table = p.getByRole('table', { name: '白名單模型' });
  await expect(rowOf(table, 'gemma-3-4b-it')).toBeVisible();
  await s.step('「可用模型」列出系統預載與可下載的模型', table, undefined, {
    zoom: false,
    detail: '對應「系統預載可下載的 LLM 模型」。每列有模型名稱、來源（Hugging Face repo@commit）與授權、狀態（可申請、申請中、已核准，待下載、下載中、已下載、已載入）。',
  });

  await s.step('按右上角的「新增模型」', p.getByRole('button', { name: '新增模型', exact: true }), 'click', {
    detail: '「新增模型」按鈕只有系統管理者帳號看得到。',
  });
  const add = p.getByRole('form', { name: '新增模型' });
  await s.step('「Hugging Face 模型名稱」輸入組織/模型', add.getByLabel('Hugging Face 模型名稱'), { fill: ZZ_REPO }, {
    detail: `對應「使用者能自行輸入 Hugging Face 的模型名稱」。本例輸入 ${ZZ_REPO}（1.35 億參數的小模型）。`,
  });
  await s.step('「Token（選填）」可輸入 Hugging Face Token', add.getByLabel('Token（選填）'), undefined, {
    detail: '對應「與 Token 後下載」。欄位提示「需要授權的模型才要填，不會被儲存」。本例模型不需授權，未填 Token。',
  });
  await s.step('「只下載這些檔案」填 4-bit 與 8-bit 檔名', add.getByLabel('只下載這些檔案（選填）'), { fill: ZZ_FILES }, {
    detail: `本例填 ${ZZ_FILES}；不填會下載整個 repo。`,
  });
  const check = add.getByRole('button', { name: '檢查模型', exact: true });
  const seen = p.getByRole('region', { name: '檢查結果' });
  await s.step('按「檢查模型」', check, 'click');
  await retryUntil(p, () => seen.waitFor({ timeout: 30_000 }).then(() => true, () => false), () => check.click(), '檢查模型');
  await s.step('顯示版本、檔案數與大小', seen.getByRole('status').first(), undefined, {
    detail: '平台向 Hugging Face 查出 commit 與檔案清單；名稱打錯或連不到時顯示錯誤訊息。',
  });
  await s.step('按「加入白名單」', seen.getByRole('button', { name: '加入白名單', exact: true }), 'click');
  const row = rowOf(table, ZZ_MODEL);
  await expect(row).toBeVisible();
  await row.evaluate((el) => el.scrollIntoView({ block: 'center' }));
  await s.step('新模型出現在清單，狀態「可申請」', row);
  await s.step('按這一列的「申請下載」', row.getByRole('button', { name: '申請下載' }), 'click');
  await expect(row).toContainText('申請中');

  // 核准
  await s.step('按左側選單的「管理後台」', sideLink(p, '管理後台'), 'click');
  await s.step('按左側選單的「稽核與審核」', sideLink(p, '稽核與審核'), 'click');
  await s.step('按上方分頁「模型下載審核」', p.locator('main').getByRole('link', { name: '模型下載審核', exact: true }), 'click');
  const item = rowOf(p.getByRole('table', { name: '待審核的下載申請' }), ZZ_MODEL);
  await expect(item).toBeVisible();
  await s.step('在這筆申請按「核准」', item.getByRole('button', { name: '核准', exact: true }), 'click');
  await expect(item).toHaveCount(0);

  // 下載
  await s.step('按左側選單的「返回研究區」', sideLink(p, '回研究區'), 'click');
  await p.waitForLoadState('networkidle').catch(() => undefined);
  if (/\/projects/.test(p.url())) {
    const main = p.locator('main');
    await s.step(`點選專案「${LLM_PROJECT}」`, main.getByRole('button', { name: startsWith(LLM_PROJECT) }), 'click');
    await s.step('按「進入專案」', main.getByRole('button', { name: /進入專案/ }), 'click');
  }
  await s.step('按左側選單的「大型語言模型」', sideLink(p, '大型語言模型'), 'click');
  await s.step('按上方分頁「LLM 模型管理」', llmTabLink(p, 'LLM 模型管理'), 'click');
  await expect(row).toContainText('已核准，待下載');
  const dl = row.getByRole('button', { name: '下載', exact: true });
  await row.evaluate((el) => el.scrollIntoView({ block: 'center' }));
  await s.step('狀態「已核准，待下載」，按「下載」', dl, 'click', {
    detail: '需要授權的模型，在上方「下載 Token（選填）」填入 Token 後再按「下載」。',
  });
  const progress = row.getByText(/下載中/);
  if (await progress.waitFor({ timeout: 20_000 }).then(() => true, () => false)) {
    await s.step('下載時狀態顯示「下載中」與進度', row);
  }
  await s.wait('下載完成，狀態變成「已下載」', async () => {
    const done = row.getByText('已下載', { exact: true });
    const deadline = Date.now() + 20 * 60_000;
    let last = Date.now();
    while (Date.now() < deadline) {
      if (await done.waitFor({ timeout: 20_000 }).then(() => true, () => false)) return;
      await p.reload();
      await expect(table).toBeVisible();
      if (await done.isVisible()) return;
      if ((await dl.isVisible()) && Date.now() - last > 40_000) {
        console.log(`[P08-01] 下載未完成：${(await row.innerText()).replace(/\s+/g, ' ')}，再按一次「下載」`);
        await dl.click();
        last = Date.now();
      }
    }
    await expect(done).toBeVisible();
  }, { detail: '下載完成時平台核對 commit 與檔案 hash。' });
  await row.evaluate((el) => el.scrollIntoView({ block: 'center' }));
  await s.step('「已下載」的模型出現「載入設定」與「刪除模型」', row);
  await s.step('按「下載紀錄」', row.getByRole('button', { name: '下載紀錄', exact: true }), 'click');
  const rec = rowOf(p.getByRole('table', { name: '下載紀錄' }), ZZ_MODEL).filter({ hasText: '完成' }).last();
  await expect(rec).toBeVisible();
  await s.step('紀錄列出申請人、審核人、commit 與 hash', rec);
  await p.getByRole('tablist', { name: 'LLM 模型管理分頁' }).getByRole('tab', { name: '可用模型' }).click();

  // 刪除
  await row.evaluate((el) => el.scrollIntoView({ block: 'center' }));
  await s.step('按這一列的「刪除模型」', row.getByRole('button', { name: '刪除模型', exact: true }), 'click');
  const dialog = p.getByRole('dialog');
  await expect(dialog).toContainText(ZZ_MODEL);
  await s.step('確認視窗說明刪除後需重新下載', dialog, undefined, { detail: `視窗文字：「刪除「${ZZ_MODEL}」的模型檔案？刪除後若要再使用，需要重新下載。」` });
  await s.step('按「刪除模型」確認', dialog.getByRole('button', { name: '刪除模型', exact: true }), 'click');
  await expect(row.getByRole('button', { name: '申請下載' })).toBeVisible({ timeout: 60_000 });
  await s.step('狀態回到「可申請」，模型檔案已刪除', row, undefined, {
    detail: '本例只刪除自己下載的測試模型，未操作預設模型 gemma-3-4b-it 與 embeddinggemma-300m。',
  });
  await s.finish();
  await cleanZZModel(browser, pid); // 鏡頭外：移出白名單
});
