import { expect, test } from '@playwright/test';
import { sideNav } from '../e2e-acceptance/helpers';
import { psql } from '../e2e-acceptance/ops';
import { startScenario } from './kit';
import { fillStep, selectStep } from './acc-common-CR3';
import { FHIR_MEMBERS, FHIR_PROJECT, MANUAL, ensureFhirZZ, withApi } from './acc-common-D';
import { before } from './acc-common-CR6';

// 十一-8 稽核紀錄：鏡頭外在 ZZ素材_FHIR 把 ra01 的角色改成醫師再改回研究助理（產生兩筆「變更前後」紀錄），
// 鏡頭前依類別、操作者、時間查詢，點開一筆看變更前後；再查資料交換類別的 FHIR 存取紀錄。
test('P11-08 稽核紀錄與變更前後', async ({ browser }) => {
  test.setTimeout(8 * 60_000);
  const pid = await ensureFhirZZ(browser);
  const ra = Number(psql(`select id from users where username='ra01'`));
  await withApi(browser, 'admin01', async (a) => {
    await a.get(`/api/projects/${pid}/fhir/summary`); // 產生一筆資料交換讀取紀錄
  });
  const target = `project:${pid}/user:${ra}`;
  const s = await startScenario(browser, { id: 'P11-08', title: '查詢稽核紀錄與操作詳情', role: 'admin01', manual: MANUAL });
  const p = s.page;
  before(s, {
    user: 'admin01', admin: true,
    prep: ['先完成第十一節的事前準備（見十一-1「開始前」：ra01 是 ZZ素材_FHIR 的 Research Assistant）。', '第 1～13 步先改一次 ra01 的角色再改回來，產生「變更前後」的稽核紀錄；之後查詢稽核紀錄。'],
  });
  await p.goto('/admin');
  await p.waitForLoadState('networkidle').catch(() => undefined);
  // 鏡頭前：改 ra01 的角色（Research Assistant → Medical Doctor → Research Assistant），產生 change 紀錄
  await s.step('按左側選單的「專案管理」', sideNav(p).getByRole('link', { name: '專案管理', exact: true }), 'click');
  const projects = p.getByRole('table', { name: '專案列表' });
  await s.step(`按專案「${FHIR_PROJECT}」`, projects.getByRole('link', { name: FHIR_PROJECT, exact: true }), 'click');
  await s.step('按「成員與權限」分頁', p.getByRole('link', { name: '成員與權限' }), 'click');
  const member = p.getByRole('form', { name: '設定專案成員' });
  for (const [role, label] of [['medical_doctor', 'Medical Doctor'], ['research_assistant', 'Research Assistant']] as const) {
    await s.step(`按 ra01 的「編輯」`, p.getByRole('button', { name: '編輯 ra01', exact: true }), 'click', { detail: '右側滑出「編輯成員」面板。' });
    await expect(member).toBeVisible();
    await selectStep(s, `「角色」改成 ${label}`, member.locator('#member-role'), role, role === 'research_assistant' ? { detail: '改回原來的角色。' } : { detail: '示範用：先改成別的角色，稍後改回。' });
    await s.step('按面板下方的「儲存變更」', member.getByRole('button', { name: '儲存變更' }), 'click');
    const dlg = p.getByRole('dialog', { name: '變更角色' });
    await expect(dlg).toBeVisible();
    await s.step('確認視窗按「確認變更」', dlg.getByRole('button', { name: '確認變更' }), 'click');
    const ok = p.getByText(new RegExp(`已將「ra01」設定為「${FHIR_PROJECT}」的 ${label}`));
    await expect(ok).toBeVisible();
    if (role === 'medical_doctor') await s.step(`面板關閉，右上角顯示「已將「ra01」設定為…」`, ok, undefined, { detail: `完整訊息：${(await ok.innerText()).trim()}` });
    else await s.step('ra01 改回 Research Assistant', p.getByRole('table', { name: '目前的專案成員' }).getByRole('row', { name: /ra01/ }), undefined, { zoom: false });
  }
  await s.step('按左側選單的「稽核與審核」', sideNav(p).getByRole('link', { name: '稽核與審核', exact: true }), 'click');
  const table = p.getByRole('table', { name: '稽核紀錄' });
  await expect(table).toBeVisible();
  await s.note('「稽核紀錄」列出所有操作', { detail: '每筆有編號、時間、操作者、類別、動作、對象、結果與來源 IP。' });
  const filter = p.getByRole('form', { name: '篩選稽核紀錄' });
  const cats = (await filter.getByLabel('類別').locator('option').allInnerTexts()).map((x) => x.trim());
  console.log(`[P11-08] 類別選項：${cats.join('、')}`);
  const projOpt = filter.getByLabel('專案', { exact: true });
  await selectStep(s, `「專案」選 ${FHIR_PROJECT}`, projOpt, { label: FHIR_PROJECT }, { detail: '「專案」預設「全部」；選定專案只列屬於該專案的紀錄。' });
  await selectStep(s, '「類別」選 角色（role）', filter.getByLabel('類別'), 'role', { detail: `類別選項：${cats.join('、')}。` });
  await fillStep(s, '「操作者」輸入 admin01', filter.getByLabel('操作者'), 'admin01');
  const d = new Date();
  const today = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}T00:00`;
  await fillStep(s, '「開始時間」選今天 00:00', filter.getByLabel('開始時間'), today);
  await s.step('按「查詢」', filter.getByRole('button', { name: '查詢' }), 'click');
  const row = table.locator('tbody tr').filter({ hasText: target }).filter({ hasText: 'change' }).first();
  await expect(row).toBeVisible();
  await s.step('清單只剩符合條件的紀錄', table, undefined, { zoom: false, detail: `對象 ${target} 是 ${FHIR_PROJECT} 的 ra01。` });
  await s.step('點一筆動作為 change 的紀錄（點整列任一處）', row, 'click');
  const detailPanel = p.getByRole('dialog', { name: '操作詳情' });
  const diff = detailPanel.getByRole('table', { name: '變更前後' });
  await expect(diff).toBeVisible();
  console.log(`[P11-08] 變更前後：${(await diff.innerText()).replace(/\s+/g, ' ')}`);
  await s.step('右側滑出「操作詳情」，顯示變更前與變更後', diff, undefined, { detail: `內容：${(await diff.innerText()).replace(/\s+/g, ' ')}` });
  await s.step('按面板右上角的「✕」關閉', detailPanel.getByRole('button', { name: '關閉' }), 'click', { detail: '也可以按 Esc 或點面板外的灰色區域。' });
  await expect(detailPanel).toHaveCount(0);

  // 資料存取（FHIR）
  await selectStep(s, '「類別」改選 資料交換（data_exchange）', filter.getByLabel('類別'), 'data_exchange');
  await filter.getByLabel('操作者').fill('admin01');
  await s.step('按「查詢」', filter.getByRole('button', { name: '查詢' }), 'click');
  await expect(table.locator('tbody tr').first()).toContainText('admin01');
  await s.step('列出 FHIR 資料的讀取與轉換紀錄', table, undefined, { zoom: false });
  await s.finish();
  // 鏡頭外：ra01 的功能權限恢復成示範前的設定（改角色會重設成角色預設）
  const [, role0, perms0] = FHIR_MEMBERS.find(([u]) => u === 'ra01')!;
  await withApi(browser, 'admin01', async (a) => {
    const r = await a.call('PUT', `/api/admin/projects/${pid}/members/${ra}`, { role: role0, permissions: perms0 });
    console.log(`[P11-08] ra01 權限還原：HTTP ${r.status}`);
  });
});
