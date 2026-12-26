import fs from 'node:fs';
import path from 'node:path';
import { expect, test } from '@playwright/test';
import { ROOT, startScenario } from './kit';
import { apiAs, assistantCount, llmTabLink, sideLink, waitReply } from './llm-common';
import { LLM_DATA, PROJECT, cleanup, ensureProject, llmBaseFor, promptBody, setGenerationParams, writeSubs, type Sub } from './demo-llm-common';
import { sideNav } from '../e2e-acceptance/helpers';

// 演示影片 10　病歷整理與研究文件問答（B-07）：pi01（王醫師）。
// 研究文件知識庫問答（排除條件、資料使用規範，回答附出處）→ 病人紀錄知識庫＋提示範本整理治療歷程時間軸
// → 問病歷沒寫的事（答「病歷中沒有提到」）→（admin01）稽核看剛才的 LLM 查詢 → 把時間軸發布成內部服務（API）。
// 專案讀 DEMO_PROJECT（smoke 用 SMOKE-…，正式錄影預設「肝癌 TACE 預後研究」），全部模擬資料。模型用平台預設（gemma-3-27b-it-qat-q4_0-gguf）。
const KB_DOCS = 'TACE 研究文件';
const KB_REC = '病人紀錄';
const PROMPT = '治療歷程時間軸';
// 服務代號全平台唯一：smoke 專案用自己的代號，免得和正式專案或上一輪 smoke 撞名
const SLUG = process.env.DEMO_TIMELINE_SLUG || (process.env.DEMO_SMOKE === '1' ? `smoke-timeline-${Date.now().toString(36)}` : 'g4-timeline');
const SERVICE = '治療歷程時間軸';
const PATIENT = 'SYN-42-1003';
const RESEARCH_DIR = path.join(LLM_DATA, '研究文件');
const DOCX = ['模擬研究計畫書.docx', '模擬IRB核准書.docx', '院內研究資料使用規範-範本.docx'];
const RECORD_TXT = path.join(LLM_DATA, '病歷', `${PATIENT}.txt`);
const QA_SYSTEM = '你是協助研究團隊的助理，只根據提供的院內文件用繁體中文回答，並標出引用的文件與段落；文件沒有寫的請回答「文件中沒有提到」，不要自己推測。';
const TIMELINE_SYSTEM = promptBody('治療歷程時間軸.txt').replace('{input}', '').trim();

export const SUBS: Sub[] = [
  { zh: '這裡的語言模型跑在醫院自己的主機上，病人資料不會傳到院外。', en: "The language model runs on the hospital's own server; patient data never leaves the hospital." },
  { zh: '把研究計畫書和院內規範放進知識庫，之後直接用問的。', en: 'Put the study protocol and hospital rules into a knowledge base, then just ask.' },
  { zh: '先把回答設定成穩定、夠長，temperature 設 0。', en: 'Set answers to be stable and long enough; temperature is set to 0.' },
  { zh: '回答會附上出自哪份文件、哪一段，可以直接核對。', en: 'Each answer shows which document and passage it came from.' },
  { zh: '不確定能不能做的事，直接問規範，不用再翻文件。', en: 'Not sure what is allowed? Ask the rules instead of digging through documents.' },
  { zh: '接著處理臨床上最花時間的事：整理一位病人的治療歷程。', en: "Next, the most time-consuming task: summarizing one patient's treatment history." },
  { zh: '選提示範本「治療歷程時間軸」，一鍵整理成時間軸。', en: 'Pick the "treatment timeline" prompt to organize the record in one click.' },
  { zh: '時間軸依日期列出診斷、每次 TACE、AFP 與影像變化。', en: 'The timeline lists diagnosis, each TACE, AFP and imaging changes by date.' },
  { zh: '時間軸的內容都標出引用的病歷段落，可以逐一核對。', en: 'The timeline cites the record passages it is based on, so each point can be checked.' },
  { zh: '病歷沒寫的，模型會直接說沒有提到，不會自己編。', en: 'If the record does not say it, the model says so instead of making it up.' },
  { zh: '好用的設定可以發布成 API，之後接到院內系統。', en: 'A useful setup can be published as an API for hospital systems.' },
  { zh: '誰在什麼時候查了哪位病人，都留有紀錄。', en: 'Who looked up which patient, and when, is all recorded.' },
];
const C = SUBS.map((x) => x.zh);
const flat = (t: string) => t.replace(/\s+/g, ' ').trim();

