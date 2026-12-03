import { expect, test } from '@playwright/test';
import { sideNav } from '../e2e-acceptance/helpers';
import { status } from './img-common';
import { MANUAL, PRJ_TMP, T_USER, addMember, dropProject, ensureUser } from './acc-common-A';
import { startScenario } from './kit';

// 招標三-3：Admin 新增、管理、刪除專案；建立標註群組；檢視帳號頁與 Dashboard。
// 只動 ZZ素材_A刪除示範（本 spec 建立後刪除）與測試帳號 zz-sucai-a1（鏡頭外建立，後續三-5、三-7 使用）。
test('P03-03 Admin 管理專案與標註群組', async ({ browser }) => {
  test.setTimeout(8 * 60_000);
  const s = await startScenario(browser, { id: 'P03-03', title: 'Admin 新增、設定、刪除專案與建立標註群組', role: 'admin01', manual: MANUAL });
  const p = s.page;
  await dropProject(p, PRJ_TMP); // 上一輪殘留（鏡頭外）
  await ensureUser(p); // 鏡頭外
  await p.goto('/admin');
  await p.waitForLoadState('networkidle').catch(() => undefined);

  await s.note('管理後台「Dashboard」', { detail: '對應「可檢視 Dashboard 頁面」。' });
  await s.step('按左側選單「帳號管理」', sideNav(p).getByRole('link', { name: '帳號管理', exact: true }), 'click');
  await s.note('「帳號管理」頁', { detail: '對應「可檢視帳號(Account)功能頁面」。' });

  // 新增專案
  await s.step('按左側選單「專案管理」', sideNav(p).getByRole('link', { name: '專案管理', exact: true }), 'click');
  const form = p.getByRole('form', { name: '新增專案' });
  await s.step(`在「專案名稱」輸入 ${PRJ_TMP}`, form.getByLabel('專案名稱（必填）'), { fill: PRJ_TMP });
  await s.step('在「說明」輸入用途', form.getByLabel('說明', { exact: true }), { fill: '招標逐點素材：新增與刪除專案示範' });
  const grp = form.getByLabel('GPU 群組');
  const opt = (await grp.locator('option').allInnerTexts()).find((t) => t.startsWith('gpu-shared'))!;
  await s.step('「GPU 群組」選 gpu-shared', grp, { select: { label: opt } });
  await s.step('按「新增專案」', form.getByRole('button', { name: '新增專案' }), 'click');
  await expect(status(p, `已新增專案「${PRJ_TMP}」`)).toBeVisible();
  await s.note('上方顯示「已新增專案」，列表出現新專案');

  // 管理專案
  const table = p.getByRole('table', { name: '專案列表' });
  await s.step(`在專案列表按「${PRJ_TMP}」`, table.getByRole('link', { name: PRJ_TMP, exact: true }), 'click');
  await expect(p.getByRole('form', { name: '基本資料與 GPU 群組' })).toBeVisible();
  await s.step('「基本資料與 GPU 群組」可修改名稱、說明與 GPU 群組', p.getByRole('form', { name: '基本資料與 GPU 群組' }), undefined, { zoom: false });
  await addMember(p, PRJ_TMP, T_USER, 'Research Assistant'); // 鏡頭外：讓標註群組有成員可選
  await p.getByRole('link', { name: '成員與權限', exact: true }).first().waitFor();
  await s.step('「成員與權限」分頁列出專案成員與權限', p.getByRole('table', { name: '目前的專案成員' }), undefined, { zoom: false });

  // 標註群組
  await s.step('按「標註群組」分頁', p.locator('main').getByRole('link', { name: '標註群組', exact: true }), 'click');
  const g = p.getByRole('form', { name: '新增標註群組' });
  await s.step('在「群組名稱」輸入 ZZ素材_標註A組', g.getByLabel('群組名稱（必填）'), { fill: 'ZZ素材_標註A組' });
  await s.step(`勾選成員 ${T_USER}`, g.getByRole('checkbox', { name: new RegExp(T_USER) }), 'click', {
    detail: '只能從這個專案的成員中挑選。',
  });
  await s.step('按「新增群組」', g.getByRole('button', { name: '新增群組' }), 'click');
  await expect(status(p, '已新增標註群組「ZZ素材_標註A組」')).toBeVisible();
  await s.step('「標註群組」列表出現新群組', p.getByRole('table', { name: '標註群組列表' }), undefined, { zoom: false });

  // 刪除專案
  await s.step('回左側選單「專案管理」', sideNav(p).getByRole('link', { name: '專案管理', exact: true }), 'click');
  await s.step(`按「${PRJ_TMP}」的「刪除」`, p.getByRole('button', { name: `刪除 ${PRJ_TMP}`, exact: true }), 'click');
  const dlg = p.getByRole('dialog');
  await expect(dlg).toContainText(PRJ_TMP);
  await s.step('確認對話框內容後按「確認刪除」', dlg.getByRole('button', { name: '確認刪除' }), 'click');
  await expect(status(p, `已刪除專案「${PRJ_TMP}」`)).toBeVisible();
  await expect(table.getByRole('link', { name: PRJ_TMP, exact: true })).toHaveCount(0);
  await s.note('上方顯示「已刪除專案」，列表不再有這個專案');
  await s.finish();
});
