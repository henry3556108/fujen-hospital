import path from 'node:path';
import { expect, test } from '@playwright/test';
import { startScenario } from './kit';
import { DOCS_DIR, DOC_FILES, KB, PROJECT, apiAs, llmBase, llmTabLink, prep, rowOf, sideLink } from './llm-common';

// E2 建立知識庫（研究助理）。文件用 資料/synth/documents 的 6 份合成院內文件（PDF、DOCX、TXT、CSV、JSON、HTML）。
// 向量化用平台預設的 embeddinggemma-300m。鏡頭外：prep('e2') 建示範專案、開 ra01 的 coding 權限、刪掉上次的「院內作業規範」。
test('E2 建立知識庫', async ({ browser }) => {
  test.setTimeout(15 * 60_000);
  await prep(browser, 'e2');
  const s = await startScenario(browser, { id: 'E2', title: '建立知識庫（RAG 知識庫）', role: 'ra01', manual: '04-研究助理', project: PROJECT });
  const p = s.page;
  s.section('目的', '把院內文件放進「RAG 知識庫」，平台會把文件切成片段並建立向量，讓語言模型回答時根據這些文件，並附上出處。');
  s.section(
    '開始前準備',
    [
      '- 帳號在專案中有使用大型語言模型的權限（專案權限 Coding）。研究助理預設沒有，請系統管理者在專案的「成員與權限」打開 Coding。',
      '- 準備好要放入的文件，格式可為 PDF、DOCX、TXT、CSV、JSON、HTML，可一次選多份。掃描成圖片的 PDF 讀不到文字。',
      '- 文件內容不要含病人個資。',
    ].join('\n'),
  );

  await s.step('按左側選單的「大型語言模型」', sideLink(p, '大型語言模型'), 'click');
  await s.step('按上方分頁「RAG 知識庫」', llmTabLink(p, 'RAG 知識庫'), 'click');
  await expect(p.getByRole('heading', { level: 1, name: 'RAG 知識庫' })).toBeVisible();
  const create = p.getByRole('form', { name: '新增 RAG 知識庫' });
  await s.step(`「RAG 知識庫名稱」輸入 ${KB}`, create.getByLabel('RAG 知識庫名稱', { exact: true }), { fill: KB });
  await s.step('按「新增 RAG 知識庫」', create.getByRole('button', { name: '新增 RAG 知識庫' }), 'click');
  const card = p.getByRole('heading', { name: `文件（${KB}）` });
  await expect(card).toBeVisible();
  // 鏡頭外：先查一次讓向量模型載入（平台已改成向量化逾時 120 秒並自動重試，這步只是保險，不寫進手冊）
  {
    const admin = await apiAs(browser, 'admin01');
    const kbId = (await admin.get<{ id: number; name: string }[]>(`${llmBase()}/knowledge-bases`)).find((k) => k.name === KB)!.id;
    const r = await admin.call('POST', `${llmBase()}/knowledge-bases/${kbId}/search`, { query: '暖機', k: 1 });
    console.log(`[E2] 向量模型暖機 → HTTP ${r.status}`);
    await admin.close();
  }
  await s.note('右側出現這個知識庫的文件區', { detail: '新增後會自動選取；之後要再加文件，在左側表格按該知識庫的「管理文件」。' });

  const files = DOC_FILES.map((f) => path.join(DOCS_DIR, f));
  const upload = p.getByRole('form', { name: '加入文件' });
  await s.step('按「選擇檔案」，選取要放入的文件', upload.getByRole('button', { name: '選擇檔案', exact: true }), { upload: files }, {
    detail: `可一次選多份。本例選了 ${DOC_FILES.length} 份：${DOC_FILES.join('、')}。`,
  });
  await expect(upload).toContainText(DOC_FILES[0]);
  await s.step('按「加入文件」', upload.getByRole('button', { name: '加入文件', exact: true }), 'click');
  const counts = p.getByRole('status').filter({ hasText: /可使用 \d+ 份、重複 \d+ 份、未完成 \d+ 份/ });
  let countText = '';
  await s.wait(
    '處理完成，顯示每份文件的結果',
    async () => {
      await expect(counts).toBeVisible({ timeout: 600_000 });
      countText = (await counts.innerText()).trim();
      console.log(`[E2] ${countText}`);
      // 鏡頭外保險：仍有「未完成」時重新加入那幾份（失敗的文件沒有存進去，重加不會重複）。正常應該一次就全部可使用。
      if (!countText.includes('未完成 0 份')) console.log('[E2] 注意：第一次加入就有未完成的文件');
      for (let i = 0; i < 3 && !countText.includes('未完成 0 份'); i++) {
        const failed = (await p.getByRole('list', { name: '上傳結果' }).getByRole('listitem').allInnerTexts())
          .filter((t) => t.includes('未完成'))
          .map((t) => t.split('：')[0]);
        console.log(`[E2] 重新加入：${failed.join('、')}`);
        await upload.locator('input[type=file]').setInputFiles(failed.map((f) => path.join(DOCS_DIR, f)));
        await upload.getByRole('button', { name: '加入文件', exact: true }).click();
        await p.waitForTimeout(1000);
        await expect(upload.getByRole('button', { name: '加入文件', exact: true })).toBeEnabled({ timeout: 600_000 });
        countText = (await counts.innerText()).trim();
        console.log(`[E2] ${countText}`);
      }
    },
    { detail: '上方顯示「可使用 N 份、重複 N 份、未完成 N 份」，下面逐份列出「檔名：可使用」等結果。' },
  );
  expect(countText).toContain('未完成 0 份');
  const list = p.getByRole('list', { name: '文件與處理狀態' });
  await expect(list.getByRole('listitem')).toHaveCount(DOC_FILES.length, { timeout: 60_000 });
  await s.step('文件清單列出格式、片段數與狀態', list, undefined, {
    zoom: false,
    detail: '每份文件顯示上傳日期、大小、「格式，N 個片段」與狀態；「可使用」表示已切成片段可供查詢，「未完成」的文件請重新加入。',
  });
  const kbRow = rowOf(p.getByRole('table', { name: 'RAG 知識庫' }), KB);
  await kbRow.evaluate((el) => el.scrollIntoView({ block: 'center' }));
  await s.step('左側表格顯示文件數與片段數', kbRow);
  await s.step('要刪掉某份文件，按右側的「⋮」', list.getByRole('button', { name: `${DOC_FILES[4]} 更多操作` }), 'click', {
    detail: '選單中的「刪除文件」會先跳出確認；刪除後回答不會再引用這份文件。本例不刪除，按 Esc 關閉選單。',
  });
  await expect(p.getByRole('menuitem', { name: '刪除文件' })).toBeVisible();
  await p.keyboard.press('Escape');

  s.section(
    '完成後的樣子',
    `「RAG 知識庫」表格中「${KB}」的文件數為 ${DOC_FILES.length}，右側每份文件都是「可使用」。之後在「LLM Playground」選「Chat with Knowledge Base」並選這個知識庫，就能根據這些文件回答。`,
  );
  s.section(
    '常見問題',
    [
      '- 結果顯示「重複，已略過」：同一份文件已經在這個知識庫裡，不會再加入一次。',
      '- 文件顯示「未完成」：文件沒有切出可用的內容（例如掃描成圖片的 PDF），請換成文字版後重新加入。',
      '- 按「加入文件」後等比較久：平台要把每份文件切成片段並建立向量，向量模型剛啟動時第一份會多花一些時間，平台會自動重試，不需要重新加入；請等結果出現。',
      '- 要刪除整個知識庫：在左側表格按「刪除」，確認後裡面的文件會一起刪除，無法復原。已發布的內部服務若用到這個知識庫，請先取消發布。',
      '- 看不到「大型語言模型」選單：帳號在這個專案沒有 Coding 權限，請聯絡系統管理者。',
    ].join('\n'),
  );
  await s.finish();
});
