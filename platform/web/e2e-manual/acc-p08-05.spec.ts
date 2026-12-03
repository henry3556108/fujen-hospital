import { expect, test } from '@playwright/test';
import { startScenario } from './kit';
import { llmTabLink, sideLink } from './llm-common';
import { LLM_MEMBERS, LLM_PROJECT, MANUAL, ensureZZProject } from './acc-common-D';

// 八-5 文字產生設定參數（6 項）與 System Prompt：設定、儲存、重新整理後仍保留。只驗證能設定與保存。
const VALUES: [string, string][] = [
  ['Temperature', '0.4'],
  ['Max New Tokens', '512'],
  ['Repetition Penalty', '1.15'],
  ['Length Penalty', '1.2'],
  ['Top K', '30'],
  ['Top P', '0.85'],
];
const SYSTEM = 'ZZ素材：你是醫院服務台人員，請用繁體中文簡短回答。';

test('P08-05 文字產生設定參數與 System Prompt', async ({ browser }) => {
  test.setTimeout(8 * 60_000);
  await ensureZZProject(browser, LLM_PROJECT, '招標逐點素材：大型語言模型（組 D）', LLM_MEMBERS);
  const s = await startScenario(browser, { id: 'P08-05', title: '設定文字產生參數與 System Prompt', role: 'ra01', manual: MANUAL, project: LLM_PROJECT });
  const p = s.page;

  await s.step('按左側選單的「大型語言模型」', sideLink(p, '大型語言模型'), 'click');
  await s.step('按上方分頁「LLM Playground」', llmTabLink(p, 'LLM Playground'), 'click');
  await s.step('按右上角「設定」', p.getByRole('button', { name: '設定', exact: true }), 'click');
  const params = p.getByRole('form', { name: '文字產生設定參數' });
  await expect(params.getByLabel('Top P', { exact: true })).toBeVisible();
  await s.step('面板列出 6 項參數與 System Prompt', params, undefined, {
    zoom: false,
    detail: '欄位：Temperature、Max New Tokens、Repetition Penalty、Length Penalty、Top K、Top P，以及 System Prompt；每欄左側有說明文字。',
  });
  for (const [label, value] of VALUES) {
    const el = params.getByLabel(label, { exact: true });
    await s.step(`「${label}」改成 ${value}`, el);
    await el.fill(value); // 數字欄位直接填值（逐字輸入時 React 會把清空顯示成 0）
  }
  await s.step('「System Prompt」輸入模型的角色', params.getByLabel('System Prompt', { exact: true }), { fill: SYSTEM });
  await s.step('按「儲存設定」', params.getByRole('button', { name: '儲存設定', exact: true }), 'click');
  const saved = params.getByRole('status').filter({ hasText: '已儲存文字產生設定參數' });
  await expect(saved).toBeVisible();
  await s.step('出現「已儲存文字產生設定參數」', saved);

  // 重新整理後確認
  await p.reload();
  await p.waitForLoadState('networkidle').catch(() => undefined);
  await s.note('重新整理頁面（按 F5）');
  await s.step('再按「設定」打開面板', p.getByRole('button', { name: '設定', exact: true }), 'click');
  await expect(params.getByLabel('Temperature', { exact: true })).toBeVisible();
  for (const [label, value] of VALUES) await expect(params.getByLabel(label, { exact: true })).toHaveValue(value);
  await expect(params.getByLabel('System Prompt', { exact: true })).toHaveValue(SYSTEM);
  await s.step('重新整理後 7 項設定值仍保留', params, undefined, {
    zoom: false,
    detail: `重新整理後顯示 ${VALUES.map(([k, v]) => `${k} ${v}`).join('、')}，System Prompt 也維持剛才輸入的內容。這組設定屬於登入帳號在這個專案自己的一組。`,
  });
  await s.finish();
});
