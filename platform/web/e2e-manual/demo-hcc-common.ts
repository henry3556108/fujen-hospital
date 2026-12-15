import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Browser } from '@playwright/test';
import { psql } from '../e2e-acceptance/ops';
import { apiAs } from './llm-common';

// 演示影片（肝癌 TACE 預後研究）影像段共用：03、05、06、08、09（影像部分）。
// smoke 時以 DEMO_PROJECT 指到各組自己的專案（例如 SMOKE-G3-肝癌 TACE 預後研究）；正式錄影用預設名稱。

export const PROJECT = process.env.DEMO_PROJECT || '肝癌 TACE 預後研究';
export const DATA = process.env.DEMO_DATA || '/home/manager/demo-data/hcc-tace-seg';
export const TRAIN_DIR = `${DATA}/影像-訓練`;
export const TEST_DIR = `${DATA}/影像-測試`;
export const ACCESSIONS = Array.from({ length: 20 }, (_, i) => `ACC${1001 + i}`);

export type Sub = { zh: string; en: string };

/** 字幕表寫成 demo-subs/NN.json（後製燒中英字幕用） */
export function writeSubs(nn: string, subs: Sub[]) {
  const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), 'demo-subs');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${nn}.json`), JSON.stringify(subs, null, 2) + '\n');
}

export const projectIdOf = (name: string) => Number(psql(`select id from projects where name='${name.replace(/'/g, "''")}'`)) || 0;

const MEMBERS: [string, string][] = [
  ['pi01', 'principal_investigator'],
  ['md01', 'medical_doctor'],
  ['ra01', 'research_assistant'],
  ['ca01', 'coder_assistant'],
  ['vw01', 'viewer'],
];

/** 鏡頭外：確保專案存在（共享 GPU 群組）、5 位成員用角色預設權限；不設 Accession 清單（03 鏡頭前設）。回傳專案編號 */
export async function ensureDemoProject(browser: Browser, name = PROJECT, members = MEMBERS): Promise<number> {
  const admin = await apiAs(browser, 'admin01');
  try {
    if (!projectIdOf(name)) {
      const r = await admin.call('POST', '/api/admin/projects', { name, description: '肝癌 TACE 預後研究（演示）', gpu_group: 'gpu-shared' });
      if (r.status >= 300) throw new Error(`建立專案失敗：HTTP ${r.status} ${JSON.stringify(r.body).slice(0, 200)}`);
    }
    const pid = projectIdOf(name);
    for (const [user, role] of members) {
      const uid = Number(psql(`select id from users where username='${user}'`));
      const r = await admin.call('PUT', `/api/admin/projects/${pid}/members/${uid}`, { role });
      if (r.status >= 300) throw new Error(`設定成員 ${user} 失敗：HTTP ${r.status}`);
    }
    return pid;
  } finally {
    await admin.close();
  }
}

/** smoke（DEMO_SMOKE=1）時縮短耗時步驟；正式錄影不設 */
export const SMOKE = process.env.DEMO_SMOKE === '1';

/** 專家腫瘤標註（DICOM-SEG 的 Mass 轉出，ACC1004 第 42 張留給 05 鏡頭前手動標） */
export function expertJsonPath(): string {
  const candidates = [
    process.env.EXPERT_JSON,
    process.env.MANUAL_ROOT ? `${process.env.MANUAL_ROOT}/expert/mass-annotations.json` : '',
    '/home/manager/fujen-prod/demo/smoke/G3/expert/mass-annotations.json',
  ].filter((f): f is string => Boolean(f));
  const hit = candidates.find((f) => fs.existsSync(f));
  if (!hit) throw new Error(`找不到專家標註 JSON：${candidates.join('、')}`);
  return hit;
}

/**
 * 鏡頭外：以醫師身分經 API 把專家腫瘤標註逐張建成 tumor 分割標註（已確認）。
 * 已經有的（同一張影像已有含 tumor 的分割標註）略過，所以重跑不會重複。
 * accs：只匯這些 Accession；limit：只匯前 N 筆（0＝全部）。回傳 [新增, 略過, 錯誤訊息]。
 */
export async function importExpertTumors(
  browser: Browser,
  opts: { project?: string; doctor?: string; accs?: string[]; limit?: number } = {},
): Promise<[number, number, string[]]> {
  const name = opts.project ?? PROJECT;
  let rows = JSON.parse(fs.readFileSync(expertJsonPath(), 'utf8')) as { acc: string; inst: number; sop_instance_uid: string; [k: string]: unknown }[];
  if (opts.accs?.length) rows = rows.filter((r) => opts.accs!.includes(r.acc));
  if (opts.limit) rows = rows.slice(0, opts.limit);
  const pid = projectIdOf(name);
  if (!pid) throw new Error(`找不到專案「${name}」`);
  const have = new Set(
    psql(`select sop_instance_uid from label_annotations where project_id=${pid} and kind='segmentation' and superseded_by is null and payload::text like '%"tumor"%'`)
      .split('\n')
      .map((x) => x.trim())
      .filter(Boolean),
  );
  const md = await apiAs(browser, opts.doctor ?? 'md01');
  let ok = 0;
  let skipped = 0;
  const errors: string[] = [];
  try {
    for (const r of rows) {
      if (have.has(r.sop_instance_uid)) {
        skipped++;
        continue;
      }
      const { acc: _a, inst: _i, ...body } = r;
      const res = await md.call('POST', `/api/projects/${pid}/labels/annotations`, body);
      if (res.status === 201) ok++;
      else if (errors.length < 5) errors.push(`${r.acc}#${r.inst}: HTTP ${res.status} ${JSON.stringify(res.body).slice(0, 200)}`);
    }
  } finally {
    await md.close();
  }
  return [ok, skipped, errors];
}
