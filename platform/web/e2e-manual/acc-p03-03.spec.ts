import { expect, test } from '@playwright/test';
import { sideNav } from '../e2e-acceptance/helpers';
import { status } from './img-common';
import { MANUAL, PRJ_TMP, T_USER, dropProject, ensureUser } from './acc-common-A';
import { before } from './acc-common-A1R6';
import { startScenario } from './kit';
import { fillStep, selectStep } from './acc-common-A1R3';

// 招標三-3：Admin 新增、管理、刪除專案；建立標註群組；檢視帳號頁與 Dashboard。
// 只動 ZZ素材_A刪除示範（本 spec 建立後刪除）與測試帳號 zz-sucai-a1（鏡頭外建立，後續三-5、三-7 使用）。
test('P03-03 Admin 管理專案與標註群組', async ({ browser }) => {
  test.setTimeout(8 * 60_000);
  const s = await startScenario(browser, { id: 'P03-03', title: 'Admin 新增、設定、刪除專案與建立標註群組', role: 'admin01', manual: MANUAL });
  const p = s.page;
  before(s, [
    '以 **admin01** 登入，進入管理後台（登入後若停在某個專案的首頁，按左側選單下方「管理後台」）。',
    '要加入專案的測試帳號（本手冊用 **zz-sucai-a1**，帳號類型 User）要先建立：「帳號管理」→「新增帳號 ＋」。請換成自己的測試帳號。',
    '本節新增的專案「ZZ素材_A刪除示範」最後會刪除；請用自己的示範名稱，不要刪除正在使用的專案。',
  ]);
  await dropProject(p, PRJ_TMP); // 上一輪殘留（鏡頭外）
  await ensureUser(p); // 鏡頭外
  await p.goto('/admin');
  await p.waitForLoadState('networkidle').catch(() => undefined);

  await s.note('管理後台「Dashboard」', { detail: '對應「可檢視 Dashboard 頁面」。「系統狀態」的「GPU 實體卡與區塊」說法見一-2「GPU 區塊說明」；「失敗工作」含本手冊示範用的故意失敗工作。' });
  await s.step('按左側選單「帳號管理」', sideNav(p).getByRole('link', { name: '帳號管理', exact: true }), 'click');
  await s.note('「帳號管理」頁', { detail: '對應「可檢視帳號(Account)功能頁面」。' });

  // 新增專案（右側滑出面板）
  await s.step('按左側選單「專案管理」', sideNav(p).getByRole('link', { name: '專案管理', exact: true }), 'click');
  await s.step('按右上「新增專案 ＋」', p.getByRole('button', { name: '新增專案 ＋' }), 'click', { detail: '從右側滑出「新增專案」面板。' });
  const form = p.getByRole('dialog', { name: '新增專案' }).getByRole('form', { name: '新增專案' });
  await fillStep(s, `在「專案名稱」輸入 ${PRJ_TMP}`, form.getByLabel('專案名稱（必填）'), PRJ_TMP);
  await fillStep(s, '在「說明」輸入用途', form.getByLabel('說明', { exact: true }), '新增與刪除專案示範');
  const grp = form.getByLabel('GPU 群組');
  const opt = (await grp.locator('option').allInnerTexts()).find((t) => t.startsWith('gpu-shared'))!;
  console.log(`[P03-03] GPU 群組選項：${opt}`);
  await selectStep(s, '「GPU 群組」選 gpu-shared', grp, { label: opt }, { detail: `選項文字「${opt}」。檢查編號（Accession）清單留空＝不限制（設定方式見四-6）。` });
  await s.step('按面板下方「新增專案」', form.getByRole('button', { name: '新增專案', exact: true }), 'click');
  await expect(status(p, `已新增專案「${PRJ_TMP}」`)).toBeVisible();
  await s.step(`右上角顯示「已新增專案「${PRJ_TMP}」」`, status(p, `已新增專案「${PRJ_TMP}」`), undefined, { detail: '面板自動關閉；提示幾秒後消失。' });

  // 管理專案（清單分頁：用搜尋找到新專案）
  const table = p.getByRole('table', { name: '專案列表' });
  await fillStep(s, `在專案列表上方的搜尋框輸入「${PRJ_TMP}」`, p.getByLabel('搜尋專案名稱或說明'), PRJ_TMP, {
    detail: '專案多時清單分頁（每頁 20 筆），用搜尋框直接找。',
  });
  const newRow = table.getByRole('row').filter({ has: p.getByRole('rowheader', { name: PRJ_TMP, exact: true }) });
  await expect(newRow).toBeVisible();
  await s.step(`專案列表出現「${PRJ_TMP}」`, newRow, undefined, { zoom: false, detail: '列出說明、GPU 群組與成員數。' });
  await s.step(`在專案列表按「${PRJ_TMP}」`, table.getByRole('link', { name: PRJ_TMP, exact: true }), 'click');
  await expect(p.getByRole('form', { name: '基本資料與 GPU 群組' })).toBeVisible();
  await s.step('「基本資料與 GPU 群組」可修改名稱、說明與 GPU 群組', p.getByRole('form', { name: '基本資料與 GPU 群組' }), undefined, { zoom: false });
  await s.step('按「成員與權限」分頁', p.locator('main').getByRole('link', { name: '成員與權限', exact: true }), 'click');
  await s.step('按「＋ 新增成員」', p.getByRole('button', { name: '＋ 新增成員' }), 'click', { detail: '從右側滑出「新增成員」面板。' });
  const mf = p.getByRole('dialog', { name: '新增成員' }).getByRole('form', { name: '設定專案成員' });
  await selectStep(s, `「帳號」選 ${T_USER}`, mf.getByLabel('帳號', { exact: true }), { label: T_USER });
  await selectStep(s, '「角色」選 Research Assistant', mf.getByLabel('角色'), { label: 'Research Assistant' }, {
    detail: '選角色後，下方「功能權限」帶入該角色的預設權限，可逐項調整。',
  });
  await s.step('按「加入專案」', mf.getByRole('button', { name: '加入專案' }), 'click');
  const added = p.getByRole('status').filter({ hasText: `已將「${T_USER}」設定為` });
  await expect(added).toBeVisible();
  const addedText = (await added.innerText()).replace(/\s+/g, ' ').trim();
  await s.step(`右上角顯示「已將「${T_USER}」設定為…」`, added, undefined, { detail: `完整訊息「${addedText}」。面板自動關閉。` });
  await s.step('「專案成員」列出剛加入的成員與權限', p.getByRole('table', { name: '目前的專案成員' }), undefined, { zoom: false });

  // 標註群組
  await s.step('按「標註群組」分頁', p.locator('main').getByRole('link', { name: '標註群組', exact: true }), 'click');
  await s.step('按「＋ 新增群組」', p.getByRole('button', { name: '＋ 新增群組' }), 'click', { detail: '從右側滑出「新增標註群組」面板。' });
  const g = p.getByRole('dialog', { name: '新增標註群組' }).getByRole('form', { name: '新增標註群組' });
  await fillStep(s, '在「群組名稱」輸入 ZZ素材_標註A組', g.getByLabel('群組名稱（必填）'), 'ZZ素材_標註A組');
  await g.getByRole('checkbox', { name: new RegExp(T_USER) }).check();
  await s.step(`勾選成員 ${T_USER}`, g.getByRole('checkbox', { name: new RegExp(T_USER) }), undefined, {
    detail: '只能從這個專案的成員中挑選。',
  });
  await s.step('按「新增群組」', g.getByRole('button', { name: '新增群組' }), 'click');
  await expect(status(p, '已新增標註群組「ZZ素材_標註A組」')).toBeVisible();
  await s.step('右上角顯示「已新增標註群組「ZZ素材_標註A組」」', status(p, '已新增標註群組「ZZ素材_標註A組」'), undefined, { detail: '面板自動關閉。' });
  await s.step('「標註群組」列表出現新群組', p.getByRole('table', { name: '標註群組列表' }), undefined, { zoom: false });

  // 刪除專案
  await s.step('回左側選單「專案管理」', sideNav(p).getByRole('link', { name: '專案管理', exact: true }), 'click');
  await fillStep(s, `在搜尋框輸入「${PRJ_TMP}」`, p.getByLabel('搜尋專案名稱或說明'), PRJ_TMP);
  await s.step(`按「${PRJ_TMP}」的「刪除」`, p.getByRole('button', { name: `刪除 ${PRJ_TMP}`, exact: true }), 'click');
  const dlg = p.getByRole('dialog');
  await expect(dlg).toContainText(PRJ_TMP);
  await s.step('確認對話框內容後按「確認刪除」', dlg.getByRole('button', { name: '確認刪除' }), 'click');
  await expect(status(p, `已刪除專案「${PRJ_TMP}」`)).toBeVisible();
  await expect(table.getByRole('link', { name: PRJ_TMP, exact: true })).toHaveCount(0);
  await s.step(`右上角顯示「已刪除專案「${PRJ_TMP}」」`, status(p, `已刪除專案「${PRJ_TMP}」`), undefined, { detail: '專案列表不再有這個專案。' });
  await s.finish();
});
