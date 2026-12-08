import { execSync } from 'node:child_process';
import { expect, test } from '@playwright/test';
import { sideNav } from '../e2e-acceptance/helpers';
import { startScenario } from './kit';
import { backToResearch, before } from './acc-common-BR6';
import { llmTabLink, rowOf, sideLink } from './llm-common';
import { LLM_MEMBERS, LLM_PROJECT, MANUAL, ensureZZProject, withApi } from './acc-common-D';
import { LOAD_MODEL } from './acc-common-B2';

// 八-4 載入設定（admin01）：GPU 群組（GPU 型號）→ LLM 模型管理「載入設定」：量化 4-bit／8-bit、CPU、記憶體上限、
// GPU 類型＝GPU 群組＋型號（gpu-shared、只用 CPU）→ 載入 → 模型服務回報 → 改 8-bit 套用並重新載入 → Playground 模型選單 → 卸載。
// 示範模型用平台上已下載的 gemma-3-270m-it-GGUF（不動預設模型 gemma-3-4b-it）；鏡頭外先記原本的載入設定，做完卸載並改回原值。
type LoadConfig = { quantization: string; cpu: number; memory_gb: number; gpu_type: string; gpu_count: number };

function ollamaPs() {
  const ps = execSync('kubectl -n ai-platform exec deploy/ollama -- ollama ps', { encoding: 'utf8' });
  console.log(`[P08-04] ollama ps：\n${ps.trim()}`);
  return ps;
}

