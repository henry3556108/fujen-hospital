import { expect, test, type Locator } from '@playwright/test';
import { selectStep } from './acc-common-BR3';
import { startScenario } from './kit';
import { before } from './acc-common-BR6';
import { fillStep } from './acc-common-B2';
import { llmTabLink, rowOf, sideLink } from './llm-common';
import { LLM_MEMBERS, LLM_PROJECT, MANUAL, P_PERSONAL, P_PUBLIC, cleanPrompts, ensureZZProject, projectIdOf, withApi } from './acc-common-D';

// 八-2 Prompt Template（第四輪）：ra01 在 ZZ素材_LLM 新增個人 3 筆、公開（專案）1 筆、全系統公開 3 筆（每筆都有 tag）；
// 關鍵字搜尋 5 次、tag 篩選、「個人 Prompt」「全系統公開」分頁；ca01（同專案）看得到公開與全系統公開、看不到個人；
// pi01 在另一個專案（ZZ素材_建模，不是 ZZ素材_LLM 成員）新增自己的全系統公開範本，在「全系統公開」分頁：
// ra01 的範本「操作」欄是「僅供檢視與套用」（沒有刪除），自己建立的才有「刪除」。
// 附件冊 B-07-2：個人與系統公開各 3 筆、tag 3 組、搜尋 5 次。
const P_GLOBAL = 'ZZ素材_全院通用回覆（全系統公開）';
const OTHER_PROJECT = 'ZZ素材_建模';
type Vis = 'personal' | 'public' | 'global';
const VIS_LABEL: Record<Vis, string> = { personal: '個人', public: '公開', global: '全系統公開' };
/** [標題, 內容, tag, 可見範圍, 是否逐欄截圖] */
const RA: [string, string, string, Vis, boolean][] = [
  [P_PERSONAL, '請用病人聽得懂的話說明出院後的注意事項：{input}', '衛教,出院', 'personal', true],
  ['ZZ素材_用藥提醒（個人）', '請把以下用藥說明改寫成條列的提醒事項：{input}', '衛教,用藥', 'personal', false],
  ['ZZ素材_檢查前說明（個人）', '請說明以下檢查前要準備的事項，最多五點：{input}', '檢查,衛教', 'personal', false],
  [P_PUBLIC, '請依院內規定簡短回答，最後提醒洽詢窗口：{input}', '問答,院內規定', 'public', true],
  [P_GLOBAL, '請用禮貌、簡短的語氣回覆，最後附上「如有疑問請洽服務台」：{input}', '通用,禮貌', 'global', true],
  ['ZZ素材_病歷摘要（全系統公開）', '請把以下病歷內容整理成三行摘要：{input}', '摘要,病歷', 'global', false],
  ['ZZ素材_英文翻譯（全系統公開）', '請把以下內容翻譯成英文，保留醫學名詞：{input}', '翻譯,通用', 'global', false],
];
const PI_GLOBAL = 'ZZ素材_研究討論（全系統公開）';
/** 搜尋 5 次：[關鍵字, 應出現, 不應出現, 說明] */
const SEARCHES: [string, string[], string[], string][] = [
  ['出院', [P_PERSONAL], [P_PUBLIC], '比對到標題與內容'],
  ['衛教', [P_PERSONAL, 'ZZ素材_用藥提醒（個人）', 'ZZ素材_檢查前說明（個人）'], [P_GLOBAL], '比對到 tag「衛教」'],
  ['病歷', ['ZZ素材_病歷摘要（全系統公開）'], [P_PERSONAL], '比對到標題、內容與 tag'],
  ['翻譯', ['ZZ素材_英文翻譯（全系統公開）'], [P_GLOBAL], '比對到標題、內容與 tag'],
  ['洽詢窗口', [P_PUBLIC], [P_PERSONAL], '比對到內容'],
];

