import { execSync } from 'node:child_process';
import { expect, test } from '@playwright/test';
import { sideNav } from '../e2e-acceptance/helpers';
import { startScenario } from './kit';
import { backToResearch, before } from './acc-common-BR6';
import { llmTabLink, rowOf, sideLink } from './llm-common';
import { LLM_MEMBERS, LLM_PROJECT, MANUAL, ensureZZProject, withApi } from './acc-common-D';
import { LOAD_MODEL } from './acc-common-B2';
import { psql } from '../e2e-acceptance/ops';

// 八-4 載入設定（admin01）：GPU 群組（GPU 型號）→ LLM 模型管理「載入設定」：量化 4-bit／8-bit、CPU、記憶體上限、
// GPU 類型＝GPU 群組＋型號（gpu-shared、只用 CPU）→ 載入 → 模型服務回報 → 改 8-bit 套用並重新載入 → Playground 模型選單 → 卸載。
// 示範模型用平台上已下載的 gemma-3-270m-it-GGUF（不動平台預設模型 gemma-3-27b-it-qat-q4_0-gguf 與它的常駐載入）；鏡頭外先記原本的載入設定，做完卸載並改回原值。
type LoadConfig = { quantization: string; cpu: number; memory_gb: number; gpu_type: string; gpu_count: number };

function ollamaPs() {
  const ps = execSync('kubectl -n ai-platform exec deploy/ollama -- ollama ps', { encoding: 'utf8' });
  console.log(`[P08-04] ollama ps：\n${ps.trim()}`);
  return ps;
}

/** ollama ps 裡的模型名稱（去掉 :latest） */
const psNames = (ps: string) => ps.split('\n').slice(1).map((l) => l.trim().split(/\s+/)[0]?.replace(/:latest$/, '')).filter(Boolean);

/** 鏡頭外：以平台載入時相同的呼叫（keep_alive=-1）把被擠掉的常駐模型載回 Ollama */
function rewarm(name: string) {
  const embed = /embed/i.test(name);
  const body = embed ? { model: name, input: ['warm-up'], keep_alive: -1 } : { model: name, keep_alive: -1 };
  const py = `import json,urllib.request;b=${JSON.stringify(body)};r=urllib.request.Request('http://ollama:11434/api/${embed ? 'embed' : 'generate'}',data=json.dumps(b).encode(),headers={'Content-Type':'application/json'});print(urllib.request.urlopen(r,timeout=600).status)`;
  const out = execSync(`kubectl -n ai-platform exec deploy/api -- python -c ${JSON.stringify(py)}`, { encoding: 'utf8', timeout: 700_000 });
  console.log(`[P08-04] 重新常駐 ${name} → ${out.trim()}`);
}

