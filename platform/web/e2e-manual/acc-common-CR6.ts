import fs from 'node:fs';
import path from 'node:path';
import type { Scenario } from './kit';

// 第六輪 C 組（九、十、十一）小工具：每點開頭的「開始前」、範例檔複製。不改 kit.ts／其他組的 acc-common-*。

/** 交付用範例檔根目錄（只放合成資料；不可放權杖、密碼、私鑰） */
export const SAMPLE_ROOT = '/home/manager/fujen-prod/manual/交付/範例檔';

/**
 * 「開始前」（放在操作步驟之前）：帳號與目前專案（或管理後台）、事前準備、需要的檔案。
 * admin：Admin 操作（登入後進入管理後台）。files：`範例檔/<小節>/<檔名>`。
 */
export function before(s: Scenario, o: { user: string; project?: string; admin?: boolean; prep?: string[]; files?: string[] }) {
  const lines: string[] = [];
  if (o.admin) lines.push(`以 **${o.user}** 登入，進入管理後台。`);
  else if (o.project) lines.push(`以 **${o.user}** 登入；頂端「目前專案」選 **${o.project}**。`);
  else lines.push(`以 **${o.user}** 登入。`);
  for (const x of o.prep ?? []) lines.push(x);
  if (o.files?.length) lines.push(`範例檔（隨手冊交付）：${o.files.map((f) => `\`${f}\``).join('、')}。`);
  s.section('開始前', lines.map((l) => `- ${l}`).join('\n'));
}

/** 把示範用的檔案（或資料夾）複製到 交付/範例檔/<小節>/<名稱>；回傳手冊寫法 `範例檔/<小節>/<名稱>` */
export function sample(sec: string, src: string, name = path.basename(src)) {
  const dst = path.join(SAMPLE_ROOT, sec, name);
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  fs.rmSync(dst, { recursive: true, force: true });
  fs.cpSync(src, dst, { recursive: true });
  return `範例檔/${sec}/${name}`;
}

/** 把一段文字寫成範例檔；回傳手冊寫法 */
export function sampleText(sec: string, name: string, text: string) {
  const dst = path.join(SAMPLE_ROOT, sec, name);
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  fs.writeFileSync(dst, text);
  return `範例檔/${sec}/${name}`;
}

/** 清掉某小節的範例檔目錄（每次重拍前，避免留下上一次的舊檔） */
export function resetSamples(sec: string) {
  fs.rmSync(path.join(SAMPLE_ROOT, sec), { recursive: true, force: true });
}

/** 權杖取得方式（一句話，給「開始前」） */
export const TOKEN_HOWTO = (user: string, project: string, scope: string) =>
  `需要 API 存取權杖：以 ${user} 在右上角帳號 →「API 存取權杖」申請（專案 ${project}、權限範圍「${scope}」），複製後在終端機 \`export TOKEN=<權杖>\`；示範後在同一頁刪除。`;

// ---------------------------------------------------------------- 鏡頭外的 API 存取權杖（給終端機指令用；畫面示範見十一-1）
import type { Browser } from '@playwright/test';
import { withApi } from './acc-common-D';

/**
 * 鏡頭外：以 user 的網頁身分申請「API 存取權杖」（同網頁「申請新權杖」的 API），回傳權杖原文（只在記憶體）。
 * 同名的舊權杖先刪掉。scope：read＝唯讀、full＝同我在專案的角色。
 */
export async function offToken(browser: Browser, user: string, o: { projectId: number; name: string; scope: 'read' | 'full'; days?: number }) {
  return withApi(browser, user, async (a) => {
    await dropToken(a, o.name);
    const r = await a.call('POST', '/api/me/api-tokens', { project_id: o.projectId, name: o.name, days: o.days ?? 1, scope: o.scope });
    if (r.status >= 300) throw new Error(`申請權杖 ${o.name} 失敗：HTTP ${r.status} ${JSON.stringify(r.body).slice(0, 200)}`);
    const raw = String((r.body as { token: string }).token);
    if (!raw.startsWith('fjp_')) throw new Error('權杖格式不對');
    return raw;
  });
}

/** 鏡頭外：刪除 user 自己的同名權杖 */
export async function offTokenDelete(browser: Browser, user: string, name: string) {
  await withApi(browser, user, (a) => dropToken(a, name));
}

async function dropToken(a: { get<T>(u: string): Promise<T>; call(m: string, u: string, b?: unknown): Promise<{ status: number }> }, name: string) {
  const out = await a.get<{ tokens: { id: number; name: string; status?: string }[] }>('/api/me/api-tokens');
  for (const t of out.tokens ?? []) if (t.name === name) await a.call('DELETE', `/api/api-tokens/${t.id}`);
}
