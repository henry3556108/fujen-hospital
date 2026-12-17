import { expect, test } from '@playwright/test';
import { sideNav } from '../e2e-acceptance/helpers';
import { MANUAL, ensureProject, projectId } from './acc-common-A';
import { addMemberPanel as addMember } from './acc-common-G1';
import { psql } from '../e2e-acceptance/ops';
import { before } from './acc-common-A1R6';
import { startScenario } from './kit';
import { withFrame } from './acc-common-A-frame';
import { fillStep, selectStep } from './acc-common-A1R3';

// 招標三-4：User 帳號可管理專案。pi01（User，該專案的 PI）在研究區「專案設定」編修專案說明、加入成員再移除；
// vw01（User，Viewer）開 /project-settings 被擋。示範專案 ZZ素材_A專案設定（組 A 自建：pi01 為 PI、vw01 為 Viewer）。
// 鏡頭外 admin01 建專案與基本成員；結束時成員還原為 pi01、vw01。
const PRJ = 'ZZ素材_A專案設定';
const DEMO = 'md01';

test('P03-04 User 帳號管理專案', async ({ browser }) => {
  test.setTimeout(8 * 60_000);
  const s = await startScenario(browser, { id: 'P03-04', title: 'User 帳號（PI）在「專案設定」管理專案', role: 'admin01', manual: MANUAL });
  const p = s.page;
  before(s, [
    '以 **pi01** 登入；頂端「目前專案」選 **ZZ素材_A專案設定**（pi01 是這個專案的計畫主持人）。',
    '事前準備（admin01 在管理後台做，見三-3）：新增專案 **ZZ素材_A專案設定**，在「成員與權限」加入 pi01（Principal Investigator）與 vw01（Viewer）。',
    'pi01 的操作做完後登出，改以 **vw01** 登入（最後兩步）；頂端「目前專案」同樣選 **ZZ素材_A專案設定**。',
  ]);
  // 鏡頭外準備
  await ensureProject(p, PRJ, null, '招標逐點素材：三-4 專案設定示範（組 A）');
  await addMember(p, PRJ, 'pi01', 'Principal Investigator');
  await addMember(p, PRJ, 'vw01', 'Viewer');
  const id = projectId(PRJ);
  if (psql(`select 1 from memberships m join users u on u.id=m.user_id where m.project_id=${id} and u.username='${DEMO}'`)) {
    throw new Error(`${DEMO} 已在 ${PRJ}，請先移除再拍`);
  }

  await s.switchUser('pi01', PRJ);
  await p.goto('/');
  await p.waitForLoadState('networkidle').catch(() => undefined);
  s.section('說明', [
    `示範專案「${PRJ}」：pi01（帳號類型 User）是這個專案的計畫主持人（Principal Investigator，PI）。`,
    'User 帳號擔任專案 PI 時，在研究區左側選單「專案設定」可管理自己主持的專案：',
    '- 編修專案說明（「專案資訊」→「專案說明」→「儲存說明」）',
    '- 檢視成員、角色與功能權限（「成員與角色」表）',
    '- 加入成員並指定角色與功能權限（「成員與角色」右上「加入成員」，從右側滑出面板）',
    '- 調整成員的角色與功能權限（該列「調整」）',
    '- 移除成員（該列「移除」→「移除成員」→「移除」）',
    '',
    '由系統管理者（Admin）在管理後台「專案管理」處理：新增、刪除專案，修改專案名稱、GPU 群組，指派或更換計畫主持人（PI）。PI 不能指派其他 PI，也不能調整自己或其他 PI 那一列（顯示「由系統管理者調整」）。',
    '',
    '同一專案中非 PI 的成員（例如 Viewer）看不到「專案設定」，直接輸入網址也會顯示「無法存取此功能」。',
  ].join('\n'));
  await s.step('按左側選單「專案設定」（在「功能目錄」上方）', sideNav(p).getByRole('link', { name: '專案設定', exact: true }), 'click', {
    detail: '只有專案的計畫主持人（PI）與系統管理者看得到這個選單。',
  });
  await expect(p.getByRole('heading', { level: 1, name: '專案設定' })).toBeVisible();
  const info = p.getByRole('region', { name: '專案資訊' });
  await s.step('「專案資訊」：專案名稱、GPU 群組與專案說明', info, undefined, { zoom: false, detail: '卡片上方說明「專案名稱、GPU 群組與計畫主持人由系統管理者在管理後台設定。」' });
  const desc = info.getByLabel('專案說明', { exact: true });
  const newDesc = (await desc.inputValue()).includes('研究區編修專案說明。') ? '三-4 示範：計畫主持人在研究區編修專案說明與成員。' : '三-4 示範：計畫主持人在研究區編修專案說明。';
  await fillStep(s, '在「專案說明」修改說明文字', desc, newDesc);
  await s.step('按「儲存說明」', info.getByRole('button', { name: '儲存說明' }), 'click');
  await expect(p.getByText('已儲存專案說明')).toBeVisible();
  await s.step('右上角顯示「已儲存專案說明」', p.getByRole('status').filter({ hasText: '已儲存專案說明' }), undefined);

  const members = p.getByRole('table', { name: '專案成員' });
  await s.step('「成員與角色」列出成員、角色與功能權限', members, undefined, { zoom: false });
  await s.step('按「成員與角色」右上的「加入成員」', p.getByRole('button', { name: '加入成員', exact: true }), 'click', { detail: '從右側滑出「加入成員」面板。' });
  const form = p.getByRole('dialog', { name: '加入成員' }).getByRole('form', { name: '設定專案成員' });
  await fillStep(s, `「帳號」輸入 ${DEMO}`, form.getByLabel('帳號', { exact: true }), DEMO, { detail: '輸入帳號開頭時會列出符合的帳號。' });
  await selectStep(s, '「角色」選 Medical Doctor', form.getByLabel('角色', { exact: true }), { label: 'Medical Doctor' }, {
    detail: '選角色時自動帶入該角色的預設功能權限，可再勾選調整。',
  });
  await s.step('「功能權限」帶入 Medical Doctor 的預設', form.getByRole('group'), undefined, { zoom: false });
  await s.step('按面板下方「加入成員」', form.getByRole('button', { name: '加入成員' }), 'click');
  const joined = p.getByRole('status').filter({ hasText: `已加入「${DEMO}」` });
  await expect(joined).toBeVisible();
  const joinedText = (await joined.innerText()).replace(/\s+/g, ' ').trim();
  await s.step(`右上角顯示「已加入「${DEMO}」…」`, joined, undefined, { detail: `完整訊息「${joinedText}」。面板自動關閉。` });
  await expect(members.getByRole('rowheader', { name: DEMO })).toBeVisible();
  await s.step(`${DEMO} 已加入「成員與角色」`, members, undefined, { zoom: false });

  await s.step(`按 ${DEMO} 那一列的「移除」`, p.getByRole('button', { name: `移除 ${DEMO}`, exact: true }), 'click', {
    detail: '「調整」可改角色與功能權限；「移除」把成員移出專案。',
  });
  const dlg = p.getByRole('dialog', { name: '移除成員' });
  await expect(dlg).toBeVisible();
  await s.step('確認視窗「移除成員」按「移除」', dlg.getByRole('button', { name: '移除', exact: true }), 'click');
  const out = p.getByRole('status').filter({ hasText: `已將「${DEMO}」移出專案` });
  await expect(out).toBeVisible();
  await expect(members.getByRole('rowheader', { name: DEMO })).toHaveCount(0);
  await s.step(`右上角顯示「已將「${DEMO}」移出專案」`, out, undefined, { detail: `${DEMO} 已不在「成員與角色」，成員恢復原狀。` });

  await s.switchUser('vw01', PRJ);
  await p.goto('/');
  await p.waitForLoadState('networkidle').catch(() => undefined);
  await s.step('vw01（User、Viewer）的左側選單沒有「專案設定」', sideNav(p), undefined, { zoom: false });
  await p.goto('/project-settings');
  await p.waitForLoadState('networkidle').catch(() => undefined);
  await expect(p.getByRole('heading', { name: '無法存取此功能' })).toBeVisible();
  await withFrame(s, () => s.note('vw01 直接輸入網址：「無法存取此功能」', {
    detail: '網址列為 https://192.168.1.97/project-settings（直接輸入「專案設定」的網址）。只有專案的計畫主持人（PI）或系統管理者可以使用「專案設定」。',
  }));
  await s.finish();
});
