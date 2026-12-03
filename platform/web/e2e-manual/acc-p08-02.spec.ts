import { expect, test } from '@playwright/test';
import { startScenario } from './kit';
import { llmTabLink, rowOf, sideLink } from './llm-common';
import { LLM_MEMBERS, LLM_PROJECT, MANUAL, P_PERSONAL, P_PUBLIC, cleanPrompts, ensureZZProject } from './acc-common-D';

// 八-2 Prompt Template：ra01 新增個人與公開範本（tag）、關鍵字搜尋、tag 篩選；ca01 只看得到公開的那一筆。
test('P08-02 Prompt Template：個人／公開、tag 與搜尋', async ({ browser }) => {
  test.setTimeout(10 * 60_000);
  const pid = await ensureZZProject(browser, LLM_PROJECT, '招標逐點素材：大型語言模型（組 D）', LLM_MEMBERS);
  await cleanPrompts(browser, pid, [P_PERSONAL, P_PUBLIC]);
  const s = await startScenario(browser, { id: 'P08-02', title: '建立個人與公開的 Prompt Template 並搜尋', role: 'ra01', manual: MANUAL, project: LLM_PROJECT });
  const p = s.page;

  await s.step('按左側選單的「大型語言模型」', sideLink(p, '大型語言模型'), 'click');
  await s.step('按上方分頁「Prompt Template」', llmTabLink(p, 'Prompt Template'), 'click');
  const form = p.getByRole('form', { name: '新增 Prompt Template' });
  const add = async (title: string, content: string, tags: string, vis: 'personal' | 'public', label: string) => {
    await s.step(`「標題」輸入 ${title}`, form.getByLabel('標題（必填）', { exact: true }), { fill: title });
    await s.step('「內容」輸入提問範本，{input} 代表問題', form.getByLabel(/^內容（必填/), { fill: content });
    await s.step(`「tag」輸入 ${tags}`, form.getByLabel('tag（以逗號分隔）', { exact: true }), { fill: tags }, { detail: '對應「能針對 Prompt 設定 tag」。' });
    await s.step(`「可見範圍」選「${label}」`, form.getByLabel('可見範圍', { exact: true }), { select: vis }, {
      detail: '選項有「個人（只有自己看得到）」與「公開（專案成員都看得到）」，對應「個人使用的 Prompt 或是本系統上公開的 Prompt」。',
    });
    await s.step('按「新增 Prompt Template」', form.getByRole('button', { name: '新增 Prompt Template' }), 'click');
    const ok = form.getByRole('status').filter({ hasText: `已新增 Prompt Template「${title}」` });
    await expect(ok).toBeVisible();
    await s.step('出現「已新增 Prompt Template」', ok);
  };
  await add(P_PERSONAL, '請用病人聽得懂的話說明出院後的注意事項：{input}', '衛教,出院', 'personal', '個人');
  await add(P_PUBLIC, '請依院內規定簡短回答，最後提醒洽詢窗口：{input}', '問答,院內規定', 'public', '公開');

  const table = p.getByRole('table', { name: 'Prompt Template' });
  await expect(rowOf(table, P_PERSONAL)).toBeVisible();
  await expect(rowOf(table, P_PUBLIC)).toBeVisible();
  await s.step('清單同時列出個人與公開兩筆，標示可見範圍', table, undefined, { zoom: false, detail: '表格欄位：標題、tag、可見範圍、建立者、操作。' });

  const q = p.getByLabel('搜尋（標題、內容、tag）', { exact: true });
  await s.step('在「搜尋」輸入 出院', q, { fill: '出院' }, { detail: '搜尋會比對標題、內容與 tag。' });
  await s.step('按「搜尋」', p.getByRole('button', { name: '搜尋', exact: true }), 'click');
  await expect(rowOf(table, P_PERSONAL)).toBeVisible();
  await expect(rowOf(table, P_PUBLIC)).toHaveCount(0);
  await s.step('只列出符合關鍵字的範本', table, undefined, { zoom: false });
  await q.fill('');
  await p.getByRole('button', { name: '搜尋', exact: true }).click();
  const tagBtn = p.getByRole('group', { name: '依 tag 篩選' }).getByRole('button', { name: '院內規定' });
  await s.step('點 tag「院內規定」篩選', tagBtn, 'click');
  await expect(rowOf(table, P_PUBLIC)).toBeVisible();
  await expect(rowOf(table, P_PERSONAL)).toHaveCount(0);
  await s.step('只列出帶這個 tag 的範本', table, undefined, { zoom: false });
  await s.step('上方可切換「個人 Prompt」', p.getByRole('tablist', { name: 'Prompt 範圍' }).getByRole('tab', { name: '個人 Prompt', exact: true }), 'click');
  await s.note('「個人 Prompt」只列自己建立的個人範本');

  // 換 ca01 看分享
  await s.switchUser('ca01', LLM_PROJECT);
  await s.step('改用 ca01 登入，按「大型語言模型」', sideLink(p, '大型語言模型'), 'click');
  await s.step('按上方分頁「Prompt Template」', llmTabLink(p, 'Prompt Template'), 'click');
  await expect(rowOf(table, P_PUBLIC)).toBeVisible();
  await expect(rowOf(table, P_PERSONAL)).toHaveCount(0);
  await s.step('其他成員看得到公開範本，看不到別人的個人範本', table, undefined, {
    zoom: false,
    detail: `ca01 的清單有「${P_PUBLIC}」（建立者 ra01），沒有 ra01 的個人範本「${P_PERSONAL}」。`,
  });
  await s.finish();
});
