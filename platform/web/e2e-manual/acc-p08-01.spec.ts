import { expect, test, type Page } from '@playwright/test';
import { selectStep } from './acc-common-BR3';
import { startScenario, type Scenario } from './kit';
import { backToResearch, before } from './acc-common-BR6';
import { llmTabLink, rowOf, sideLink } from './llm-common';
import { LLM_MEMBERS, LLM_PROJECT, MANUAL, ensureZZProject } from './acc-common-D';
import { DL_FILES, DL_MODEL, DL_REPO, EXT_NAME, EXT_REMOTE, EXT_URL, cleanExternal, cleanModel, fillStep } from './acc-common-B2';

// 八-1 LLM Model 管理：
// ca01「可用模型」說明區與「預載模型清單」→「新增模型」自行輸入 Hugging Face 模型名稱（Token 選填）送出申請 →
// admin01「模型下載審核」核准 → ca01「下載」（下載進度）→「已下載」→ 刪除；
// admin01 在「預載模型清單」按「移出清單」（模型已刪除才能移出）；
// admin01「外部模型」分頁「登錄外部模型」（OpenAI 相容 API；示範用主機上的本機假服務，只回固定字串）→ 測試連線 →
// LLM Playground 選外部模型看到「（外部服務）」與警告 → 刪除外部模型。
// 下載示範用小模型 unsloth/Llama-3.2-1B-Instruct-GGUF（只取 Q5_K_M，約 869 MB），做完刪除並在畫面上移出預載模型清單。Token、API Key 不出現在截圖。
const flat = (x: string) => x.replace(/\s+/g, ' ').trim();

async function openModels(s: Scenario, p: Page, who = '') {
  await s.step(`${who}按左側選單的「大型語言模型」`, sideLink(p, '大型語言模型'), 'click');
  await s.step('按上方分頁「LLM 模型管理」', llmTabLink(p, 'LLM 模型管理'), 'click');
}

