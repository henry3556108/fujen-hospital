import path from 'node:path';
import { expect, test } from '@playwright/test';
import { startScenario } from './kit';
import { llmTabLink, rowOf, sideLink } from './llm-common';
import { KB_D, LLM_MEMBERS, LLM_PROJECT, MANUAL, RAG_DIR, RAG_FILES, ask, cleanKb, ensureZZProject, withApi } from './acc-common-D';

// 八-6 No-code RAG：ra01 建 RAG 知識庫，加入 PDF、DOCX、TXT、CSV、JSON、HTML 各一份（資料/zz素材/rag/docs，自行合成、虛構內容），
// 文件都「可使用」；再到 LLM Playground 選「Chat with Knowledge Base」逐一提問，回答附參考來源（每種格式各一題）。
/** 每種格式一題：問題、預期引用的檔名 */
const QUESTIONS: [string, string][] = [
  ['流感疫苗接種門診是什麼時間？', 'zz_vaccine.pdf'],
  ['出院手續要在幾點前辦理？', 'zz_discharge.docx'],
  ['加護病房的探病時間是什麼時候？', 'zz_visiting_rules.txt'],
  ['第二停車場每小時多少錢？', 'zz_parking.csv'],
  ['慢性病連續處方箋要到幾號窗口領藥？', 'zz_pharmacy.json'],
  ['健康檢查當天幾點要到哪裡報到？', 'zz_health_check.html'],
];

type Named = { id: number; name: string };

test('P08-06 No-code RAG：六種文件格式', async ({ browser }) => {
  test.setTimeout(30 * 60_000);
  const pid = await ensureZZProject(browser, LLM_PROJECT, '招標逐點素材：大型語言模型（組 D）', LLM_MEMBERS);
  await cleanKb(browser, pid);
  const s = await startScenario(browser, { id: 'P08-06', title: '用六種格式的文件建立 RAG 知識庫並提問', role: 'ra01', manual: MANUAL, project: LLM_PROJECT });
  const p = s.page;

  await s.step('按左側選單的「大型語言模型」', sideLink(p, '大型語言模型'), 'click');
  await s.step('按上方分頁「RAG 知識庫」', llmTabLink(p, 'RAG 知識庫'), 'click');
  const create = p.getByRole('form', { name: '新增 RAG 知識庫' });
  await s.step(`「RAG 知識庫名稱」輸入 ${KB_D}`, create.getByLabel('RAG 知識庫名稱', { exact: true }), { fill: KB_D });
  await s.step('按「新增 RAG 知識庫」', create.getByRole('button', { name: '新增 RAG 知識庫' }), 'click');
  await expect(p.getByRole('heading', { name: `文件（${KB_D}）` })).toBeVisible();
  // 鏡頭外：向量模型暖機
  await withApi(browser, 'admin01', async (a) => {
    const kb = (await a.get<Named[]>(`/api/projects/${pid}/llm/knowledge-bases`)).find((k) => k.name === KB_D)!;
    console.log(`[P08-06] 暖機 → ${(await a.call('POST', `/api/projects/${pid}/llm/knowledge-bases/${kb.id}/search`, { query: '暖機', k: 1 })).status}`);
  });

  const upload = p.getByRole('form', { name: '加入文件' });
  const files = RAG_FILES.map((f) => path.join(RAG_DIR, f));
  await s.step('按「選擇檔案」，一次選 6 種格式的文件', upload.getByRole('button', { name: '選擇檔案', exact: true }), { upload: files }, {
    detail: `檔案：${RAG_FILES.join('、')}（PDF、DOCX、TXT、CSV、JSON、HTML 各一份，內容為虛構的院內作業說明）。欄位說明寫「選擇檔案（PDF、DOCX、TXT、CSV、JSON、HTML，可多選）」。`,
  });
  await s.step('按「加入文件」', upload.getByRole('button', { name: '加入文件', exact: true }), 'click');
  const counts = p.getByRole('status').filter({ hasText: /可使用 \d+ 份、重複 \d+ 份、未完成 \d+ 份/ });
  await s.wait('處理完成，顯示每份文件的結果', async () => {
    await expect(counts).toBeVisible({ timeout: 600_000 });
    console.log(`[P08-06] ${(await counts.innerText()).trim()}`);
  });
  await expect(counts).toContainText('可使用 6 份');
  const list = p.getByRole('list', { name: '文件與處理狀態' });
  await expect(list.getByRole('listitem')).toHaveCount(6, { timeout: 60_000 });
  for (const f of RAG_FILES) await expect(list.getByRole('listitem').filter({ hasText: f })).toContainText('可使用');
  await s.step('6 份文件的狀態都是「可使用」', list, undefined, { zoom: false, detail: '每份文件列出格式、片段數與狀態。' });
  const kbRow = rowOf(p.getByRole('table', { name: 'RAG 知識庫' }), KB_D);
  await s.step('左側表格顯示文件數與片段數', kbRow);

  // Chat with Knowledge Base
  await s.step('按上方分頁「LLM Playground」', llmTabLink(p, 'LLM Playground'), 'click');
  const modes = p.getByRole('tablist', { name: 'Playground 模式' });
  await s.step('上方切到「Chat with Knowledge Base」', modes.getByRole('tab', { name: 'Chat with Knowledge Base', exact: true }), 'click');
  const kbSel = p.getByLabel('RAG 知識庫', { exact: true });
  const opt = (await kbSel.locator('option', { hasText: KB_D }).first().getAttribute('value')) ?? '';
  await s.step(`左側「RAG 知識庫」選 ${KB_D}`, kbSel, { select: opt });
  const composer = p.getByRole('form', { name: '送出訊息' });
  if (await composer.getByRole('button', { name: '不使用 Prompt', exact: true }).isVisible().catch(() => false)) {
    await composer.getByRole('button', { name: '不使用 Prompt', exact: true }).click();
  }
  const cited: string[] = [];
  for (const [i, [q, file]] of QUESTIONS.entries()) {
    const reply = await ask(s, p, q);
    const src = reply.getByRole('list', { name: '參考來源' });
    await expect(src).toBeVisible();
    const text = (await src.innerText()).replace(/\s+/g, ' ');
    console.log(`[P08-06] ${q} → ${(await reply.innerText()).replace(/\s+/g, ' ').slice(0, 160)}｜來源：${text}`);
    if (text.includes(file)) cited.push(file);
    await s.step(`回答下方「參考來源」列出 ${file}`.slice(0, 30), src, undefined, {
      detail: `第 ${i + 1} 題，預期引用 ${file}。參考來源實際列出：${[...new Set([...text.matchAll(/(\S+\.(?:pdf|docx|txt|csv|json|html)) · 段落 (\d+)/g)].map((m) => `${m[1]} 段落 ${m[2]}`))].join('、')}`,
    });
    if (i % 2 === 1 && i < QUESTIONS.length - 1) {
      await composer.getByRole('button', { name: '開新對話', exact: true }).click();
    }
  }
  console.log(`[P08-06] 被引用的格式：${cited.join('、')}（${cited.length}/6）`);
  await s.finish();
});
