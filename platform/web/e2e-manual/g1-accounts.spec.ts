import { expect, test, type Page } from '@playwright/test';
import { sideNav } from '../e2e-acceptance/helpers';
import { startScenario } from './kit';
import { FHIR_PROJECT, ensureFhirProject } from './ops-common';

// G1 管帳號與權限（admin01）：Dashboard → 新增示範帳號 → 加入示範專案並設定角色與權限 → 重設密碼 → 停用與重新啟用 → 刪除帳號。
// 只動自己建立的帳號與示範專案「手冊-FHIR資料交換」，不改既有專案成員與其他帳號。
// 帳號只能用英文小寫字母、數字、句點、底線、連字號（3～64 字元，開頭字母或數字），以 manual-demo 示範。停用／重新啟用只在示範帳號上做。
const USER = 'manual-demo';
const INIT = 'Manual-Demo-2026!';
const RESET = 'Manual-Reset-2026!';

async function removeLeftover(p: Page) {
  await p.goto('/admin/users');
  const table = p.getByRole('table', { name: '帳號列表' });
  await expect(table.getByRole('rowheader', { name: 'admin01', exact: true })).toBeVisible();
  const del = p.getByRole('button', { name: `刪除 ${USER}`, exact: true });
  if (await del.count()) {
    await del.click();
    await p.getByRole('dialog').getByRole('button', { name: '確認刪除' }).click();
    await expect(p.getByText(`已刪除帳號「${USER}」`)).toBeVisible();
  }
}

