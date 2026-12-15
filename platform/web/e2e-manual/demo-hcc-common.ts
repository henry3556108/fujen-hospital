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
