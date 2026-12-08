import { expect } from '@playwright/test';
import { sideNav } from '../e2e-acceptance/helpers';
import { selectStep } from './acc-common-BR3';
import type { Scenario } from './kit';

// 招標逐點素材 第六輪 B 組（七、八）共用：每點開頭的「開始前」、管理後台回研究區。

/** 手冊示範檔的寫法（檔案在 ~/fujen-prod/manual/交付/範例檔/<小節>/） */
export const sample = (sec: string, f: string) => `\`範例檔/${sec}/${f}\``;

/**
 * 每點開頭的「開始前」（放在操作步驟之前）：帳號與目前專案、事前準備、需要的檔案。
 * admin：Admin 操作（登入後進入管理後台）。files：範例檔（隨手冊交付）的相對路徑說明。
 */
export function before(s: Scenario, o: { user: string; project?: string; admin?: boolean; prep?: string[]; files?: string[] }) {
  const lines: string[] = [];
  if (o.admin) lines.push(`以 **${o.user}** 登入（登入後進入管理後台）。`);
  else lines.push(`以 **${o.user}** 登入；畫面上方的「目前專案」選 **${o.project}**。`);
  for (const x of o.prep ?? []) lines.push(x);
  if (o.files?.length) lines.push(`範例檔（隨手冊交付）：${o.files.join('、')}。`);
  s.section('開始前', lines.map((l) => `- ${l}`).join('\n'));
}

/**
 * 鏡頭前：管理後台按左側「返回研究區」→ 畫面上方「目前專案」選 project。
 * 回到研究區時若停在專案清單（沒有「目前專案」選單），改點專案卡片並按「進入專案」。
 */
export async function backToResearch(s: Scenario, project: string, who = '') {
  const p = s.page;
  const link = sideNav(p).getByRole('link', { name: /回研究區/ });
  await expect(link).toBeVisible({ timeout: 30_000 });
  const label = flat(await link.innerText()) || '返回研究區';
  await s.step(`${who}按左側的「${label}」`, link, 'click');
  await p.waitForLoadState('networkidle').catch(() => undefined);
  const sel = p.locator('select#project-switcher');
  await expect(sel).toBeVisible({ timeout: 30_000 });
  // 已經是這個專案時也照樣選一次（手冊步驟固定，讀者的預設專案可能不同）
  await selectStep(s, `畫面上方「目前專案」選 ${project}`, sel, { label: project });
  await p.waitForLoadState('networkidle').catch(() => undefined);
  await expect(sel.locator('option:checked')).toHaveText(project);
}

const flat = (x: string) => x.replace(/\s+/g, ' ').trim();
