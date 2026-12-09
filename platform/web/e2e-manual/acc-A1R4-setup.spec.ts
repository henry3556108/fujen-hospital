import { expect, test } from '@playwright/test';
import { userPage } from '../e2e-acceptance/ops';

// 第四輪 A1：鏡頭外，以 admin01 在網頁「專案管理 → 專案 → 基本資料與 GPU 群組」把專案說明改成中性說明
// （審查 3.4：說明殘留「V3～V6」「交付前重置」「組 C」等內部用語）。只改說明欄，不改名稱、GPU 群組，不刪專案。
const DESC: Record<string, string> = {
  驗收示範專案: '平台功能示範專案（合成資料）',
  'GPU 測試（共享）': '共享 GPU 群組示範專案',
  ZZ素材_建模: '示範專案：建模管理與模型部署（合成資料）',
  ZZ素材_影像: '示範專案：醫療影像匯入與標註（合成資料）',
  ZZ素材_LLM: '示範專案：大型語言模型（合成資料）',
  ZZ素材_結構式: '示範專案：結構式資料（合成資料）',
  ZZ素材_A權限: '示範專案：權限管理',
  ZZ素材_FHIR: '示範專案：HL7 FHIR 資料交換（合成資料）',
  ZZ素材_A獨占: '示範專案：獨占 GPU',
  ZZ素材_A共享: '示範專案：共享 GPU',
  ZZ素材_影像匯入: '示範專案：影像匯入（合成資料）',
  ZZ素材_PACS: '示範專案：PACS 查詢取像（合成資料）',
  ZZ素材_影像清單: '示範專案：Accession Number 清單（合成資料）',
  ZZ素材_影像配對: '示範專案：影像與標註配對匯入（合成資料）',
};

test('A1R4 專案說明改成中性說明', async ({ browser }) => {
  test.setTimeout(5 * 60_000);
  const { ctx, page: p } = await userPage(browser, 'admin01');
  for (const [name, desc] of Object.entries(DESC)) {
    await p.goto('/admin/projects');
    const table = p.getByRole('table', { name: '專案列表' });
    await expect(table).toBeVisible();
    const link = table.getByRole('link', { name, exact: true });
    if (!(await link.count())) { console.log(`[A1R4] 沒有專案 ${name}，略過`); continue; }
    await link.click();
    const f = p.getByRole('form', { name: '基本資料與 GPU 群組' });
    await expect(f).toBeVisible();
    const d = f.getByLabel('說明', { exact: true });
    const old = await d.inputValue();
    if (old === desc) { console.log(`[A1R4] ${name} 已是中性說明`); continue; }
    await d.fill(desc);
    await f.getByRole('button', { name: '儲存', exact: true }).click();
    await expect(p.getByText(`已更新專案「${name}」`)).toBeVisible();
    console.log(`[A1R4] ${name}：「${old}」→「${desc}」`);
  }
  await ctx.close();
});
