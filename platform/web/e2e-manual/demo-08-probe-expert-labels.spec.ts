import fs from 'node:fs';
import { test } from '@playwright/test';
import { PROJECT, projectIdOf } from './demo-hcc-common';
import { apiAs } from './llm-common';

// smoke 探測（不錄影）：平台沒有 DICOM-SEG 標註匯入，鏡頭外以 md01 身分經 API 把專家標註的 Mass 遮罩
// 逐張建立為 tumor 分割標註（EXPERT_JSON 由 DICOM-SEG 轉出：[{study_instance_uid, series_instance_uid, sop_instance_uid, kind, payload}]）。
// EXPERT_LIMIT：只匯前 N 筆（0＝全部）；EXPERT_ACC：只匯這些 Accession（逗號分隔）。
test('probe 匯入專家 tumor 分割標註', async ({ browser }) => {
  test.setTimeout(30 * 60_000);
  const file = process.env.EXPERT_JSON || `${process.env.MANUAL_ROOT}/expert/mass-annotations.json`;
  let rows = JSON.parse(fs.readFileSync(file, 'utf8')) as { acc: string; [k: string]: unknown }[];
  const accs = (process.env.EXPERT_ACC || '').split(',').filter(Boolean);
  if (accs.length) rows = rows.filter((r) => accs.includes(r.acc));
  const limit = Number(process.env.EXPERT_LIMIT || 0);
  if (limit) rows = rows.slice(0, limit);
  const pid = projectIdOf(PROJECT);
  const md = await apiAs(browser, process.env.DEMO_DOCTOR || 'md01');
  let ok = 0;
  const errors: string[] = [];
  const t0 = Date.now();
  for (const r of rows) {
    const { acc: _a, inst: _i, ...body } = r;
    const res = await md.call('POST', `/api/projects/${pid}/labels/annotations`, body);
    if (res.status === 201) ok++;
    else if (errors.length < 5) errors.push(`${r.acc}#${r.inst}: HTTP ${res.status} ${JSON.stringify(res.body).slice(0, 200)}`);
  }
  console.log(`[expert] ${PROJECT}（${pid}）建立 ${ok}/${rows.length} 筆，${Math.round((Date.now() - t0) / 1000)} 秒；錯誤：${errors.join(' | ') || '無'}`);
  await md.close();
});