test('P08-02 Prompt Template：個人／公開／全系統公開、tag 與搜尋', async ({ browser }) => {
  test.setTimeout(15 * 60_000);
  const pid = await ensureZZProject(browser, LLM_PROJECT, '大型語言模型示範專案', LLM_MEMBERS);
  await cleanPrompts(browser, pid, [...RA.map((r) => r[0]), PI_GLOBAL]);
  const otherPid = projectIdOf(OTHER_PROJECT);
  if (otherPid) {
    await withApi(browser, 'admin01', async (a) => {
      for (const x of (await a.get<{ id: number; title?: string }[]>(`/api/projects/${otherPid}/llm/prompts`)).filter((y) => y.title === PI_GLOBAL)) {
        await a.call('DELETE', `/api/projects/${otherPid}/llm/prompts/${x.id}`);
      }
    });
  }
  const s = await startScenario(browser, { id: 'P08-02', title: '建立個人、公開與全系統公開的 Prompt Template 並搜尋', role: 'ra01', manual: MANUAL, project: LLM_PROJECT });
  const p = s.page;
  before(s, { user: 'ra01', project: LLM_PROJECT, prep: [
    `本節中途改用 ca01（同專案 ${LLM_PROJECT}）與 pi01（專案 ${OTHER_PROJECT}，不是 ${LLM_PROJECT} 的成員）登入，比較誰看得到哪些範本。`,
    '交付環境已有拍攝時建立的範本（標題以 ZZ素材_ 開頭）。自己練習時請把標題的 ZZ素材_ 換成自己的前綴（例如 練習_），避免同名；這時清單與搜尋結果會多出既有的 ZZ素材_ 範本，筆數以畫面為準，本例的筆數是只有本節範本時的結果。',
  ] });
  const form = p.getByRole('form', { name: '新增 Prompt Template' });
  const table = p.getByRole('table', { name: 'Prompt Template' });
  const scope = p.getByRole('tablist', { name: 'Prompt 範圍' });
  const VIS_HINT = '選項有「個人（只有自己看得到）」「公開（專案成員都看得到）」「全系統公開（所有登入的帳號都看得到）」。全系統公開的 Prompt 會出現在每個專案的清單，只有建立者與管理者可以修改或刪除。';

  const openBtn = p.getByRole('button', { name: '新增 Prompt Template', exact: true });
  const panel = p.getByRole('dialog', { name: '新增 Prompt Template' });
  const add = async (title: string, content: string, tags: string, vis: Vis, full: boolean, no: number) => {
    const fTitle = form.getByLabel('標題（必填）', { exact: true });
    const fContent = form.getByLabel(/^內容（必填/);
    const fTags = form.getByLabel('tag（以逗號分隔）', { exact: true });
    const fVis = form.getByLabel('可見範圍', { exact: true });
    const submit = panel.getByRole('button', { name: '新增', exact: true });
    // 上一筆的浮動提示會蓋住面板上方的欄位：先關掉再開面板
    const closeToast = p.getByRole('button', { name: '關閉提示' });
    if (await closeToast.isVisible().catch(() => false)) await closeToast.click().catch(() => undefined);
    if (full) {
      await s.step('按標題下方的「新增 Prompt Template」', openBtn, 'click', no === 1 ? { detail: '右側滑出「新增 Prompt Template」面板。' } : undefined);
      await expect(panel).toBeVisible();
      await fillStep(s, `「標題」輸入 ${title}`, fTitle, title);
      await fillStep(s, `「內容」輸入 ${content}`, fContent, content, { detail: '{input} 的位置會換成使用者的問題。' });
      await fillStep(s, `「tag」輸入 ${tags}`, fTags, tags, { detail: '對應「能針對 Prompt 設定 tag」；多個 tag 以逗號分隔。' });
      await selectStep(s, `「可見範圍」選「${VIS_LABEL[vis]}」`, fVis, vis, no === 1 ? { detail: VIS_HINT } : undefined);
      await s.step('按面板下方的「新增」', submit, 'click', no === 1 ? { detail: '新增後面板自動關閉。' } : undefined);
    } else {
      await openBtn.click();
      await expect(panel).toBeVisible();
      await fTitle.fill(title);
      await fContent.fill(content);
      await fTags.fill(tags);
      await fVis.selectOption(vis);
      await s.step(no > RA.length ? `pi01 填好自己的範本「${title.replace(/^ZZ素材_/, '')}」` : `第 ${no} 筆：填好「${title.replace(/^ZZ素材_/, '')}」`, panel, undefined, {
        zoom: false,
        detail: `按標題下方的「新增 Prompt Template」開啟面板，填入標題 ${title}、內容「${content}」、tag ${tags}、可見範圍「${VIS_LABEL[vis]}」；填好後按面板下方的「新增」。`,
      });
      await submit.click();
    }
    const ok = p.getByRole('status').filter({ hasText: `已新增 Prompt Template「${title}」` });
    await expect(ok).toBeVisible();
    await expect(panel).toHaveCount(0);
    if (full) await s.step('右上角顯示「已新增 Prompt Template」', ok);
  };

  await s.step('按左側選單的「大型語言模型」', sideLink(p, '大型語言模型'), 'click');
  await s.step('按上方分頁「Prompt Template」', llmTabLink(p, 'Prompt Template'), 'click');
  for (const [i, [t, c, g, v, full]] of RA.entries()) await add(t, c, g, v, full, i + 1);

  for (const [t] of RA) await expect(rowOf(table, t)).toBeVisible();
  console.log(`[P08-02] 清單：${(await table.innerText()).replace(/\s+/g, ' ')}`);
  await table.evaluate((el) => el.scrollIntoView({ block: 'start' }));
  await s.step('清單列出 7 筆，標示 tag 與可見範圍', table, undefined, {
    zoom: false,
    detail: '個人 3 筆、公開（專案）1 筆、全系統公開 3 筆，每筆都設了 tag。表格欄位：標題、tag、可見範圍、建立者、操作。',
  });

  // 搜尋 5 次
  const q = p.getByLabel('搜尋（標題、內容、tag）', { exact: true });
  const go = p.getByRole('button', { name: '搜尋', exact: true });
  for (const [i, [kw, yes, no, why]] of SEARCHES.entries()) {
    await fillStep(s, `第 ${i + 1} 次搜尋：輸入 ${kw}`, q, kw, i === 0 ? { detail: '搜尋會比對標題、內容與 tag；輸入後按「搜尋」。' } : undefined);
    if (i === 0) await s.step('按「搜尋」', go, 'click');
    else await go.click();
    for (const t of yes) await expect(rowOf(table, t)).toBeVisible();
    for (const t of no) await expect(rowOf(table, t)).toHaveCount(0);
    const titles = (await table.locator('tbody tr th').allInnerTexts()).map((x) => x.trim());
    console.log(`[P08-02] 搜尋「${kw}」：${titles.join('、')}`);
    await s.step(`「${kw}」的搜尋結果`, table, undefined, {
      zoom: false,
      detail: `${why}：列出 ${titles.join('、')}，共 ${titles.length} 筆。`,
    });
  }
  await q.fill('');
  await go.click();
  const tagBtn = p.getByRole('group', { name: '依 tag 篩選' }).getByRole('button', { name: '院內規定' });
  await s.step('點 tag「院內規定」篩選', tagBtn, 'click');
  await expect(rowOf(table, P_PUBLIC)).toBeVisible();
  await expect(rowOf(table, P_PERSONAL)).toHaveCount(0);
  await s.step('只列出帶這個 tag 的範本', table, undefined, { zoom: false });
  await tagBtn.click();
  await s.step('按上方「個人 Prompt」', scope.getByRole('tab', { name: '個人 Prompt', exact: true }), 'click');
  await expect(rowOf(table, P_GLOBAL)).toHaveCount(0);
  for (const [t, , , v] of RA) if (v === 'personal') await expect(rowOf(table, t)).toBeVisible();
  await s.step('「個人 Prompt」列出自己建立的 3 筆個人範本', table, undefined, { zoom: false });
  await s.step('按上方「全系統公開」', scope.getByRole('tab', { name: '全系統公開', exact: true }), 'click');
  for (const [t, , , v] of RA) if (v === 'global') await expect(rowOf(table, t)).toBeVisible();
  await expect(rowOf(table, P_PUBLIC)).toHaveCount(0);
  await s.step('「全系統公開」分頁列出 3 筆全系統公開範本', table, undefined, { zoom: false });

  // 換 ca01 看分享
  await s.switchUser('ca01', LLM_PROJECT);
  await s.step('改用 ca01 登入，按「大型語言模型」', sideLink(p, '大型語言模型'), 'click', { detail: `右上角「登出」後以 ca01 登入，畫面上方的「目前專案」選 ${LLM_PROJECT}，再按左側選單的「大型語言模型」。` });
  await s.step('按上方分頁「Prompt Template」', llmTabLink(p, 'Prompt Template'), 'click');
  await expect(rowOf(table, P_PUBLIC)).toBeVisible();
  await expect(rowOf(table, P_GLOBAL)).toBeVisible();
  for (const [t, , , v] of RA) if (v === 'personal') await expect(rowOf(table, t)).toHaveCount(0);
  await s.step('同專案成員看得到公開範本，看不到個人範本', table, undefined, {
    zoom: false,
    detail: `ca01 的清單有「${P_PUBLIC}」與 3 筆全系統公開範本（建立者 ra01），沒有 ra01 的 3 筆個人範本。`,
  });

  // 另一個專案的帳號：pi01 不是 ZZ素材_LLM 的成員；新增自己的全系統公開範本，看刪除權限
  await s.switchUser('pi01', OTHER_PROJECT);
  await s.step('改用 pi01 登入，按「大型語言模型」', sideLink(p, '大型語言模型'), 'click', { detail: `右上角「登出」後以 pi01 登入，畫面上方的「目前專案」選 ${OTHER_PROJECT}，再按左側選單的「大型語言模型」。` });
  await s.step('按上方分頁「Prompt Template」', llmTabLink(p, 'Prompt Template'), 'click');
  await expect(rowOf(table, P_GLOBAL)).toBeVisible();
  await expect(rowOf(table, P_PUBLIC)).toHaveCount(0);
  await s.step('另一個專案也看得到全系統公開的範本', table, undefined, {
    zoom: false,
    detail: `pi01 在專案 ${OTHER_PROJECT}，不是 ${LLM_PROJECT} 的成員；清單看得到 ra01 的 3 筆全系統公開範本，看不到只限 ${LLM_PROJECT} 成員的「${P_PUBLIC}」。`,
  });
  await add(PI_GLOBAL, '請用研究團隊討論的角度整理重點與待確認事項：{input}', '研究,討論', 'global', false, 8);
  await s.step('按上方「全系統公開」', scope.getByRole('tab', { name: '全系統公開', exact: true }), 'click');
  const raRow = rowOf(table, P_GLOBAL);
  const piRow = rowOf(table, PI_GLOBAL);
  await expect(raRow).toBeVisible();
  await expect(piRow).toBeVisible();
  const lastCell = (r: Locator) => r.locator('td').last();
  await expect(lastCell(raRow)).toContainText('僅供檢視與套用');
  await expect(raRow.getByRole('button', { name: /刪除/ })).toHaveCount(0);
  await expect(piRow.getByRole('button', { name: /刪除/ })).toHaveCount(1);
  console.log(`[P08-02] pi01 全系統公開：${(await table.innerText()).replace(/\s+/g, ' ')}`);
  await table.evaluate((el) => el.scrollIntoView({ block: 'start' }));
  await s.step('ra01 的範本「操作」欄為「僅供檢視與套用」', lastCell(raRow), undefined, {
    detail: '別人建立的全系統公開範本，pi01 只能檢視與在 LLM Playground 套用，沒有「刪除」；只有建立者與管理者可以修改或刪除。',
  });
  await s.step('自己建立的範本才有「刪除」', lastCell(piRow), undefined, {
    detail: `「${PI_GLOBAL}」是 pi01 建立的，「操作」欄有「刪除」。`,
  });
  await s.finish();
});
