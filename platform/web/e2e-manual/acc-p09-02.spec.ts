import { expect, test } from '@playwright/test';
import { sideNav } from '../e2e-acceptance/helpers';
import { collapseSelect, expandSelect } from './acc-common-A';
import { MANUAL, computeTabs, openCompute, selectStep } from './acc-common-CR3';
import { startScenario } from './kit';
import { before as beforeStart } from './acc-common-CR6';

// 招標九-2：GPU 群組依等級分群（C-01-1）。替既有兩個群組設「GPU 等級」＝高階（rule 7 允許改等級欄；示範後保留），
// 新增表單的等級選項、GPU Dashboard 與專案下拉顯示「等級・型號」。不新增、不刪除群組。
const TIER = '高階';

test('P09-02 GPU 群組（依等級分群）', async ({ browser }) => {
  test.setTimeout(6 * 60_000);
  const s = await startScenario(browser, { id: 'P09-02', title: 'GPU 群組設定與依等級分群', role: 'admin01', manual: MANUAL });
  const p = s.page;
  beforeStart(s, { user: 'admin01', admin: true, prep: ['本節修改既有兩個 GPU 群組（gpu-exclusive、gpu-shared）的「GPU 等級」欄；不新增、不刪除群組。'] });
  await p.goto('/admin');
  await p.waitForLoadState('networkidle').catch(() => undefined);
  await openCompute(s, 'GPU 群組');
  const groups = p.getByRole('table', { name: 'GPU 群組列表' });
  await expect(groups.getByRole('rowheader', { name: 'gpu-shared', exact: true })).toBeVisible();
  const before = (await groups.locator('tbody tr').allInnerTexts()).map((x) => x.replace(/\s+/g, ' '));
  console.log(`[P09-02] 修改前：${before.join(' ／ ')}`);
  await s.step('「GPU 群組」列表：群組名稱、GPU 池、模式、GPU 數量、佇列、GPU 等級、GPU 型號', groups, undefined, {
    zoom: false,
    detail: '兩個群組的「GPU 數量」各為 1，指的都是主機上同一張實體 GPU（GPU 0）：獨占池與共享池的工作都排在這張卡的時間片上，不是兩張卡。GPU 份數的算法見一-2。',
  });

  for (const g of ['gpu-exclusive', 'gpu-shared']) {
    await s.step(`在「${g}」按「編輯」`, groups.getByRole('button', { name: `編輯 ${g}`, exact: true }), 'click');
    const form = p.getByRole('form', { name: '編輯 GPU 群組' });
    await expect(form).toBeVisible();
    await selectStep(s, `「GPU 等級」選「${TIER}」`, form.getByLabel('GPU 等級'), TIER, {
      detail: '選項：未設定、高階、中階、入門。欄位下方說明「依 GPU 等級分群：專案選 GPU 群組與 GPU Dashboard 會顯示「等級・型號」」。',
    });
    await s.step('按「儲存」', form.getByRole('button', { name: '儲存', exact: true }), 'click');
    await expect(p.getByText(`已更新 GPU 群組「${g}」`)).toBeVisible();
  }
  await expect(groups.locator('tbody tr').filter({ hasText: 'gpu-shared' })).toContainText(TIER);
  await s.step(`出現「已更新 GPU 群組」，兩個群組的「GPU 等級」都是「${TIER}」`, groups, undefined, { zoom: false });
  await p.reload();
  await p.waitForLoadState('networkidle').catch(() => undefined);
  await expect(groups.locator('tbody tr').filter({ hasText: 'gpu-exclusive' })).toContainText(TIER);
  await expect(groups.locator('tbody tr').filter({ hasText: 'gpu-shared' })).toContainText(TIER);
  await s.step(`按瀏覽器的重新整理（F5）後，兩個群組的「GPU 等級」仍是「${TIER}」`, groups, undefined, { zoom: false, detail: '重新整理會重新向平台讀取設定，確認等級已存進平台。' });
  await s.step('在「gpu-shared」再按「編輯」核對', groups.getByRole('button', { name: '編輯 gpu-shared', exact: true }), 'click');
  const again = p.getByRole('form', { name: '編輯 GPU 群組' });
  await expect(again.getByLabel('GPU 等級')).toHaveValue(/.+/);
  const tierNow = await again.getByLabel('GPU 等級').locator('option:checked').innerText();
  expect(tierNow.trim()).toBe(TIER);
  await s.step(`編輯表單的「GPU 等級」也是「${TIER}」，按「取消」不修改`, again.getByLabel('GPU 等級'), undefined);
  await again.getByRole('button', { name: '取消', exact: true }).click();

  const add = p.getByRole('form', { name: '新增 GPU 群組' });
  const tier = add.getByLabel('GPU 等級');
  await expandSelect(tier);
  await s.step('新增群組時也可在「GPU 等級」選高階、中階或入門', tier, undefined, {
    detail: '日後加入不同等級的 GPU 伺服器時，依等級各建一個群組（填群組名稱、GPU 池、GPU 數量、GPU 型號、GPU 等級後按「新增群組」）。本步只展開選單，未新增群組。',
  });
  await collapseSelect(tier);

  await s.step('按「GPU Dashboard」分頁', computeTabs(p).getByRole('link', { name: 'GPU Dashboard' }), 'click');
  const card = p.locator('li.sch-gpu').first();
  const cardGroup = card.locator('.sch-gpu__groups');
  await expect(cardGroup).toContainText(TIER);
  const cardTitle = (await card.locator('.sch-gpu__title').innerText()).trim();
  const cardNode = (await card.locator('.sch-gpu__node').innerText()).replace(/\s+/g, ' ').trim();
  const cardText = (await cardGroup.innerText()).trim();
  console.log(`[P09-02] 卡片：${cardTitle}／${cardNode}／${cardText}`);
  await s.step('GPU 卡片：標題是 GPU 編號與型號，下方是節點、GPU 池與群組', card, undefined, {
    detail: `卡片標題「${cardTitle}」，下一行「${cardNode}」，再下一行「${cardText}」。`,
  });

  await s.step('按左側選單「專案管理」', sideNav(p).getByRole('link', { name: '專案管理', exact: true }), 'click');
  const g = p.getByRole('form', { name: '新增專案' }).getByLabel('GPU 群組');
  await expect(g.locator('option').filter({ hasText: TIER }).first()).toBeAttached();
  const opts = (await g.locator('option').allInnerTexts()).map((x) => x.trim());
  console.log(`[P09-02] 專案 GPU 群組選項：${opts.join('、')}`);
  await expandSelect(g);
  await s.step('專案選 GPU 群組時，選項顯示等級、型號、模式與張數', g, undefined, { detail: `下拉選單共 ${opts.length} 個選項，依序為：${opts.map((o) => `「${o}」`).join('、')}。本步只展開選單，未新增專案。` });
  await collapseSelect(g);
  await s.finish();
});
