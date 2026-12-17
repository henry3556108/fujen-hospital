import { expect, test } from '@playwright/test';
import { startScenario } from './kit';
import { fillStep, openFhir, selectStep } from './acc-common-CR3';
import { FHIR_DATA, MANUAL, SRC, addSource, ensureFhirZZ, ensureRules, withApi, type FhirObj } from './acc-common-D';
import { before } from './acc-common-CR6';

// 十一-5 排程任務（ETL Job）：新增每 1 分鐘的排程 → 自動執行成功 → 停用 → 刪除（只動 ZZ素材_FHIR）。
const NAME = 'ZZ素材_門診定時轉換';

test.afterEach(async ({ browser }) => {
  // 失敗時也要刪掉排程，不留每分鐘執行的工作
  const pid = await ensureFhirZZ(browser);
  await withApi(browser, 'admin01', async (a) => {
    const base = `/api/projects/${pid}/fhir`;
    for (const x of (await a.get<FhirObj[]>(`${base}/schedules`)).filter((x) => x.name === NAME)) await a.call('DELETE', `${base}/schedules/${x.id}`);
  });
});

test('P11-05 排程任務自動轉換', async ({ browser }) => {
  test.setTimeout(10 * 60_000);
  const pid = await ensureFhirZZ(browser);
  await withApi(browser, 'admin01', async (a) => {
    const base = `/api/projects/${pid}/fhir`;
    await ensureRules(a, pid, ['csv-encounter']);
    if (!(await a.get<FhirObj[]>(`${base}/sources`)).some((x) => x.name === SRC.csv)) await addSource(a, pid, SRC.csv, 'csv', `${FHIR_DATA}/zz_encounters.csv`);
    for (const x of (await a.get<FhirObj[]>(`${base}/schedules`)).filter((x) => x.name === NAME)) await a.call('DELETE', `${base}/schedules/${x.id}`);
  });
  const s = await startScenario(browser, { id: 'P11-05', title: '設定排程任務定時轉換', role: 'admin01', manual: MANUAL });
  const p = s.page;
  before(s, {
    user: 'admin01', admin: true,
    prep: [`先完成十一-3：來源 ${SRC.csv}（範例檔 \`範例檔/十一-3/zz_encounters.csv\`）已新增、內建規則 csv-encounter 已加入。`, '排程每 1 分鐘執行一次；示範完依本節最後兩步停用並刪除，不要留著。'],
  });
  await openFhir(s, p, '排程任務');
  await expect(p.getByRole('heading', { level: 1, name: 'FHIR 排程任務' })).toBeVisible();
  const sch = p.getByRole('form', { name: '新增排程' });
  await s.step('按「＋ 新增排程」', p.getByRole('button', { name: /^＋\s*新增排程/ }), 'click', { detail: '右側滑出「新增排程」面板。' });
  await expect(sch).toBeVisible();
  await fillStep(s, `「排程名稱」輸入 ${NAME}`, sch.getByLabel('排程名稱（必填）'), NAME);
  await selectStep(s, `「來源」選 ${SRC.csv}`, sch.locator('#sch-source'), { label: SRC.csv });
  await selectStep(s, '「對應規則」選 csv-encounter', sch.locator('#sch-mapping'), { label: 'csv-encounter' });
  await fillStep(s, '「間隔」輸入 1（每 1 分鐘）', sch.locator('#sch-interval'), '1', { detail: '間隔可設 1～10080 分鐘。' });
  await s.step('按面板下方的「新增排程」', sch.getByRole('button', { name: '新增排程' }), 'click');
  await expect(p.getByText(`已新增排程「${NAME}」`)).toBeVisible();
  const row = p.getByRole('table', { name: '排程列表' }).getByRole('row', { name: new RegExp(NAME) });
  await s.step('面板關閉，排程清單顯示「下次執行」時間', row, undefined, { detail: `右上角顯示「已新增排程「${NAME}」」。` });
  await s.wait('到時間自動執行，「最近結果」顯示成功', async () => {
    await expect(async () => {
      await p.reload();
      await expect(row.getByText('成功')).toBeVisible({ timeout: 3000 });
    }).toPass({ timeout: 240_000, intervals: [5000] });
  });
  console.log(`[P11-05] ${(await row.innerText()).replace(/\s+/g, ' ')}`);
  await s.step('「最近結果」列出實際執行時間與結果', row, undefined, { detail: `畫面文字：${(await row.innerText()).replace(/\s+/g, ' ')}` });
  await s.step('按「資料接入與對應」分頁看執行紀錄', p.getByRole('navigation', { name: 'FHIR 分頁' }).getByRole('link', { name: '資料接入與對應', exact: true }), 'click');
  const runs = p.getByRole('table', { name: '執行紀錄' });
  const auto = runs.getByRole('row').filter({ hasText: `${SRC.csv}／csv-encounter` }).filter({ hasText: '排程' }).first();
  await expect(auto).toBeVisible();
  await runs.scrollIntoViewIfNeeded();
  await s.step('「執行紀錄」有排程自動執行的轉換（觸發：排程）', auto, undefined, { detail: `畫面文字：${(await auto.innerText()).replace(/\s+/g, ' ')}` });
  await s.step('回到「排程任務」分頁', p.getByRole('navigation', { name: 'FHIR 分頁' }).getByRole('link', { name: '排程任務', exact: true }), 'click');
  await s.step('關閉「啟用」開關停用排程', row.getByRole('switch', { name: new RegExp(`啟用 ${NAME}`) }), 'click');
  const offToast = p.getByRole('status').filter({ hasText: `已停用排程「${NAME}」` });
  await expect(offToast).toBeVisible();
  await s.step(`右上角顯示「已停用排程「${NAME}」」`, offToast, undefined, { zoom: false });
  await s.step(`按「刪除 ${NAME}」`, p.getByRole('button', { name: `刪除 ${NAME}`, exact: true }), 'click');
  const dlg = p.getByRole('dialog').filter({ has: p.getByRole('button', { name: /刪除/ }) });
  await s.step('在確認視窗按刪除', dlg.getByRole('button').filter({ hasText: /刪除/ }).last(), 'click');
  await expect(row).toHaveCount(0);
  await s.note('排程已刪除');
  await s.finish();
});
