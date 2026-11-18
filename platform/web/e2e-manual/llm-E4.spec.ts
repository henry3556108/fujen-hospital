import { expect, test, type Browser } from '@playwright/test';
import { startScenario } from './kit';
import { KB, PROJECT, SERVICE, SLUG, apiAs, llmTabLink, prep, rowOf, sideLink } from './llm-common';

// E4 發布成內部服務（程式助理）。前提：E2 的 RAG 知識庫。System Prompt 與文字產生設定參數每個帳號各一組，發布時用 ca01 自己的，
// 所以先在 LLM Playground 存好再發布。畫面上有 Token 取得方式與呼叫範例，沒有試呼叫按鈕：
// 鏡頭外以 md01（授權）、vw01（未授權）的網頁登入身分實際呼叫，結果寫進終端機紀錄。鏡頭外：prep('e4') 取消上次的發布。
const ENDPOINT = `/api/llm-services/${SLUG}/invoke`;
const QUESTION = '複診病人可以用什麼方式報到？';

async function invoke(browser: Browser, user: string, question: string) {
  const a = await apiAs(browser, user);
  try {
    const r = await a.call<{ answer?: string; sources?: { filename: string }[] }>('POST', ENDPOINT, { question });
    const body = typeof r.body === 'string' ? r.body : JSON.stringify(r.body);
    console.log(`[E4] ${user} 呼叫 → HTTP ${r.status} ${body.slice(0, 300)}`);
    return r;
  } finally {
    await a.close();
  }
}

