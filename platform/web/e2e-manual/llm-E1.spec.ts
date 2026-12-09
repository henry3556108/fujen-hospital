import { execSync } from 'node:child_process';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { startsWith } from '../e2e-acceptance/helpers';
import { startScenario } from './kit';
import { DEMO_FILES, DEMO_MODEL, DEMO_REPO, PROJECT, llmTabLink, prep, rowOf, sideLink } from './llm-common';

// E1 準備大型語言模型（系統管理者）。正式機已裝好預設模型（gemma-3-4b-it 對話、embeddinggemma-300m 向量），
// 這裡示範從 Hugging Face 新增一個小模型（DEMO_REPO）：加入白名單 → 申請 → 核准 → 下載 → 載入（4-bit）→ 改 8-bit 重新載入 → 卸載。
// 做完模型留在平台（已下載、未載入），不占 GPU。鏡頭外：prep('e1') 把示範模型刪掉並移出白名單，讓每次都從頭開始。
// 正式機連 Hugging Face 偶爾查不到網域（DNS），檢查與下載失敗時在鏡頭外等一下再按一次。

/** ok() 不成立就等 35 秒（讓 DNS 快取過期）再 retry() */
async function retryUntil(p: Page, ok: () => Promise<boolean>, retry: () => Promise<unknown>, what: string, tries = 6) {
  for (let i = 0; i < tries; i++) {
    if (await ok()) return;
    console.log(`[E1] ${what}失敗，35 秒後重試（第 ${i + 1} 次）`);
    await p.waitForTimeout(35_000);
    await retry();
  }
  if (!(await ok())) throw new Error(`${what}一直失敗`);
}

/** 鏡頭外唯讀檢查：ollama ps 裡示範模型的執行程序數（換量化後應只剩一份，卸載後應為 0） */
function demoInstances() {
  const ps = execSync('kubectl -n ai-platform exec deploy/ollama -- ollama ps', { encoding: 'utf8' });
  console.log(`[E1] ollama ps：\n${ps.trim()}`);
  return ps.split('\n').filter((l) => l.startsWith(DEMO_MODEL)).length;
}

/**
 * 等 ok 出現；若出現錯誤訊息（正式機偶爾有請求在途中被斷線，畫面顯示「連線失敗」）就在鏡頭外再按一次（最多 3 次）。
 * 載入、重新載入重做沒有副作用。
 */
async function untilOk(p: Page, ok: Locator, err: Locator, again: () => Promise<unknown>) {
  for (let i = 0; ; i++) {
    await expect(ok.or(err).first()).toBeVisible({ timeout: 300_000 });
    if (await ok.isVisible()) return;
    const why = (await err.innerText()).replace(/\s+/g, ' ');
    if (i >= 3) throw new Error(why);
    console.log(`[E1] ${why}，再按一次`);
    await p.waitForTimeout(3000);
    await again();
    await p.waitForTimeout(1000);
    await expect(p.getByRole('button', { name: '處理中…' })).toHaveCount(0, { timeout: 300_000 });
  }
}

