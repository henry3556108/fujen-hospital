import { expect, test, type Page } from '@playwright/test';
import { sideNav } from '../e2e-acceptance/helpers';
import { MANUAL, PRJ_EXCL, PRJ_SHARED, ensureProject } from './acc-common-A';
import { fillStep, selectStep } from './acc-common-A1R3';
import { before } from './acc-common-A1R6';
import { startScenario } from './kit';
import { psql } from '../e2e-acceptance/ops';

// 招標二-4：獨占與共享兩種 GPU 使用方式。附件冊 A-02-3：獨占 1 件＋共享 2 件，3 件都執行完成、狀態流轉正確。
// 用「測試工作」（只占 GPU 區塊、不做計算）：ZZ素材_A獨占（gpu-exclusive）1 件、ZZ素材_A共享（gpu-shared）2 件。
// 2026-12-15 起 GPU 以「區塊」分配（docs/specs/gpu-ticket-vram.md）：GPU 容量與區塊只看不存。
export const RUN_SEC = Number(process.env.ACC_RUN_SEC || 180); // 完整模式截圖較慢：留足時間讓卡片、表格、佇列都拍到執行中
const flat = (t: string) => t.replace(/\s+/g, ' ').trim();

/** 工作列表中某工作的狀態文字 */
async function jobStatus(p: Page, id: string) {
  const row = p.getByRole('table', { name: '工作列表' }).getByRole('row').filter({ has: p.getByRole('rowheader', { name: id, exact: true }) });
  // 欄位：號碼牌、種類、狀態…；狀態格排隊中會附「（第 N 位）」
  return flat(await row.locator('td').nth(2).innerText({ timeout: 3000 }).catch(() => '')).replace(/（第 \d+ 位）$/, '');
}

