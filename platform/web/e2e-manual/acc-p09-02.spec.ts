import { expect, test } from '@playwright/test';
import { sideNav } from '../e2e-acceptance/helpers';
import { collapseSelect, expandSelect } from './acc-common-A';
import { MANUAL, computeTabs, openCompute } from './acc-common-CR3';
import { startScenario } from './kit';
import { before as beforeStart } from './acc-common-CR6';

// 招標九-2：GPU 群組依等級分群（C-01-1）。20261217 重拍：不改正式機的 GPU 群組（只開「編輯」「新增 GPU 群組 ＋」面板看
// 「GPU 等級」選單，按「取消」不儲存）；兩個群組的等級在 12/04 已設為「高階」。GPU Dashboard 與專案下拉顯示「等級・型號」。
const TIER = '高階';

test('P09-02 GPU 群組（依等級分群）', async ({ browser }) => {
  test.setTimeout(6 * 60_000);
  const s = await startScenario(browser, { id: 'P09-02', title: 'GPU 群組設定與依等級分群', role: 'admin01', manual: MANUAL });
  const p = s.page;
  beforeStart(s, { user: 'admin01', admin: true, prep: ['本節只查看兩個既有 GPU 群組（gpu-exclusive、gpu-shared）的設定，開啟面板後按「取消」，不新增、不修改、不刪除群組。'] });
  await p.goto('/admin');
  await p.waitForLoadState('networkidle').catch(() => undefined);
  await openCompute(s, 'GPU 群組');
  const groups = p.getByRole('table', { name: 'GPU 群組列表' });
  await expect(groups.getByRole('rowheader', { name: 'gpu-shared', exact: true })).toBeVisible();
  const before = (await groups.locator('tbody tr').allInnerTexts()).map((x) => x.replace(/\s+/g, ' ').trim());
  console.log(`[P09-02] 群組：${before.join(' ／ ')}`);
  await expect(groups.locator('tbody tr').filter({ hasText: 'gpu-exclusive' })).toContainText(TIER);
  await expect(groups.locator('tbody tr').filter({ hasText: 'gpu-shared' })).toContainText(TIER);
  await s.step('「GPU 群組」列表：名稱、GPU 池、模式、數量、佇列、等級、型號', groups, undefined, {
    zoom: false,
    detail: `本例：${before.map((x) => x.replace(/ 編輯 刪除$/, '')).join('；')}。兩個群組的「GPU 等級」都是「${TIER}」。驗收模式下兩個群組用的是同一張實體 GPU（GPU 0）：gpu-exclusive 對應獨佔池的區塊 1、2，gpu-shared 對應共享池的區塊 3（見九-7）。`,
  });

  await s.step('在「gpu-shared」按「編輯」', groups.getByRole('button', { name: '編輯 gpu-shared', exact: true }), 'click', { detail: '從右側滑出「編輯 GPU 群組」面板。' });
  const edit = p.getByRole('form', { name: '編輯 GPU 群組' });
  await expect(edit).toBeVisible();
  const tierNow = (await edit.getByLabel('GPU 等級').locator('option:checked').innerText()).trim();
  expect(tierNow).toBe(TIER);
  const et = edit.getByLabel('GPU 等級');
  await et.evaluate((el) => el.scrollIntoView({ block: 'center' }));
  await expandSelect(et);
  await s.step(`「GPU 等級」目前是「${TIER}」，可改選高階、中階或入門`, et, undefined, {
    detail: '選項：未設定、高階、中階、入門。欄位下方說明「依 GPU 等級分群：專案選 GPU 群組與 GPU Dashboard 會顯示「等級・型號」」。改好後按「儲存」；本步只查看，未修改。',
  });
  await collapseSelect(et);
  await s.step('按「取消」關閉面板', edit.getByRole('button', { name: '取消', exact: true }), 'click');
  await expect(edit).toBeHidden();

  await s.step('按右上角「新增 GPU 群組 ＋」', p.getByRole('button', { name: '新增 GPU 群組 ＋' }), 'click', { detail: '從右側滑出「新增 GPU 群組」面板。' });
  const add = p.getByRole('form', { name: '新增 GPU 群組' });
  await expect(add).toBeVisible();
  const tier = add.getByLabel('GPU 等級');
  await tier.evaluate((el) => el.scrollIntoView({ block: 'center' }));
  await expandSelect(tier);
  await s.step('新增群組時也可在「GPU 等級」選高階、中階或入門', tier, undefined, {
    detail: '日後加入不同等級的 GPU 伺服器時，依等級各建一個群組（填群組名稱、GPU 池、GPU 數量、GPU 型號、GPU 等級後按「新增群組」）。本步只展開選單，未新增群組。',
  });
  await collapseSelect(tier);
  await s.step('按「取消」關閉面板', add.getByRole('button', { name: '取消', exact: true }), 'click');
  await expect(add).toBeHidden();

  await s.step('按「GPU Dashboard」分頁', computeTabs(p).getByRole('link', { name: 'GPU Dashboard' }), 'click');
  const card = p.locator('li.sch-gpu').first();
  const cardGroup = card.locator('.sch-gpu__groups');
  await expect(cardGroup).toContainText(TIER);
  const cardTitle = (await card.locator('.sch-gpu__title').innerText()).trim();
  const cardNode = (await card.locator('.sch-gpu__node').innerText()).replace(/\s+/g, ' ').trim();
  const cardText = (await cardGroup.innerText()).trim();
  console.log(`[P09-02] 卡片：${cardTitle}／${cardNode}／${cardText}`);
  await s.step('GPU 卡片：標題是等級・型號，下方是節點、VRAM 與群組', card, undefined, {
    detail: `卡片標題「${cardTitle}」，下一行「${cardNode}」，再下一行「${cardText}」；下面列出這張卡切成的區塊與使用情形。`,
  });

  await s.step('按左側選單「專案管理」', sideNav(p).getByRole('link', { name: '專案管理', exact: true }), 'click');
  await s.step('按右上角「新增專案 ＋」', p.getByRole('button', { name: '新增專案 ＋' }), 'click', { detail: '從右側滑出「新增專案」面板。' });
  const pform = p.getByRole('form', { name: '新增專案' });
  const g = pform.getByLabel('GPU 群組');
  await expect(g.locator('option').filter({ hasText: TIER }).first()).toBeAttached();
  const opts = (await g.locator('option').allInnerTexts()).map((x) => x.trim());
  console.log(`[P09-02] 專案 GPU 群組選項：${opts.join('、')}`);
  await g.evaluate((el) => el.scrollIntoView({ block: 'center' }));
  await expandSelect(g);
  await s.step('「GPU 群組」選項顯示等級、型號、模式與張數', g, undefined, { detail: `下拉選單共 ${opts.length} 個選項，依序為：${opts.map((o) => `「${o}」`).join('、')}。本步只展開選單，未新增專案。` });
  await collapseSelect(g);
  await s.step('按「取消」關閉面板', pform.getByRole('button', { name: '取消', exact: true }), 'click');
  await s.finish();
});
