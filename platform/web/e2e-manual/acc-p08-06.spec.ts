import { expect, test } from '@playwright/test';
import { selectStep, uploadStep } from './acc-common-BR3';
import { fillStep } from './acc-common-B2';
import { startScenario } from './kit';
import { before as beforeR6, sample } from './acc-common-BR6';
import { llmTabLink, rowOf, sideLink, waitReply, assistantCount } from './llm-common';
import path from 'node:path';
import { KB_D, LLM_MEMBERS, LLM_PROJECT, MANUAL, RAG_DIR, RAG_FILES, cleanKb, ensureZZProject } from './acc-common-D';

// 八-6 No-code RAG（ra01）：鏡頭外先刪掉同名知識庫（與使用它的內部服務，八-8 重新發布）；鏡頭前輸入名稱「新增 RAG 知識庫」→
// 「選擇檔案」一次選 PDF、DOCX、TXT、CSV、JSON、HTML 各一份（截圖看得到檔名）→「加入文件」→ 逐檔結果與文件清單都「可使用」；
// 再到 LLM Playground「Chat with Knowledge Base」每題開新對話提問，
// 截圖拍到輸入框裡的問題與回答（附參考來源）。
/** 每種格式一題：問題、預期引用的檔名、文件原文的關鍵字 */
const QUESTIONS: [string, string, string][] = [
  ['流感疫苗接種門診是什麼時間？', 'zz_vaccine.pdf', '14:00 至 16:30'],
  ['出院手續要在幾點前辦理？', 'zz_discharge.docx', '11:00'],
  ['加護病房的探病時間是什麼時候？', 'zz_visiting_rules.txt', '11:00'],
  ['第二停車場每小時多少錢？', 'zz_parking.csv', '30'],
  ['慢性病連續處方箋要到幾號窗口領藥？', 'zz_pharmacy.json', '5 號窗口'],
  ['健康檢查當天幾點要到哪裡報到？', 'zz_health_check.html', '07:30'],
];
const FORMAT = ['PDF', 'DOCX', 'TXT', 'CSV', 'JSON', 'HTML'];
const flat = (s: string) => s.replace(/\s+/g, ' ').trim();