test('E1 準備大型語言模型', async ({ browser }) => {
  test.setTimeout(30 * 60_000);
  await prep(browser, 'e1');
  const s = await startScenario(browser, { id: 'E1', title: '準備大型語言模型', role: 'admin01', manual: '01-系統管理者', project: PROJECT });
  const p = s.page;
  s.section(
    '目的',
    '讓院內可以使用本地的大型語言模型，資料不離開醫院。模型要先由系統管理者加入白名單並核准下載，下載後設定量化與資源再載入，研究人員才能使用。平台已預先裝好對話模型 gemma-3-4b-it 與知識庫向量模型 embeddinggemma-300m；本節示範另外引進一個小模型。',
  );
  s.section(
    '開始前準備',
    [
      '- 知道要使用的模型在 Hugging Face 上的名稱（格式是「組織/模型」），且有 GGUF 格式的檔案。',
      '- 平台主機要能連到 huggingface.co；不能連外時請維運人員改用離線預載。',
      `- 已選好一個專案（本例為「${PROJECT}」）；模型是全平台共用的，在哪個專案操作都一樣。`,
      '- 受限的模型（需要同意授權條款）要先準備好 Hugging Face Token。',
    ].join('\n'),
  );

  await s.step('按左側選單的「大型語言模型」', sideLink(p, '大型語言模型'), 'click');
  await s.step('按上方分頁「LLM 模型管理」', llmTabLink(p, 'LLM 模型管理'), 'click');
  const table = p.getByRole('table', { name: '白名單模型' });
  await expect(table).toBeVisible();
  await expect(rowOf(table, 'gemma-3-4b-it')).toBeVisible();
  await s.step('「可用模型」列出白名單內的模型與狀態', table, undefined, {
    zoom: false,
    detail: '狀態有「可申請」「申請中」「已核准，待下載」「下載中」「已下載」「已載入」。預設模型 gemma-3-4b-it 與 embeddinggemma-300m 不能卸載或刪除。',
  });

  // 新增模型
  await s.step('按右上角的「新增模型」', p.getByRole('button', { name: '新增模型', exact: true }), 'click');
  const add = p.getByRole('form', { name: '新增模型' });
  await s.step('輸入 Hugging Face 模型名稱', add.getByLabel('Hugging Face 模型名稱'), { fill: DEMO_REPO }, {
    detail: `本例輸入 ${DEMO_REPO}。需要授權的模型在「Token（選填）」填入 Token，Token 不會被儲存。`,
  });
  await s.step('「只下載這些檔案」填要的量化版本', add.getByLabel('只下載這些檔案（選填）'), { fill: DEMO_FILES }, {
    detail: `本例填 ${DEMO_FILES}，只下載 4-bit 與 8-bit 兩個檔案；不填會下載整個模型（所有量化版本）。`,
  });
  const check = add.getByRole('button', { name: '檢查模型', exact: true });
  const seen = p.getByRole('region', { name: '檢查結果' });
  await s.step('按「檢查模型」', check, 'click');
  await retryUntil(p, () => seen.waitFor({ timeout: 30_000 }).then(() => true, () => false), () => check.click(), '檢查模型');
  await s.step('確認版本、檔案數與大小', seen.getByRole('status').first(), undefined, {
    detail: '名稱打錯或連不到 Hugging Face 時不會出現這段結果，而是顯示錯誤訊息。沒有 GGUF 檔案的模型會另外提醒「下載後可能無法載入」。',
  });
  await s.step('按「加入白名單」', seen.getByRole('button', { name: '加入白名單', exact: true }), 'click');
  const row = rowOf(table, DEMO_MODEL);
  await expect(row).toBeVisible();
  await expect(p.getByRole('status').filter({ hasText: `已將 ${DEMO_MODEL} 加入白名單` })).toBeVisible();
  await row.evaluate((el) => el.scrollIntoView({ block: 'center' }));
  await s.step('新模型出現在清單，狀態「可申請」', row, undefined, { detail: '模型名稱取 Hugging Face 名稱的最後一段；版本固定在檢查時查到的 commit。' });
  await s.step('在這一列按「申請下載」', row.getByRole('button', { name: '申請下載' }), 'click');
  await expect(row).toContainText('申請中');
  await s.step('狀態變成「申請中」，等待核准', row.getByText('申請中'));

  // 管理者核准
  await s.step('按左側選單的「管理後台」', sideLink(p, '管理後台'), 'click');
  await s.step('按左側選單的「稽核與審核」', sideLink(p, '稽核與審核'), 'click');
  await s.step('按上方分頁「模型下載審核」', p.locator('main').getByRole('link', { name: '模型下載審核', exact: true }), 'click');
  const review = p.getByRole('table', { name: '待審核的下載申請' });
  const item = rowOf(review, DEMO_MODEL);
  await expect(item).toBeVisible();
  await s.step('確認模型與申請人後按「核准」', item.getByRole('button', { name: '核准', exact: true }), 'click', {
    detail: '不同意下載時按「駁回」。',
  });
  await expect(item).toHaveCount(0);
  await s.note('待審核的申請已清空');

  // 回研究區下載
  await s.step('按左側選單的「返回研究區」', sideLink(p, '回研究區'), 'click');
  await p.waitForLoadState('networkidle').catch(() => undefined);
  if (/\/projects/.test(p.url())) {
    const main = p.locator('main');
    await s.step(`點選專案「${PROJECT}」`, main.getByRole('button', { name: startsWith(PROJECT) }), 'click');
    await s.step('按「進入專案」', main.getByRole('button', { name: /進入專案/ }), 'click');
  }
  await expect(p.locator('select#project-switcher option:checked')).toHaveText(PROJECT);
  await s.step('按左側選單的「大型語言模型」', sideLink(p, '大型語言模型'), 'click');
  await s.step('按上方分頁「LLM 模型管理」', llmTabLink(p, 'LLM 模型管理'), 'click');
  await expect(row).toContainText('已核准，待下載');
  const dl = row.getByRole('button', { name: '下載', exact: true });
  await s.step('狀態「已核准，待下載」，按「下載」', dl, 'click', {
    detail: '模型需要 Token 時，先在上方「下載 Token（選填）」填入；Token 不會被儲存。',
  });
  // 下載在背景進行，畫面每 3 秒更新。正式機偶爾有請求在途中斷線（畫面顯示「連線失敗」、不再更新），
  // 所以在鏡頭外定時重新整理頁面看狀態；回到「已核准，待下載」（下載失敗）時等 35 秒再按一次。
  await s.wait(
    '下載中顯示進度，完成後變「已下載」',
    async () => {
      const done = row.getByText('已下載', { exact: true });
      let lastClick = Date.now();
      const deadline = Date.now() + 20 * 60_000;
      while (Date.now() < deadline) {
        if (await done.isVisible({ timeout: 20_000 }).catch(() => false)) return;
        if (await done.waitFor({ timeout: 20_000 }).then(() => true, () => false)) return;
        await p.reload();
        await expect(table).toBeVisible();
        if (await done.isVisible()) return;
        if ((await dl.isVisible()) && Date.now() - lastClick > 40_000) {
          console.log(`[E1] 下載沒有完成：${(await row.innerText()).replace(/\s+/g, ' ')}，再按一次「下載」`);
          await dl.click();
          lastClick = Date.now();
        }
      }
      await expect(done).toBeVisible();
    },
    { detail: '狀態顯示「下載中 NN%（X MB / Y MB）」，每 3 秒更新。下載完成時平台會核對 commit 與檔案 hash，不符就標為失敗、不會使用。' },
  );

  await s.step('按這一列的「下載紀錄」', row.getByRole('button', { name: '下載紀錄', exact: true }), 'click');
  const records = p.getByRole('table', { name: '下載紀錄' });
  const rec = rowOf(records, DEMO_MODEL).filter({ hasText: '完成' }).last();
  await expect(rec).toBeVisible();
  await s.step('紀錄列出申請人、審核人、commit 與 hash', rec, undefined, {
    detail: '下載失敗時狀態欄會寫出原因；申請會回到「已核准，待下載」，可以再按一次「下載」。',
  });
  await p.getByRole('tablist', { name: 'LLM 模型管理分頁' }).getByRole('tab', { name: '可用模型' }).click();

  // 載入設定：量化與資源
  await row.evaluate((el) => el.scrollIntoView({ block: 'center' }));
  await s.step('按這一列的「載入設定」', row.getByRole('button', { name: '載入設定', exact: true }), 'click');
  const form = p.getByRole('form', { name: `${DEMO_MODEL} 載入設定` });
  await expect(form).toBeVisible();
  const quant = form.getByRole('group', { name: '量化設定', exact: true });
  await s.step('「量化設定」選「4-bit」', quant.getByRole('radio', { name: '4-bit', exact: true }), 'click', {
    detail: '4-bit 占用記憶體最少；8-bit 品質較好、占用較多；「不量化」最占資源。只能選模型有下載的版本。',
  });
  await s.step('確認 CPU、記憶體與 GPU 類型', form.getByRole('group', { name: 'GPU 類型', exact: true }), undefined, {
    detail: '「CPU 核心數」「記憶體（GB）」「GPU 張數」照預設即可；GPU 類型列出「GPU 群組」管理的群組與 GPU 型號，另有「只用 CPU」。記憶體是模型佔用的上限。',
  });
  await s.step('按「載入」', form.getByRole('button', { name: '載入', exact: true }), 'click');
  await s.wait('出現「已載入」，模型可以使用了', () =>
    untilOk(p, form.getByRole('status').filter({ hasText: '已載入' }), form.getByRole('alert'), () => form.getByRole('button', { name: '載入', exact: true }).click()),
  );
  await expect(row).toContainText('已載入');
  const runtime = form.getByLabel(`${DEMO_MODEL} 執行狀態`);
  await expect(runtime).toBeVisible({ timeout: 30_000 });
  console.log(`[E1] 4-bit：${await runtime.innerText()}`);
  await s.step('下方顯示模型服務回報的執行狀態', runtime, undefined, {
    detail: '例如「模型服務回報：量化 Q4_K_M、CPU 執行緒 8、在 GPU 上執行、顯示記憶體 NNN MB」，可確認實際的量化與是否跑在 GPU。',
  });

  // 改量化，套用並重新載入
  await s.step('要提高品質時，改選「8-bit」', quant.getByRole('radio', { name: '8-bit', exact: true }), 'click');
  await s.step('按「套用並重新載入」', form.getByRole('button', { name: '套用並重新載入', exact: true }), 'click');
  await s.wait('出現「已依新設定重新載入」', () =>
    untilOk(p, form.getByRole('status').filter({ hasText: '已依新設定重新載入' }), form.getByRole('alert'), () =>
      form.getByRole('button', { name: '套用並重新載入', exact: true }).click(),
    ),
  );
  await expect(runtime).toContainText(/Q8/i, { timeout: 30_000 });
  console.log(`[E1] 8-bit：${await runtime.innerText()}`);
  await s.step('執行狀態的量化變成 Q8_0', runtime, undefined, {
    detail: '重新載入時平台會先卸載舊的量化版本，再載入新的版本，GPU 上只會留一份。',
  });
  // 鏡頭外：確認換量化後 GPU 上只剩一份示範模型
  expect.soft(demoInstances(), '換量化後 ollama ps 仍有兩份示範模型').toBe(1);

  // 卸載
  await s.step('暫時不用時按「卸載」，釋放 GPU 記憶體', form.getByRole('button', { name: '卸載', exact: true }), 'click', {
    detail: '卸載後模型檔案還在，狀態回到「已下載」，要用時再按「載入」。不再需要時按清單上的「刪除模型」移除檔案，之後要用需重新申請下載。',
  });
  await expect(form.getByRole('status').filter({ hasText: '已卸載' })).toBeVisible({ timeout: 120_000 });
  await expect(row.getByText('已下載', { exact: true })).toBeVisible();
  await s.step('出現「已卸載」，清單狀態回到「已下載」', row);
  // 鏡頭外：確認卸載後 GPU 上沒有示範模型（預設模型不受影響）
  await expect.poll(demoInstances, { timeout: 60_000, intervals: [5000] }).toBe(0);

  s.section(
    '完成後的樣子',
    `「可用模型」清單中 ${DEMO_MODEL} 的狀態為「已下載」，「下載申請」分頁留有這次的申請、審核、commit 與 hash 紀錄；需要時在「載入設定」按「載入」即可使用。預設對話模型 gemma-3-4b-it 不受影響，LLM Playground 與 RAG 知識庫照常使用它。模型載入後，研究人員可以在 LLM Playground 上方的「模型」切換使用。`,
  );
  s.section(
    '常見問題',
    [
      '- 找不到想用的模型：只有白名單內的模型會出現在「可用模型」。系統管理者按「新增模型」可直接加入；一般使用者按「新增模型」輸入 Hugging Face 模型名稱與 Token（選填）後按「送出申請」，管理者在「稽核與審核 › 模型下載審核」的「新增模型申請」核准後，模型會出現在清單上，再按「下載」。',
      '- 檢查模型時顯示需要 Token：這是受限的模型，先到 Hugging Face 的模型頁面同意授權條款，再填入 Token 重新檢查。',
      '- 檢查模型或下載時出現連線錯誤：平台主機暫時連不到 Hugging Face，稍等再按一次；醫院不能連外時請維運人員改用離線預載（下載紀錄會標「離線預載」）。',
      '- 按「申請下載」後一直是「申請中」：需要系統管理者到「管理後台 › 稽核與審核 › 模型下載審核」按「核准」。',
      '- 載入時顯示「這個模型沒有 8-bit 的版本」：新增模型時沒有下載那個量化版本；請改選有下載的版本，或重新新增模型時把檔案條件加上去。',
      '- 調整了量化或資源沒有變化：修改後要重新載入才會生效（已載入時按「套用並重新載入」，未載入時按「儲存載入設定」再按「載入」）。',
      '- 預設模型不能卸載或刪除：所有專案的 LLM Playground、RAG 知識庫與內部服務都在使用它；內部服務或 RAG 知識庫正在用的模型也一樣。',
    ].join('\n'),
  );
  await s.finish();
});
