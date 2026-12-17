// 組 1（三-3～三-6）20261217 重拍用：2026-12-15 起成員表單改為右側滑出面板、專案清單分頁。
// 共用檔 acc-common-A.ts／acc-common-A1R3.ts 的 openMembers、addMember 仍是舊版面（表單常駐），不改它們，另寫在這裡。
import { expect, type Page } from '@playwright/test';
import { sideNav } from '../e2e-acceptance/helpers';
import { psql } from '../e2e-acceptance/ops';
import { projectId } from './acc-common-A';
import { fillStep } from './acc-common-A1R3';
import type { Scenario } from './kit';

/** 專案管理 → 搜尋專案 → 該列「成員與權限」。quiet：只在畫面上點，不截圖。 */
export async function openMembersPanel(s: Scenario, p: Page, project: string, o: { quiet?: boolean } = {}) {
  const nav = sideNav(p).getByRole('link', { name: '專案管理', exact: true });
  if (o.quiet) await nav.click(); else await s.step('按左側選單「專案管理」', nav, 'click');
  const search = p.getByLabel('搜尋專案名稱或說明');
  if (o.quiet) await search.fill(project);
  else await fillStep(s, `在專案列表上方的搜尋框輸入「${project}」`, search, project, { detail: '專案多時清單分頁（每頁 20 筆），用搜尋框直接找。' });
  const row = p.getByRole('table', { name: '專案列表' }).getByRole('row').filter({ has: p.getByRole('rowheader', { name: project, exact: true }) });
  await expect(row).toBeVisible();
  const link = row.getByRole('link', { name: '成員與權限' });
  if (o.quiet) { await p.waitForTimeout(800); await link.click(); } else await s.step(`在「${project}」那一列按「成員與權限」`, link, 'click');
  await expect(p.getByRole('table', { name: '目前的專案成員' })).toBeVisible();
}

/** 成員面板（新增成員／編輯成員）裡的表單 */
export const memberForm = (p: Page) => p.getByRole('dialog').getByRole('form', { name: '設定專案成員' });

/** 鏡頭外：把帳號加入 ZZ素材_ 專案並設定角色（已是成員就不動） */
export async function addMemberPanel(p: Page, project: string, user: string, roleLabel: string) {
  if (!project.startsWith('ZZ素材_')) throw new Error(`只可改 ZZ素材_ 專案成員：${project}`);
  const id = projectId(project);
  if (psql(`select 1 from memberships m join users u on u.id=m.user_id where m.project_id=${id} and u.username='${user}'`)) return;
  await p.goto(`/admin/projects/${id}/members`);
  await p.getByRole('button', { name: '＋ 新增成員' }).click();
  const f = memberForm(p);
  await f.getByLabel('帳號', { exact: true }).selectOption({ label: user });
  await f.getByLabel('角色').selectOption({ label: roleLabel });
  await f.getByRole('button', { name: '加入專案' }).click();
  await expect(p.getByRole('status').filter({ hasText: `已將「${user}」設定為` })).toBeVisible();
}
