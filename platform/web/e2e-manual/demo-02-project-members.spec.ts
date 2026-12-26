import { expect, test } from '@playwright/test';
import { DENIED, sideNav } from '../e2e-acceptance/helpers';
import { psql } from '../e2e-acceptance/ops';
import { startScenario } from './kit';
import { adminApi } from './ops-common';

// 演示影片 02　建立研究專案與成員權限（A-03）：admin01 建專案、綁 GPU 群組、加 5 位成員；vw01 看到的功能與被擋。
// 專案名稱：DEMO_PROJECT；沒設時用正式名稱「肝癌 TACE 預後研究」。
// 同名專案已存在時，鏡頭外先刪除再重建（只刪這個名稱）。
// 研究助理依規格預設有 Training（docs/test-cases/acceptance-test-cases.md 角色預設權限），所以「不能訓練」舉醫師的例子（smoke G1-08）。

const NAME = process.env.DEMO_PROJECT || '肝癌 TACE 預後研究';
const GPU_GROUP = process.env.DEMO_GPU_GROUP || 'gpu-shared';
const MEMBERS: [string, string][] = [
  ['pi01', 'Principal Investigator'],
  ['md01', 'Medical Doctor'],
  ['ra01', 'Research Assistant'],
  ['ca01', 'Coder Assistant'],
  ['vw01', 'Viewer'],
];

export const SUBS = [
  { zh: '管理員為王醫師的肝癌研究建立一個新專案。', en: "The administrator creates a new project for Dr. Wang's liver cancer study." },
  { zh: '按「新增專案＋」，右側滑出設定面板。', en: 'Click "New project +" and a settings panel slides in from the right.' },
  { zh: '輸入專案名稱「肝癌 TACE 預後研究」。', en: 'Enter the project name "Liver Cancer TACE Prognosis Study".' },
  { zh: '建立時就指定這個專案可以使用哪一組 GPU。', en: 'The project is assigned a GPU group when it is created.' },
  { zh: '按「新增專案」，右上角出現成功提示。', en: 'Click "Create project"; a success message appears at the top right.' },
  { zh: '加入研究團隊，每個人依角色得到不同的權限。', en: 'Add the research team; each member gets permissions according to their role.' },
  { zh: '按「＋ 新增成員」。', en: 'Click "+ Add member".' },
  { zh: '選擇帳號 pi01，角色選「計畫主持人」。', en: 'Choose account pi01 and the role "Principal Investigator".' },
  { zh: '權限依角色自動帶入，按「加入專案」。', en: 'Permissions are filled in by role; click "Add to project".' },
  { zh: '依序加入醫師、研究助理、程式助理和檢視者。', en: 'Then add the doctor, research assistant, coder assistant and viewer.' },
  { zh: '例如醫師能標註影像，但不能訓練模型；', en: 'For example, doctors can label images but cannot train models;' },
  { zh: '檢視者只能看結果。', en: 'viewers can only see results.' },
  { zh: '打開成員設定，改了一半。', en: 'Open a member\'s settings and change something.' },
  { zh: '直接點面板左邊的灰色區域。', en: 'Click the grey area to the left of the panel.' },
  { zh: '有還沒儲存的修改時，關閉前平台會先提醒。', en: 'The platform warns you before closing a panel with unsaved changes.' },
  { zh: '檢視者看不到上傳和訓練的按鈕，', en: 'Viewers do not see upload or training buttons,' },
  { zh: '用網址直接進入也會被擋下。', en: 'and direct links are blocked too.' },
];
const C = SUBS.map((x) => x.zh);

