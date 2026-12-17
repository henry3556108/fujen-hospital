import { expect, test } from '@playwright/test';
import { selectStep } from './acc-common-BR3';
import { startScenario } from './kit';
import { before } from './acc-common-BR6';
import { llmTabLink, rowOf, sideLink } from './llm-common';
import { GW, KB_D, LLM_MEMBERS, LLM_PROJECT, MANUAL, P_PUBLIC, curl, ensureZZProject, withApi, writeEvidence } from './acc-common-D';
import { dropToken, webToken } from './acc-common-BR4';
import { userPage } from '../e2e-acceptance/ops';
import { askB, fillStep } from './acc-common-B2';

// 八-8（ca01，No-code）：在 LLM Playground 選好模型、RAG 知識庫與 Prompt Template 測試一題 →「發布內部服務」→
// 右側面板藍色提示「已帶入 LLM Playground 目前的…」→「發布內容摘要」（模型、知識庫、Prompt Template、System Prompt、參數）→
// 填服務代號、名稱、授權帳號 md01 →「發布」→「RESTful API 呼叫方式」。
// md01（授權）與 vw01（未授權）各自在網頁右上角帳號 →「API 存取權杖」申請「服務呼叫」權杖（畫面上遮蔽）；外部工具以 curl 呼叫：
// md01 3 次 200、vw01 1 次 403。權杖經 stdin 交給 curl，輸出遮成 ***；鏡頭外刪除兩張權杖。
// 前提：P08-02 的公開範本、P08-06 的知識庫。
const SLUG = 'zz-sucai-rules';
const NAME = 'ZZ素材_院內規定問答';
const ENDPOINT = `/api/llm-services/${SLUG}/invoke`;
const TEST_Q = '第一停車場的位置和收費是什麼？';
const CALLS = ['第二停車場每小時多少錢？', '出院手續要在幾點前辦理？', '慢性病連續處方箋要到幾號窗口領藥？'];

type Named = { id: number; name: string; slug?: string; title?: string };

