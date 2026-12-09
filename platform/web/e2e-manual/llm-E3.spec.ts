import { expect, test } from '@playwright/test';
import { startScenario } from './kit';
import { KB, PROJECT, PROMPT, assistantCount, llmTabLink, prep, rowOf, sideLink, waitReply } from './llm-common';

// E3 試對話、調整到滿意（研究助理）。前提：E2 已建立 RAG 知識庫「院內作業規範」。對話用平台預設的 gemma-3-4b-it（標題列「模型」可切換已載入的對話模型，本例不換）。
// 涵蓋 Prompt Template（新增、搜尋、套用）、System Prompt 與文字產生設定參數、Free Chat、Chat with Knowledge Base、範本＋知識庫一起用。
// 鏡頭外：prep('e3') 刪掉上次的範本。
test('E3 試對話、調整到滿意', async ({ browser }) => {
  test.setTimeout(20 * 60_000);
  await prep(browser, 'e3');
  const s = await startScenario(browser, { id: 'E3', title: '試對話、調整到滿意', role: 'ra01', manual: '04-研究助理', project: PROJECT });
  const p = s.page;
  s.section(
    '目的',
    '找出適合用途的提問方式與回答設定：存一個 Prompt Template、調整 System Prompt 與文字產生設定參數，再分別用 Free Chat 與 Chat with Knowledge Base 試問，確認回答附上出處。',
  );
  s.section(
    '開始前準備',
    [
      `- 已建立 RAG 知識庫（本例為「${KB}」，見「建立知識庫」）。`,
      '- 系統管理者已在「LLM 模型管理」分頁載入語言模型。LLM Playground 上方的「模型」可切換已載入的對話模型（預設為 gemma-3-4b-it，換模型會開新對話）；模型的量化與資源由系統管理者在「LLM 模型管理」設定。',
    ].join('\n'),
  );

  // 1. Prompt Template
  await s.step('按左側選單的「大型語言模型」', sideLink(p, '大型語言模型'), 'click');
  await s.step('按上方分頁「Prompt Template」', llmTabLink(p, 'Prompt Template'), 'click');
  const form = p.getByRole('form', { name: '新增 Prompt Template' });
  await s.step(`「標題」輸入 ${PROMPT}`, form.getByLabel('標題（必填）', { exact: true }), { fill: PROMPT });
  await s.step('「內容」寫提問方式，{input} 代表問題', form.getByLabel(/^內容（必填/), { fill: '請用病人聽得懂的話回答，最後列出要注意的事項：{input}' });
  await s.step('「tag」輸入 衛教,門診', form.getByLabel('tag（以逗號分隔）', { exact: true }), { fill: '衛教,門診' });
  await s.step('「可見範圍」選「公開」', form.getByLabel('可見範圍', { exact: true }), { select: 'public' }, {
    detail: '「個人」只有自己看得到；「公開（專案成員都看得到）」會出現在其他成員的「公開 Prompt」。',
  });
  await s.step('按「新增 Prompt Template」', form.getByRole('button', { name: '新增 Prompt Template' }), 'click');
  const added = form.getByRole('status').filter({ hasText: `已新增 Prompt Template「${PROMPT}」` });
  await expect(added).toBeVisible();
  await s.step('出現「已新增 Prompt Template」', added);

  await s.step('在「搜尋」輸入 衛教', p.getByLabel('搜尋（標題、內容、tag）', { exact: true }), { fill: '衛教' });
  await s.step('按「搜尋」，找回剛存的範本', p.getByRole('button', { name: '搜尋', exact: true }), 'click');
  const prow = rowOf(p.getByRole('table', { name: 'Prompt Template' }), PROMPT);
  await expect(prow).toBeVisible();
  await s.step('表格列出範本、tag、可見範圍與建立者', prow, undefined, {
    detail: '上方可切換「全部／個人 Prompt／公開 Prompt」，或點 tag 篩選；不要的範本按「刪除」。',
  });

  // 2. System Prompt 與文字產生設定參數
  await s.step('按上方分頁「LLM Playground」', llmTabLink(p, 'LLM Playground'), 'click');
  await expect(p.getByRole('heading', { level: 1, name: 'LLM Playground' })).toBeVisible();
  const modelSel = p.getByLabel('模型', { exact: true });
  await expect(modelSel.locator('option:checked')).toHaveText(/（預設）$/);
  console.log(`[E3] 可選模型：${(await modelSel.locator('option').allInnerTexts()).join('、')}`);
  await s.step('上方「模型」可切換已載入的對話模型', modelSel, undefined, {
    detail: '預設對話模型標「（預設）」；系統管理者在「LLM 模型管理」載入的其他對話模型也會列在這裡。換模型會開始新的對話。本例使用預設的 gemma-3-4b-it。',
  });
  await s.step('按右上角「設定」', p.getByRole('button', { name: '設定', exact: true }), 'click');
  const params = p.getByRole('form', { name: '文字產生設定參數' });
  await expect(params).toBeVisible();
  const panel = p.getByTestId('chat-settings');
  await expect(panel).toContainText('System Prompt 與文字產生設定參數');
  await expect(panel).toContainText('模型的載入、量化與資源在「LLM 模型管理」分頁設定。');
  await s.note('打開「System Prompt 與文字產生設定參數」面板', {
    detail: '面板上方提醒：模型的載入、量化與資源在「LLM 模型管理」分頁設定，這裡只調整回答的方式。',
  });
  // 數字欄位：kit 的 fill 會先清空再逐字輸入，React 會把空白顯示成 0（變成 00.3），所以直接 fill
  const temp = params.getByLabel('Temperature', { exact: true });
  await s.step('「Temperature」改成 0.3，回答較穩定', temp, undefined, {
    detail: '其他參數：Max New Tokens（回答長度上限）、Repetition Penalty、Length Penalty、Top K、Top P，每欄左側有說明。Length Penalty 目前的模型服務不支援，只會儲存。',
  });
  await temp.fill('0.3');
  const maxTok = params.getByLabel('Max New Tokens', { exact: true });
  await s.step('「Max New Tokens」改成 400', maxTok);
  await maxTok.fill('400');
  await expect(temp).toHaveValue('0.3');
  await s.step('「System Prompt」寫模型的角色', params.getByLabel('System Prompt', { exact: true }), {
    fill: '你是醫院的衛教人員，用繁體中文簡短回答，並依院內文件說明。',
  });
  await s.step('按「儲存設定」', params.getByRole('button', { name: '儲存設定', exact: true }), 'click');
  const saved = params.getByRole('status').filter({ hasText: '已儲存文字產生設定參數' });
  await expect(saved).toBeVisible();
  await s.step('出現「已儲存文字產生設定參數」', saved, undefined, { detail: '這組設定是你在這個專案自己的一組，之後發布內部服務會沿用。' });
  await p.getByRole('button', { name: '設定', exact: true }).click(); // 收起面板，讓對話區寬一點

  // 3. Free Chat＋範本
  const modes = p.getByRole('tablist', { name: 'Playground 模式' });
  await expect(modes.getByRole('tab', { name: 'Free Chat', exact: true })).toHaveAttribute('aria-selected', 'true');
  await s.step('左側 Prompt Template 按「公開 Prompt」', p.getByRole('tablist', { name: 'Prompt 範圍' }).getByRole('tab', { name: '公開 Prompt', exact: true }), 'click');
  await s.step(`點選「${PROMPT}」套用`, p.getByRole('list', { name: 'Prompt 清單' }).getByRole('button', { name: PROMPT }), 'click');
  const composer = p.getByRole('form', { name: '送出訊息' });
  await expect(composer).toContainText(`使用 Prompt：${PROMPT}`);
  const input = p.getByLabel('訊息', { exact: true });
  await s.step('輸入框上方顯示「使用 Prompt」，輸入問題', input, { fill: '抽血前需要空腹嗎？' });
  let before = await assistantCount(p);
  await s.step('按「送出」（或按 Enter）', p.getByRole('button', { name: '送出', exact: true }), 'click');
  let reply = await (async () => {
    let r: Awaited<ReturnType<typeof waitReply>> | null = null;
    await s.wait('模型回覆，下方顯示回應時間', async () => {
      r = await waitReply(p, before);
    }, { detail: '第一次對話時模型可能要先載入，會多等幾秒。' });
    return r!;
  })();
  console.log(`[E3] Free Chat：${(await reply.innerText()).replace(/\s+/g, ' ').slice(0, 200)}`);

  // 4. Chat with Knowledge Base（範本＋知識庫一起用）
  await s.step('上方切到「Chat with Knowledge Base」', modes.getByRole('tab', { name: 'Chat with Knowledge Base', exact: true }), 'click', {
    detail: '切換模式會開始新的對話；已套用的 Prompt 會保留，可以和知識庫一起用。',
  });
  const kbSel = p.getByLabel('RAG 知識庫', { exact: true });
  const opt = (await kbSel.locator('option', { hasText: KB }).first().getAttribute('value')) ?? '';
  await s.step(`左側「RAG 知識庫」選 ${KB}`, kbSel, { select: opt }, { detail: '選好後下方列出這個知識庫的文件與狀態；按「加入文件」可以直接補文件。' });
  const sideDocs = p.getByRole('list', { name: '文件與處理狀態' });
  await expect(sideDocs.getByRole('listitem').first()).toBeVisible();
  await s.step('左欄列出每份文件的狀態與片段數', sideDocs, undefined, {
    detail: '檔名太長時只顯示一行，滑鼠停在檔名上可看完整名稱；「可使用」的文件才會被查詢。',
  });
  await expect(composer).toContainText(`使用 Prompt：${PROMPT}`);
  await s.step('輸入要查證的問題', input, { fill: '複診病人可以用什麼方式報到？' });
  before = await assistantCount(p);
  await s.step('按「送出」', p.getByRole('button', { name: '送出', exact: true }), 'click');
  reply = await (async () => {
    let r: Awaited<ReturnType<typeof waitReply>> | null = null;
    await s.wait('回答下方列出「參考來源」', async () => {
      r = await waitReply(p, before);
    });
    return r!;
  })();
  const src = reply.getByRole('list', { name: '參考來源' });
  const hasSources = (await src.count()) > 0;
  console.log(`[E3] 參考來源：${hasSources ? (await src.innerText()).replace(/\s+/g, ' ') : '（沒有）'}`);
  expect(hasSources, '文件問答沒有參考來源').toBe(true);
  await s.step('來源卡片顯示檔名與段落', src, undefined, { detail: '滑鼠停在來源卡片上可看到引用的原文片段。' });

  // 5. 不用範本比較
  await s.step('想比較時，按「不使用 Prompt」', composer.getByRole('button', { name: '不使用 Prompt', exact: true }), 'click');
  await s.step('再問一次同樣的問題', input, { fill: '複診病人可以用什麼方式報到？' });
  before = await assistantCount(p);
  await s.step('按「送出」', p.getByRole('button', { name: '送出', exact: true }), 'click');
  await s.wait('比較兩次回答的寫法', () => waitReply(p, before), { detail: '套用範本的回答會用較口語的說法並列出注意事項；不套用時依 System Prompt 簡短回答。' });
  await s.step('換題目或設定前，按「開新對話」', composer.getByRole('button', { name: '開新對話', exact: true }), 'click', {
    detail: '切換「Free Chat／Chat with Knowledge Base」或換知識庫，也會開始新的對話。',
  });

  s.section(
    '完成後的樣子',
    `「Prompt Template」有一個公開範本「${PROMPT}」，搜尋 tag 找得到；「設定」裡的文字產生設定參數與 System Prompt 已儲存（之後發布內部服務會沿用）；Chat with Knowledge Base 的回答下方列出「參考來源：檔名 · 段落 N」。`,
  );
  s.section(
    '常見問題',
    [
      '- 回答一直沒出來，出現「模型沒有回應」：訊息還沒送出，按「重試」再送一次；若一直失敗，請系統管理者確認模型已載入。',
      '- Chat with Knowledge Base 的「送出」按不下去：輸入框上方顯示「請先選擇 RAG 知識庫。」，先在左側選一個知識庫。',
      '- 改了設定沒有生效：要按「儲存設定」並看到「已儲存文字產生設定參數」；離開頁面前沒儲存會跳出提醒。',
      '- 不想套用範本：按輸入框上方的「不使用 Prompt」。',
      '- 「模型」選單裡沒有想用的模型：這裡只列已載入的對話模型；請系統管理者在「LLM 模型管理」把模型載入後重新整理頁面。',
      '- 回答沒有參考來源：知識庫裡找不到相關內容，或文件還是「未完成」；請確認文件狀態，或換個問法。',
    ].join('\n'),
  );
  await s.finish();
});