test('G1 管帳號與權限', async ({ browser }) => {
  test.setTimeout(8 * 60_000);
  const s = await startScenario(browser, { id: 'G1', title: '管帳號與權限', role: 'admin01', manual: '01-系統管理者' });
  const p = s.page;
  await ensureFhirProject(p); // 鏡頭外
  await removeLeftover(p); // 上一輪殘留（鏡頭外）
  s.section('目的', '為新進人員建立帳號、把他加入專案並指定角色與功能權限；忘記密碼時幫他重設；暫停使用時停用帳號、需要時重新啟用；不再使用時刪除帳號。');
  s.section(
    '開始前準備',
    [
      '- 使用系統管理者帳號登入。',
      '- 確認新帳號的名稱、初始密碼，以及要加入哪個專案、擔任什麼角色。',
      `- 本節以帳號「${USER}」、專案「${FHIR_PROJECT}」示範，最後把示範帳號刪除。`,
    ].join('\n'),
  );

  await p.goto('/admin');
  await p.waitForLoadState('networkidle').catch(() => undefined);
  await s.note('管理後台首頁「Dashboard」顯示全平台專案、帳號與工作狀態', {
    detail: '上方四格是專案總數、帳號總數、執行中工作與待處理事項；點任一格可直接到對應頁面。',
  });
  await s.step('按左側選單的「帳號管理」', sideNav(p).getByRole('link', { name: '帳號管理', exact: true }), 'click');
  await expect(p.getByRole('heading', { level: 1, name: '帳號管理' })).toBeVisible();

  // 新增帳號
  const form = p.getByRole('form', { name: '新增帳號' });
  await s.step('按右上角「新增帳號 ＋」', p.getByRole('button', { name: /新增帳號 ＋/ }), 'click');
  await s.step('「帳號」欄下方提示帳號名稱規則', form.locator('#new-username-hint'), undefined, {
    detail: '帳號需為 3～64 個字元，只能用英文小寫字母、數字、句點（.）、底線（_）與連字號（-），並以字母或數字開頭；不能用中文、大寫或空白。',
  });
  await s.step(`在「帳號」輸入 ${USER}`, form.getByLabel('帳號（必填）'), { fill: USER }, {
    detail: '不符合規則時，按「新增帳號」後畫面會顯示規則說明，不會建立帳號。',
  });
  await s.step('在「初始密碼」輸入密碼', form.getByLabel('初始密碼（必填）'), { fill: INIT }, {
    detail: '把初始密碼另外告知使用者，請他登入後自行更改。',
  });
  await s.step('「帳號類型」選擇 User', form.getByLabel('帳號類型'), { select: 'user' }, {
    detail: 'Admin 可進入管理後台；一般研究人員選 User，專案角色另在專案的「成員與權限」設定。',
  });
  await s.step('按「新增帳號」', form.getByRole('button', { name: '新增帳號' }), 'click');
  await expect(p.getByText(`已新增帳號「${USER}」`)).toBeVisible();
  await s.step('在搜尋欄輸入 manual 找到新帳號', p.getByLabel('搜尋帳號名稱或所屬專案'), { fill: 'manual' });
  const table = p.getByRole('table', { name: '帳號列表' });
  await expect(table.getByRole('rowheader', { name: USER, exact: true })).toBeVisible();
  await s.step('帳號清單出現新帳號，「狀態」為啟用，「所屬專案」顯示未加入', table.getByRole('row', { name: new RegExp(USER) }), undefined, {
    zoom: false,
    detail: '「帳號類型」欄的下拉選單可直接把帳號改成 Admin 或 User；「狀態」欄顯示「啟用」或「已停用」；「編輯」會在右側開啟帳號詳情。',
  });

  // 加入專案、設定角色
  await s.step('按左側選單的「專案管理」', sideNav(p).getByRole('link', { name: '專案管理', exact: true }), 'click');
  const projects = p.getByRole('table', { name: '專案列表' });
  await s.step(`按專案「${FHIR_PROJECT}」`, projects.getByRole('link', { name: FHIR_PROJECT, exact: true }), 'click');
  await s.step('按「成員與權限」分頁', p.getByRole('link', { name: '成員與權限' }), 'click');
  const member = p.getByRole('form', { name: '設定專案成員' });
  await s.step(`在右側「新增成員」的「帳號」選擇 ${USER}`, member.locator('#member-user'), { select: { label: USER } }, {
    detail: '選擇帳號後，若他已是成員，會帶入他在這個專案目前的角色與權限。',
  });
  await expect(member.getByText(`「${USER}」還不是這個專案的成員，儲存後加入。`)).toBeVisible();
  await s.step('在「角色」選擇 Research Assistant', member.locator('#member-role'), { select: 'research_assistant' });
  await s.step('下方顯示這個角色預設的權限', member.locator('.adm-note'), undefined, {
    detail: '例如 Research Assistant 預設有 Project、Labeling、Training、Prediction，不含 Coding。角色只是預設組合，「功能權限」可逐項打開或關閉。',
  });
  await s.step('「功能權限」可逐項調整', member.getByRole('group', { name: '功能權限' }), undefined, {
    zoom: false,
    detail: '每個開關旁註明對應的選單與功能。更換角色會重設為該角色的預設。',
  });
  await s.step('按「加入專案」', member.getByRole('button', { name: '加入專案' }), 'click');
  await expect(p.getByText(new RegExp(`已將「${USER}」設定為「${FHIR_PROJECT}」的`))).toBeVisible();
  await s.step('「專案成員」清單列出角色與權限', p.getByRole('table', { name: '目前的專案成員' }).getByRole('row', { name: new RegExp(USER) }), undefined, {
    zoom: false,
    detail: '權限改了立即生效，成員下次操作就依新權限顯示功能。',
  });

  // 修改角色
  await s.step('要改角色時按該成員的「編輯」', p.getByRole('button', { name: `編輯 ${USER}`, exact: true }), 'click');
  await s.step('「角色」改成 Medical Doctor', member.locator('#member-role'), { select: 'medical_doctor' });
  await s.step('「變更摘要」列出角色與權限的變化', member.locator('.adm-summary'), undefined);
  await s.step('按「儲存變更」', member.getByRole('button', { name: '儲存變更' }), 'click');
  const change = p.getByRole('dialog');
  await expect(change).toContainText('變更角色');
  await s.step('確認內容後按「確認變更」', change.getByRole('button', { name: '確認變更' }), 'click');
  await expect(p.getByText(new RegExp(`已將「${USER}」設定為「${FHIR_PROJECT}」的 Medical Doctor`))).toBeVisible();

  // 重設密碼
  await s.step('回到左側選單的「帳號管理」', sideNav(p).getByRole('link', { name: '帳號管理', exact: true }), 'click');
  await p.getByLabel('搜尋帳號名稱或所屬專案').fill('manual');
  await s.step('按這個帳號的「重設密碼」', p.getByRole('button', { name: `重設 ${USER} 的密碼`, exact: true }), 'click', {
    detail: '右側會開啟這個帳號的詳情，列出帳號類型與所屬專案，下方是重設密碼欄位。',
  });
  const reset = p.getByRole('form', { name: `重設密碼：${USER}` });
  await s.step('在「新密碼」輸入新的密碼', reset.getByLabel('新密碼（必填）'), { fill: RESET });
  await s.step('按「確認重設」', reset.getByRole('button', { name: '確認重設' }), 'click');
  await expect(p.getByText(`已重設「${USER}」的密碼`)).toBeVisible();
  await s.note('畫面上方顯示已重設密碼');

  // 停用與重新啟用
  await s.step('暫時不讓他登入時，按右側的「停用帳號」', p.getByRole('button', { name: '停用帳號', exact: true }), 'click', {
    detail: '例如留職停薪、長期休假或帳號疑似外洩時使用。',
  });
  const off = p.getByRole('dialog');
  await expect(off).toContainText(`確定要停用帳號「${USER}」嗎？`);
  await s.step('確認內容後按「確認停用」', off.getByRole('button', { name: '確認停用' }), 'click', {
    detail: '停用後立即不能登入，已登入的工作階段也會失效；專案成員資格與資料都保留，之後可重新啟用。',
  });
  await expect(p.getByText(`已停用帳號「${USER}」`)).toBeVisible();
  await s.step('帳號清單的「狀態」顯示「已停用」', table.getByRole('row', { name: new RegExp(USER) }), undefined, { zoom: false });
  await s.step('要恢復時按右側的「重新啟用帳號」', p.getByRole('button', { name: '重新啟用帳號', exact: true }), 'click', {
    detail: '重新啟用不需再確認，按下後立即可以登入，密碼與專案成員資格不變。',
  });
  await expect(p.getByText(`已重新啟用帳號「${USER}」`)).toBeVisible();
  await s.step('「狀態」恢復為「啟用」', table.getByRole('row', { name: new RegExp(USER) }), undefined, { zoom: false });

  // 刪除帳號
  await s.step('按這個帳號的「刪除」', p.getByRole('button', { name: `刪除 ${USER}`, exact: true }), 'click');
  const dlg = p.getByRole('dialog');
  await expect(dlg).toContainText(`確定要刪除帳號「${USER}」嗎？`);
  await s.step('確認內容後按「確認刪除」', dlg.getByRole('button', { name: '確認刪除' }), 'click', {
    detail: '刪除後該帳號的專案成員資格與登入身分會一併移除，此動作無法復原。',
  });
  await expect(p.getByText(`已刪除帳號「${USER}」`)).toBeVisible();
  await s.note('帳號清單不再出現這個帳號');

  s.section(
    '完成後的樣子',
    '新帳號建立後可以用初始密碼登入；加入專案後，帳號清單的「所屬專案」顯示專案與角色，登入就看得到該專案，功能依角色與權限顯示。重設密碼後舊密碼不能再用。停用後「狀態」顯示「已停用」、不能登入，重新啟用後恢復「啟用」。刪除後帳號從清單消失，也不能再登入。以上每個動作都會記在「稽核與審核」的稽核紀錄。',
  );
  s.section(
    '常見問題',
    [
      '- 按「新增帳號」後出現「帳號需為 3～64 個字元，只能使用英文小寫字母、數字、句點（.）、底線（_）與連字號（-），且以字母或數字開頭」：帳號名稱含中文、大寫、空白或其他符號，或長度不符，請依規則修改後再按一次。',
      '- 人員離職或暫停使用：先「停用帳號」（不能登入，資料與專案成員資格保留，可隨時「重新啟用帳號」）；確定不再需要時才「刪除」，刪除無法復原。',
      '- 使用者反映登入不了：先到「帳號管理」看該帳號「狀態」是否為「已停用」，是的話按「編輯」→「重新啟用帳號」；若是忘記密碼則用「重設密碼」。',
      '- 新使用者登入後看到「你尚未加入任何專案」：帳號還沒加入專案，到「專案管理」→ 該專案 →「成員與權限」加入。',
      '- 不確定該給什麼角色：選角色後下方會顯示「○○ 角色預設：…；目前不含 …」，可再逐項調整「功能權限」。Viewer 只能看結果與報表。',
      '- 帳號類型（Admin／User）與專案角色是分開的：帳號類型決定能不能進管理後台，專案角色決定在專案裡能做什麼。帳號類型可在「帳號管理」清單的下拉選單直接修改。',
      '- 要移出某個專案而不刪帳號：在該專案的「成員與權限」按「移除」，會出現「移除後立即失去該專案的存取權，也會移出這個專案的標註群組；他在這個專案的 API 權杖會一併失效。」的確認。',
    ].join('\n'),
  );
  await s.finish();
});