test('P08-08 從 Playground 發布內部服務並以 RESTful API 呼叫', async ({ browser }) => {
  test.setTimeout(25 * 60_000);
  const pid = await ensureZZProject(browser, LLM_PROJECT, '招標逐點素材：大型語言模型（組 D）', LLM_MEMBERS);
  await withApi(browser, 'admin01', async (a) => {
    const base = `/api/projects/${pid}/llm`;
    if (!(await a.get<Named[]>(`${base}/knowledge-bases`)).some((k) => k.name === KB_D)) throw new Error('請先跑 acc-p08-06');
    if (!(await a.get<Named[]>(`${base}/prompts`)).some((x) => x.title === P_PUBLIC)) throw new Error('請先跑 acc-p08-02');
    for (const sv of (await a.get<Named[]>(`${base}/services`)).filter((x) => x.slug === SLUG)) await a.call('DELETE', `${base}/services/${sv.id}`);
  });
  const s = await startScenario(browser, { id: 'P08-08', title: '從 LLM Playground 發布內部服務並以 RESTful API 呼叫', role: 'ca01', manual: MANUAL, project: LLM_PROJECT });
  const p = s.page;
  before(s, { user: 'ca01', project: LLM_PROJECT, prep: [
    '交付環境已有拍攝時建立的 RAG 知識庫「ZZ素材_院內規定」與內部服務 zz-sucai-rules。自己練習時請把名稱、服務代號、權杖名稱的 ZZ素材_／zz-sucai 換成自己的前綴（例如 練習_院內規定、lianxi-rules）。下方指令中的 zz-sucai-rules 要換成自己的服務代號；練習完刪除知識庫、取消發布，並刪除權杖。',
    `要套用的公開範本「${P_PUBLIC}」在八-2 建立；要用的知識庫「${KB_D}」在八-6 建立（6 份文件見八-6 的範例檔）。尚未建立時先做八-2、八-6。`,
    '本節後段改用 md01（授權帳號）與 vw01（未授權）登入申請權杖；資訊人員的呼叫指令需要 curl。',
  ] });

  await s.step('按左側選單的「大型語言模型」', sideLink(p, '大型語言模型'), 'click');
  await s.step('按上方分頁「LLM Playground」', llmTabLink(p, 'LLM Playground'), 'click');
  const modes = p.getByRole('tablist', { name: 'Playground 模式' });
  const composer = p.getByRole('form', { name: '送出訊息' });
  await s.step('上方切到「Chat with Knowledge Base」', modes.getByRole('tab', { name: 'Chat with Knowledge Base', exact: true }), 'click', {
    detail: '左欄上面選 RAG 知識庫，下面選 Prompt Template。',
  });
  const kbSel = p.getByLabel('RAG 知識庫', { exact: true });
  const opt = (await kbSel.locator('option', { hasText: KB_D }).first().getAttribute('value')) ?? '';
  await selectStep(s, `左側「RAG 知識庫」選 ${KB_D}`, kbSel, opt);
  const scope = p.getByRole('tablist', { name: 'Prompt 範圍' });
  await s.step('左側 Prompt Template 按「公開 Prompt」', scope.getByRole('tab', { name: '公開 Prompt', exact: true }), 'click');
  const tplBtn = p.getByRole('list', { name: 'Prompt 清單' }).getByRole('button', { name: P_PUBLIC });
  if ((await tplBtn.getAttribute('aria-pressed')) === 'true') {
    await s.step(`「${P_PUBLIC}」已選取（套用中）`.slice(0, 30), tplBtn);
  } else {
    await s.step(`點選「${P_PUBLIC}」`, tplBtn, 'click');
  }
  await expect(composer).toContainText(`使用 Prompt：${P_PUBLIC}`);
  const modelSel = p.getByLabel('模型', { exact: true });
  const modelName = (await modelSel.locator('option:checked').innerText()).trim();
  console.log(`[P08-08] 模型：${modelName}`);
  await s.step('上方「模型」用預設模型', modelSel, undefined, { detail: `目前是「${modelName}」：管理者指定的平台預設對話模型。` });
  await expect(composer).toContainText(`使用 Prompt：${P_PUBLIC}`);
  const r = await askB(s, p, TEST_Q, '先測試一題：輸入問題後按「送出」');
  await expect(r.getByRole('list', { name: '參考來源' })).toBeVisible();
  const ans = (await r.innerText()).replace(/\s+/g, ' ').split('參考來源')[0].replace(/^模型[:：]\s*/, '').trim();
  console.log(`[P08-08] 測試回覆：${ans}`);
  await s.step('回覆依範本與知識庫回答', r, undefined, { detail: `回覆：「${ans}」` });

  await s.step('按右上「發布內部服務」', p.getByRole('link', { name: '發布內部服務', exact: true }), 'click', {
    detail: '把目前測試中的模型、RAG 知識庫與 Prompt Template 帶到「內部服務」；System Prompt 與文字產生設定參數發布時一起帶入。',
  });
  const panel = p.getByRole('dialog', { name: '發布為內部服務' });
  await expect(panel).toBeVisible();
  const form = panel.getByRole('form', { name: '發布為內部服務' });
  const info = form.getByText('已帶入 LLM Playground 目前的模型、RAG 知識庫與 Prompt Template');
  await expect(info).toBeVisible();
  await s.step('右側滑出面板，提示「已帶入…」', info, undefined, { detail: '畫面切到「內部服務」分頁，右側直接滑出「發布為內部服務」面板，藍色提示「已帶入 LLM Playground 目前的模型、RAG 知識庫與 Prompt Template」。' });
  const summary = form.getByRole('group', { name: '發布內容摘要' });
  await expect(summary).toContainText(KB_D);
  await expect(summary).toContainText(P_PUBLIC);
  console.log(`[P08-08] 摘要：${(await summary.innerText()).replace(/\s+/g, ' ')}`);
  await summary.evaluate((el) => el.scrollIntoView({ block: 'center' }));
  await s.step('「發布內容摘要」列出帶入的設定', summary, undefined, {
    detail: `摘要：${(await summary.innerText()).replace(/\s+/g, ' ').trim()}。文字產生設定參數每個帳號在每個專案各存一組：本節由 ca01 操作，帶入的是 ca01 的設定；八-5 示範的是 ra01 的設定（Temperature 0.5、Top K 40），所以兩節的數值不同。`,
  });
  await fillStep(s, `「服務代號」輸入 ${SLUG}`, form.getByLabel('服務代號（小寫英數字與 -）', { exact: true }), SLUG, { detail: '服務代號會成為呼叫網址的一部分。' });
  await fillStep(s, `「名稱」輸入 ${NAME}`, form.getByLabel('名稱', { exact: true }), NAME);
  const grants = form.getByLabel('授權帳號（以逗號分隔）', { exact: true });
  await fillStep(s, '「授權帳號」輸入 md', grants, 'md');
  const pick = form.getByRole('list', { name: '符合的帳號' }).getByRole('button', { name: /^md01/ });
  await expect(pick).toBeVisible({ timeout: 10_000 });
  await s.step('從下方清單點選 md01', pick, 'click');
  await s.step('按面板下方的「發布」', panel.getByRole('button', { name: '發布', exact: true }), 'click', { detail: '整個發布過程只需填表，不需撰寫程式。發布後面板自動關閉。' });
  const ok = p.getByRole('status').filter({ hasText: `已發布「${NAME}」：POST ${ENDPOINT}` });
  await expect(ok).toBeVisible({ timeout: 60_000 });
  await s.step('右上角顯示「已發布」與呼叫網址', ok);
  await expect(panel).toHaveCount(0);
  const row = rowOf(p.getByRole('table', { name: '已發布的服務' }), NAME);
  await expect(row).toContainText(ENDPOINT);
  await row.evaluate((el) => el.scrollIntoView({ block: 'center' }));
  await s.step('「已發布的服務」列出端點、模型、知識庫與授權帳號', row);
  const howto = p.getByRole('heading', { name: 'RESTful API 呼叫方式' });
  await expect(howto).toBeVisible();
  await howto.evaluate((el) => {
    el.scrollIntoView({ block: 'start' });
    window.scrollBy(0, -90);
  });
  console.log(`[P08-08] 呼叫方式卡：${(await p.locator('.ui-card').filter({ has: howto }).innerText()).replace(/\s+/g, ' ').slice(0, 400)}`);
  await s.step('「RESTful API 呼叫方式」列出取得 Token 與呼叫範例', p.locator('.ui-card').filter({ has: howto }), undefined, { zoom: false, detail: '有多個服務時，用「要呼叫的服務」選要看的服務，預設是剛發布的那一個。' });

  // ---- 外部工具以 curl 呼叫：md01（授權）3 次、vw01（未授權）1 次；權杖由各帳號在網頁申請
  const url = `${GW}${ENDPOINT}`;
  const shownUrl = `https://192.168.1.97${ENDPOINT}`;
  const blocks: { cmd: string; out: string; note?: string }[] = [];
  const secrets: string[] = [];
  const short = (o: string) => {
    const code = /HTTP \d+/.exec(o)?.[0] ?? '';
    const body = o.replace(/\nHTTP \d+\s*$/, '').trim();
    return `${body.length > 150 ? `${body.slice(0, 150)}…` : body}\n${code}`;
  };
  const term = async (caption: string, rows: { cmd: string; out: string }[]) => {
    await s.terminal(caption, 'MAIES — bash', rows.flatMap((r) => [{ cmd: r.cmd }, ...short(r.out).split('\n').map((l) => ({ out: l, mark: /HTTP \d+|"answer"/.test(l) }))]), { hold: 3000 });
  };
  await s.switchUser('md01', LLM_PROJECT);
  await p.goto('/');
  await p.waitForLoadState('networkidle').catch(() => undefined);
  const tMd = await webToken(s, 'md01', 'ZZ素材_LLM服務呼叫', {
    who: '改用 md01 登入，',
    detailScope: 'md01 是「授權帳號」。已加入專案的帳號也可以用專案權杖呼叫；本例選「服務呼叫」：不綁專案，只能呼叫已授權給自己的模型推論與 LLM 內部服務。',
  });
  secrets.push(tMd.raw);
  const mdRows: { cmd: string; out: string }[] = [];
  for (const [i, q] of CALLS.entries()) {
    const r = curl(['-sk', '-X', 'POST', url, '-H', 'Content-Type: application/json', '--data-binary', JSON.stringify({ question: q }), '-w', '\nHTTP %{http_code}\n'], `Authorization: Bearer ${tMd.raw}`);
    const cmd = r.display.replace(GW, 'https://192.168.1.97').replace("-H 'Authorization: Bearer ***'", '-H "Authorization: Bearer $TOKEN"');
    console.log(`[P08-08] md01 第 ${i + 1} 次 → ${r.out.slice(0, 200)}…${r.out.slice(-12).trim()}`);
    blocks.push({ note: `第 ${i + 1} 次：md01（在授權帳號內），權杖 ${tMd.code}（md01 在網頁「API 存取權杖」申請，原文以 *** 表示）`, cmd, out: r.out });
    mdRows.push({ cmd, out: r.out });
  }
  await term('md01 以權杖呼叫服務 3 次，都 HTTP 200', mdRows);

  await s.switchUser('vw01', LLM_PROJECT);
  await p.goto('/');
  await p.waitForLoadState('networkidle').catch(() => undefined);
  const tVw = await webToken(s, 'vw01', 'ZZ素材_LLM服務呼叫', {
    who: '改用 vw01 登入，',
    detailScope: 'vw01 不在這個服務的「授權帳號」內；一樣申請「服務呼叫」權杖，用來示範未授權的呼叫會被拒絕。',
  });
  secrets.push(tVw.raw);
  {
    const r = curl(['-sk', '-X', 'POST', url, '-H', 'Content-Type: application/json', '--data-binary', JSON.stringify({ question: CALLS[0] }), '-w', '\nHTTP %{http_code}\n'], `Authorization: Bearer ${tVw.raw}`);
    const cmd = r.display.replace(GW, 'https://192.168.1.97').replace("-H 'Authorization: Bearer ***'", '-H "Authorization: Bearer $TOKEN"');
    blocks.push({ note: `vw01（不在授權帳號內），權杖 ${tVw.code}（vw01 在網頁「API 存取權杖」申請，原文以 *** 表示）`, cmd, out: r.out });
    await term('vw01 不在授權帳號內：HTTP 403', [{ cmd, out: r.out }]);
  }
  await s.finish();
  void shownUrl;
  for (const [user, t] of [['md01', tMd], ['vw01', tVw]] as const) {
    const { ctx, page } = await userPage(browser, user);
    await page.goto('/');
    await dropToken(page, t.id);
    await ctx.close();
  }
  const file = writeEvidence('08/p08-08_C1.txt', blocks, secrets);
  console.log(`[P08-08] 已寫 ${file}`);
  for (const b of blocks.slice(0, 3)) expect(b.out).toContain('HTTP 200');
  expect(blocks[3].out).toContain('HTTP 403');
});
