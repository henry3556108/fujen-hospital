import { execSync } from 'node:child_process';
import { expect, test } from '@playwright/test';
import { startScenario } from './kit';
import { llmTabLink, rowOf, sideLink } from './llm-common';
import { LLM_MEMBERS, LLM_PROJECT, MANUAL, ZZ_MODEL, cleanZZModel, ensureZZProject, prepareZZModel } from './acc-common-D';

// 八-4 載入設定：量化 4-bit／8-bit、CPU 核心數、記憶體、GPU 類型（系統內的 GPU 池）、載入後實際狀態、Playground 選模型、卸載。
// 測試模型 SmolLM2-135M-Instruct-GGUF 在鏡頭外下載；做完卸載、刪除並移出白名單。預設模型不動。
function ollamaPs() {
  const ps = execSync('kubectl -n ai-platform exec deploy/ollama -- ollama ps', { encoding: 'utf8' });
  console.log(`[P08-04] ollama ps：\n${ps.trim()}`);
  return ps;
}

test('P08-04 LLM 載入設定：量化與運算資源', async ({ browser }) => {
  test.setTimeout(40 * 60_000);
  const pid = await ensureZZProject(browser, LLM_PROJECT, '招標逐點素材：大型語言模型（組 D）', LLM_MEMBERS);
  await prepareZZModel(browser, pid);
  const s = await startScenario(browser, { id: 'P08-04', title: '設定 LLM 的量化與運算資源並載入', role: 'admin01', manual: MANUAL, project: LLM_PROJECT });
  const p = s.page;
  try {
    await s.step('按左側選單的「大型語言模型」', sideLink(p, '大型語言模型'), 'click');
    await s.step('按上方分頁「LLM 模型管理」', llmTabLink(p, 'LLM 模型管理'), 'click');
    const table = p.getByRole('table', { name: '白名單模型' });
    const row = rowOf(table, ZZ_MODEL);
    await expect(row).toContainText('已下載');
    await row.evaluate((el) => el.scrollIntoView({ block: 'center' }));
    await s.step(`在已下載的 ${ZZ_MODEL} 按「載入設定」`.slice(0, 30), row.getByRole('button', { name: '載入設定', exact: true }), 'click', {
      detail: `${ZZ_MODEL} 是由「LLM 模型管理」預先下載到平台的模型（下載方式見八-1）。`,
    });
    const form = p.getByRole('form', { name: `${ZZ_MODEL} 載入設定` });
    await expect(form).toBeVisible();
    const quant = form.getByRole('group', { name: '量化設定', exact: true });
    await s.step('「量化設定」可選不量化、4-bit、8-bit', quant, undefined, { detail: '對應「支援 4-bit 或 8-bit 量化」。只能選模型有下載的量化版本。' });
    await s.step('選「4-bit」', quant.getByRole('radio', { name: '4-bit', exact: true }), 'click');
    const cpu = form.getByLabel('CPU 核心數', { exact: true });
    await s.step('「CPU 核心數」輸入 2', cpu);
    await cpu.fill('2');
    const mem = form.getByLabel('記憶體（GB）', { exact: true });
    await s.step('「記憶體（GB）」輸入 4', mem);
    await mem.fill('4');
    const gpuType = form.getByRole('group', { name: 'GPU 類型', exact: true });
    await s.step('「GPU 類型」可選獨占、共享、只用 CPU', gpuType, undefined, {
      detail: '「獨占」「共享」對應平台「GPU／CPU 伺服器管理 › GPU 群組」管理的 GPU 池 gpu-exclusive 與 gpu-shared。',
    });
    await s.step('選「共享」', gpuType.getByRole('radio', { name: '共享', exact: true }), 'click');
    await s.step('「GPU 張數」維持 1', form.getByLabel('GPU 張數', { exact: true }));
    await s.step('按「載入」', form.getByRole('button', { name: '載入', exact: true }), 'click');
    await s.wait('出現「已載入」', () => expect(form.getByRole('status').filter({ hasText: '已載入' })).toBeVisible({ timeout: 300_000 }));
    const runtime = form.getByLabel(`${ZZ_MODEL} 執行狀態`);
    await expect(runtime).toBeVisible({ timeout: 60_000 });
    console.log(`[P08-04] 4-bit：${await runtime.innerText()}`);
    await s.step('「模型服務回報」顯示實際量化與執行位置', runtime, undefined, { detail: `畫面文字：${(await runtime.innerText()).trim()}` });
    ollamaPs();

    await s.step('改選「8-bit」', quant.getByRole('radio', { name: '8-bit', exact: true }), 'click');
    await s.step('按「套用並重新載入」', form.getByRole('button', { name: '套用並重新載入', exact: true }), 'click');
    await s.wait('出現「已依新設定重新載入」', () => expect(form.getByRole('status').filter({ hasText: '已依新設定重新載入' })).toBeVisible({ timeout: 300_000 }));
    await expect(runtime).toContainText(/Q8/i, { timeout: 60_000 });
    console.log(`[P08-04] 8-bit：${await runtime.innerText()}`);
    await s.step('量化變成 Q8_0', runtime, undefined, { detail: `畫面文字：${(await runtime.innerText()).trim()}` });
    ollamaPs();

    // Playground 選模型
    await s.step('按上方分頁「LLM Playground」', llmTabLink(p, 'LLM Playground'), 'click');
    const modelSel = p.getByLabel('模型', { exact: true });
    await expect(modelSel.locator('option', { hasText: ZZ_MODEL })).toHaveCount(1, { timeout: 30_000 });
    const opts = (await modelSel.locator('option').allInnerTexts()).join('、');
    console.log(`[P08-04] Playground 模型選項：${opts}`);
    await s.step('上方「模型」列出已載入的模型', modelSel, undefined, { detail: `選項：${opts}。` });
    const val = (await modelSel.locator('option', { hasText: ZZ_MODEL }).getAttribute('value')) ?? ZZ_MODEL;
    await s.step(`選 ${ZZ_MODEL}`, modelSel, { select: val }, { detail: '換模型會開始新的對話。' });
    await s.note('LLM Playground 改用剛載入的模型');

    // 卸載
    await s.step('回到「LLM 模型管理」分頁', llmTabLink(p, 'LLM 模型管理'), 'click');
    await row.evaluate((el) => el.scrollIntoView({ block: 'center' }));
    await row.getByRole('button', { name: '載入設定', exact: true }).click();
    await s.step('做完按「卸載」釋放 GPU 記憶體', form.getByRole('button', { name: '卸載', exact: true }), 'click');
    await expect(form.getByRole('status').filter({ hasText: '已卸載' })).toBeVisible({ timeout: 120_000 });
    await s.step('出現「已卸載」，狀態回到「已下載」', row);
    await s.finish();
  } finally {
    await cleanZZModel(browser, pid).catch((e) => console.log(`[P08-04] 清理失敗：${e}`));
    ollamaPs();
  }
});