test('P08-01 LLM 模型管理：預載清單、自行輸入 Hugging Face 模型、下載與刪除、外部模型', async ({ browser }) => {
  test.setTimeout(45 * 60_000);
  const pid = await ensureZZProject(browser, LLM_PROJECT, '招標逐點素材：大型語言模型（組 D）', LLM_MEMBERS);
  await cleanModel(browser, pid, DL_MODEL);
  await cleanExternal(browser, EXT_NAME);
  const s = await startScenario(browser, { id: 'P08-01', title: 'LLM 模型管理：預載、自行輸入下載、刪除與外部模型', role: 'ca01', manual: MANUAL, project: LLM_PROJECT });
  const p = s.page;
  before(s, { user: 'ca01', project: LLM_PROJECT, prep: [
    '本節中途改用 admin01 登入（核准申請、登錄外部模型），再改回 ca01；admin01 登入後會進入管理後台。',
    '下載模型需要平台能連到 Hugging Face；後段的外部模型示範需要一個可連線的 OpenAI 相容服務（見「服務網址」那一步的說明）。',
  ] });
  try {
    await openModels(s, p);
    const intro = p.getByRole('region', { name: '模型來源說明' });
    await expect(intro).toBeVisible();
    await s.step('「可用模型」上方說明模型來源與申請流程', intro, undefined, {
      zoom: false,
      detail: '說明「預載模型清單」是系統預先登錄、可以下載的模型（來源 Hugging Face，沒有對外網路時改用離線預載目錄）；清單外的模型由使用者按「新增模型」自行輸入；OpenAI 等外部服務的模型見「外部模型」分頁。',
    });
    const table = p.getByRole('table', { name: '白名單模型' });
    await expect(rowOf(table, 'gemma-3-4b-it')).toBeVisible();
    const card = p.locator('.ui-card, section').filter({ has: p.getByRole('heading', { name: '預載模型清單' }) }).filter({ has: table }).last();
    console.log(`[P08-01] 預載模型清單：${(await table.innerText()).replace(/\s+/g, ' ')}`);
    await s.step('「預載模型清單」列出系統預載可下載的模型', card, undefined, {
      zoom: false,
      detail: '每列有模型名稱、來源（Hugging Face repo@commit）與授權、狀態（可申請、申請中、已核准，待下載、下載中、已下載、已載入）。管理者登入時，每列另有「移出清單」（見本節後段）。',
    });

    // ca01 自行輸入 Hugging Face 模型名稱
    await s.step('按右上角的「新增模型」', p.getByRole('button', { name: '新增模型', exact: true }), 'click', {
      detail: '一般使用者（本例 ca01，Coder Assistant）就能按「新增模型」；右側滑出「新增模型」面板。',
    });
    const form = p.getByRole('dialog', { name: '新增模型' }).getByRole('form', { name: '申請新增模型' });
    await expect(form).toBeVisible();
    await fillStep(s, '「Hugging Face 模型名稱」輸入組織/模型', form.getByLabel('Hugging Face 模型名稱'), DL_REPO, {
      detail: `本例輸入 ${DL_REPO}（12 億參數的小模型）。`,
    });
    await s.step('「Token（選填）」可填 Hugging Face Token', form.getByLabel('Token（選填）'), undefined, {
      detail: '欄位提示「需要授權的模型才要填，不會被儲存」。本例模型不需授權，未填 Token。',
    });
    await fillStep(s, '「只下載這些檔案」填要下載的檔名', form.getByLabel('只下載這些檔案（選填）'), DL_FILES, {
      detail: `本例填 ${DL_FILES}（一個檔案，約 869 MB）；不填會下載整個模型。`,
    });
    await fillStep(s, '「用途說明」填寫用途', form.getByLabel('用途說明（選填）'), 'ZZ素材_招標逐點示範');
    const submit = form.getByRole('button', { name: '送出申請', exact: true });
    const sent = p.getByText(`已送出「${DL_MODEL}」的新增申請`);
    await s.step('按「送出申請」', submit, 'click', { detail: '平台向 Hugging Face 查出版本、檔案與大小後建立申請，交由管理者審核。同一模型已有待審核的申請時，會顯示「資料衝突：已有待審核的申請（#N），請等管理者審核」，不會重複建立，等管理者審核即可（正常操作看不到）。' });
    // 第七輪：送出申請若失敗（例如 503「無法連到模型來源」）不重試，直接停下回報
    if (!(await sent.waitFor({ timeout: 45_000 }).then(() => true, () => false))) {
      const msg = (await p.locator('main').innerText()).replace(/\s+/g, ' ').slice(0, 300);
      console.log(`[P08-01] STOP 送出申請未成功：${msg}`);
      throw new Error(`送出申請未成功（不重試）：${msg}`);
    }
    await expect(sent).toBeVisible();
    await expect(form).toHaveCount(0);
    await s.step('右上角顯示「已送出…的新增申請」', sent, undefined, { detail: '面板自動關閉，右上角顯示「已送出「…」的新增申請。管理者核准後會出現在「可用模型」，再按「下載」；申請狀態在「下載申請」分頁。」，約 5 秒後消失。' });
    const tabs = p.getByRole('tablist', { name: 'LLM 模型管理分頁' });
    await s.step('按「下載申請」分頁', tabs.getByRole('tab', { name: '下載申請' }), 'click');
    const myTable = p.getByRole('table', { name: '新增模型申請', exact: true });
    const mine = rowOf(myTable, DL_MODEL).first();
    await expect(mine).toContainText('待審核');
    await s.step('「新增模型申請」表顯示「待審核」', mine, undefined, { detail: '列出模型、Hugging Face 模型名稱與版本（commit）、狀態、申請人、審核人與時間。' });

    // admin01 核准
    await s.switchUser('admin01');
    await p.goto('/admin');
    await p.waitForLoadState('networkidle').catch(() => undefined);
    const todo = p.getByRole('list', { name: '待處理事項' }).getByRole('link', { name: /^模型下載待審（\d+ 件）$/ });
    await expect(todo).toContainText(/新增模型 [1-9]\d* 件/, { timeout: 30_000 });
    const todoSub = flat(await todo.locator('.adm-todo__sub').innerText());
    const todoCount = flat(await todo.locator('.adm-todo__count').innerText());
    console.log(`[P08-01] Dashboard 待處理事項：${flat(await p.getByRole('list', { name: '待處理事項' }).innerText())}`);
    await s.step('改用 admin01 登入，管理後台 Dashboard「待處理事項」的「模型下載待審」', todo, undefined, {
      detail: `「模型下載待審」${todoCount} 件，副標「${todoSub}」：使用者送出的新增模型申請與下載申請都算在待審件數，按這一列直接到審核頁。「失敗工作」含本手冊示範用的故意失敗工作與測試工作。`,
    });
    await s.step('按「模型下載待審」', todo, 'click');
    await expect(p).toHaveURL(/\/admin\/approvals/);
    const pending = rowOf(p.getByRole('table', { name: '待審核的新增模型申請' }), DL_MODEL);
    await expect(pending).toBeVisible();
    await s.step('「新增模型申請」列出 ca01 的申請', pending, undefined, { detail: '列出 Hugging Face 模型名稱與版本、大小與只下載的檔案、用途、申請人。' });
    await s.step('按這筆申請的「核准」', pending.getByRole('button', { name: `核准新增 ${DL_MODEL}` }), 'click', {
      detail: '核准後模型加入「預載模型清單」，並替申請人建立已核准的下載申請。',
    });
    await expect(pending).toHaveCount(0);

    // ca01 下載
    await s.switchUser('ca01', LLM_PROJECT);
    await openModels(s, p, `改用 ca01 登入（「目前專案」選 ${LLM_PROJECT}），`);
    const row = rowOf(table, DL_MODEL);
    await expect(row).toContainText('已核准，待下載', { timeout: 30_000 });
    await row.evaluate((el) => el.scrollIntoView({ block: 'center' }));
    await s.step('ca01 回「可用模型」，狀態「已核准，待下載」', row);
    const dl = row.getByRole('button', { name: '下載', exact: true });
    await s.step('按「下載」', dl, 'click', { detail: '需要授權的模型，在上方「下載 Token（選填）」填入 Token 後再按「下載」。本例未填。' });
    let caught = '';
    for (const end = Date.now() + 5 * 60_000; Date.now() < end && !caught;) {
      const txt = (await row.innerText().catch(() => '')).replace(/\s+/g, ' ');
      if (/下載中/.test(txt)) caught = txt;
      else if (/已下載/.test(txt)) break;
      else await p.waitForTimeout(300);
    }
    if (caught) {
      console.log(`[P08-01] 進度：${caught}`);
      await s.step('下載時狀態顯示「下載中」與進度', row, undefined, { detail: `這一列的狀態變成「${/下載中[^下]*?(?=\s*下載紀錄|$)/.exec(caught)?.[0]?.trim() ?? '下載中'}」。下載在背景進行，畫面每 3 秒更新進度；完成後變成「已下載」。` });
      const pct = (x: string) => /(\d+(?:\.\d+)?)\s*%/.exec(x)?.[1] ?? '';
      let later = '';
      for (const end = Date.now() + 60_000; Date.now() < end;) {
        await p.waitForTimeout(1000);
        const txt = (await row.innerText().catch(() => '')).replace(/\s+/g, ' ');
        if (!/下載中/.test(txt)) break;
        if (pct(txt) && pct(txt) !== pct(caught) && Number(pct(txt)) >= Number(pct(caught) || 0) + 10) { later = txt; break; }
      }
      if (later) {
        console.log(`[P08-01] 進度 2：${later}`);
        await s.step('進度百分比持續更新', row, undefined, { detail: `狀態顯示「${/下載中[^下]*?(?=\s*下載紀錄|$)/.exec(later)?.[0]?.trim() ?? later}」。` });
      }
    } else {
      console.log('[P08-01] 沒有擷取到下載中畫面');
    }
    await s.wait('下載完成，狀態變成「已下載」', async () => {
      const done = row.getByText('已下載', { exact: true });
      const deadline = Date.now() + 20 * 60_000;
      let last = Date.now();
      while (Date.now() < deadline) {
        if (await done.waitFor({ timeout: 20_000 }).then(() => true, () => false)) return;
        await p.reload();
        await expect(table).toBeVisible();
        if (await done.isVisible()) return;
        if ((await dl.isVisible()) && Date.now() - last > 40_000) {
          console.log(`[P08-01] 下載未完成：${(await row.innerText()).replace(/\s+/g, ' ')}，再按一次「下載」`);
          await dl.click();
          last = Date.now();
        }
      }
      await expect(done).toBeVisible();
    }, { manual: false });
    await row.evaluate((el) => el.scrollIntoView({ block: 'center' }));
    await s.step('「已下載」，出現「載入設定」與「刪除模型」', row, undefined, { detail: '下載完成時平台核對 commit 與檔案 hash。' });
    await s.step('按「下載申請」分頁', tabs.getByRole('tab', { name: '下載申請' }), 'click');
    await expect(mine).toContainText('已核准，已加入可用模型');
    await s.step('申請狀態「已核准，已加入可用模型」', mine);
    await s.step('按上方「可用模型」分頁', tabs.getByRole('tab', { name: '可用模型' }), 'click');

    // 刪除
    await row.evaluate((el) => el.scrollIntoView({ block: 'center' }));
    await s.step(`在 ${DL_MODEL} 這一列按「刪除模型」`, row.getByRole('button', { name: '刪除模型', exact: true }), 'click', { detail: '下載模型的人或管理者才看得到「刪除模型」。' });
    const dialog = p.getByRole('dialog');
    await expect(dialog).toContainText(DL_MODEL);
    await s.step('確認視窗說明刪除後需重新下載', dialog, undefined, { detail: `視窗文字：「${(await dialog.innerText()).replace(/\s+/g, ' ').trim()}」` });
    await s.step('按「刪除模型」確認', dialog.getByRole('button', { name: '刪除模型', exact: true }), 'click');
    await expect(row.getByText('已下載', { exact: true })).toHaveCount(0, { timeout: 60_000 });
    await row.evaluate((el) => el.scrollIntoView({ block: 'center' }));
    console.log(`[P08-01] 刪除後：${(await row.innerText()).replace(/\s+/g, ' ')}`);
    await expect(row).toContainText('可申請', { timeout: 30_000 });
    await s.step('模型檔案已刪除，狀態回到「可申請」', row, undefined, {
      detail: '刪除的是模型檔；模型仍留在預載模型清單，狀態回到「可申請」，之後要用可以再按「申請下載」。要讓它不再出現在清單上，由管理者「移出清單」（下一步起）。本例只刪除自己下載的測試模型，未操作平台預設模型與 embeddinggemma-300m。',
    });

    // admin01 登錄外部模型（OpenAI 相容 API）
    await s.switchUser('admin01');
    if (!(await p.getByRole('link', { name: /回研究區/ }).isVisible().catch(() => false))) {
      await p.goto('/admin');
      await p.waitForLoadState('networkidle').catch(() => undefined);
    }
    await backToResearch(s, LLM_PROJECT, '改用 admin01 登入（會進入管理後台），');
    await openModels(s, p);

    // admin01 移出預載模型清單
    const adminRow = rowOf(table, DL_MODEL);
    await expect(adminRow).toBeVisible({ timeout: 30_000 });
    await adminRow.evaluate((el) => el.scrollIntoView({ block: 'center' }));
    const rmBtn = adminRow.getByRole('button', { name: '移出清單', exact: true });
    await s.step(`（管理者）在 ${DL_MODEL} 這一列按「移出清單」`, rmBtn, 'click', {
      detail: '只有管理者看得到「移出清單」。已下載的模型要先按「刪除模型」才能移出（按了會顯示提示：請先刪除模型檔，再移出清單）。',
    });
    const rmDlg = p.getByRole('dialog');
    await expect(rmDlg).toContainText('移出預載模型清單');
    await s.step('確認視窗說明移出後不能申請下載', rmDlg, undefined, { detail: `視窗文字：「${flat(await rmDlg.innerText())}」` });
    await s.step('按「移出清單」確認', rmDlg.getByRole('button', { name: '移出清單', exact: true }), 'click');
    const rmDone = p.getByText(new RegExp(`已將.*${DL_MODEL.replace(/[.]/g, '\\.')}.*移出預載模型清單`)).first();
    await expect(rmDone).toBeVisible({ timeout: 30_000 });
    await expect(rowOf(table, DL_MODEL)).toHaveCount(0);
    console.log(`[P08-01] 移出：${flat(await rmDone.innerText())}`);
    await s.step('右上角顯示已移出，清單上不再有', rmDone, undefined, {
      detail: `訊息：「${flat(await rmDone.innerText())}」。移出後要再用，按「新增模型」重新申請。`,
    });

    await s.step('按「外部模型」分頁', tabs.getByRole('tab', { name: '外部模型' }), 'click');
    const panel = p.getByRole('tabpanel');
    await s.step('說明可接 OpenAI 等外部服務的模型', panel, undefined, {
      zoom: false,
      detail: '外部模型由管理者登錄（OpenAI 相容 API），預設不啟用；啟用後在「LLM Playground」與「內部服務」的模型清單出現。黃色警告：對話內容會送到外部服務，不在院內處理，請勿送出病人個資。',
    });
    await s.step('按「登錄外部模型」', panel.getByRole('button', { name: '登錄外部模型', exact: true }), 'click', { detail: '右側滑出「登錄外部模型」面板。' });
    const ext = p.getByRole('dialog', { name: '登錄外部模型' }).getByRole('form', { name: '登錄外部模型' });
    await expect(ext).toBeVisible();
    await fillStep(s, `「名稱」輸入 ${EXT_NAME}`, ext.getByLabel('名稱（平台上顯示）'), EXT_NAME, { detail: '自己練習時換成自己的名稱（只能用英文、數字與 . _ -，例如 lianxi-openai）。' });
    await fillStep(s, '「服務網址」輸入 OpenAI 相容 API 網址', ext.getByLabel('服務網址（OpenAI 相容 API）'), EXT_URL, {
      detail: `本例 ${EXT_URL} 是拍攝手冊時在主機上臨時啟動的示範服務（OpenAI 相容 API，只回固定字串），交付環境沒有這個服務；實際使用時填外部服務網址，例如 OpenAI 填 https://api.openai.com/v1。沒有外部服務可接時，後面的「測試連線」與對話會失敗，屬正常。`,
    });
    await fillStep(s, `「模型名稱」輸入 ${EXT_REMOTE}`, ext.getByLabel('模型名稱（外部服務上的）'), EXT_REMOTE, { detail: '外部服務上的模型名稱，例如 OpenAI 的 gpt-4o-mini。' });
    const key = ext.getByLabel(/^API Key/);
    await key.fill('zz-demo-not-a-real-key');
    await s.step('「API Key」輸入外部服務的金鑰', key, undefined, { detail: '輸入時以圓點遮住；加密儲存，清單以「已設定（不顯示）」表示。本例填示範用的假字串。' });
    await fillStep(s, '「說明」填寫用途', ext.getByLabel('說明（選填）'), '招標示範：本機假服務');
    await s.step('勾選「啟用」', ext.getByRole('checkbox', { name: /^啟用/ }), 'click');
    await s.step('按面板下方的「登錄外部模型」', ext.getByRole('button', { name: '登錄外部模型', exact: true }), 'click');
    const saved = p.getByRole('status').filter({ hasText: `已儲存外部模型「${EXT_NAME}」` });
    await expect(saved).toBeVisible({ timeout: 30_000 });
    await expect(ext).toHaveCount(0);
    await s.step('右上角顯示「已儲存外部模型」', saved, undefined, { detail: '面板自動關閉，清單出現剛登錄的外部模型。' });
    const extTable = p.getByRole('table', { name: '外部模型' });
    const extRow = rowOf(extTable, EXT_NAME);
    await expect(extRow).toContainText('啟用', { timeout: 30_000 });
    console.log(`[P08-01] 外部模型列：${(await extRow.innerText()).replace(/\s+/g, ' ')}`);
    await s.step('清單列出外部模型，API Key「已設定（不顯示）」', extRow);
    await s.step('按「測試連線」', extRow.getByRole('button', { name: '測試連線', exact: true }), 'click');
    const tested = panel.getByText(`${EXT_NAME}：連線成功`);
    await expect(tested).toBeVisible({ timeout: 60_000 });
    console.log(`[P08-01] ${(await tested.innerText()).trim()}`);
    await s.step('顯示「連線成功，服務上有這個模型」', tested);

    // Playground 選外部模型
    await s.step('按上方分頁「LLM Playground」', llmTabLink(p, 'LLM Playground'), 'click');
    const modelSel = p.getByLabel('模型', { exact: true });
    const opt = modelSel.locator('option', { hasText: `${EXT_NAME}（外部服務）` });
    await expect(opt).toHaveCount(1, { timeout: 30_000 });
    console.log(`[P08-01] Playground 模型選項：${(await modelSel.locator('option').allInnerTexts()).join('、')}`);
    await selectStep(s, `「模型」選 ${EXT_NAME}（外部服務）`, modelSel, (await opt.getAttribute('value')) ?? EXT_NAME);
    const warn = p.getByRole('alert').filter({ hasText: '外部服務模型' }).or(p.locator('.alert, [role=status]').filter({ hasText: '是外部服務的模型' })).first();
    await expect(warn).toBeVisible();
    await s.step('畫面警告對話會送到外部服務', warn, undefined, { detail: `警告全文：「${(await warn.innerText()).replace(/\s+/g, ' ').trim()}」` });
    const input = p.getByLabel('訊息', { exact: true });
    await input.fill('請用一句話自我介紹。');
    await s.step('輸入問題後按「送出」', p.getByRole('form', { name: '送出訊息' }), undefined, { zoom: false });
    await p.getByRole('button', { name: '送出', exact: true }).click();
    const replies = p.getByRole('list', { name: '對話內容' }).locator('li[data-role="assistant"]');
    await expect(replies.last()).toContainText('示範用外部服務的固定回覆', { timeout: 60_000 });
    await s.step('回覆來自外部服務（本例為固定字串）', replies.last());

    // 刪除外部模型
    await s.step('回到「LLM 模型管理」分頁', llmTabLink(p, 'LLM 模型管理'), 'click');
    await s.step('按「外部模型」分頁', tabs.getByRole('tab', { name: '外部模型' }), 'click');
    await s.step('示範完按「刪除」', extRow.getByRole('button', { name: '刪除', exact: true }), 'click');
    const del = p.getByRole('dialog');
    await expect(del).toContainText(EXT_NAME);
    await s.step('確認視窗按「刪除」', del.getByRole('button', { name: '刪除', exact: true }), 'click', { detail: `視窗文字：「${(await del.innerText()).replace(/\s+/g, ' ').trim()}」` });
    await expect(extRow).toHaveCount(0, { timeout: 30_000 });
    await s.step('外部模型已刪除，已儲存的 API Key 一起刪除', extTable, undefined, { zoom: false });
    await s.finish();
  } finally {
    await cleanModel(browser, pid, DL_MODEL).catch((e) => console.log(`[P08-01] 清理失敗：${e}`));
    await cleanExternal(browser, EXT_NAME).catch(() => undefined);
  }
});