test('demo-02 建立研究專案與成員權限', async ({ browser }) => {
  test.setTimeout(8 * 60_000);
  const s = await startScenario(browser, { id: 'demo-02', title: '建立研究專案與成員權限', role: 'admin01', manual: 'demo' });
  const p = s.page;
  s.section('目的', '建立研究專案、綁定 GPU 群組、加入研究團隊並依角色給權限。');

  // 鏡頭外：同名專案先刪掉
  const old = psql(`select id from projects where name='${NAME.replace(/'/g, "''")}'`);
  if (old) {
    await p.goto('/admin');
    const r = await adminApi(p, 'DELETE', `/api/admin/projects/${old}`);
    console.log(`[demo-02] 刪除舊專案 ${NAME}（#${old}）→ HTTP ${r.status}`);
  }
  await p.goto('/admin');
  await p.waitForLoadState('networkidle').catch(() => undefined);

  await s.step(C[0], sideNav(p).getByRole('link', { name: '專案管理', exact: true }), 'click');
  await s.step(C[1], p.getByRole('button', { name: /新增專案/ }), 'click');
  const dlg = p.getByRole('dialog', { name: '新增專案' });
  await expect(dlg).toBeVisible();
  await s.step(C[2], dlg.getByLabel('專案名稱（必填）'), { fill: NAME });
  const gpu = dlg.getByLabel('GPU 群組');
  const opt = (await gpu.locator('option').allInnerTexts()).find((t) => t.startsWith(GPU_GROUP));
  expect(opt, `GPU 群組選單沒有 ${GPU_GROUP}`).toBeTruthy();
  console.log(`[demo-02] GPU 群組選項：${(await gpu.locator('option').allInnerTexts()).join(' ／ ')}`);
  await s.step(C[3], gpu, { select: { label: opt! } }, { settle: 600 });
  await s.step(C[4], dlg.getByRole('button', { name: '新增專案', exact: true }), 'click');
  const toast = p.getByText(`已新增專案「${NAME}」`);
  await expect(toast).toBeVisible({ timeout: 15_000 });
  await p.waitForTimeout(1200);
  console.log(`[demo-02] 建立後網址：${p.url()}`);

  // 進入專案的「成員與權限」
  if (!/\/admin\/projects\/\d+/.test(p.url())) {
    // 只認名稱完全相同的專案列（避免選到「肝癌 TACE 預後研究（12/16）」這類名稱開頭相同的舊專案）
    const row = p.getByRole('table', { name: '專案列表' }).getByRole('row').filter({ has: p.getByRole('rowheader', { name: NAME, exact: true }) });
    if ((await row.count()) === 0) {
      // 新專案不在第一頁時，用搜尋找（專案多於一頁時，每頁 50 筆也可能找不到）
      await p.getByLabel('搜尋專案名稱或說明').fill(NAME);
    }
    await expect(row.first()).toBeVisible();
    await s.step(C[5], row.first().getByRole('link', { name: '成員與權限' }), 'click');
  } else {
    await s.step(C[5], p.getByRole('navigation', { name: '專案設定分頁' }).getByRole('link', { name: '成員與權限' }), 'click');
  }
  await expect(p.getByRole('heading', { name: /專案成員/ })).toBeVisible();

  const addMember = async (user: string, role: string, onCamera: boolean) => {
    const add = p.getByRole('button', { name: /新增成員/ });
    if (onCamera) await s.step(C[6], add, 'click');
    else await add.click();
    const panel = p.getByRole('dialog', { name: '新增成員' });
    await expect(panel).toBeVisible();
    await panel.getByLabel('帳號').selectOption(user);
    await expect(panel.getByLabel('角色')).toBeEnabled();
    if (onCamera) await s.step(C[7], panel.getByLabel('角色'), { select: { label: role } });
    else await panel.getByLabel('角色').selectOption({ label: role });
    const join = panel.getByRole('button', { name: '加入專案' });
    if (onCamera) await s.step(C[8], join, 'click');
    else await join.click();
    await expect(p.getByText(new RegExp(`已將「${user}」設定為`))).toBeVisible({ timeout: 15_000 });
    await expect(panel).toBeHidden();
  };
  await addMember('pi01', 'Principal Investigator', true);
  for (const [u, r] of MEMBERS.slice(1)) await addMember(u, r, false);
  const members = p.getByRole('table', { name: '目前的專案成員' });
  for (const [u] of MEMBERS) await expect(members.getByRole('rowheader', { name: u })).toBeVisible();
  await s.step(C[9], members, undefined, { zoom: false, settle: 1000 });
  console.log(`[demo-02] 成員表：${(await members.locator('tbody tr').allInnerTexts()).map((x) => x.replace(/\s+/g, ' ')).join(' ／ ')}`);

  const raRow = members.getByRole('row').filter({ has: p.getByRole('rowheader', { name: 'ra01' }) });
  const mdRow = members.getByRole('row').filter({ has: p.getByRole('rowheader', { name: 'md01' }) });
  const vwRow = members.getByRole('row').filter({ has: p.getByRole('rowheader', { name: 'vw01' }) });
  await expect(mdRow).toContainText('Labeling');
  await expect(mdRow).not.toContainText('Training');
  await s.step(C[10], mdRow);
  await s.step(C[11], vwRow);

  // 沒存的修改：開 ra01 的編輯面板，取消勾一項權限，點左邊遮罩
  await s.step(C[12], raRow.getByRole('button', { name: '編輯 ra01' }), 'click');
  const edit = p.getByRole('dialog').filter({ has: p.getByRole('form', { name: '設定專案成員' }) });
  await expect(edit).toBeVisible();
  const trainingBox = edit.getByRole('checkbox', { name: /^Training/ });
  await expect(trainingBox).toBeEnabled();
  await trainingBox.click();
  await p.waitForTimeout(500);
  const backdrop = p.getByTestId('slideover-backdrop');
  const bb = await edit.boundingBox();
  await s.step(C[13], backdrop, undefined, { zoom: false });
  await p.mouse.click(Math.max(40, (bb?.x ?? 600) / 2), 450);
  const confirm = p.getByRole('dialog', { name: '還沒儲存，確定要關閉嗎？' });
  await expect(confirm.first()).toBeVisible();
  await s.step(C[14], confirm.first(), undefined, { settle: 1200 });
  await confirm.first().getByRole('button', { name: '不儲存，關閉' }).click();
  await expect(edit).toBeHidden();

  // 換 vw01：功能選單只有檢視類；直接輸入訓練頁網址被擋
  await s.switchUser('vw01', NAME);
  await p.waitForLoadState('networkidle').catch(() => undefined);
  const side = sideNav(p);
  const labels = (await side.getByRole('link').allInnerTexts()).map((t) => t.trim());
  console.log(`[demo-02] vw01 功能選單：${labels.join('、')}`);
  await s.step(C[15], side, undefined, { zoom: false, settle: 800 });
  // 腳本這一列刻意示範「用網址直接進入」，是唯一直接輸入網址的地方
  await p.goto('/training');
  await p.waitForLoadState('networkidle').catch(() => undefined);
  const denied = p.getByText(DENIED).first();
  await expect(denied).toBeVisible({ timeout: 15_000 });
  await s.step(C[16], denied, undefined, { settle: 1200 });

  s.section('完成後的樣子', `專案「${NAME}」綁定 ${GPU_GROUP}，有 5 位成員；檢視者只能看結果。`);
  await s.finish();
});
