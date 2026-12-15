import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, type Browser, type Locator, type Page } from '@playwright/test';
import { adminTab } from '../e2e-acceptance/ops';
import { startScenario } from './kit';

// 演示影片 04、07、09（結構式資料：臨床資料 → 死亡風險預測模型 → 分享與推論）共用。
//   DEMO_PROJECT：專案名稱（smoke 用 SMOKE-G2-肝癌 TACE 預後研究；正式錄影用 肝癌 TACE 預後研究）
//   DEMO_DATA：演示資料夾（預設 ~/demo-data/hcc-tace-seg）
export const PROJECT = process.env.DEMO_PROJECT || '肝癌 TACE 預後研究';
export const DATA = process.env.DEMO_DATA || '/home/manager/demo-data/hcc-tace-seg';
export const CLINICAL_CSV = path.join(DATA, '臨床資料.csv');
export const DS = 'hcc-clinical';
// 做法 B：預測目標改用衍生欄 death_within_24m（兩年內死亡，1＝死於 104 週內／0＝否），分布 12／13 接近 1:1，
// 比原始 death_1_stillaliveorlosttofu_0（23／2 太不平衡）適合演示。
export const TARGET = process.env.DEMO_TARGET || 'death_within_24m';
export const SETTING = '肝癌死亡風險預測';
// 顯示名稱（07 訓練時設定；09 推論頁的機率寫成「兩年內死亡機率」、影響因素寫中文欄名）
export const TARGET_LABEL = '兩年內死亡';
export const CLASS_LABELS = '1＝兩年內死亡\n0＝兩年後仍存活';
export const COLUMN_LABELS = 'age＝年齡\nafp＝甲型胎兒蛋白\ncps＝肝功能分級\ntumor_nodul＝腫瘤數目';
export const CHANCE = `${TARGET_LABEL}機率`;
// 依欄位切分：臨床資料.csv 的 split 欄已標好 train／test（SYN-42-1021～1025 是 test），這 5 位真正留到最後測試。
//   DEMO_SPLIT=random 時改回隨機切分（舊做法）
export const SPLIT_COLUMN = process.env.DEMO_SPLIT === 'random' ? '' : process.env.DEMO_SPLIT || 'split';
export const SHARE_TITLE = '肝癌死亡風險預測';

export type Sub = { zh: string; en: string };

/** 寫出字幕表 e2e-manual/demo-subs/NN.json（後製燒中英字幕用） */
export function writeSubs(nn: string, subs: Sub[]) {
  const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), 'demo-subs');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${nn}.json`), JSON.stringify(subs, null, 2) + '\n');
}

/** 下拉選單中「文字完全相同、找不到才用包含」的選項 value */
export async function optionValue(sel: Locator, text: string) {
  const exact = sel.locator('option', { hasText: new RegExp(`^\\s*${text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*$`) });
  const option = (await exact.count()) ? exact.first() : sel.locator('option', { hasText: text }).first();
  return (await option.getAttribute('value')) ?? text;
}

/** 5 位測試病人（split=test）另存成 CSV，給 09 多位病人預測上傳 */
export function testPatientsCsv(outDir: string) {
  const lines = fs.readFileSync(CLINICAL_CSV, 'utf8').replace(/^﻿/, '').split(/\r?\n/).filter(Boolean);
  const head = lines[0];
  const rows = lines.slice(1).filter((l) => /^SYN-42-102[1-5],/.test(l));
  fs.mkdirSync(outDir, { recursive: true });
  const file = path.join(outDir, '測試病人-5位.csv');
  fs.writeFileSync(file, [head, ...rows].join('\n') + '\n');
  return file;
}

const MEMBERS: [string, string][] = [
  ['pi01', 'principal_investigator'],
  ['md01', 'medical_doctor'],
  ['ra01', 'research_assistant'],
  ['ca01', 'coder_assistant'],
  ['vw01', 'viewer'],
];

/** 鏡頭外前置：admin01 建專案（綁共享池 GPU 群組）並加入 5 位成員；已存在就沿用 */
export async function ensureProject(browser: Browser) {
  const s = await startScenario(browser, { id: 'demo-prep', title: '前置', role: 'admin01', manual: '99-暫存', video: false });
  const page: Page = s.page;
  await adminTab(page, '專案');
  await page.waitForLoadState('networkidle').catch(() => undefined);
  const table = page.getByRole('table', { name: '專案列表' });
  await expect(table).toBeVisible();
  const names = await page.evaluate(async () => {
    const key = Object.keys(sessionStorage).find((k) => k.startsWith('oidc.user:'));
    const tok = key ? JSON.parse(sessionStorage.getItem(key)!).access_token : null;
    const r = await fetch('/api/admin/projects', { headers: tok ? { Authorization: `Bearer ${tok}` } : {} });
    return (await r.json()) as { id: number; name: string }[];
  });
  if (!names.some((x) => x.name === PROJECT)) {
    await page.getByRole('button', { name: /^新增專案/ }).click();
    const form = page.getByRole('form', { name: '新增專案' });
    await form.getByLabel('專案名稱（必填）', { exact: true }).fill(PROJECT);
    await form.getByLabel('說明', { exact: true }).fill('演示影片：肝癌病人接受 TACE 治療後的預後（TCIA HCC-TACE-Seg）');
    const group = form.getByLabel('GPU 群組', { exact: true });
    // 選項文字含說明（例如「gpu-shared（共享區塊，任務上限 18.3 GB）」），用 value 選比較穩
    const value = await group.evaluate((el) => {
      const o = Array.from((el as HTMLSelectElement).options).find((x) => x.text.trim().startsWith('gpu-shared'));
      return o ? o.value : null;
    });
    if (value !== null) await group.selectOption(value);
    await form.getByRole('button', { name: '新增專案', exact: true }).click();
    await expect(page.getByRole('status').filter({ hasText: `已新增專案「${PROJECT}」` })).toBeVisible();
  }
  const api = async (method: string, url: string, body?: unknown) =>
    page.evaluate(async ({ method, url, body }) => {
      const key = Object.keys(sessionStorage).find((k) => k.startsWith('oidc.user:'));
      const tok = key ? JSON.parse(sessionStorage.getItem(key)!).access_token : null;
      const r = await fetch(url, {
        method,
        headers: { ...(tok ? { Authorization: `Bearer ${tok}` } : {}), 'Content-Type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      return { status: r.status, body: await r.json().catch(() => null) };
    }, { method, url, body });
  const pid = ((await api('GET', '/api/admin/projects')).body as { id: number; name: string }[]).find((x) => x.name === PROJECT)!.id;
  const users = (await api('GET', '/api/admin/users')).body as { id: number; username: string }[];
  for (const [user, role] of MEMBERS) {
    const u = users.find((x) => x.username === user)!;
    const r = await api('PUT', `/api/admin/projects/${pid}/members/${u.id}`, { role });
    if (r.status >= 300) throw new Error(`加入成員 ${user} 失敗：${r.status} ${JSON.stringify(r.body)}`);
  }
  console.log(`[前置] ${PROJECT}（#${pid}）成員已設定：${MEMBERS.map((m) => m.join('=')).join('、')}`);
  await s.ctx.close();
}
