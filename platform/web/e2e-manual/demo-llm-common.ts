import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Browser } from '@playwright/test';
import { psql } from '../e2e-acceptance/ops';
import { apiAs, type Api } from './llm-common';

// 演示影片 10、11（LLM：病歷整理與研究文件問答、病歷自動轉成研究資料）共用。
// 專案名稱讀 DEMO_PROJECT（smoke 用 SMOKE-…）；沒設時是正式錄影的「肝癌 TACE 預後研究」。
// 鏡頭外前置（建專案、成員、清掉上次資料）都以 admin01 的網頁身分呼叫 API。
// 正式專案（名稱不是 SMOKE- 開頭）只補上還不是成員的帳號，不覆寫既有成員的角色與權限。
export const PROJECT = process.env.DEMO_PROJECT || '肝癌 TACE 預後研究';
/** DEMO_SMOKE=1：smoke 只跑少數病人（11：批次 3 位、單病人 UI 1 位）；正式錄影不設 */
export const SMOKE = process.env.DEMO_SMOKE === '1';
const IS_SMOKE_PROJECT = PROJECT.startsWith('SMOKE-');
export const LLM_DATA = process.env.LLM_DATA || '/home/manager/demo-data/llm-docs';
export const CLINICAL_CSV = process.env.DEMO_CLINICAL_CSV || '/home/manager/demo-data/hcc-tace-seg/臨床資料.csv';

export type Sub = { zh: string; en: string };

/** 字幕表寫成 demo-subs/NN.json（中文在上、英文在下，後製燒字幕用） */
export function writeSubs(nn: string, subs: Sub[]) {
  const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), 'demo-subs');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${nn}.json`), JSON.stringify(subs, null, 2) + '\n');
}

export const projectIdOf = (name: string) => Number(psql(`select id from projects where name='${name.replace(/'/g, "''")}'`)) || 0;

// 成員與角色、權限（pi01／ca01／ra01 需要 coding 才能用大型語言模型）
const MEMBERS: [string, string, string[]][] = [
  ['pi01', 'principal_investigator', ['project', 'training', 'labeling', 'coding', 'prediction']],
  ['md01', 'medical_doctor', ['project', 'labeling', 'prediction']],
  ['ra01', 'research_assistant', ['project', 'training', 'labeling', 'coding', 'prediction']],
  ['ca01', 'coder_assistant', ['project', 'training', 'coding', 'prediction']],
  ['vw01', 'viewer', ['project', 'prediction']],
];

const must = (r: { status: number; body: unknown }, what: string) => {
  if (r.status >= 300) throw new Error(`${what}失敗：HTTP ${r.status} ${JSON.stringify(r.body).slice(0, 200)}`);
};

/** 鏡頭外（admin01）：確保專案存在、5 位成員與權限正確（正式專案只補缺的成員）。回傳專案編號。 */
export async function ensureProject(admin: Api): Promise<number> {
  if (!projectIdOf(PROJECT)) {
    const description = IS_SMOKE_PROJECT ? '演示影片 smoke：病歷整理、研究文件問答、病歷轉研究資料（模擬資料）' : '肝細胞癌 TACE 治療後預後研究（模擬資料）';
    must(await admin.call('POST', '/api/admin/projects', { name: PROJECT, description, gpu_group: 'gpu-shared' }), `建立專案「${PROJECT}」`);
  }
  const pid = projectIdOf(PROJECT);
  if (!pid) throw new Error(`建立專案「${PROJECT}」失敗`);
  for (const [user, role, permissions] of MEMBERS) {
    const uid = Number(psql(`select id from users where username='${user}'`));
    if (!uid) throw new Error(`找不到帳號 ${user}`);
    if (!IS_SMOKE_PROJECT && psql(`select 1 from memberships where project_id=${pid} and user_id=${uid}`)) continue;
    must(await admin.call('PUT', `/api/admin/projects/${pid}/members/${uid}`, { role, permissions }), `設定成員 ${user}`);
  }
  return pid;
}

export const llmBaseFor = (pid: number) => `/api/projects/${pid}/llm`;

type Named = { id: number; name?: string; title?: string; slug?: string; path?: string; kb_id?: number | null };

/** 鏡頭外（admin01）：把 G4 這次示範會新增的 LLM 資料清乾淨，讓 spec 可重複執行。 */
export async function cleanup(admin: Api, pid: number, o: {
  kbs?: string[]; prompts?: string[]; wiki?: string[]; workflows?: string[]; services?: string[];
}) {
  const base = llmBaseFor(pid);
  const del = async (url: string) => { must(await admin.call('DELETE', url), `刪除 ${url}`); };
  for (const s of (await admin.get<Named[]>(`${base}/services`)).filter((x) => (o.services || []).includes(x.slug || ''))) await del(`${base}/services/${s.id}`);
  for (const w of (await admin.get<Named[]>(`${base}/workflows`)).filter((x) => (o.workflows || []).includes(x.name || ''))) await del(`${base}/workflows/${w.id}`);
  for (const k of (await admin.get<Named[]>(`${base}/knowledge-bases`))) {
    if (!(o.kbs || []).includes(k.name || '')) continue;
    for (const s of (await admin.get<Named[]>(`${base}/services`)).filter((x) => x.kb_id === k.id)) await del(`${base}/services/${s.id}`);
    await del(`${base}/knowledge-bases/${k.id}`);
  }
  for (const p of (await admin.get<Named[]>(`${base}/prompts`)).filter((x) => (o.prompts || []).includes(x.title || ''))) await del(`${base}/prompts/${p.id}`);
  for (const w of (await admin.get<Named[]>(`${base}/wiki/pages`)).filter((x) => (o.wiki || []).includes(x.path || ''))) await del(`${base}/wiki/pages/${w.id}`);
}

/** 設定某帳號在這個專案的文字產生設定參數（錄影帳號：temperature 0、max tokens 2048）。 */
export async function setGenerationParams(browser: Browser, user: string, pid: number, params: Record<string, unknown>) {
  const a = await apiAs(browser, user);
  try {
    const cur = await a.get<Record<string, unknown>>(`${llmBaseFor(pid)}/generation-params`);
    must(await a.call('PUT', `${llmBaseFor(pid)}/generation-params`, { ...cur, ...params }), `設定 ${user} 的產生參數`);
  } finally {
    await a.close();
  }
}

/** 提示範本檔的內文（去掉前面的「【模擬資料】／----」說明行，取 ---- 之後） */
export function promptBody(name: string): string {
  const raw = fs.readFileSync(path.join(LLM_DATA, '提示範本', name), 'utf8');
  const i = raw.indexOf('\n----\n');
  return (i >= 0 ? raw.slice(i + 6) : raw).trim();
}