test('P08-04 LLM 載入設定：量化與運算資源', async ({ browser }) => {
  test.setTimeout(30 * 60_000);
  const pid = await ensureZZProject(browser, LLM_PROJECT, '招標逐點素材：大型語言模型（組 D）', LLM_MEMBERS);
  const base = `/api/projects/${pid}/llm/models`;
  const original = await withApi(browser, 'admin01', async (a) => {
    const m = (await a.get<{ name: string; installed: boolean; loaded: boolean }[]>(`${base}/catalog`)).find((x) => x.name === LOAD_MODEL);
    if (!m?.installed) throw new Error(`${LOAD_MODEL} 沒有下載`);
    if (m.loaded) await a.call('POST', `${base}/${LOAD_MODEL}/unload`, {});
    return a.get<LoadConfig>(`${base}/${LOAD_MODEL}/load-config`);
  });
  console.log(`[P08-04] 原本的載入設定：${JSON.stringify(original)}`);
  const s = await startScenario(browser, { id: 'P08-04', title: '設定 LLM 的量化與運算資源並載入', role: 'admin01', manual: MANUAL, project: LLM_PROJECT });
  const p = s.page;
  before(s, { user: 'admin01', admin: true, prep: [`要載入的 ${LOAD_MODEL} 要先下載（下載方式見八-1）。`] });
  try {
    // GPU 群組（系統內管理的 GPU 種類）
    await p.goto('/admin');
    await p.waitForLoadState('networkidle').catch(() => undefined);
    await s.step('按左側選單的「GPU／CPU 伺服器管理」', sideNav(p).getByRole('link', { name: 'GPU／CPU 伺服器管理', exact: true }), 'click');
    await s.step('按上方分頁「GPU 群組」', p.getByRole('navigation', { name: 'GPU／CPU 伺服器管理分頁' }).getByRole('link', { name: 'GPU 群組', exact: true }), 'click');
    const groups = p.getByRole('table', { name: 'GPU 群組列表' });
    await expect(groups).toContainText('NVIDIA RTX PRO 6000 Blackwell Workstation Edition');
    console.log(`[P08-04] GPU 群組：${(await groups.innerText()).replace(/\s+/g, ' ')}`);
    await s.step('「GPU 群組」列出群組、池、數量、等級與型號', groups, undefined, {
      zoom: false,
      detail: `平台管理的 GPU 種類（群組名稱、獨占或共享、GPU 數量、GPU 型號與等級；「編輯」可填 GPU 型號與等級）。本例有兩個群組（每列：名稱、池、份數、等級、型號）：${(await groups.locator('tbody tr').allInnerTexts()).map((t) => t.split(/\t|\n/).map((x) => x.trim()).filter((x) => x && !/^(編輯|刪除)$/.test(x)).filter((x, i, arr) => arr.indexOf(x) === i).join('、')).join('；')}。本機只有 1 張實體 GPU，以時間切片分給各群組與常駐服務，算法見一-2。`,
    });

    // LLM 模型管理 › 載入設定
    await backToResearch(s, LLM_PROJECT);
    await s.step('按左側選單的「大型語言模型」', sideLink(p, '大型語言模型'), 'click');
    await s.step('按上方分頁「LLM 模型管理」', llmTabLink(p, 'LLM 模型管理'), 'click');
    const tabs = p.getByRole('tablist', { name: 'LLM 模型管理分頁' });
    await s.step('按「載入設定」分頁', tabs.getByRole('tab', { name: '載入設定', exact: true }), 'click');
    const inst = p.getByRole('table', { name: '已下載的模型' });
    await expect(rowOf(inst, LOAD_MODEL)).toBeVisible();
    await s.step('列出平台上已下載的模型與狀態', inst, undefined, { zoom: false, detail: '「已載入」的模型正在服務；「已下載」的模型可以設定後載入。' });
    const row = rowOf(inst, LOAD_MODEL);
    await s.step(`在 ${LOAD_MODEL} 按「載入設定」`, row.getByRole('button', { name: '載入設定', exact: true }), 'click');
    const form = p.getByRole('form', { name: `${LOAD_MODEL} 載入設定` });
    await expect(form).toBeVisible();
    const quant = form.getByRole('group', { name: '量化設定', exact: true });
    await s.step('「量化設定」可選不量化、4-bit、8-bit', quant, undefined, { detail: '只能選模型有下載的量化版本；本模型下載了 4-bit（Q4_K_M）與 8-bit（Q8_0）。' });
    await s.step('選「4-bit」', quant.getByRole('radio', { name: '4-bit', exact: true }), 'click');
    const cpu = form.getByLabel('CPU 核心數', { exact: true });
    await cpu.fill('2');
    await s.step('「CPU 核心數」填 2', cpu);
    const mem = form.getByLabel('記憶體（GB）', { exact: true });
    await mem.fill('4');
    await s.step('「記憶體（GB）」填 4', mem);
    await s.step('欄位下方說明記憶體是佔用上限', form.locator(`[id="load-${LOAD_MODEL}-mem-hint"]`), undefined, {
      detail: '欄位下方說明：「模型佔用記憶體的上限：模型檔或載入後的實際佔用超過時不載入。」',
    });
    const gpuType = form.getByRole('group', { name: 'GPU 類型', exact: true });
    const gpuText = (await gpuType.innerText()).replace(/\s+/g, ' ');
    console.log(`[P08-04] GPU 類型：${gpuText}`);
    await s.step('「GPU 類型」列出 GPU 群組與型號、只用 CPU', gpuType, undefined, {
      detail: `選項來自「GPU／CPU 伺服器管理 › GPU 群組」（群組名稱、獨占或共享、GPU 型號、張數），以及「只用 CPU」；LLM 模型服務在共享池，獨占群組不能選，旁邊註明原因。選項：${(await gpuType.locator('label').allInnerTexts()).map((x) => x.trim()).join('；')}。群組的張數是分配給該群組的 GPU 份數；本機只有 1 張實體 GPU，以時間切片分配，算法見一-2。`,
    });
    await s.step('選 gpu-shared（共享）', gpuType.getByRole('radio', { name: /^gpu-shared/ }), 'click');
    await s.step('「GPU 張數」維持 1', form.getByLabel('GPU 張數', { exact: true }));
    await s.step('按「載入」', form.getByRole('button', { name: '載入', exact: true }), 'click');
    const runtime = form.getByLabel(`${LOAD_MODEL} 執行狀態`);
    await s.wait('等待載入完成', async () => {
      await expect(form.getByRole('status').filter({ hasText: '已載入' })).toBeVisible({ timeout: 300_000 });
      await expect(runtime).toBeVisible({ timeout: 60_000 });
    }, { manual: false });
    console.log(`[P08-04] 4-bit：${await runtime.innerText()}`);
    await s.step('「模型服務回報」顯示實際量化與執行位置', runtime, undefined, { detail: `「模型服務回報」顯示：${(await runtime.innerText()).replace(/^模型服務回報[:：]\s*/, '').trim()}。` });
    ollamaPs();

    await s.step('改選「8-bit」', quant.getByRole('radio', { name: '8-bit', exact: true }), 'click');
    await s.step('按「套用並重新載入」', form.getByRole('button', { name: '套用並重新載入', exact: true }), 'click');
    await s.wait('等待重新載入', async () => {
      await expect(form.getByRole('status').filter({ hasText: '已依新設定重新載入' })).toBeVisible({ timeout: 300_000 });
      await expect(runtime).toContainText(/Q8/i, { timeout: 60_000 });
    }, { manual: false });
    console.log(`[P08-04] 8-bit：${await runtime.innerText()}`);
    await s.step('出現「已依新設定重新載入」，量化變成 Q8_0', form, undefined, { zoom: false, detail: `「模型服務回報」改為：${(await runtime.innerText()).replace(/^模型服務回報[:：]\s*/, '').trim()}。` });
    ollamaPs();

    // Playground 選模型
    await s.step('按上方分頁「LLM Playground」', llmTabLink(p, 'LLM Playground'), 'click');
    const modelSel = p.getByLabel('模型', { exact: true });
    await expect(modelSel.locator('option', { hasText: LOAD_MODEL })).toHaveCount(1, { timeout: 30_000 });
    const opts = (await modelSel.locator('option').allInnerTexts()).join('、');
    console.log(`[P08-04] Playground 模型選項：${opts}`);
    const val = (await modelSel.locator('option', { hasText: LOAD_MODEL }).getAttribute('value')) ?? LOAD_MODEL;
    await modelSel.selectOption(val);
    await s.step(`上方「模型」改選 ${LOAD_MODEL}`, modelSel, undefined, { detail: `「模型」列出已載入的對話模型：${opts}。換模型會開始新的對話。` });

    // 卸載
    await s.step('回到「LLM 模型管理」分頁', llmTabLink(p, 'LLM 模型管理'), 'click');
    await tabs.getByRole('tab', { name: '載入設定', exact: true }).click();
    await row.getByRole('button', { name: '載入設定', exact: true }).click();
    await s.step('示範完按「卸載」釋放 GPU 記憶體', form.getByRole('button', { name: '卸載', exact: true }), 'click');
    await expect(form.getByRole('status').filter({ hasText: '已卸載' })).toBeVisible({ timeout: 120_000 });
    await expect(row).toContainText('已下載');
    await s.step('狀態回到「已下載」', row);
    await s.finish();
  } finally {
    await withApi(browser, 'admin01', async (a) => {
      const m = (await a.get<{ name: string; loaded: boolean }[]>(`${base}/catalog`)).find((x) => x.name === LOAD_MODEL);
      if (m?.loaded) await a.call('POST', `${base}/${LOAD_MODEL}/unload`, {});
      const { quantization, cpu, memory_gb, gpu_type, gpu_count } = original;
      const r = await a.call('PUT', `${base}/${LOAD_MODEL}/load-config`, { quantization, cpu, memory_gb, gpu_type, gpu_count });
      console.log(`[P08-04] 載入設定改回原值 ${JSON.stringify(original)} → ${r.status}`);
    });
    ollamaPs();
  }
});
