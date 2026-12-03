import { expect, test } from '@playwright/test';
import { startScenario } from './kit';
import { llmTabLink, rowOf, sideLink } from './llm-common';
import { GW, KB_D, LLM_MEMBERS, LLM_PROJECT, MANUAL, bearerOf, curl, ensureZZProject, withApi, writeEvidence } from './acc-common-D';

// 八-8 發布內部服務（ca01，No-code）→ 畫面上的 RESTful API 呼叫說明 → 鏡頭外以 curl 實際呼叫（md01 授權、vw01 未授權），
// Token 由瀏覽器登入後攔下（正式機不開放帳密換 Token），經 stdin 交給 curl，輸出檔一律遮成 ***。前提：P08-06 的知識庫。
const SLUG = 'zz-sucai-rules';
const NAME = 'ZZ素材_院內規定問答';
const ENDPOINT = `/api/llm-services/${SLUG}/invoke`;
const QUESTION = '加護病房的探病時間是什麼時候？';

type Named = { id: number; name: string; slug?: string };

test('P08-08 發布內部服務並以 RESTful API 呼叫', async ({ browser }) => {
  test.setTimeout(20 * 60_000);
  const pid = await ensureZZProject(browser, LLM_PROJECT, '招標逐點素材：大型語言模型（組 D）', LLM_MEMBERS);
  await withApi(browser, 'admin01', async (a) => {
    const base = `/api/projects/${pid}/llm`;
    if (!(await a.get<Named[]>(`${base}/knowledge-bases`)).some((k) => k.name === KB_D)) throw new Error('請先跑 acc-p08-06');
    for (const sv of (await a.get<Named[]>(`${base}/services`)).filter((x) => x.slug === SLUG)) await a.call('DELETE', `${base}/services/${sv.id}`);
  });
  const s = await startScenario(browser, { id: 'P08-08', title: '把 LLM 應用發布為內部服務並以 RESTful API 呼叫', role: 'ca01', manual: MANUAL, project: LLM_PROJECT });
  const p = s.page;

  await s.step('按左側選單的「大型語言模型」', sideLink(p, '大型語言模型'), 'click');
  await s.step('按上方分頁「內部服務」', llmTabLink(p, '內部服務'), 'click');
  const form = p.getByRole('form', { name: '發布為內部服務' });
  await s.step(`「服務代號」輸入 ${SLUG}`, form.getByLabel('服務代號（小寫英數字與 -）', { exact: true }), { fill: SLUG }, {
    detail: '服務代號會成為呼叫網址的一部分。',
  });
  await s.step(`「名稱」輸入 ${NAME}`, form.getByLabel('名稱', { exact: true }), { fill: NAME });
  await s.step(`「RAG 知識庫」選 ${KB_D}`, form.getByLabel('RAG 知識庫', { exact: true }), { select: { label: KB_D } });
  const grants = form.getByLabel('授權帳號（以逗號分隔）', { exact: true });
  await s.step('「授權帳號」輸入 md', grants, { fill: 'md' });
  const pick = form.getByRole('list', { name: '符合的帳號' }).getByRole('button', { name: 'md01', exact: true });
  await expect(pick).toBeVisible({ timeout: 10_000 });
  await s.step('從下方清單點選 md01', pick, 'click');
  const summary = form.getByRole('group', { name: '發布內容摘要' });
  await expect(summary).toContainText(KB_D);
  await summary.evaluate((el) => el.scrollIntoView({ block: 'center' }));
  await s.step('確認「發布內容摘要」', summary, undefined, { detail: '摘要列出模型、RAG 知識庫、System Prompt、文字產生設定參數與授權對象。整個發布過程只需填表，不需撰寫程式。' });
  await s.step('按「發布」', form.getByRole('button', { name: '發布', exact: true }), 'click');
  const ok = form.getByRole('status').filter({ hasText: `已發布「${NAME}」：POST ${ENDPOINT}` });
  await expect(ok).toBeVisible({ timeout: 60_000 });
  await s.step('出現「已發布」與呼叫網址', ok);
  const row = rowOf(p.getByRole('table', { name: '已發布的服務' }), NAME);
  await expect(row).toContainText(ENDPOINT);
  await row.evaluate((el) => el.scrollIntoView({ block: 'center' }));
  await s.step('「已發布的服務」列出端點、授權帳號與狀態', row);

  const howto = p.getByRole('heading', { name: 'RESTful API 呼叫方式' });
  await expect(howto).toBeVisible();
  await howto.evaluate((el) => {
    el.scrollIntoView({ block: 'start' });
    window.scrollBy(0, -90);
  });
  await s.step('「RESTful API 呼叫方式」列出取得 Token 與呼叫範例', p.locator('.ui-card').filter({ has: howto }), undefined, { zoom: false });
  await s.finish();

  // ---- 鏡頭外：curl 實際呼叫（C1）
  const url = `${GW}${ENDPOINT}`;
  const body = JSON.stringify({ question: QUESTION });
  const blocks: { cmd: string; out: string; note?: string }[] = [];
  const secrets: string[] = [];
  for (const user of ['md01', 'vw01']) {
    await withApi(browser, user, async (a) => {
      const auth = await bearerOf(a);
      secrets.push(auth.replace(/^Bearer\s+/i, ''));
      const r = curl(['-sk', '-X', 'POST', url, '-H', 'Content-Type: application/json', '--data-binary', body, '-w', '\nHTTP %{http_code}\n'], `Authorization: ${auth}`);
      console.log(`[P08-08] ${user} → ${r.out.slice(-12).trim()}`);
      blocks.push({
        note: `${user}（${user === 'md01' ? '在授權帳號內' : '不在授權帳號內'}）：Token 由 ${user} 在瀏覽器登入平台後取得的 OAuth2 access token，以 *** 遮住`,
        cmd: r.display,
        out: r.out,
      });
    });
  }
  const file = writeEvidence('08/p08-08_C1.txt', blocks, secrets);
  console.log(`[P08-08] 已寫 ${file}`);
  expect(blocks[0].out).toContain('HTTP 200');
  expect(blocks[1].out).toContain('HTTP 403');
});
