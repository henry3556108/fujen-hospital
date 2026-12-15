import { test } from '@playwright/test';
import { PROJECT, importExpertTumors } from './demo-hcc-common';

// 鏡頭外（不錄影）：把專家標註的 Mass 遮罩逐張建成 tumor 分割標註（邏輯在 demo-hcc-common 的 importExpertTumors，
// DEMO_SMOKE=1 時 demo-08 開頭也會自動呼叫）。平台網頁也可以從「標註資料集 → 匯入 DICOM-SEG」匯入（G3-12），
// 但 ACC1004 第 42 張要留給 05 鏡頭前手動標，所以演示資料用已排除那張的 JSON。
// EXPERT_JSON：JSON 路徑；EXPERT_LIMIT：只匯前 N 筆（0＝全部）；EXPERT_ACC：只匯這些 Accession（逗號分隔）。
test('probe 匯入專家 tumor 分割標註', async ({ browser }) => {
  test.setTimeout(30 * 60_000);
  const t0 = Date.now();
  const [ok, skipped, errors] = await importExpertTumors(browser, {
    accs: (process.env.EXPERT_ACC || '').split(',').filter(Boolean),
    limit: Number(process.env.EXPERT_LIMIT || 0),
  });
  console.log(`[expert] ${PROJECT}：新增 ${ok}、已有略過 ${skipped}，${Math.round((Date.now() - t0) / 1000)} 秒；錯誤：${errors.join(' | ') || '無'}`);
});