test('P08-06 No-code RAG：六種文件格式', async ({ browser }) => {
  test.setTimeout(30 * 60_000);
  const pid = await ensureZZProject(browser, LLM_PROJECT, '招標逐點素材：大型語言模型（組 D）', LLM_MEMBERS);
  await cleanKb(browser, pid);
  const s = await startScenario(browser, { id: 'P08-06', title: '用六種格式的文件建立 RAG 知識庫並提問', role: 'ra01', manual: MANUAL, project: LLM_PROJECT });
  const p = s.page;
  beforeR6(s, { user: 'ra01', project: LLM_PROJECT, prep: ['交付環境已有拍攝時建立的 RAG 知識庫「ZZ素材_院內規定」。自己練習時把名稱換成自己的前綴（例如 練習_院內規定），練習完刪除知識庫。'], files: [`${sample('八-6', '')} 裡的 6 份文件（${RAG_FILES.join('、')}）`] });

  await s.step('按左側選單的「大型語言模型」', sideLink(p, '大型語言模型'), 'click');
  await s.step('按上方分頁「RAG 知識庫」', llmTabLink(p, 'RAG 知識庫'), 'click');
  const panel = p.getByRole('dialog', { name: '新增 RAG 知識庫' });
  const create = panel.getByRole('form', { name: '新增 RAG 知識庫' });
  // 頁首按鈕在 DOM 前面（面板掛在 body 最後），first() 是頁首的「新增 RAG 知識庫」
  await s.step('按右上角的「新增 RAG 知識庫」', p.getByRole('button', { name: '新增 RAG 知識庫', exact: true }).first(), 'click', { detail: '右側滑出「新增 RAG 知識庫」面板。' });
  await expect(panel).toBeVisible();
  await fillStep(s, `「RAG 知識庫名稱」輸入 ${KB_D}`, create.getByLabel('RAG 知識庫名稱', { exact: true }), KB_D);
  const size = await create.getByLabel('分段長度（字）', { exact: true }).inputValue();
  const overlap = await create.getByLabel('前後重疊（字）', { exact: true }).inputValue();
  console.log(`[P08-06] 分段設定預設：${size}／${overlap}`);
  await s.step('分段長度與前後重疊維持預設', create.getByLabel('分段長度（字）', { exact: true }).locator('xpath=ancestor::form[1]'), undefined, {
    zoom: false,
    detail: `「分段長度（字）」預設 ${size}、「前後重疊（字）」預設 ${overlap}：文件會切成一段一段再建索引，中文的院內規定用預設值即可，一條規定通常不會被切成兩半。長度可設 200～2000 字，重疊要小於長度的一半。`,
  });
  await s.step('按面板下方的「新增 RAG 知識庫」', panel.getByRole('button', { name: '新增 RAG 知識庫', exact: true }), 'click');
  const ok = p.getByRole('status').filter({ hasText: `已新增 RAG 知識庫「${KB_D}」` });
  await expect(ok).toBeVisible();
  await expect(panel).toHaveCount(0);
  await s.step('右上角顯示「已新增 RAG 知識庫」', ok, undefined, { detail: '面板自動關閉，右上角顯示「已新增 RAG 知識庫「…」，可以開始加入文件。」，約 5 秒後消失。' });
  const kbRow = rowOf(p.getByRole('table', { name: 'RAG 知識庫' }), KB_D);
  await expect(kbRow).toBeVisible({ timeout: 30_000 });
  const upload = p.getByRole('form', { name: '加入文件' });
  await expect(upload).toBeVisible({ timeout: 30_000 });
  console.log(`[P08-06] 新知識庫：${flat(await kbRow.innerText())}`);
  await s.step('清單出現新知識庫，右側是它的「文件」區', p.locator('.ui-card').filter({ has: upload }).first(), undefined, {
    zoom: false,
    detail: `新增後自動選取「${KB_D}」，右側「文件（${KB_D}）」還沒有文件。`,
  });
  await uploadStep(s, '「選擇檔案」一次選 6 個檔案', upload.locator('button', { hasText: '選擇檔案' }), RAG_FILES.map((f) => path.join(RAG_DIR, f)), {
    detail: `在 \`範例檔/八-6/\` 資料夾全選 6 個檔案：${RAG_FILES.join('、')}（${FORMAT.join('、')} 各一份，內容為虛構的院內作業說明）。`,
  });
  await s.step('按「加入文件」', upload.getByRole('button', { name: '加入文件', exact: true }), 'click', {
    detail: '平台自動擷取文字、切成片段並建立向量索引，不需撰寫程式。',
  });
  const results = p.getByRole('list', { name: '上傳結果' });
  await s.wait('等待文件處理完成', () => expect(results.getByRole('listitem')).toHaveCount(6, { timeout: 10 * 60_000 }), { manual: false });
  const summary = p.getByText(/可使用 \d+ 份、重複 \d+ 份、未完成 \d+ 份/).first();
  console.log(`[P08-06] 上傳結果：${flat(await summary.innerText())}｜${flat(await results.innerText())}`);
  await expect(summary).toContainText('可使用 6 份');
  await s.step('逐檔顯示結果：可使用 6 份', p.locator('.stack').filter({ has: results }).filter({ has: summary }).last(), undefined, { zoom: false });
  const list = p.getByRole('list', { name: '文件與處理狀態' });
  await expect(list.getByRole('listitem')).toHaveCount(6, { timeout: 60_000 });
  for (const f of RAG_FILES) await expect(list.getByRole('listitem').filter({ hasText: f })).toContainText('可使用');
  console.log(`[P08-06] 文件：${flat(await list.innerText())}`);
  await list.evaluate((el) => el.scrollIntoView({ block: 'center' }));
  await s.step('文件清單 6 種格式都是「可使用」', list, undefined, {
    zoom: false,
    detail: '每份文件列出格式、上傳日期、大小、片段數與狀態；左側知識庫清單同時更新文件數與片段數。',
  });

  // Chat with Knowledge Base
  await s.step('按上方分頁「LLM Playground」', llmTabLink(p, 'LLM Playground'), 'click');
  const modes = p.getByRole('tablist', { name: 'Playground 模式' });
  await s.step('上方切到「Chat with Knowledge Base」', modes.getByRole('tab', { name: 'Chat with Knowledge Base', exact: true }), 'click');
  const kbSel = p.getByLabel('RAG 知識庫', { exact: true });
  const opt = (await kbSel.locator('option', { hasText: KB_D }).first().getAttribute('value')) ?? '';
  await selectStep(s, `左側「RAG 知識庫」選 ${KB_D}`, kbSel, opt);
  const composer = p.getByRole('form', { name: '送出訊息' });
  const noTpl = composer.getByRole('button', { name: '不使用 Prompt', exact: true });
  if (await noTpl.isVisible().catch(() => false)) await noTpl.click();
  const input = p.getByLabel('訊息', { exact: true });
  const answers: string[] = [];
  for (const [i, [q, file, key]] of QUESTIONS.entries()) {
    if (i > 0) {
      await s.step('按「開新對話」，下一題開新的對話', composer.getByRole('button', { name: '開新對話', exact: true }), 'click');
      if ((await kbSel.inputValue()) !== opt) await kbSel.selectOption(opt);
    }
    await input.fill(q);
    await s.step(`第 ${i + 1} 題：輸入問題後按「送出」`, composer, undefined, { detail: `問題：「${q}」` });
    const before = await assistantCount(p);
    await p.getByRole('button', { name: '送出', exact: true }).click();
    const reply = await waitReply(p, before);
    const src = reply.getByRole('list', { name: '參考來源' });
    await expect(src).toBeVisible();
    await reply.evaluate((el) => el.scrollIntoView({ block: 'end' }));
    const all = flat(await reply.innerText());
    const answer = all.split('參考來源')[0].replace(/^模型[:：]\s*/, '').trim();
    const srcText = flat(await src.innerText());
    const ok = answer.includes(key) && srcText.includes(file);
    answers.push(`${i + 1}. ${q} → ${ok ? '符合' : '不符'}（${key}／${file}）：${answer}`);
    console.log(`[P08-06] ${q} → ${answer}｜來源：${srcText.slice(0, 200)}｜${ok ? '符合' : '不符'}`);
    await s.step(`第 ${i + 1} 題的回答與參考來源 ${file}`, p.getByRole('list', { name: '對話內容' }), undefined, {
      zoom: false,
      detail: `回答：「${answer}」參考來源列出 ${file}（${FORMAT[i]}）的段落。`,
    });
  }
  console.log(`[P08-06] 結果：\n${answers.join('\n')}`);
  await s.finish();
});
