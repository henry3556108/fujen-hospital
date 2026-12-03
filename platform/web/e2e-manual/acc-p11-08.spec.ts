import { expect, test } from '@playwright/test';
import { sideNav } from '../e2e-acceptance/helpers';
import { psql } from '../e2e-acceptance/ops';
import { startScenario } from './kit';
import { FHIR_PROJECT, MANUAL, ensureFhirZZ, withApi } from './acc-common-D';

// 十一-8 稽核紀錄：鏡頭外在 ZZ素材_FHIR 把 ra01 的角色改成醫師再改回研究助理（產生兩筆「變更前後」紀錄），
// 鏡頭前依類別、操作者、時間查詢，點開一筆看變更前後；再查資料交換類別的 FHIR 存取紀錄。
test('P11-08 稽核紀錄與變更前後', async ({ browser }) => {
  test.setTimeout(8 * 60_000);
  const pid = await ensureFhirZZ(browser);
  const ra = Number(psql(`select id from users where username='ra01'`));
  await withApi(browser, 'admin01', async (a) => {
    for (const role of ['medical_doctor', 'research_assistant']) {
      const r = await a.call('PUT', `/api/admin/projects/${pid}/members/${ra}`, { role, permissions: role === 'research_assistant' ? ['project', 'training', 'labeling', 'coding', 'prediction'] : null });
      console.log(`[P11-08] ra01 → ${role}：HTTP ${r.status}`);
    }
    await a.get(`/api/projects/${pid}/fhir/summary`); // 產生一筆資料交換讀取紀錄
  });
  const target = `project:${pid}/user:${ra}`;
  const s = await startScenario(browser, { id: 'P11-08', title: '查詢稽核紀錄與操作詳情', role: 'admin01', manual: MANUAL });
  const p = s.page;
  await p.goto('/admin');
  await p.waitForLoadState('networkidle').catch(() => undefined);
  await s.step('按左側選單的「稽核與審核」', sideNav(p).getByRole('link', { name: '稽核與審核', exact: true }), 'click');
  const table = p.getByRole('table', { name: '稽核紀錄' });
  await expect(table).toBeVisible();
  await s.note('「稽核紀錄」列出所有操作', { detail: '每筆有編號、時間、操作者、類別、動作、對象、結果與來源 IP。' });
  const filter = p.getByRole('form', { name: '篩選稽核紀錄' });
  const cats = (await filter.getByLabel('類別').locator('option').allInnerTexts()).map((x) => x.trim());
  console.log(`[P11-08] 類別選項：${cats.join('、')}`);
  await s.step('「類別」選 角色（role）', filter.getByLabel('類別'), { select: 'role' }, { detail: `類別選項：${cats.join('、')}。` });
  await s.step('「操作者」輸入 admin01', filter.getByLabel('操作者'), { fill: 'admin01' });
  const d = new Date();
  const today = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}T00:00`;
  await s.step('「開始時間」選今天 00:00', filter.getByLabel('開始時間'), { fill: today });
  await s.step('按「查詢」', filter.getByRole('button', { name: '查詢' }), 'click');
  const row = table.locator('tbody tr').filter({ hasText: target }).filter({ hasText: 'change' }).first();
  await expect(row).toBeVisible();
  await s.step('清單只剩符合條件的紀錄', table, undefined, { zoom: false, detail: `對象 ${target} 是 ${FHIR_PROJECT} 的 ra01。` });
  await s.step('點一筆動作為 change 的紀錄', row, 'click');
  const diff = p.getByRole('table', { name: '變更前後' });
  await expect(diff).toBeVisible();
  console.log(`[P11-08] 變更前後：${(await diff.innerText()).replace(/\s+/g, ' ')}`);
  await s.step('右側「操作詳情」顯示變更前與變更後', diff, undefined, { detail: `內容：${(await diff.innerText()).replace(/\s+/g, ' ')}` });
  await p.keyboard.press('Escape');

  // 資料存取（FHIR）
  await s.step('「類別」改選 資料交換（data_exchange）', filter.getByLabel('類別'), { select: 'data_exchange' });
  await filter.getByLabel('操作者').fill('admin01');
  await s.step('按「查詢」', filter.getByRole('button', { name: '查詢' }), 'click');
  await expect(table.locator('tbody tr').first()).toContainText('admin01');
  await s.step('列出 FHIR 資料的讀取與轉換紀錄', table, undefined, { zoom: false });
  await s.finish();
});