test('P02-04 獨占與共享 GPU', async ({ browser }) => {
  test.setTimeout(55 * 60_000);
  // 鏡頭外：等 GPU 佇列沒有別組的工作（只讀資料庫），避免示範工作排在別人的訓練後面
  for (let i = 0; i < 90; i++) {
    const busy = psql("select count(*) from jobs where queue in ('gpu-shared','gpu-exclusive') and status in ('queued','running')");
    if (busy === '0') break;
    console.log(`[P02-04] GPU 佇列仍有 ${busy} 件，等 20 秒`);
    await new Promise((r) => setTimeout(r, 20_000));
  }
  const s = await startScenario(browser, { id: 'P02-04', title: '獨占與共享兩種方式使用 GPU', role: 'admin01', manual: MANUAL });
  const p = s.page;
  before(s, [
    '以 **admin01** 登入，進入管理後台（登入後若停在某個專案的首頁，按左側選單下方「管理後台」）。',
    '事前準備：兩個示範專案，**ZZ素材_A獨占** 的 GPU 群組為 gpu-exclusive、**ZZ素材_A共享** 的 GPU 群組為 gpu-shared（「專案管理」→「新增專案」時在「GPU 群組」選，操作見三-3）。',
    '「測試工作」會實際占用 GPU 區塊（本例每件 180 秒）；若有訓練正在使用同一個池，測試工作會依號碼牌排在後面。',
  ]);
  await ensureProject(p, PRJ_EXCL, 'gpu-exclusive', '示範專案：獨占 GPU');
  await ensureProject(p, PRJ_SHARED, 'gpu-shared', '示範專案：共享 GPU');
  await p.goto('/admin');
  await p.waitForLoadState('networkidle').catch(() => undefined);
  s.section('說明', [
    'GPU 依契約附件冊第 5 節「C-01 補充：GPU 群組配置」：共 3 張，獨占池 2 張、共享池 1 張。目前甲方環境安裝 1 張（NVIDIA RTX PRO 6000 Blackwell），以「驗收模式」切成 3 個區塊：獨佔池 2 塊（各 24 GB）、共享池 1 塊（其餘，扣除常駐服務 LLM、自動影像標注的保留後給排程工作）。同一張卡上的區塊不是硬體隔離，運算會互相影響。',
    `依附件冊 A-02-3，本節送出獨佔 1 件、共享 2 件，3 件都執行到完成。示範用「測試工作」：只占用 GPU 區塊、不做計算，執行 ${RUN_SEC} 秒後結束；實際訓練走同一個佇列與群組（訓練操作見六）。`,
  ].join('\n\n'));

  await s.step('按左側選單「GPU／CPU 伺服器管理」', sideNav(p).getByRole('link', { name: 'GPU／CPU 伺服器管理', exact: true }), 'click');
  const tabs = p.getByRole('navigation', { name: 'GPU／CPU 伺服器管理分頁' });
  await s.step('按「GPU 群組」分頁', tabs.getByRole('link', { name: 'GPU 群組', exact: true }), 'click');
  const groups = p.getByRole('table', { name: 'GPU 群組列表' });
  await expect(groups.getByRole('rowheader', { name: 'gpu-shared', exact: true })).toBeVisible();
  await s.step('gpu-exclusive 屬獨佔池、gpu-shared 屬共享池', groups, undefined, {
    zoom: false,
    detail: '專案綁哪個群組，送出的工作就進哪個池：獨佔池的工作用獨佔區塊，共享池的工作用共享區塊。',
  });
  await s.step('按「GPU 容量與區塊」分頁', tabs.getByRole('link', { name: 'GPU 容量與區塊' }), 'click');
  const blocks = p.getByRole('table', { name: '區塊' });
  await expect(blocks).toBeVisible();
  const exLimit = flat(await p.getByTestId('exclusive-limit').innerText());
  const shLimit = flat(await p.getByTestId('shared-limit').innerText());
  const tmo = flat(await p.getByTestId('current-timeout').innerText());
  const conc = flat(await p.getByTestId('current-concurrent').innerText());
  console.log(`[P02-04] 工作執行時限 ${tmo}；共享池同時執行數上限 ${conc}`);
  await s.step('「區塊」表列出每個區塊所在的卡、指派到的池、大小與任務上限', blocks, undefined, {
    zoom: false,
    detail: `兩個池的上限：獨佔池「${exLimit}」；共享池「${shLimit}」。下方「其他設定」：共享池同時執行數上限 ${conc}、工作執行時限 ${tmo}。本步只查看，未修改設定。`,
  });

  await s.step('按「測試工作」分頁', tabs.getByRole('link', { name: '測試工作' }), 'click', {
    detail: '「測試工作」送出只占用 GPU 區塊、不做計算的示範工作，執行指定秒數後結束。送出後畫面顯示號碼牌（#N）。「目前第 N 位」依送出當下仍在等候的件數而定，前一件已開始執行時顯示第 1 位。',
  });
  const picker = p.locator('#jobs-project');
  const jform = p.getByRole('form', { name: '送出工作' });
  let sentText = '';
  const lastSent = async (queue: string, not?: string) => {
    let id = '';
    await expect(async () => {
      const all = await p.getByRole('status').filter({ hasText: new RegExp(`已送出工作 \\d+，進入佇列 ${queue}`) }).allInnerTexts();
      const ids = all.map((t) => /已送出工作 (\d+)/.exec(t)?.[1] ?? '').filter((x) => x && x !== not);
      expect(ids.length).toBeGreaterThan(0);
      id = ids[ids.length - 1];
      sentText = flat(all.find((t) => t.includes(`已送出工作 ${id}，`)) ?? '');
    }).toPass({ timeout: 20_000 });
    return id;
  };
  await selectStep(s, `「送出到專案」選 ${PRJ_EXCL}`, picker, { label: PRJ_EXCL });
  await selectStep(s, '「工作種類」選 訓練（GPU）', jform.getByLabel('工作種類'), { label: '訓練（GPU）' });
  await fillStep(s, `「執行秒數」輸入 ${RUN_SEC}`, jform.getByLabel('執行秒數（1–3600）'), String(RUN_SEC));
  await s.step('按「送出工作」（獨佔第 1 件）', jform.getByRole('button', { name: '送出工作' }), 'click');
  const jE = await lastSent('gpu-exclusive');
  await s.note(`右上角顯示已送出、號碼牌 ${/#\d+/.exec(sentText)?.[0] ?? ''}`, { detail: `提示全文「${sentText}」。` });
  await p.waitForTimeout(1500);

  await selectStep(s, `「送出到專案」改選 ${PRJ_SHARED}`, picker, { label: PRJ_SHARED });
  await expect(p.getByText(`專案「${PRJ_SHARED}」的排程工作`)).toBeVisible();
  await expect(jform.getByLabel('執行秒數（1–3600）')).toHaveValue(String(RUN_SEC));
  await s.step('其他欄位不變，按「送出工作」（共享第 1 件）', jform.getByRole('button', { name: '送出工作' }), 'click');
  const jS1 = await lastSent('gpu-shared');
  await s.note(`右上角顯示已送出、號碼牌 ${/#\d+/.exec(sentText)?.[0] ?? ''}`, { detail: `提示全文「${sentText}」。` });
  await p.waitForTimeout(1500);
  await s.step('再按一次「送出工作」（共享第 2 件）', jform.getByRole('button', { name: '送出工作' }), 'click');
  const jS2 = await lastSent('gpu-shared', jS1);
  await s.note(`右上角顯示已送出、號碼牌 ${/#\d+/.exec(sentText)?.[0] ?? ''}`, { detail: `提示全文「${sentText}」。` });
  console.log(`[P02-04] 工作：獨占 ${jE}、共享 ${jS1}、${jS2}`);

  // 共享兩件：一件執行、一件等待
  const jobs = p.getByRole('table', { name: '工作列表' });
  const rowsOf = (...ids: string[]) => jobs.locator('tbody tr').filter({ has: p.getByRole('rowheader', { name: new RegExp(`^(${ids.join('|')})$`) }) });
  await s.wait(`等共享第 1 件（工作 ${jS1}）開始執行`, () =>
    expect(async () => {
      await p.getByRole('button', { name: '重新整理' }).last().click();
      expect(await jobStatus(p, jS1)).toBe('執行中');
    }).toPass({ timeout: 8 * 60_000, intervals: [3000] }), { manual: false });
  const st2 = await jobStatus(p, jS2);
  console.log(`[P02-04] 共享：${jS1} 執行中、${jS2} ${st2}`);
  await jobs.evaluate((e) => e.scrollIntoView({ block: 'center' }));
  await s.step(`「工作列表」：工作 ${jS1}「執行中」、工作 ${jS2}「${st2}」`, rowsOf(jS1, jS2), undefined, {
    zoom: false,
    detail: st2 === '等待中'
      ? '第 1 件執行時，第 2 件在佇列中「等待中」（「訊息」欄顯示等待原因），共享池的 VRAM 或同時執行數夠了才開始執行。'
      : `共享池依 VRAM 放行：兩件的 VRAM 合計在共享池任務上限內、也未超過同時執行數上限，所以第 2 件也「${st2}」。`,
  });

  // GPU Dashboard
  await s.step('按「GPU Dashboard」分頁', tabs.getByRole('link', { name: 'GPU Dashboard' }), 'click');
  const running = p.getByRole('table', { name: '執行中的 GPU 工作' });
  await s.wait(`等獨佔工作 ${jE} 與共享工作 ${jS1} 都在執行`, () =>
    expect(async () => {
      await p.getByRole('button', { name: '重新整理' }).first().click();
      // 只有本節的工作在執行（別組同時送的測試工作會讓畫面與說明對不上）
      const ids = await running.locator('tbody tr').evaluateAll((rs) => rs.map((r) => (r.children[5] as HTMLElement)?.innerText.trim()));
      expect(ids).toEqual(expect.arrayContaining([jE, jS1]));
      expect(ids.every((x) => [jE, jS1, jS2].includes(x))).toBeTruthy();
    }).toPass({ timeout: 8 * 60_000, intervals: [3000] }), { manual: false });
  await p.waitForTimeout(1500);
  const share = p.getByLabel('GPU 實體卡與區塊', { exact: true });
  const shareText = flat(await share.innerText());
  console.log(`[P02-04] GPU 實體卡與區塊：${shareText}`);
  const card = p.getByRole('list', { name: 'GPU Dashboard' }).locator(':scope > li').first();
  console.log(`[P02-04] 卡片：${flat(await card.innerText())}`);
  const cTitle = flat(await card.locator('.sch-gpu__title').innerText());
  const cNode = flat(await card.locator('.sch-gpu__node').innerText());
  const cBlocks = (await card.locator('li[data-block]').allInnerTexts()).map(flat).join('；');
  console.log(`[P02-04] 區塊：${cBlocks}`);
  await s.step('GPU 卡片：各區塊與正在使用的排程工作', card, undefined, {
    zoom: false,
    detail: `卡片標題「${cTitle}」（卡號與型號），下一行「${cNode}」。上方摘要「${shareText}」。各區塊：${cBlocks}。獨佔工作 ${jE} 用一個獨佔區塊；共享工作在共享區塊，顯示的是工作宣告的 VRAM（不是實際使用率），常駐服務（LLM、自動影像標注）的保留固定從共享區塊扣除。`,
  });
  await running.evaluate((e) => e.scrollIntoView({ block: 'center' }));
  const grpCells = (await running.locator('tbody tr').evaluateAll((rs) => rs.map((r) => (r.children[8] as HTMLElement)?.innerText.trim()))).join('、');
  console.log(`[P02-04] 群組／佇列：${grpCells}`);
  await s.step('「執行中的 GPU 工作」列出工作與使用的區塊', running, undefined, {
    zoom: false,
    detail: `每列有專案、Job ID、區塊、宣告的 VRAM；「群組／佇列」欄顯示每件工作所屬的 GPU 群組與排程佇列（${grpCells}）。`,
  });
  await s.step('按「佇列排程」分頁', tabs.getByRole('link', { name: '佇列排程' }), 'click');
  const qShared = p.getByRole('table', { name: '佇列 gpu-shared' });
  await expect(qShared).toBeVisible();
  const qsText = flat(await qShared.innerText());
  // 佇列裡不可有別組的工作
  const qIds = [...qsText.matchAll(/(?:執行中|第 \d+ 位) (\d+) /g)].map((m) => m[1]);
  const shRun = [...qsText.matchAll(/執行中 (\d+) /g)].length;
  if (qIds.some((x) => ![jS1, jS2].includes(x))) throw new Error(`gpu-shared 佇列有別的工作：${qIds.join(',')}，請等別組結束後重拍`);
  console.log(`[P02-04] 佇列 gpu-shared：${qsText}`);
  const qEx = p.getByRole('table', { name: '佇列 gpu-exclusive' });
  if (await qEx.count()) console.log(`[P02-04] 佇列 gpu-exclusive：${flat(await qEx.innerText())}`);
  await s.note(`「佇列排程」：獨佔 1 件、共享 ${shRun} 件執行中`, {
    detail: `gpu-exclusive 1 件執行中；gpu-shared ${shRun} 件執行中${shRun < 2 ? `、${2 - shRun} 件等待中` : ''}。` + '每個池各自發號碼牌（#N），嚴格照號碼放行；執行中的工作固定在佇列前面。池標題下一行是容量：獨佔池顯示區塊數，共享池顯示 VRAM 上限、使用中、常駐保留、剩餘與同時執行數。',
  });

  // 等三件都完成
  await s.step('按「測試工作」分頁', tabs.getByRole('link', { name: '測試工作' }), 'click');
  await picker.selectOption({ label: PRJ_SHARED });
  await expect(p.getByText(`專案「${PRJ_SHARED}」的排程工作`)).toBeVisible();
  await s.wait(`等共享第 2 件（工作 ${jS2}）執行完成`, () =>
    expect(async () => {
      await p.getByRole('button', { name: '重新整理' }).last().click();
      expect(await jobStatus(p, jS1)).toBe('已完成');
      expect(await jobStatus(p, jS2)).toBe('已完成');
    }).toPass({ timeout: 12 * 60_000, intervals: [5000] }), { manual: false });
  await jobs.evaluate((e) => e.scrollIntoView({ block: 'center' }));
  console.log(`[P02-04] 共享完成：${(await rowsOf(jS1, jS2).allInnerTexts()).map(flat).join(' / ')}`);
  await s.step(`${PRJ_SHARED}：工作 ${jS1}、${jS2} 都「已完成」`, rowsOf(jS1, jS2), undefined, {
    zoom: false,
    detail: st2 === '等待中'
      ? `工作 ${jS2} 的開始時間在工作 ${jS1} 結束之後：共享池資源不夠時依號碼牌等待（等待中 → 執行中 → 已完成）。`
      : `兩件在共享區塊上同時執行（共享池依 VRAM 與同時執行數上限放行），都執行完成。`,
  });
  await selectStep(s, `「送出到專案」改選 ${PRJ_EXCL}`, picker, { label: PRJ_EXCL });
  await expect(p.getByText(`專案「${PRJ_EXCL}」的排程工作`)).toBeVisible();
  await expect(async () => {
    await p.getByRole('button', { name: '重新整理' }).last().click();
    expect(await jobStatus(p, jE)).toBe('已完成');
  }).toPass({ timeout: 5 * 60_000, intervals: [3000] });
  const rowE = rowsOf(jE);
  console.log(`[P02-04] 獨占完成：${flat(await rowE.innerText())}`);
  await jobs.evaluate((e) => e.scrollIntoView({ block: 'center' }));
  await s.step(`${PRJ_EXCL}：工作 ${jE}「已完成」`, rowE, undefined, {
    zoom: false,
    detail: `獨佔 1 件、共享 2 件，3 件都執行完成（工作 ${jE}、${jS1}、${jS2}）。`,
  });
  await s.finish();
});
