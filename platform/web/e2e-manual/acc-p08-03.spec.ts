import { expect, test } from '@playwright/test';
import { selectStep } from './acc-common-BR3';
import { startScenario } from './kit';
import { before } from './acc-common-BR6';
import { llmTabLink, sideLink } from './llm-common';
import { KB_D, LLM_MEMBERS, LLM_PROJECT, MANUAL, P_PERSONAL, P_PUBLIC, ensureZZProject, withApi } from './acc-common-D';
import { askB } from './acc-common-B2';

// 八-3 LLM Playground：Free Chat 套用個人 Prompt；Chat with Knowledge Base 套用公開 Prompt。
// 前提：P08-02 的兩個範本、P08-06 的知識庫（ra01 建立）。
test('P08-03 LLM Playground：Free Chat 與 Chat with Knowledge Base', async ({ browser }) => {
  test.setTimeout(15 * 60_000);
  const pid = await ensureZZProject(browser, LLM_PROJECT, '招標逐點素材：大型語言模型（組 D）', LLM_MEMBERS);
  await withApi(browser, 'ra01', async (a) => {
    const titles = (await a.get<{ title: string }[]>(`/api/projects/${pid}/llm/prompts`)).map((x) => x.title);
    if (!titles.includes(P_PERSONAL) || !titles.includes(P_PUBLIC)) throw new Error('請先跑 acc-p08-02');
    const kbs = (await a.get<{ name: string }[]>(`/api/projects/${pid}/llm/knowledge-bases`)).map((x) => x.name);
    if (!kbs.includes(KB_D)) throw new Error('請先跑 acc-p08-06');
  });
  const s = await startScenario(browser, { id: 'P08-03', title: 'LLM Playground 的兩種模式與套用 Prompt', role: 'ra01', manual: MANUAL, project: LLM_PROJECT });
  const p = s.page;
  before(s, { user: 'ra01', project: LLM_PROJECT, prep: [
    `要套用的範本「${P_PERSONAL}」「${P_PUBLIC}」在八-2 建立；尚未建立時先做八-2。`,
    `要用的知識庫「${KB_D}」在八-6 建立（6 份文件見八-6 的範例檔）；尚未建立時先做八-6 第 1～9 步。`,
  ] });

  await s.step('按左側選單的「大型語言模型」', sideLink(p, '大型語言模型'), 'click');
  await s.step('按上方分頁「LLM Playground」', llmTabLink(p, 'LLM Playground'), 'click');
  const modes = p.getByRole('tablist', { name: 'Playground 模式' });
  await expect(modes).toBeVisible();
  await s.step('上方有「Free Chat」與「Chat with Knowledge Base」', modes, undefined, { detail: '對應「至少能夠設定為 Free Chat 與 Chat with Knowledge Base」。' });

  // Free Chat＋個人 Prompt
  await s.step('選「Free Chat」', modes.getByRole('tab', { name: 'Free Chat', exact: true }), 'click');
  const scope = p.getByRole('tablist', { name: 'Prompt 範圍' });
  await s.step('左側 Prompt Template 按「個人 Prompt」', scope.getByRole('tab', { name: '個人 Prompt', exact: true }), 'click');
  await s.step(`點選個人範本「${P_PERSONAL}」`.slice(0, 30), p.getByRole('list', { name: 'Prompt 清單' }).getByRole('button', { name: P_PERSONAL }), 'click');
  const composer = p.getByRole('form', { name: '送出訊息' });
  await expect(composer).toContainText(`使用 Prompt：${P_PERSONAL}`);
  await s.step('輸入框上方顯示「使用 Prompt」', composer.getByText(`使用 Prompt：${P_PERSONAL}`));
  const r1 = await askB(s, p, '開刀後回家要注意什麼？');
  console.log(`[P08-03] Free Chat：${(await r1.innerText()).replace(/\s+/g, ' ').slice(0, 200)}`);
  await s.step('Free Chat 依個人範本回覆', r1, undefined, { detail: '本模式不查知識庫，直接由模型回答。' });

  // Chat with Knowledge Base＋公開 Prompt：KB 模式左欄是 RAG 知識庫，Prompt 在 Free Chat 選好後切換過去會保留
  await s.step('左側 Prompt Template 按「公開 Prompt」', scope.getByRole('tab', { name: '公開 Prompt', exact: true }), 'click');
  await s.step(`點選公開範本「${P_PUBLIC}」`.slice(0, 30), p.getByRole('list', { name: 'Prompt 清單' }).getByRole('button', { name: P_PUBLIC }), 'click');
  await expect(composer).toContainText(`使用 Prompt：${P_PUBLIC}`);
  await s.step('上方切到「Chat with Knowledge Base」', modes.getByRole('tab', { name: 'Chat with Knowledge Base', exact: true }), 'click', {
    detail: '這個模式左側顯示 RAG 知識庫；在 Free Chat 選好的 Prompt 切換後仍保留，輸入框上方顯示「使用 Prompt」。',
  });
  const kbSel = p.getByLabel('RAG 知識庫', { exact: true });
  const opt = (await kbSel.locator('option', { hasText: KB_D }).first().getAttribute('value')) ?? '';
  await selectStep(s, `左側「RAG 知識庫」選 ${KB_D}`, kbSel, opt);
  await expect(composer).toContainText(`使用 Prompt：${P_PUBLIC}`);
  await s.step('輸入框上方仍顯示「使用 Prompt」', composer.getByText(`使用 Prompt：${P_PUBLIC}`));
  const r2 = await askB(s, p, '加護病房一次可以幾位訪客？');
  const src = r2.getByRole('list', { name: '參考來源' });
  await expect(src).toBeVisible();
  console.log(`[P08-03] KB：${(await r2.innerText()).replace(/\s+/g, ' ').slice(0, 240)}`);
  await s.step('回覆依公開範本作答，下方列出參考來源', r2, undefined, {
    detail: `輸入框上方顯示「使用 Prompt：${P_PUBLIC}」，回覆下方「參考來源」列出知識庫文件。`,
  });
  await s.finish();
});