test('E4 發布成內部服務', async ({ browser }) => {
  test.setTimeout(20 * 60_000);
  await prep(browser, 'e4');
  const s = await startScenario(browser, { id: 'E4', title: '發布成內部服務', role: 'ca01', manual: '05-程式助理', project: PROJECT });
  const p = s.page;
  s.section('目的', '把調好的問答（模型、RAG 知識庫、System Prompt 與文字產生設定參數）發布成院內服務，讓其他系統用 RESTful API 呼叫，不需要寫程式。');
  s.section(
    '開始前準備',
    [
      `- 已建立 RAG 知識庫（本例「${KB}」）。`,
      '- 發布時使用你自己帳號在這個專案的 System Prompt 與文字產生設定參數，請先在「LLM Playground › 設定」存好。',
      '- 決定哪些帳號可以呼叫這個服務（授權帳號）。',
    ].join('\n'),
  );

  // 1. 先存好自己的回答設定
  await s.step('按左側選單的「大型語言模型」', sideLink(p, '大型語言模型'), 'click');
  await s.step('在「LLM Playground」按右上角「設定」', p.getByRole('button', { name: '設定', exact: true }), 'click');
  const params = p.getByRole('form', { name: '文字產生設定參數' });
  await expect(params).toBeVisible();
  await params.getByLabel('Temperature', { exact: true }).fill('0.3');
  await s.step('「System Prompt」寫服務的回答規則', params.getByLabel('System Prompt', { exact: true }), {
    fill: '你是醫院的服務台人員，依院內文件用繁體中文簡短回答；文件沒有寫的請回答「請洽服務台」。',
  }, { detail: '本例同時把 Temperature 設為 0.3，讓回答較穩定。' });
  await s.step('按「儲存設定」', params.getByRole('button', { name: '儲存設定', exact: true }), 'click');
  await expect(params.getByRole('status').filter({ hasText: '已儲存文字產生設定參數' })).toBeVisible();

  // 2. 發布
  await s.step('按上方分頁「內部服務」', llmTabLink(p, '內部服務'), 'click');
  await expect(p.getByRole('heading', { level: 1, name: '內部服務' })).toBeVisible();
  const form = p.getByRole('form', { name: '發布為內部服務' });
  await s.step(`「服務代號」輸入 ${SLUG}`, form.getByLabel('服務代號（小寫英數字與 -）', { exact: true }), { fill: SLUG }, {
    detail: '服務代號會成為呼叫網址的一部分，只能用小寫英文、數字與「-」，全平台不能重複。',
  });
  await s.step(`「名稱」輸入 ${SERVICE}`, form.getByLabel('名稱', { exact: true }), { fill: SERVICE });
  await s.step(`「RAG 知識庫」選 ${KB}`, form.getByLabel('RAG 知識庫', { exact: true }), { select: { label: KB } }, {
    detail: '選「不使用」時，服務只用模型回答，不查文件。',
  });
  const grants = form.getByLabel('授權帳號（以逗號分隔）', { exact: true });
  await s.step('「授權帳號」輸入帳號開頭 md', grants, { fill: 'md' });
  const pick = form.getByRole('list', { name: '符合的帳號' }).getByRole('button', { name: 'md01', exact: true });
  await expect(pick).toBeVisible({ timeout: 10_000 });
  await s.step('從下方清單點選 md01', pick, 'click', {
    detail: '本專案成員排在前面；不是成員的帳號會標「（不是本專案成員）」。點一下即加入，可再輸入下一個帳號。',
  });
  await expect(grants).toHaveValue(/md01/);
  const summary = form.getByRole('group', { name: '發布內容摘要' });
  await expect(summary).toContainText(KB);
  await expect(summary).toContainText('gemma-3-4b-it（對話）');
  await expect(summary).toContainText('（RAG 知識庫檢索）');
  console.log(`[E4] 發布內容摘要：${(await summary.innerText()).replace(/\s+/g, ' ')}`);
  await summary.evaluate((el) => el.scrollIntoView({ block: 'center' }));
  await s.step('確認「發布內容摘要」', summary, undefined, {
    detail: '摘要列出這次會用的模型、RAG 知識庫、System Prompt、文字產生設定參數與授權對象。「模型」只列這個服務實際會用的：對話模型，選了 RAG 知識庫時再加上它的向量模型。已載入多個對話模型時，表單會多一欄「模型」可以選，預設模型標「（預設）」。',
  });
  await s.step('按「發布」', form.getByRole('button', { name: '發布', exact: true }), 'click');
  const ok = form.getByRole('status').filter({ hasText: `已發布「${SERVICE}」：POST ${ENDPOINT}` });
  await expect(ok).toBeVisible({ timeout: 60_000 });
  await s.step('出現「已發布」與呼叫網址', ok);
  const row = rowOf(p.getByRole('table', { name: '已發布的服務' }), SERVICE);
  await expect(row).toContainText(ENDPOINT);
  await row.evaluate((el) => el.scrollIntoView({ block: 'center' })); // 避免被上方固定的頂端列擋住
  await s.step('「已發布的服務」列出端點與授權帳號', row);

  // 3. 呼叫方式
  const howto = p.getByRole('heading', { name: 'RESTful API 呼叫方式' });
  await expect(howto).toBeVisible();
  await howto.evaluate((el) => {
    el.scrollIntoView({ block: 'start' });
    document.querySelector('main')?.scrollBy?.(0, -90);
    window.scrollBy(0, -90);
  });
  await s.step('下方「RESTful API 呼叫方式」有呼叫範例', p.locator('.ui-card').filter({ has: howto }), undefined, {
    zoom: false,
    detail: '「取得 Token」：外部工具用授權帳號在瀏覽器登入一次換得 Token（有效 5 分鐘）；「呼叫」：帶著 Token 以 POST 送出 {"question": "…"}。可以直接複製給資訊人員。',
  });

  // 鏡頭外試呼叫：授權、未授權
  const granted = await invoke(browser, 'md01', QUESTION);
  const denied = await invoke(browser, 'vw01', QUESTION);
  console.log(`[E4] 試呼叫結果：md01 ${granted.status}、vw01 ${denied.status}`);
  expect(granted.status).toBe(200);
  expect(denied.status).toBe(403);

  await row.evaluate((el) => el.scrollIntoView({ block: 'center' }));
  await s.step('暫時不開放時按「停用」', row.getByRole('button', { name: '停用', exact: true }), 'click', {
    detail: '停用後呼叫會被拒絕（HTTP 409）；按「啟用」恢復。不再需要時按「取消發布」。',
  });
  await expect(row.getByRole('cell', { name: '停用', exact: true })).toBeVisible();
  await s.step('狀態變成「停用」', row.getByRole('cell', { name: '停用', exact: true }));
  const off = await invoke(browser, 'md01', '停用後再呼叫');
  expect(off.status).toBe(409);
  await s.step('要恢復時按「啟用」', row.getByRole('button', { name: '啟用', exact: true }), 'click');
  await expect(row.getByRole('cell', { name: '啟用', exact: true })).toBeVisible();
  await s.step('服務恢復「啟用」', row.getByRole('cell', { name: '啟用', exact: true }));

  const answer = (granted.body as { answer?: string }).answer ?? '';
  const files = [...new Set(((granted.body as { sources?: { filename: string }[] }).sources ?? []).map((x) => x.filename))];
  s.section(
    '完成後的樣子',
    `「已發布的服務」出現「${SERVICE}」，端點為 POST ${ENDPOINT}，狀態「啟用」。授權帳號 md01 用自己的 Token 呼叫成功（HTTP 200）${files.length ? `，回答引用 ${files.join('、')}` : ''}；未授權的 vw01 被拒絕（HTTP 403）；停用期間呼叫回 HTTP 409。`,
  );
  s.section(
    '呼叫範例（Python）',
    [
      '畫面上的範例是 curl，以下是同一個端點的 Python 寫法，已用授權帳號實際呼叫成功。平台網址與 Token 請換成貴院環境；Token 的取得方式見畫面「取得 Token」。',
      '',
      '```python',
      'import requests',
      '',
      'PLATFORM = "https://<平台網址>"',
      'TOKEN = "<授權帳號的 access_token>"',
      '',
      'r = requests.post(',
      `    f"{PLATFORM}${ENDPOINT}",`,
      '    headers={"Authorization": f"Bearer {TOKEN}"},',
      `    json={"question": "${QUESTION}"},`,
      '    timeout=60,',
      ')',
      'r.raise_for_status()',
      'data = r.json()',
      'print(data["answer"])                            # 回答',
      'print([s["filename"] for s in data["sources"]])  # 出處文件',
      '```',
      '',
      `回應是 JSON，包含 service（服務代號）、model（模型）、answer（回答）與 sources（出處文件與段落）。${answer ? `本例的回答節錄：「${answer.replace(/\s+/g, ' ').slice(0, 80)}…」` : ''}`,
    ].join('\n'),
  );
  s.section(
    '常見問題',
    [
      '- 呼叫回 401：沒有帶 Token，或 Token 已過期（有效 5 分鐘），請重新取得。',
      '- 呼叫回 403「你沒有呼叫這個服務的授權」：呼叫的帳號不在「授權帳號」內。',
      '- 呼叫回 409「這個服務已停用」：服務被停用，請按「啟用」。',
      '- 發布時顯示服務代號重複：代號全平台不能重複，請換一個。',
      '- 發布後才改 System Prompt 或參數：已發布的服務不會跟著變，請「取消發布」後重新發布。',
      '- 發布表單不能選 Prompt Template：服務直接把呼叫端送來的問題交給模型；需要固定的回答方式請寫在 System Prompt。',
    ].join('\n'),
  );
  await s.finish();
});
