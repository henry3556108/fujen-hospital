import { expect, test } from '@playwright/test';
import { selectStep } from './acc-common-BR3';
import { startScenario } from './kit';
import { before } from './acc-common-BR6';
import { llmTabLink, sideLink } from './llm-common';
import { KB_D, LLM_MEMBERS, LLM_PROJECT, MANUAL, ensureZZProject, withApi } from './acc-common-D';
import { askB } from './acc-common-B2';

// 八-7 Prompt Engineering＋RAG 混合：同一則對話同時套用 Prompt Template（要求固定的開頭與結尾格式）與 RAG 知識庫（參考來源）。
// 先示範只用知識庫（不套範本），再同時套用，比較兩次回覆。前提：P08-06 的知識庫。
const TPL = 'ZZ素材_條列回答（個人）';
const TPL_TEXT = '請先寫「【院內規定摘要】」，再用條列方式回答，最後一行寫「（以上依院內文件整理）」。問題：{input}';
const Q = '第一停車場的位置和收費是什麼？';

test('P08-07 Prompt Template 與 RAG 知識庫同時使用', async ({ browser }) => {
  test.setTimeout(15 * 60_000);
  const pid = await ensureZZProject(browser, LLM_PROJECT, '招標逐點素材：大型語言模型（組 D）', LLM_MEMBERS);
  await withApi(browser, 'ra01', async (a) => {
    const base = `/api/projects/${pid}/llm`;
    if (!(await a.get<{ name: string }[]>(`${base}/knowledge-bases`)).some((k) => k.name === KB_D)) throw new Error('請先跑 acc-p08-06');
    // 沿用既有的個人範本（建立方式見八-2）；不存在時才建立
    if ((await a.get<{ id: number; title: string }[]>(`${base}/prompts`)).some((x) => x.title === TPL)) return;
    const r = await a.call('POST', `${base}/prompts`, { title: TPL, content: TPL_TEXT, tags: ['格式'], visibility: 'personal' });
    if (r.status >= 300) throw new Error(`建立範本失敗 HTTP ${r.status} ${JSON.stringify(r.body)}`);
  });
  const s = await startScenario(browser, { id: 'P08-07', title: '同時使用 Prompt Template 與 RAG 知識庫', role: 'ra01', manual: MANUAL, project: LLM_PROJECT });
  const p = s.page;
  before(s, { user: 'ra01', project: LLM_PROJECT, prep: [
    `要用的知識庫「${KB_D}」在八-6 建立；尚未建立時先做八-6。`,
    `先確認個人 Prompt 有「${TPL}」（交付環境已建立）；沒有時再用八-2 的方式新增：標題「${TPL}」、內容「${TPL_TEXT}」、可見範圍「個人」。`,
  ] });

  await s.step('按左側選單的「大型語言模型」', sideLink(p, '大型語言模型'), 'click');
  await s.step('按上方分頁「LLM Playground」', llmTabLink(p, 'LLM Playground'), 'click');
  const modes = p.getByRole('tablist', { name: 'Playground 模式' });
  await s.step('上方切到「Chat with Knowledge Base」', modes.getByRole('tab', { name: 'Chat with Knowledge Base', exact: true }), 'click');
  const kbSel = p.getByLabel('RAG 知識庫', { exact: true });
  const opt = (await kbSel.locator('option', { hasText: KB_D }).first().getAttribute('value')) ?? '';
  await selectStep(s, `左側「RAG 知識庫」選 ${KB_D}`, kbSel, opt);
  const composer = p.getByRole('form', { name: '送出訊息' });
  const noTpl = composer.getByRole('button', { name: '不使用 Prompt', exact: true });
  if (await noTpl.isVisible().catch(() => false)) await noTpl.click();

  // 只用 RAG
  const r1 = await askB(s, p, Q, '先不套範本，輸入問題後按「送出」');
  await expect(r1.getByRole('list', { name: '參考來源' })).toBeVisible();
  console.log(`[P08-07] 只用 RAG：${(await r1.innerText()).replace(/\s+/g, ' ').slice(0, 240)}`);
  await s.step('只用知識庫：回覆附參考來源', r1, undefined, { detail: `回覆：「${(await r1.innerText()).replace(/\s+/g, ' ').split('參考來源')[0].replace(/^模型[:：]\s*/, '').trim()}」` });

  // RAG＋範本：範本在 Free Chat 模式的左欄選，切回 Chat with Knowledge Base 後保留
  await s.step('切到「Free Chat」選範本', modes.getByRole('tab', { name: 'Free Chat', exact: true }), 'click');
  const scope = p.getByRole('tablist', { name: 'Prompt 範圍' });
  await s.step('左側 Prompt Template 按「個人 Prompt」', scope.getByRole('tab', { name: '個人 Prompt', exact: true }), 'click');
  await s.step(`點選「${TPL}」套用`.slice(0, 30), p.getByRole('list', { name: 'Prompt 清單' }).getByRole('button', { name: TPL }), 'click');
  await expect(composer).toContainText(`使用 Prompt：${TPL}`);
  await s.step('切回「Chat with Knowledge Base」', modes.getByRole('tab', { name: 'Chat with Knowledge Base', exact: true }), 'click', {
    detail: '切換模式會開始新的對話；已套用的 Prompt 保留。',
  });
  if ((await kbSel.inputValue()) !== opt) await selectStep(s, `「RAG 知識庫」選 ${KB_D}`, kbSel, opt);
  await expect(composer).toContainText(`使用 Prompt：${TPL}`);
  await s.step('同時選了知識庫並顯示「使用 Prompt」', composer.getByText(`使用 Prompt：${TPL}`));
  const r2 = await askB(s, p, Q, '同一個問題再送出一次');
  const src = r2.getByRole('list', { name: '參考來源' });
  await expect(src).toBeVisible();
  const text = (await r2.innerText()).replace(/\s+/g, ' ');
  console.log(`[P08-07] RAG＋範本：${text.slice(0, 300)}`);
  await s.step('範本＋知識庫：回覆依範本格式並附來源', r2, undefined, {
    detail: `輸入框上方顯示「使用 Prompt：${TPL}」且已選知識庫「${KB_D}」。回覆：「${text.split('參考來源')[0].replace(/^模型[:：]\s*/, '').trim()}」下方「參考來源」列出知識庫文件。`,
  });
  await s.finish();
});