test('P08-04 LLM 載入設定：量化與運算資源', async ({ browser }) => {
  test.setTimeout(30 * 60_000);
  const pid = await ensureZZProject(browser, LLM_PROJECT, '招標逐點素材：大型語言模型（組 D）', LLM_MEMBERS);
  const base = `/api/projects/${pid}/llm/models`;
  // Ollama 同時最多載入 2 個模型（OLLAMA_MAX_LOADED_MODELS=2）：載入示範模型會把常駐的預設模型或向量模型擠掉，做完要重新載入
  let wasLoaded: string[] = [];
  const resident = psNames(ollamaPs());
  const original = await withApi(browser, 'admin01', async (a) => {
    const cat = await a.get<{ name: string; installed: boolean; loaded: boolean }[]>(`${base}/catalog`);
    wasLoaded = cat.filter((x) => x.loaded && x.name !== LOAD_MODEL).map((x) => x.name);
    console.log(`[P08-04] 原本已載入：${wasLoaded.join('、')}`);
    const m = cat.find((x) => x.name === LOAD_MODEL);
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
      detail: `平台管理的 GPU 種類（欄位：群組名稱、GPU 池、模式、GPU 數量、佇列、GPU 等級、GPU 型號；「編輯」可填 GPU 型號與等級）。本例有兩個群組：${(await groups.locator('tbody tr').allInnerTexts()).map((t) => t.split(/\t|\n/).map((x) => x.trim()).filter((x) => x && !/^(編輯|刪除)$/.test(x)).filter((x, i, arr) => arr.indexOf(x) === i).join('、')).join('；')}。本機有 1 張實體 GPU，驗收時切成 3 個區塊：獨佔池 gpu-exclusive 2 塊、共享池 gpu-shared 1 塊（見「GPU 容量與區塊」分頁）；LLM 模型服務是常駐服務，從共享池保留 VRAM，不經排程佇列。`,
    });

    // LLM 模型管理 › 載入設定
    await backToResearch(s, LLM_PROJECT);
    await s.step('按左側選單的「大型語言模型」', sideLink(p, '大型語言模型'), 'click');
    await s.step('按上方分頁「LLM 模型管理」', llmTabLink(p, 'LLM 模型管理'), 'click');
    const tabs = p.getByRole('tablist', { name: 'LLM 模型管理分頁' });
    await s.step('按「載入設定」分頁', tabs.getByRole('tab', { name: '載入設定', exact: true }), 'click');
    const defCard = p.locator('.ui-card').filter({ has: p.getByRole('heading', { name: '預設模型', exact: true }) }).first();
    await expect(defCard).toBeVisible();
    const defText = (await defCard.innerText()).replace(/\s+/g, ' ');
    const defNow = /目前各頁面預設：(\S+)/.exec(defText)?.[1] ?? '';
    console.log(`[P08-04] 預設模型卡：${defText}`);
    await s.step('（管理者）「預設模型」卡指定各頁預設模型', defCard, undefined, {
      zoom: false,
      detail: `管理者在這裡指定 LLM Playground、Prompt Template 與內部服務沒有選模型時預設使用的模型，只能選已載入的模型；本例目前各頁面預設是 ${defNow.replace(/（[^）]*$/, "")}（由 admin01 設定），本節不修改。`,
    });
    const inst = p.getByRole('table', { name: '已下載的模型' });
    await expect(rowOf(inst, LOAD_MODEL)).toBeVisible();
    await s.step('列出平台上已下載的模型與狀態', inst, undefined, { zoom: false, detail: '「已載入」的模型正在服務；「已下載」的模型可以設定後載入。' });
    const row = rowOf(inst, LOAD_MODEL);
    const cfgBtn = row.getByRole('button', { name: '載入設定', exact: true });
    await s.step(`在 ${LOAD_MODEL} 按「載入設定」`, cfgBtn, 'click', { detail: '右側滑出「載入設定」面板。' });
    const panel = p.getByRole('dialog', { name: `載入設定：${LOAD_MODEL}` });
    const form = panel.getByRole('form', { name: `${LOAD_MODEL} 載入設定` });
    const toast = (t: string) => p.locator('.ui-toast').filter({ hasText: `${LOAD_MODEL}：${t}` });
    // 浮動提示會蓋住面板上方：再開面板前先關掉
    const dropToast = async () => {
      const c = p.getByRole('button', { name: '關閉提示' });
      if (await c.isVisible().catch(() => false)) await c.click().catch(() => undefined);
    };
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
      detail: `選項來自「GPU／CPU 伺服器管理 › GPU 群組」（群組名稱、獨占或共享、GPU 型號、張數），以及「只用 CPU」；LLM 模型服務在共享池，獨占群組不能選，旁邊註明原因。選項：${(await gpuType.locator('label').allInnerTexts()).map((x) => x.trim()).join('；')}。LLM 模型服務是常駐服務，從共享池保留 VRAM。`,
    });
    await s.step('本例選「只用 CPU」', gpuType.getByRole('radio', { name: '只用 CPU', exact: true }), 'click', {
      detail: '選 GPU 群組時，平台會先檢查共享池給 Ollama 的常駐保留 VRAM 夠不夠；不夠時按「載入」會顯示「LLM 載入設定未送出：GPU 常駐保留不夠」並列出已載入模型的預估用量。交付環境的常駐保留已由平台預設對話模型使用，所以本例示範的小模型改在 CPU 上執行。',
    });
    await expect(form.getByLabel('GPU 張數', { exact: true })).toHaveValue('0');
    await s.step('「GPU 張數」自動變成 0', form.getByLabel('GPU 張數', { exact: true }));
    await s.step('按「載入」', form.getByRole('button', { name: '載入', exact: true }), 'click');
    const runtime = form.getByLabel(`${LOAD_MODEL} 執行狀態`);
    await s.wait('等待載入完成', () => expect(toast('已載入')).toBeVisible({ timeout: 300_000 }), { manual: false });
    await expect(panel).toHaveCount(0);
    await s.step('右上角顯示「已載入」，面板自動關閉', toast('已載入'), undefined, { detail: `右上角顯示「${LOAD_MODEL}：已載入」，約 5 秒後消失；清單上的狀態變成「已載入」。` });
    await expect(row).toContainText('已載入');
    await dropToast();
    await s.step('再按一次「載入設定」查看執行狀態', cfgBtn, 'click');
    await expect(runtime).toBeVisible({ timeout: 60_000 });
    console.log(`[P08-04] 4-bit：${await runtime.innerText()}`);
    await runtime.evaluate((el) => el.scrollIntoView({ block: 'center' }));
    await s.step('「模型服務回報」顯示實際量化與執行位置', runtime, undefined, { detail: `面板最下方「模型服務回報」顯示：${(await runtime.innerText()).replace(/^模型服務回報[:：]\s*/, '').trim()}。` });
    ollamaPs();

    await s.step('改選「8-bit」', quant.getByRole('radio', { name: '8-bit', exact: true }), 'click');
    await s.step('按「套用並重新載入」', form.getByRole('button', { name: '套用並重新載入', exact: true }), 'click');
    await s.wait('等待重新載入', () => expect(toast('已依新設定重新載入')).toBeVisible({ timeout: 300_000 }), { manual: false });
    await s.step('右上角顯示「已依新設定重新載入」', toast('已依新設定重新載入'));
    await dropToast();
    await s.step('再按一次「載入設定」', cfgBtn, 'click');
    await expect(runtime).toContainText(/Q8/i, { timeout: 60_000 });
    console.log(`[P08-04] 8-bit：${await runtime.innerText()}`);
    await runtime.evaluate((el) => el.scrollIntoView({ block: 'center' }));
    await s.step('「模型服務回報」的量化變成 Q8_0', runtime, undefined, { detail: `「模型服務回報」改為：${(await runtime.innerText()).replace(/^模型服務回報[:：]\s*/, '').trim()}。` });
    ollamaPs();
    await s.step('按面板右上角 ✕ 關閉面板', panel.getByRole('button', { name: '關閉', exact: true }), 'click');
    await expect(panel).toHaveCount(0);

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
    await s.step('按「載入設定」分頁', tabs.getByRole('tab', { name: '載入設定', exact: true }), 'click');
    await s.step(`在 ${LOAD_MODEL} 按「載入設定」`, cfgBtn, 'click');
    await s.step('示範完按「卸載」釋放記憶體', form.getByRole('button', { name: '卸載', exact: true }), 'click');
    await expect(toast('已卸載')).toBeVisible({ timeout: 120_000 });
    await s.step('右上角顯示「已卸載」', toast('已卸載'));
    await expect(row).toContainText('已下載');
    await s.step('狀態回到「已下載」', row, undefined, { detail: '卸載後，平台預設模型會在下一次對話時重新載入，第一次回覆會比較慢（Ollama 同時最多放 2 個模型，載入示範模型時會暫時把預設模型移出記憶體）。' });
    await s.finish();
  } finally {
    // 先把被擠掉的常駐模型載回（不需要登入），再改回示範模型的載入設定
    {
      const after = psNames(ollamaPs());
      for (const n of resident) if (!after.includes(n)) rewarm(n);
    }
    const restoreCfg = () => withApi(browser, 'admin01', async (a) => {
      const m = (await a.get<{ name: string; loaded: boolean }[]>(`${base}/catalog`)).find((x) => x.name === LOAD_MODEL);
      if (m?.loaded) await a.call('POST', `${base}/${LOAD_MODEL}/unload`, {});
      const { quantization, cpu, memory_gb, gpu_type, gpu_count } = original;
      const r = await a.call('PUT', `${base}/${LOAD_MODEL}/load-config`, { quantization, cpu, memory_gb, gpu_type, gpu_count });
      console.log(`[P08-04] 載入設定改回原值 ${JSON.stringify(original)} → ${r.status}`);
      if (r.status >= 300) {
        // 改回 GPU 群組時會被常駐保留檢查擋下（422）：直接把設定列改回原值（只改這個示範模型）
        const q = /^[a-z0-9]+$/i.test(quantization) && /^[a-z0-9-]+$/i.test(gpu_type) ? quantization : '';
        if (q) psql(`update llm_model_load_configs set quantization='${q}',cpu=${Number(cpu)},memory_gb=${Number(memory_gb)},gpu_type='${gpu_type}',gpu_count=${Number(gpu_count)} where name='${LOAD_MODEL}'`);
        console.log(`[P08-04] 以資料庫改回原值：${psql(`select quantization,cpu,memory_gb,gpu_type,gpu_count from llm_model_load_configs where name='${LOAD_MODEL}'`)}`);
      }
      void wasLoaded;
    });
    for (let i = 0; ; i++) {
      try {
        await restoreCfg();
        break;
      } catch (e) {
        console.log(`[P08-04] 改回載入設定失敗（第 ${i + 1} 次）：${String(e).slice(0, 200)}`);
        if (i >= 2) {
          const { quantization, cpu, memory_gb, gpu_type, gpu_count } = original;
          if (/^[a-z0-9]+$/i.test(quantization) && /^[a-z0-9-]+$/i.test(gpu_type)) psql(`update llm_model_load_configs set quantization='${quantization}',cpu=${Number(cpu)},memory_gb=${Number(memory_gb)},gpu_type='${gpu_type}',gpu_count=${Number(gpu_count)} where name='${LOAD_MODEL}'`);
          break;
        }
      }
    }
    // Ollama 最多同時 2 個模型：示範模型載入時會擠掉原本常駐的模型，用平台相同的呼叫（keep_alive=-1）載回
    const after = psNames(ollamaPs());
    for (const n of resident) if (!after.includes(n)) rewarm(n);
    const final = ollamaPs();
    for (const n of resident) expect(psNames(final)).toContain(n);
  }
});
