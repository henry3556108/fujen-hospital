import { expect, test } from '@playwright/test';
import { sideNav } from '../e2e-acceptance/helpers';
import { PRJ_EXCL, PRJ_SHARED } from './acc-common-A';
import { MANUAL, computeTabs, openCompute, submitTestJob } from './acc-common-CR3';
import { startScenario } from './kit';
import { before as beforeStart } from './acc-common-CR6';

// 招標九-3：專案綁定 GPU 群組 → 工作進該群組的佇列與 GPU。鏡頭前在「測試工作」各送一件 90 秒的示範 GPU 工作
// （ZZ素材_A獨占→gpu-exclusive 獨佔區塊、ZZ素材_A共享→gpu-shared 共享池；不是真的訓練），執行中拍佇列與 GPU Dashboard。
test('P09-03 專案依群組使用 GPU', async ({ browser }) => {
  test.setTimeout(8 * 60_000);
  const s = await startScenario(browser, { id: 'P09-03', title: '專案依綁定的 GPU 群組執行工作', role: 'admin01', manual: MANUAL });
  const p = s.page;
  beforeStart(s, { user: 'admin01', admin: true, prep: ['事前準備：兩個示範專案 ZZ素材_A獨占（GPU 群組 gpu-exclusive）、ZZ素材_A共享（GPU 群組 gpu-shared）。沒有時在左側「專案管理」按右上角「新增專案 ＋」，在右側面板「專案名稱」輸入 ZZ素材_A獨占，「GPU 群組」選 gpu-exclusive，按「新增專案」；ZZ素材_A共享 同樣做法，「GPU 群組」選 gpu-shared。專案已存在時，點專案名稱，在「基本資料與 GPU 群組」的「GPU 群組」改選後按「儲存」（見九-6）。', '本節在「測試工作」分頁送出的是示範工作（執行指定秒數後結束，不是真的模型訓練）：獨佔池的工作占 1 個獨佔區塊，共享池的工作依範本預設的 VRAM 放行。'] });
  await p.goto('/admin');
  await p.waitForLoadState('networkidle').catch(() => undefined);
  await s.step('按左側選單「專案管理」', sideNav(p).getByRole('link', { name: '專案管理', exact: true }), 'click');
  const projects = p.getByRole('table', { name: '專案列表' });
  await expect(projects.getByRole('row', { name: new RegExp(PRJ_EXCL) })).toContainText('gpu-exclusive');
  await s.step(`「專案列表」中 ${PRJ_EXCL} 的「GPU 群組」是 gpu-exclusive`, projects.getByRole('row', { name: new RegExp(PRJ_EXCL) }), undefined, { zoom: false, detail: `專案綁定 GPU 群組的方式：新增專案時按「新增專案 ＋」，在右側面板的「GPU 群組」選 gpu-exclusive；已存在的專案點專案名稱，在「基本資料與 GPU 群組」的「GPU 群組」改選後按「儲存」（見九-6）。` });
  await s.step(`${PRJ_SHARED} 的「GPU 群組」是 gpu-shared`, projects.getByRole('row', { name: new RegExp(PRJ_SHARED) }), undefined, { zoom: false, detail: '綁定方式同上一步，「GPU 群組」選 gpu-shared。' });
  await openCompute(s, 'GPU 群組');
  await s.step('兩個群組的 GPU 池、模式、佇列與等級', p.getByRole('table', { name: 'GPU 群組列表' }), undefined, { zoom: false });
  await s.step('按「測試工作」分頁', computeTabs(p).getByRole('link', { name: '測試工作', exact: true }), 'click');
  const d = '示範工作執行 90 秒後結束，不是真的模型訓練。沒有展開「進階設定：GPU 張數與 VRAM 需求」時，用範本預設的 1 張與 VRAM。';
  const a = await submitTestJob(s, PRJ_EXCL, '訓練（GPU）', 90, { detail: d });
  await expect(a.row).toContainText('gpu-exclusive');
  await s.step('新工作的「GPU 群組」「佇列」都是 gpu-exclusive', a.row, undefined, { zoom: false });
  const b = await submitTestJob(s, PRJ_SHARED, '訓練（GPU）', 90, { detail: d });
  await expect(b.row).toContainText('gpu-shared');
  await s.step('新工作的「GPU 群組」「佇列」都是 gpu-shared', b.row, undefined, { zoom: false });
  await s.wait('工作開始執行', () => expect(b.row).toContainText('執行中', { timeout: 300_000 }), { manual: false });
  await s.step('狀態變成「執行中」', b.row, undefined, { zoom: false, detail: '「工作列表」只列「送出到專案」選定專案的工作。' });
  await s.step('按「佇列排程」分頁', computeTabs(p).getByRole('link', { name: '佇列排程' }), 'click');
  await p.waitForLoadState('networkidle').catch(() => undefined);
  await expect(p.getByText(`#${a.id}`).or(p.getByText(String(a.id), { exact: true })).first()).toBeVisible({ timeout: 20_000 }).catch(() => undefined);
  const caps = (await p.locator('.gpu-pool-cap').allInnerTexts().catch(() => [] as string[])).map((x) => x.replace(/\s+/g, ' ').trim());
  const quotas = (await p.locator('.sch-queue__quota').allInnerTexts().catch(() => [] as string[])).map((x) => x.replace(/\s+/g, ' ').trim());
  console.log(`[P09-03] 容量：${caps.join(' ／ ')}；配額用量：${quotas.join(' ／ ')}`);
  await s.note('獨佔池與共享池佇列各列出所屬專案的工作', { detail: `工作 ${a.id} 在 GPU 獨佔池（gpu-exclusive），工作 ${b.id} 在 GPU 共享池（gpu-shared），工作前面的「#N」是該池的號碼牌。佇列標題下方是池的容量：${caps.join('；')}。再下一行「配額用量」是已放行工作占用的 CPU 核心與記憶體／佇列上限；CPU 資料處理（cpu-data）佇列沒有 GPU，只列 CPU 與記憶體。` });
  await s.step('按「GPU Dashboard」分頁', computeTabs(p).getByRole('link', { name: 'GPU Dashboard' }), 'click');
  const running = p.getByRole('table', { name: '執行中的 GPU 工作' });
  await expect(running.getByRole('cell', { name: PRJ_EXCL, exact: true })).toBeVisible({ timeout: 30_000 });
  await expect(running.getByRole('cell', { name: PRJ_SHARED, exact: true })).toBeVisible({ timeout: 30_000 });
  const board = p.getByRole('list', { name: 'GPU Dashboard' });
  await expect(board).toContainText(`排程工作 ${a.id}`);
  await expect(board).toContainText(`排程工作 ${b.id}`);
  const summary = (await p.getByLabel('GPU 實體卡與區塊', { exact: true }).innerText()).replace(/\s+/g, ' ').trim();
  console.log(`[P09-03] ${summary}`);
  const slots = (await board.locator('.sch-slot').allInnerTexts()).map((x) => `「${x.replace(/\s+/g, ' ').trim()}」`).join('');
  console.log(`[P09-03] 區塊：${slots}`);
  await s.step('GPU 卡片：獨佔區塊與共享池各跑一件工作', board, undefined, {
    zoom: false,
    detail: `上方「${summary}」。卡片的區塊依序為${slots}。獨佔池的工作占 1 個獨佔區塊；共享池的工作用共享區塊的 VRAM，常駐服務（LLM、自動影像標注）的保留不經排程佇列。`,
  });
  console.log(`[P09-03] 執行中：${(await running.locator('tbody tr').allInnerTexts()).map((x) => x.replace(/\s+/g, ' ')).join(' ／ ')}`);
  const grp = (id: number) => running.locator('tbody tr').filter({ has: p.getByRole('cell', { name: String(id), exact: true }) }).first().locator('td').nth(8).innerText();
  const ga = (await grp(a.id)).trim();
  const gb = (await grp(b.id)).trim();
  expect(ga).toContain('gpu-exclusive');
  expect(gb).toContain('gpu-shared');
  await s.step('下方表格：兩件工作的區塊、專案、使用者、群組／佇列與 VRAM', running, undefined, {
    zoom: false,
    detail: `「群組／佇列」欄顯示每件工作進入的 GPU 群組與佇列：工作 ${a.id} 為「${ga}」，工作 ${b.id} 為「${gb}」。「區塊」欄是工作用的區塊，「VRAM（宣告）」是工作宣告的 VRAM。驗收模式下兩個池的區塊都在同一張實體卡 GPU 0 上；日後改成三卡模式時，獨佔池的工作會排到獨佔池的卡（GPU 1、2）。`,
  });
  await s.finish();
});
