import { expect, test } from '@playwright/test';
import { startScenario } from './kit';
import { FLOW, KB, PROJECT, WIKI_PATH, apiAs, llmBase, llmTabLink, prep, sideLink } from './llm-common';

// E5 工作流程與團隊文件（Wiki 知識庫、LangGraph 工作流）（程式助理）。前提：E2 的 RAG 知識庫。
// 先在 Wiki 知識庫建一頁 SOP（編輯、看版本、搜尋、以這頁提問），再建工作流程：查 RAG 知識庫＋讀 Wiki 頁＋產生回答。
// 鏡頭外：prep('e5') 刪掉上次的 Wiki 頁與工作流程；流程定義要用的知識庫與頁面編號以 admin01 的網頁身分查。
const PAGE = '門診報到 SOP';
const V1 = ['# 門診報到 SOP', '', '1. 初診病人攜帶健保卡與身分證，到一樓掛號櫃檯填寫初診資料。', '2. 複診病人可使用自助報到機。'].join('\n');
const V2 = `${V1}\n3. 報到後依診間燈號候診；過號請洽診間護理師。`;

test('E5 工作流程與團隊文件', async ({ browser }) => {
  test.setTimeout(20 * 60_000);
  await prep(browser, 'e5');
  const s = await startScenario(browser, { id: 'E5', title: '工作流程與團隊文件（Wiki 知識庫）', role: 'ca01', manual: '05-程式助理', project: PROJECT });
  const p = s.page;
  s.section(
    '目的',
    '在「Wiki 知識庫」維護共用的 SOP（可編輯、看版本、全文檢索、以這頁提問），並建立多步驟的「LangGraph 工作流」，讓語言模型依 RAG 知識庫與 Wiki 頁面回答。',
  );
  s.section('開始前準備', `- 已建立 RAG 知識庫（本例「${KB}」）。\n- 帳號在專案中有 Coding 權限。`);

  // ---- Wiki 知識庫
  await s.step('按左側選單的「大型語言模型」', sideLink(p, '大型語言模型'), 'click');
  await s.step('按上方分頁「Wiki 知識庫」', llmTabLink(p, 'Wiki 知識庫'), 'click');
  await s.step('按「＋ 新增頁面」', p.getByRole('button', { name: '＋ 新增頁面' }), 'click');
  const form = p.getByRole('form', { name: '新增頁面' });
  await s.step(`「標題」輸入 ${PAGE}`, form.getByLabel('標題', { exact: true }), { fill: PAGE });
  await s.step(`「頁面路徑」輸入 ${WIKI_PATH}`, form.getByLabel('頁面路徑', { exact: true }), { fill: WIKI_PATH }, {
    detail: '頁面路徑建立後不能修改。',
  });
  await s.step('在內容區用 Markdown 撰寫', form.getByLabel('內容（Markdown）', { exact: true }), { fill: V1 }, {
    detail: '上方工具列可插入標題、清單等格式；切到「預覽」可看排版後的樣子。',
  });
  await s.step('按「儲存文件」', form.getByRole('button', { name: '儲存文件' }), 'click');
  const edit = p.getByRole('form', { name: '編輯頁面' });
  await expect(edit.getByRole('status').filter({ hasText: '已儲存' })).toBeVisible({ timeout: 60_000 });
  await s.step('出現「已儲存」，左側列出這一頁', p.getByRole('list', { name: '頁面' }).getByRole('button', { name: PAGE }));

  await s.step('修改內容，加上第 3 點', edit.getByLabel('內容（Markdown）', { exact: true }), { fill: V2 });
  await s.step('按「預覽」看排版', edit.getByRole('tab', { name: '預覽', exact: true }), 'click');
  await expect(edit.getByLabel('預覽內容')).toContainText('過號');
  await s.step('再按「儲存文件」', edit.getByRole('button', { name: '儲存文件' }), 'click');
  const versions = p.getByRole('list', { name: '版本紀錄' });
  await expect(versions).toContainText('第 2 版', { timeout: 60_000 });
  await s.step('右側「版本紀錄」多了一版', versions);
  await s.step('點「第 1 版」查看舊內容', versions.getByRole('button', { name: /第 1 版/ }), 'click');
  await expect(p.getByLabel('舊版內容')).toBeVisible();
  await s.note('右側顯示「第 1 版（唯讀）」', { detail: '舊版本只能查看，不能比較或還原。' });
  await p.waitForTimeout(1500); // 讓影片多停一下再關閉右側面板
  await p.keyboard.press('Escape');
  await expect(p.getByLabel('舊版內容')).toHaveCount(0);

  const q = p.locator('#wiki-q');
  await s.step('在左上搜尋框輸入 自助報到，按 Enter', q, { fill: '自助報到' });
  await q.press('Enter');
  await s.wait('列出檢索結果', () => expect(p.getByRole('list', { name: '檢索結果' }).getByRole('button', { name: PAGE })).toBeVisible({ timeout: 60_000 }), {
    detail: '全文檢索會比對標題與內容；按「清除」回到全部頁面。',
  });

  await s.step('按「以這頁提問」', edit.getByRole('button', { name: '以這頁提問' }), 'click');
  const ask = p.getByRole('form', { name: '以這頁提問' });
  await s.step('輸入問題', ask.getByLabel('問題', { exact: true }), { fill: '過號了該怎麼辦？' });
  await s.step('按「送出」', ask.getByRole('button', { name: '送出', exact: true }), 'click');
  const answer = ask.getByRole('status').filter({ hasText: /回答（脈絡來源/ });
  await s.wait('模型依這一頁回答', () => expect(answer).toBeVisible({ timeout: 180_000 }), {
    detail: '回答標題寫出脈絡來源，表示內容取自這一頁 Wiki（不經過向量檢索）。',
  });
  console.log(`[E5] 以這頁提問：${(await answer.innerText()).replace(/\s+/g, ' ').slice(0, 200)}`);
  await p.waitForTimeout(1500); // 讓影片多停一下再關閉右側面板
  await p.keyboard.press('Escape');

  // ---- LangGraph 工作流（定義要用的編號在鏡頭外查）
  const admin = await apiAs(browser, 'admin01');
  const base = llmBase();
  const kbId = (await admin.get<{ id: number; name: string }[]>(`${base}/knowledge-bases`)).find((k) => k.name === KB)!.id;
  const pageId = (await admin.get<{ id: number; path: string }[]>(`${base}/wiki/pages`)).find((x) => x.path === WIKI_PATH)!.id;
  await admin.close();
  const def = JSON.stringify(
    {
      state: { question: '' },
      nodes: [
        { id: 'docs', type: 'retrieve', kb_id: kbId, query: '{question}', output: 'docs' },
        { id: 'sop', type: 'wiki', page_id: pageId, output: 'sop' },
        { id: 'answer', type: 'llm', prompt: '參考院內文件：{docs}\n問題：{question}', context: 'sop', output: 'answer' },
      ],
      edges: [
        ['docs', 'sop'],
        ['sop', 'answer'],
      ],
    },
    null,
    2,
  );
  await s.step('按上方分頁「LangGraph 工作流」', llmTabLink(p, 'LangGraph 工作流'), 'click');
  await s.step('按「＋ 新增流程」', p.getByRole('button', { name: '＋ 新增流程' }), 'click');
  const wf = p.getByRole('form', { name: '新增工作流' });
  await s.step(`「名稱」輸入 ${FLOW}`, wf.getByLabel('名稱', { exact: true }), { fill: FLOW });
  await s.step('「流程用途」簡單說明', wf.getByLabel('流程用途（選填）', { exact: true }), { fill: '依 RAG 知識庫與報到 SOP 回答' });
  await s.step('按「編輯 JSON 定義」', wf.getByRole('button', { name: /編輯 JSON 定義/ }), 'click');
  await s.step('「定義」貼上流程的 JSON', p.getByLabel(/^定義（JSON/), { fill: def }, {
    detail: `節點種類有 template（套用文字範本）、retrieve（查 RAG 知識庫）、wiki（讀 Wiki 知識庫）、llm（產生回答）、condition（條件判斷）。本例三個節點：docs 查「${KB}」、sop 讀「${PAGE}」、answer 交給語言模型產生回答。`,
  });
  await s.step('按「完成」關閉面板', p.getByRole('button', { name: '完成', exact: true }), 'click');
  const chart = p.getByRole('list', { name: '節點流程圖' });
  await expect(chart).toContainText('讀 Wiki 知識庫');
  await s.step('中間「流程預覽」顯示節點、順序與資料來源', p.locator('.llm-wf__preview'), undefined, { zoom: false });
  await s.step('按「新增工作流」', wf.getByRole('button', { name: '新增工作流' }), 'click');
  await expect(p.getByRole('list', { name: '工作流列表' }).getByRole('button', { name: new RegExp(FLOW) })).toBeVisible();
  await expect(p.getByRole('form', { name: '流程設定' })).toBeVisible();
  const tabs = p.getByRole('tablist', { name: 'LangGraph 工作流分頁' });
  await s.step('按「執行輸入」分頁', tabs.getByRole('tab', { name: '執行輸入' }), 'click');
  await s.step('輸入問題（JSON 格式）', p.getByLabel('執行輸入（JSON）', { exact: true }), { fill: '{"question": "複診病人怎麼報到？"}' }, {
    detail: '欄位要和定義的 state 相同；按「範例格式」可帶入空白範本。',
  });
  await s.step('按「執行流程」', p.getByRole('button', { name: /執行流程/ }), 'click');
  const result = p.getByRole('region', { name: '上次執行結果' });
  await s.wait('顯示「執行成功」與最終回答', () => expect(result).toContainText(/執行成功|執行失敗/, { timeout: 300_000 }));
  const text = (await result.innerText()).replace(/\s+/g, ' ');
  console.log(`[E5] 執行結果：${text.slice(0, 400)}`);
  expect(text, '工作流程執行失敗').toContain('執行成功');
  await s.step('按「執行結果」看逐節點輸出', tabs.getByRole('tab', { name: '執行結果' }), 'click');
  await s.step('每個節點列出狀態與輸出', p.getByRole('list', { name: '逐節點結果' }), undefined, {
    zoom: false,
    detail: '產生回答的節點可展開「模型請求與回應」，查看實際送給模型的內容；只保留最近一次執行。',
  });

  s.section(
    '完成後的樣子',
    `「Wiki 知識庫」有「${PAGE}」一頁，版本紀錄有 2 版，搜尋「自助報到」找得到，「以這頁提問」能得到回答；「LangGraph 工作流」有「${FLOW}」，執行後顯示「執行成功」，「執行結果」列出每個節點的輸出。`,
  );
  s.section(
    '常見問題',
    [
      '- 按「新增工作流」出現錯誤：定義 JSON 有誤，例如「定義不是合法的 JSON」，或節點缺少欄位（「節點 … 缺少 page_id」）。依訊息修正後再按一次。',
      '- 流程預覽顯示「定義不是合法的 JSON，無法預覽」：JSON 少了逗號或括號，修正後預覽會立即更新。',
      '- 按「執行流程」出現「輸入不是合法的 JSON」：執行輸入要是 JSON，例如 {"question": "…"}。',
      '- 「以這頁提問」按不下去：要先儲存這一頁才能提問。',
      '- 想還原舊版本：舊版本只能查看，不能比較或還原；請複製舊內容後重新儲存。',
      '- 要看定義或刪除流程：在「流程設定」按「編輯 JSON 定義」；「流程設定」有「刪除流程」。',
    ].join('\n'),
  );
  await s.finish();
});