test('demo-10 病歷整理與研究文件問答', async ({ browser }) => {
  test.setTimeout(45 * 60_000);
  writeSubs('10', SUBS);
  const facts: string[] = [];
  const log = (t: string) => { facts.push(t); console.log(`[demo-10] ${t}`); };

  // ── 鏡頭外前置（admin01）：建專案、成員、清掉上次示範資料 ──
  const admin = await apiAs(browser, 'admin01');
  let pid = 0;
  try {
    pid = await ensureProject(admin);
    log(`專案「${PROJECT}」#${pid}`);
    await cleanup(admin, pid, { kbs: [KB_DOCS, KB_REC], prompts: [PROMPT], services: [SLUG] });
  } finally {
    await admin.close();
  }
  // 錄影帳號 pi01：temperature 0、max tokens 2048（文字產生設定參數）
  await setGenerationParams(browser, 'pi01', pid, { temperature: 0, max_new_tokens: 2048, system_prompt: QA_SYSTEM });

  const s = await startScenario(browser, { id: 'demo-10', title: '病歷整理與研究文件問答', role: 'pi01', manual: 'demo', project: PROJECT });
  const p = s.page;
  s.section('目的', '用院內主機上的大型語言模型，問研究文件（計畫書、IRB、資料使用規範）並附出處；再把一位病人的病歷整理成治療歷程時間軸，病歷沒寫的答「病歷中沒有提到」；最後看稽核紀錄，並把時間軸發布成 API。所有病歷為模擬資料。');
  s.section('開始前準備', '- 帳號在專案有 Coding 權限。\n- 研究文件（模擬計畫書、IRB、資料使用規範）與一位病人的模擬病歷。\n- 系統管理者已載入對話模型（本平台預設為 gemma-3-27b-it-qat-q4_0-gguf，跑在院內主機）。');

  // 1. 片頭：模型跑在院內主機
  await s.step('按左側選單的「大型語言模型」', sideLink(p, '大型語言模型'), 'click');
  await expect(p.getByRole('heading', { level: 1, name: 'LLM Playground' })).toBeVisible({ timeout: 30_000 });
  const modelSel = p.getByLabel('模型', { exact: true });
  log(`Playground 可選模型：${flat((await modelSel.locator('option').allInnerTexts()).join('、'))}`);
  await s.step(C[0], modelSel, undefined, { detail: '上方「模型」顯示目前使用的對話模型（標「（預設）」）；模型與資料都在院內主機，病歷為模擬資料。' });

  // 2. 研究文件知識庫
  await s.step(C[1], llmTabLink(p, 'RAG 知識庫'), 'click');
  await expect(p.getByRole('heading', { level: 1, name: 'RAG 知識庫' })).toBeVisible();
  await createKb(s, p, KB_DOCS);
  await warmEmbed(browser, pid, KB_DOCS, log);
  const docFiles = DOCX.map((f) => path.join(RESEARCH_DIR, f));
  await uploadDocs(s, p, docFiles, DOCX, log);

  // 3. Playground 設定（temperature 0、max tokens 2048）
  await s.step('按上方分頁「LLM Playground」', llmTabLink(p, 'LLM Playground'), 'click');
  await s.step('按右上角「設定」', p.getByRole('button', { name: '設定', exact: true }), 'click');
  const params = p.getByRole('form', { name: '文字產生設定參數' });
  await expect(params).toBeVisible({ timeout: 30_000 });
  const temp = params.getByLabel('Temperature', { exact: true });
  await temp.fill('0');
  await s.step(C[2], temp, undefined, { detail: 'Temperature 0 讓回答最穩定；Max New Tokens 設 2048，長回答才不會被截斷。' });
  const maxTok = params.getByLabel('Max New Tokens', { exact: true });
  await maxTok.fill('2048');
  await params.getByLabel('System Prompt', { exact: true }).fill(QA_SYSTEM);
  await s.step('按「儲存設定」', params.getByRole('button', { name: '儲存設定', exact: true }), 'click');
  await expect(params.getByRole('status').filter({ hasText: '已儲存文字產生設定參數' })).toBeVisible();
  await p.keyboard.press('Escape'); // 收起設定面板
  await expect(params).toBeHidden({ timeout: 10_000 }).catch(() => undefined);

  // 4. 問排除條件（附出處）
  const modes = p.getByRole('tablist', { name: 'Playground 模式' });
  await s.step('上方切到「Chat with Knowledge Base」', modes.getByRole('tab', { name: 'Chat with Knowledge Base', exact: true }), 'click');
  const kbSel = p.getByLabel('RAG 知識庫', { exact: true });
  const optDocs = (await kbSel.locator('option', { hasText: KB_DOCS }).first().getAttribute('value')) ?? '';
  await s.step(`左側「RAG 知識庫」選 ${KB_DOCS}`, kbSel, { select: optDocs });
  const input = p.getByLabel('訊息', { exact: true });
  await ask(s, p, input, C[3], '這個研究的收案排除條件有哪些？', log, true);

  // 5. 問資料使用規範
  await ask(s, p, input, C[4], '研究資料可以帶回家用自己的電腦分析嗎？', log, true);

  // 6. 病人紀錄知識庫
  await s.step(C[5], llmTabLink(p, 'RAG 知識庫'), 'click');
  await createKb(s, p, KB_REC);
  await warmEmbed(browser, pid, KB_REC, log);
  await uploadDocs(s, p, [RECORD_TXT], [`${PATIENT}.txt`], log);

  // 7. 提示範本：治療歷程時間軸
  await s.step('按上方分頁「Prompt Template」', llmTabLink(p, 'Prompt Template'), 'click');
  await s.step('按右上角「新增 Prompt Template」', p.getByRole('button', { name: '新增 Prompt Template' }).first(), 'click');
  const pf = p.getByRole('form', { name: '新增 Prompt Template' });
  await expect(pf).toBeVisible({ timeout: 15_000 });
  await s.step(`「標題」輸入 ${PROMPT}`, pf.getByLabel('標題（必填）', { exact: true }), { fill: PROMPT });
  await s.step('「內容」貼上時間軸的提問方式', pf.getByLabel(/^內容（必填/), { fill: promptBody('治療歷程時間軸.txt') });
  await s.step('「可見範圍」選「公開」', pf.getByLabel('可見範圍', { exact: true }), { select: 'public' });
  await s.step('按「新增」', p.getByRole('dialog').getByRole('button', { name: '新增', exact: true }), 'click');
  await expect(p.getByRole('status').filter({ hasText: `已新增 Prompt Template「${PROMPT}」` })).toBeVisible({ timeout: 30_000 });

  // 8. 整理治療歷程時間軸：Chat with Knowledge Base 左欄上面選病人紀錄知識庫、下面直接套用 Prompt Template（G4-04）
  await s.step('回到「LLM Playground」', llmTabLink(p, 'LLM Playground'), 'click');
  await expect(modes.getByRole('tab', { name: 'Chat with Knowledge Base', exact: true })).toBeVisible({ timeout: 15_000 });
  if ((await modes.getByRole('tab', { name: 'Chat with Knowledge Base', exact: true }).getAttribute('aria-selected')) !== 'true') {
    await s.step('上方切到「Chat with Knowledge Base」', modes.getByRole('tab', { name: 'Chat with Knowledge Base', exact: true }), 'click');
  }
  const optRec = (await kbSel.locator('option', { hasText: KB_REC }).first().getAttribute('value')) ?? '';
  await s.step(`左側「RAG 知識庫」選 ${KB_REC}`, kbSel, { select: optRec });
  await s.step('左側下方 Prompt Template 按「公開 Prompt」', p.getByRole('tablist', { name: 'Prompt 範圍' }).getByRole('tab', { name: '公開 Prompt', exact: true }), 'click');
  await s.step(C[6], p.getByRole('list', { name: 'Prompt 清單' }).getByRole('button', { name: PROMPT }), 'click');
  const composer = p.getByRole('form', { name: '送出訊息' });
  await expect(composer).toContainText(`使用 Prompt：${PROMPT}`);
  const timelineReply = await ask(s, p, input, C[7], `請整理 ${PATIENT} 這位病人的治療歷程時間軸。`, log, false);
  const timelineText = flat(await timelineReply.innerText());
  log(`時間軸回答（節錄）：${timelineText.slice(0, 400)}`);
  fs.writeFileSync(path.join(ROOT, `demo-10-timeline-${PATIENT}.md`), `# ${PATIENT} 治療歷程時間軸（模擬資料）\n\n${(await timelineReply.innerText()).trim()}\n`);
  const tlSrc = timelineReply.getByRole('list', { name: '參考來源' });
  if (await tlSrc.count()) await s.step(C[8], tlSrc, undefined, { detail: '時間軸每一點都可對照引用的病歷段落。' });
  else log('警告：時間軸回答沒有「參考來源」卡片');

  // 9. 問病歷沒寫的事（沿用時間軸範本，與驗證試跑一致；範本與知識庫 grounding 都會答「沒有提到」）
  const noReply = await ask(s, p, input, C[9], `${PATIENT} 這位病人有沒有做過肝臟移植評估？`, log, false);
  const noText = flat(await noReply.innerText());
  log(`沒寫的事 → 回答：${noText.slice(0, 200)}`);
  if (!/沒有提到|未提及|沒有提及|沒有記載/.test(noText)) log(`警告：預期回「病歷中沒有提到」，實際：${noText.slice(0, 120)}`);

  // 10. 發布時間軸成內部服務（API）：選「治療歷程時間軸」提示範本＋病人紀錄知識庫，授權 ca01
  await s.step('按上方分頁「內部服務」', llmTabLink(p, '內部服務'), 'click');
  await s.step('按右上角「發布為內部服務」', p.getByRole('button', { name: '發布為內部服務' }).first(), 'click');
  const sf = p.getByRole('form', { name: '發布為內部服務' });
  await expect(sf).toBeVisible({ timeout: 15_000 });
  await s.step(`「服務代號」輸入 ${SLUG}`, sf.getByLabel('服務代號（小寫英數字與 -）', { exact: true }), { fill: SLUG });
  await s.step(`「名稱」輸入 ${SERVICE}`, sf.getByLabel('名稱', { exact: true }), { fill: SERVICE });
  await s.step(`「RAG 知識庫」選 ${KB_REC}`, sf.getByLabel('RAG 知識庫', { exact: true }), { select: { label: KB_REC } });
  const promptSel = sf.getByLabel('Prompt Template', { exact: true });
  const promptOpt = (await promptSel.locator('option', { hasText: PROMPT }).first().getAttribute('value')) ?? '';
  await s.step(`「Prompt Template」選 ${PROMPT}`, promptSel, { select: promptOpt }, { detail: '發布時把「治療歷程時間軸」範本與病人紀錄知識庫一起存成服務。' });
  const grants = sf.getByLabel('授權帳號（以逗號分隔）', { exact: true });
  await grants.fill('ca');
  const pick = sf.getByRole('list', { name: '符合的帳號' }).getByRole('button', { name: 'ca01', exact: true });
  await expect(pick).toBeVisible({ timeout: 10_000 });
  await s.step('授權帳號選 ca01', pick, 'click');
  await s.step(C[10], p.getByRole('dialog').getByRole('button', { name: '發布', exact: true }), 'click');
  const ok = p.getByRole('status').filter({ hasText: new RegExp(`已發布「${SERVICE}」：POST`) });
  await expect(ok).toBeVisible({ timeout: 60_000 });
  log(`發布結果：${flat(await ok.innerText())}`);
  const svcRow = p.getByRole('table', { name: '已發布的服務' }).getByRole('row').filter({ hasText: SERVICE });
  await expect(svcRow).toBeVisible({ timeout: 15_000 });
  await svcRow.evaluate((el) => el.scrollIntoView({ block: 'center' })).catch(() => undefined);
  await s.step('「已發布的服務」列出端點與授權帳號', svcRow, undefined, { zoom: false });

  // 鏡頭外：ca01 試呼叫一次，確認 API 真的可用
  {
    const ca = await apiAs(browser, 'ca01');
    try {
      const r = await ca.call<{ answer?: string; sources?: unknown[] }>('POST', `/api/llm-services/${SLUG}/invoke`, { question: `請整理 ${PATIENT} 的治療歷程時間軸` });
      log(`ca01 呼叫時間軸 API → HTTP ${r.status}；回答節錄：${flat(JSON.stringify(r.body)).slice(0, 200)}`);
    } finally {
      await ca.close();
    }
  }

  // 11. 稽核：LLM 查詢（admin01；有「LLM」類別就用它，沒有就用「推論」；動作 llm.chat。稽核頁的改版由另一組負責，見 G4-05／06）
  const piHasAudit = await sideNav(p).getByRole('link', { name: '稽核與審核', exact: true }).count();
  log(`pi01 是否有「稽核與審核」入口：${piHasAudit > 0 ? '有' : '沒有（需 admin01）'}`);
  await s.switchUser('admin01');
  await p.goto('/');
  await p.waitForLoadState('networkidle').catch(() => undefined);
  await s.step('資訊室用管理員開「稽核與審核」', sideNav(p).getByRole('link', { name: '稽核與審核', exact: true }), 'click');
  const filter = p.getByRole('form', { name: '篩選稽核紀錄' });
  await expect(filter).toBeVisible({ timeout: 30_000 });
  const d = new Date();
  const today = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}T00:00`;
  await filter.getByLabel('開始時間').fill(today);
  const catSel = filter.getByLabel('類別');
  const catOpts = await catSel.locator('option').allInnerTexts();
  log(`稽核類別選項：${catOpts.map((t) => t.trim()).join('、')}`);
  const llmCat = catOpts.find((t) => /^\s*(LLM|大型語言模型)/i.test(t))?.trim();
  if (llmCat) await catSel.selectOption({ label: llmCat });
  else await catSel.selectOption('inference').catch(async () => { await catSel.selectOption({ label: catOpts.find((t) => /推論|inference/i.test(t))?.trim() || '' }); });
  log(`稽核類別選：${llmCat || '推論'}`);
  await s.step(C[11], filter.getByRole('button', { name: '查詢' }), 'click');
  const table = p.getByRole('table', { name: '稽核紀錄' });
  await expect(table).toBeVisible({ timeout: 30_000 });
  const llmRows = table.getByRole('row').filter({ hasText: 'llm.chat' });
  const n = await llmRows.count();
  log(`稽核類別「${llmCat || '推論'}」中 llm.chat 筆數：${n}`);
  if (n > 0) {
    await s.step('列出剛才的 LLM 查詢（llm.chat）', llmRows.first(), undefined, { zoom: false, detail: `LLM 查詢的動作為 llm.chat（類別「${llmCat || '推論'}」）；可看到帳號、時間與對象。` });
    await llmRows.first().click();
    const detail = p.getByRole('dialog').first();
    if (await detail.count()) {
      log(`稽核詳情（節錄）：${flat(await detail.innerText()).slice(0, 300)}`);
      await s.note('右側／彈窗顯示該筆 LLM 查詢的細節');
      await p.keyboard.press('Escape').catch(() => undefined);
    }
  } else {
    await s.note(`稽核類別「${llmCat || '推論'}」：此時尚未出現 llm.chat（見 ISSUES）`);
  }

  s.section('完成後的樣子', `研究文件知識庫「${KB_DOCS}」回答排除條件與資料使用規範都附參考來源；病人紀錄知識庫「${KB_REC}」＋提示範本「${PROMPT}」整理出 ${PATIENT} 的治療歷程時間軸並附引用段落；問病歷沒寫的事回「病歷中沒有提到」；稽核看得到剛才的 llm.chat；時間軸已發布成內部服務 POST /api/llm-services/${SLUG}/invoke，ca01 可呼叫。`);
  s.section('稽核與腳本說明', '稽核頁由系統管理者（admin01）示範；LLM 查詢的動作是 llm.chat。Prompt Template 在 Chat with Knowledge Base 左欄就能直接套用，不必先到 Free Chat。詳見 ISSUES。');
  await s.finish();
  fs.writeFileSync(path.join(ROOT, 'demo-10-facts.txt'), facts.join('\n') + '\n');
});

/** 按右上角開新增面板、填知識庫名稱、送出，等文件區出現 */
async function createKb(s: Awaited<ReturnType<typeof startScenario>>, p: import('@playwright/test').Page, name: string) {
  await s.step('按右上角「新增 RAG 知識庫」', p.getByRole('button', { name: '新增 RAG 知識庫' }).first(), 'click');
  const form = p.getByRole('form', { name: '新增 RAG 知識庫' });
  await expect(form).toBeVisible({ timeout: 15_000 });
  await s.step(`「RAG 知識庫名稱」輸入 ${name}`, form.getByLabel('RAG 知識庫名稱', { exact: true }), { fill: name });
  await s.step('按「新增 RAG 知識庫」', p.getByRole('dialog').getByRole('button', { name: '新增 RAG 知識庫' }), 'click');
  await expect(p.getByRole('heading', { name: `文件（${name}）` })).toBeVisible({ timeout: 30_000 });
}

/** 上傳文件到目前選取的知識庫並等到「未完成 0 份」 */
async function uploadDocs(s: Awaited<ReturnType<typeof startScenario>>, p: import('@playwright/test').Page, files: string[], names: string[], log: (t: string) => void) {
  const upload = p.getByRole('form', { name: '加入文件' });
  // 檔案 input 隱藏（視覺上是「選擇檔案」標籤），直接 setInputFiles，再截圖已選檔案
  await upload.locator('input[type=file]').setInputFiles(files);
  await expect(upload).toContainText(names[0]);
  await s.note('已選要放入的文件', { detail: `本例 ${names.length} 份：${names.join('、')}。` });
  await s.step('按「加入文件」', upload.getByRole('button', { name: '加入文件', exact: true }), 'click');
  const counts = p.getByRole('status').filter({ hasText: /可使用 \d+ 份、重複 \d+ 份、未完成 \d+ 份/ });
  let countText = '';
  await s.wait('處理完成，顯示每份文件的結果', async () => {
    await expect(counts).toBeVisible({ timeout: 600_000 });
    countText = flatten(await counts.innerText());
    log(`加入文件結果：${countText}`);
  });
  if (!countText.includes('未完成 0 份')) log(`警告：有文件未完成（${countText}）`);
}

const flatten = (t: string) => t.replace(/\s+/g, ' ').trim();

/** 送一個問題，等回覆，回傳該則回覆；expectSrc 時檢查有「參考來源」 */
async function ask(s: Awaited<ReturnType<typeof startScenario>>, p: import('@playwright/test').Page, input: import('@playwright/test').Locator, caption: string, question: string, log: (t: string) => void, expectSrc: boolean) {
  await s.step(`輸入問題：${question.length > 20 ? question.slice(0, 18) + '…' : question}`, input, { fill: question });
  const before = await assistantCount(p);
  await s.step('按「送出」', p.getByRole('button', { name: '送出', exact: true }), 'click');
  let reply!: Awaited<ReturnType<typeof waitReply>>;
  await s.wait(caption, async () => { reply = await waitReply(p, before); }, { detail: '27B 模型回答較慢（每題約數秒到數十秒）。' });
  const text = flatten(await reply.innerText());
  log(`問「${question}」→ ${text.slice(0, 220)}`);
  if (expectSrc) {
    const src = reply.getByRole('list', { name: '參考來源' });
    const has = (await src.count()) > 0;
    if (has) { log(`參考來源：${flatten(await src.innerText())}`); await s.step('回答下方列出「參考來源」', src, undefined, { detail: '滑鼠停在來源卡片上可看到引用的原文片段。' }); }
    else log('警告：回答沒有「參考來源」');
  }
  return reply;
}

/** 鏡頭外：對某知識庫送一次檢索，讓向量模型先載入（避免第一次上傳逾時） */
async function warmEmbed(browser: Parameters<typeof apiAs>[0], pid: number, kbName: string, log: (t: string) => void) {
  const admin = await apiAs(browser, 'admin01');
  try {
    const kbs = await admin.get<{ id: number; name: string }[]>(`${llmBaseFor(pid)}/knowledge-bases`);
    const kb = kbs.find((k) => k.name === kbName);
    if (kb) { const r = await admin.call('POST', `${llmBaseFor(pid)}/knowledge-bases/${kb.id}/search`, { query: '暖機', k: 1 }); log(`向量模型暖機（${kbName}）→ HTTP ${r.status}`); }
  } finally {
    await admin.close();
  }
}
