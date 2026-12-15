import { execSync } from 'node:child_process';
import { expect, test } from '@playwright/test';
import { sideNav } from '../e2e-acceptance/helpers';
import { psql, submitJob } from '../e2e-acceptance/ops';
import { startScenario } from './kit';
import { adminApi } from './ops-common';

// G2 管算力與排隊（admin01）：節點（3 張 GPU）→ GPU 群組（共享 gpu-shared、獨占 gpu-exclusive；新增並刪除一個示範群組）
// → 新增兩個示範專案分別綁既有的獨占、共享群組 → 用「測試工作」同時送出獨占 2 件＋共享 2 件＋多 1 件 → GPU Dashboard 看每件工作
// 在哪張卡、哪個區塊 → 佇列排程看號碼牌與「第 N 位」→ 前面完成後自動開始 → GPU 容量與區塊（只看不改）。
// 2026-12-15 起以「區塊」分配 GPU（docs/specs/gpu-ticket-vram.md）：正式三卡＝GPU 0 一塊共享（扣常駐服務 Ollama、MONAI Label 的保留）、
// GPU 1、2 各一塊獨佔；目前只有 1 張卡時是驗收模式（GPU 0 切獨佔 2 塊＋共享 1 塊）。說明文字以畫面讀到的數字為準。
// GPU 群組的新增／刪除、專案綁群組只寫平台資料庫（api/app/scheduling/service.py），不動 Kueue 配額、節點 capacity 或 device plugin；
// 「GPU 容量與區塊」的「儲存設定」會改節點自訂資源與佇列配額，所以絕不按。群組 gpu-shared、gpu-exclusive 不編輯、不刪除。
// 跑前後比對節點 capacity 與 ClusterQueue nominalQuota，有變就讓測試失敗。
const GROUP = '手冊-示範群組';
const EXCL = '手冊-獨占GPU';
const SHARED = '手冊-共享GPU';
const RUN_SEC = 240; // 每件測試工作執行秒數（夠截圖即可）

function clusterSnapshot(): string {
  const sh = (c: string) => execSync(c, { encoding: 'utf8', shell: '/bin/bash' }).trim();
  return [
    sh(`kubectl get node maies -o jsonpath='{.status.capacity}'`),
    sh(`kubectl get clusterqueue -o jsonpath='{range .items[*]}{.metadata.name}={.spec.resourceGroups}{"\\n"}{end}'`),
  ].join('\n');
}

test('G2 管算力與排隊', async ({ browser }) => {
  test.setTimeout(20 * 60_000);
  const before = clusterSnapshot();
  const s = await startScenario(browser, { id: 'G2', title: '管算力與排隊', role: 'admin01', manual: '01-系統管理者' });
  const p = s.page;
  // 鏡頭外：清掉上一輪的示範群組與示範專案（刪專案會一併取消它還在排隊或執行的測試工作，只動「手冊-」資料）
  psql(`delete from gpu_groups where name='${GROUP}' and not exists (select 1 from projects where gpu_group='${GROUP}')`);
  for (const name of [EXCL, SHARED]) {
    const id = psql(`select id from projects where name='${name}'`);
    if (id) {
      const r = await adminApi(p, 'DELETE', `/api/admin/projects/${id}`);
      if (r.status >= 300) throw new Error(`刪除上一輪的 ${name} 失敗：HTTP ${r.status}`);
    }
  }

  s.section(
    '目的',
    '掌握平台有幾張 GPU、各自屬於哪個 GPU 池；把專案綁到共享或獨占的 GPU 群組；看每張卡正被哪個專案、哪件工作使用，以及工作超過容量時如何排隊。',
  );
  s.section(
    '開始前準備',
    [
      '- 使用系統管理者帳號登入。',
      '- 平台以「區塊」分配 GPU：每個區塊＝所在實體卡＋大小＋池（獨佔或共享）。獨佔池（gpu-exclusive）的區塊一次只給一件工作，一件工作可申請多塊；共享池（gpu-shared）的區塊由多件工作共用，依 VRAM 需求與同時執行數上限放行，大型語言模型與 MONAI Label 常駐服務的保留從共享區塊扣除。各池的區塊與上限見「GPU 容量與區塊」分頁。',
      `- 本節新增示範專案「${EXCL}」（綁 gpu-exclusive）與「${SHARED}」（綁 gpu-shared），用「測試工作」送出 5 件 GPU 工作觀察分配與排隊，每件約 ${RUN_SEC / 60} 分鐘。`,
      '- 調整排隊順序或 GPU 容量與區塊前，先和相關研究人員確認；執行中的工作不會被中斷。',
    ].join('\n'),
  );

  await p.goto('/admin');
  await p.waitForLoadState('networkidle').catch(() => undefined);
  await s.step('按左側選單的「GPU／CPU 伺服器管理」', sideNav(p).getByRole('link', { name: 'GPU／CPU 伺服器管理', exact: true }), 'click');
  const tabs = p.getByRole('navigation', { name: 'GPU／CPU 伺服器管理分頁' });
  const board = p.getByRole('list', { name: 'GPU Dashboard' });
  await expect(board).toBeVisible();

  // 節點：3 張實體 GPU
  await s.step('按「節點」分頁', tabs.getByRole('link', { name: '節點', exact: true }), 'click');
  await expect(p.getByRole('table', { name: '叢集節點列表' })).toBeVisible();
  const tiles = (await p.getByRole('list', { name: '叢集摘要' }).locator(':scope > li').allInnerTexts()).map((t) => t.replace(/\s+/g, ' ').trim());
  await s.step('摘要顯示節點數、實體 GPU 與 GPU 區塊', p.getByRole('list', { name: '叢集摘要' }), undefined, {
    zoom: false,
    detail: `畫面數字：${tiles.join('、')}。「實體 GPU」是實體卡張數（RTX PRO 6000 Blackwell）；「GPU 區塊」是這些卡切成的區塊數，區塊不算成卡。「獨佔區塊使用中」「共享池 VRAM 使用中」是目前排程工作占用的量。`,
  });
  await s.step('「叢集節點」列出伺服器、實體 GPU 與狀態', p.getByRole('table', { name: '叢集節點列表' }), undefined, {
    zoom: false,
    detail: '「節點池」依這台伺服器上各區塊的池列出 gpu-exclusive（GPU 獨占）與 gpu-shared（GPU 共享），下方註明每張卡的區塊（例「GPU 0：區塊 1、2 獨佔，區塊 3 共享」）。節點清單直接讀取叢集，新伺服器加入叢集後會自動出現，不需另外設定。狀態顯示「就緒」才會接工作。',
  });

  // GPU 群組
  await s.step('按「GPU 群組」分頁', tabs.getByRole('link', { name: 'GPU 群組' }), 'click');
  const groups = p.getByRole('table', { name: 'GPU 群組列表' });
  await expect(groups.getByRole('rowheader', { name: 'gpu-shared', exact: true })).toBeVisible();
  await s.step('gpu-exclusive：獨占池', groups.getByRole('row', { name: /^gpu-exclusive / }), undefined, {
    detail: '綁這個群組的專案，工作進獨占池：一件工作獨用獨佔區塊（可申請多塊），區塊都在用時依號碼牌排隊。',
  });
  await s.step('gpu-shared：共享池', groups.getByRole('row', { name: /^gpu-shared / }), undefined, {
    detail: '綁這個群組的專案，工作進共享池：多件工作共用共享區塊，依 VRAM 需求與同時執行數上限放行。這兩個群組是平台的基本設定，請不要編輯或刪除。',
  });

  // 新增、刪除示範群組（只寫平台資料庫）
  const form = p.getByRole('form', { name: '新增 GPU 群組' });
  await s.step(`要新增群組時，在右側「群組名稱」輸入名稱，例如 ${GROUP}`, form.getByLabel('群組名稱（必填）'), { fill: GROUP });
  await s.step('「GPU 池」選擇共享池或獨占池', form.getByLabel('GPU 池'), { select: 'gpu-shared' }, {
    detail: '模式跟著 GPU 池自動決定：獨占池為「獨占」，共享池為「共享（時間片）」。',
  });
  await s.step('填「GPU 數量」後按「新增群組」', form.getByRole('button', { name: '新增群組' }), 'click', {
    detail: 'GPU 數量是平台內的分配紀錄，不會改變伺服器上的實際 GPU。',
  });
  await expect(p.getByText(`已新增 GPU 群組「${GROUP}」`)).toBeVisible();
  await s.step('清單出現新群組', groups.getByRole('row', { name: new RegExp(GROUP) }), undefined, { zoom: false });
  await s.step('不需要的群組按「刪除」', p.getByRole('button', { name: `刪除 ${GROUP}`, exact: true }), 'click');
  const dlg = p.getByRole('dialog');
  await expect(dlg).toContainText(`確定要刪除 GPU 群組「${GROUP}」嗎？`);
  await s.step('確認後按「確認刪除」', dlg.getByRole('button', { name: '確認刪除' }), 'click', {
    detail: '仍有專案綁定這個群組時無法刪除，要先把專案改綁其他群組或「不綁定」。',
  });
  await expect(p.getByText(`已刪除 GPU 群組「${GROUP}」`)).toBeVisible();

  // 專案綁群組
  await s.step('按左側選單的「專案管理」', sideNav(p).getByRole('link', { name: '專案管理', exact: true }), 'click');
  const projects = p.getByRole('table', { name: '專案列表' });
  await s.step('「專案列表」的「GPU 群組」欄顯示各專案綁定的群組', projects, undefined, {
    zoom: false,
    detail: '專案的訓練工作會進入所綁群組所在池的佇列；顯示「未綁定」表示這個專案沒有指定 GPU 群組。',
  });
  const pform = p.getByRole('form', { name: '新增專案' });
  await s.step(`在右側「新增專案」的「專案名稱」輸入 ${EXCL}`, pform.getByLabel('專案名稱（必填）'), { fill: EXCL });
  await pform.getByLabel('說明').fill('操作手冊示範：獨占 GPU');
  await s.step('「GPU 群組」選擇 gpu-exclusive（獨占，2 張）', pform.getByLabel('GPU 群組'), { select: 'gpu-exclusive' });
  await s.step('按「新增專案」', pform.getByRole('button', { name: '新增專案' }), 'click');
  await expect(p.getByText(`已新增專案「${EXCL}」`)).toBeVisible();
  await s.step(`再新增 ${SHARED}，「GPU 群組」選擇 gpu-shared（共享，1 張）`, pform.getByLabel('專案名稱（必填）'), { fill: SHARED });
  await pform.getByLabel('說明').fill('操作手冊示範：共享 GPU');
  await pform.getByLabel('GPU 群組').selectOption('gpu-shared');
  await pform.getByRole('button', { name: '新增專案' }).click();
  await expect(p.getByText(`已新增專案「${SHARED}」`)).toBeVisible();
  await s.step('兩個專案分別綁定獨占與共享群組', projects, undefined, {
    zoom: false,
    detail: '已建立的專案要改群組時，按專案名稱進入「基本資料與 GPU 群組」修改後按「儲存」。',
  });

  // 送出測試工作：獨占 2、共享 2＋1
  await p.reload(); // 讓專案選單載入新專案（鏡頭外）
  await sideNav(p).getByRole('link', { name: 'GPU／CPU 伺服器管理', exact: true }).click();
  await s.step('回「GPU／CPU 伺服器管理」按「測試工作」分頁', tabs.getByRole('link', { name: '測試工作' }), 'click', {
    detail: '「測試工作」用來確認排程是否正常：送出只占用 GPU、不做計算的示範工作，執行指定秒數後結束。會實際占用 GPU，請在離峰時間使用。',
  });
  const picker = p.locator('#jobs-project');
  await s.step(`「送出到專案」選擇 ${EXCL}`, picker, { select: { label: EXCL } });
  const jform = p.getByRole('form', { name: '送出工作' });
  await s.step('「工作種類」選擇 訓練（GPU）', jform.getByLabel('工作種類'), { select: { label: '訓練（GPU）' } });
  await s.step(`「執行秒數」輸入 ${RUN_SEC}`, jform.getByLabel('執行秒數（1–3600）'), { fill: String(RUN_SEC) });
  await s.step('按「送出工作」', jform.getByRole('button', { name: '送出工作' }), 'click');
  await expect(p.getByRole('status').filter({ hasText: /已送出工作 \d+，進入佇列 gpu-exclusive/ })).toBeVisible();
  await p.waitForTimeout(2000);
  const ex2 = await submitJob(p, { seconds: RUN_SEC });
  await s.step('同樣再送 1 件，獨占池 2 張卡都被占用', p.getByRole('status').filter({ hasText: /已送出工作/ }), undefined, {
    detail: `畫面顯示「已送出工作 ${ex2.id}，進入佇列 gpu-exclusive」。`,
  });
  await s.step(`改選 ${SHARED}，同樣送出 2 件`, picker, { select: { label: SHARED } });
  await expect(p.getByText(`專案「${SHARED}」的排程工作`)).toBeVisible();
  // 每件之間稍等，避免前一個請求還沒回來就再按（曾出現請求被瀏覽器中止、畫面顯示「連線失敗」但工作已建立）
  const pause = () => p.waitForTimeout(2000);
  await pause();
  const sh1 = await submitJob(p, { seconds: RUN_SEC });
  await pause();
  const sh2 = await submitJob(p, { seconds: RUN_SEC });
  await pause();
  const sh3 = await submitJob(p, { seconds: 60 });
  const list = p.getByRole('table', { name: '工作列表' });
  await s.step('再多送 1 件', list, undefined, {
    zoom: false,
    detail: `工作列表列出號碼牌、狀態、GPU／VRAM（張數 × 每張宣告的 VRAM 與來源）、GPU 群組、佇列與開始時間。共享池依 VRAM 與同時執行數上限放行；放不下的工作（例如第 3 件，工作 ${sh3.id}）在佇列等待，「訊息」欄寫等待原因。`,
  });
  expect(sh1.queue).toBe('gpu-shared');

  // GPU Dashboard：每件工作在哪張卡、哪個區塊
  await tabs.getByRole('link', { name: 'GPU Dashboard' }).click();
  const running = p.getByRole('table', { name: '執行中的 GPU 工作' });
  await s.wait('等工作開始執行（約 10～30 秒）', () =>
    expect(async () => {
      await p.getByRole('button', { name: '重新整理' }).click();
      await expect(running.getByRole('cell', { name: EXCL, exact: true })).toHaveCount(2, { timeout: 3000 });
      await expect(running.getByRole('cell', { name: SHARED, exact: true }).first()).toBeVisible({ timeout: 3000 });
    }).toPass({ timeout: 180_000, intervals: [5000] }),
  );
  const summary = (await p.getByLabel('GPU 實體卡與區塊', { exact: true }).innerText()).replace(/\s+/g, ' ').trim();
  await s.step('「GPU Dashboard」每張實體卡一張卡片，下面列出區塊與正在使用的工作', board, undefined, {
    zoom: false,
    detail: `上方摘要「${summary}」。每張卡片列出它切成的區塊（例「GPU 0・區塊 1（獨佔）」）與正在使用的工作（號碼牌、工作編號、使用者、宣告的 VRAM）。獨占池的工作各用一個獨佔區塊；共享池的工作放在共享區塊，共享區塊另標常駐服務（LLM、自動影像標注）的保留。`,
  });
  await s.step('下方表格列出每件工作所在的 GPU 編號與區塊', running, undefined, {
    zoom: false,
    detail: '每列顯示節點、GPU 編號、區塊、專案、Project ID、Job ID、Training ID、使用者、群組／佇列、宣告的 VRAM 與 Kubernetes Job 名稱。同時間若有研究人員的訓練在跑，也會一起列出，以畫面為準。',
  });

  // 佇列排程：第 N 位
  await s.step('按「佇列排程」分頁', tabs.getByRole('link', { name: '佇列排程' }), 'click');
  const sharedQ = p.getByRole('region', { name: 'GPU 共享池（gpu-shared）' });
  await expect(sharedQ).toBeVisible();
  const waitingShared = /第 \d+ 位/.test(await sharedQ.innerText());
  await s.step(waitingShared ? '共享池佇列：放不下的工作顯示號碼牌、「第 N 位」與等待原因' : '共享池佇列：號碼牌與容量', sharedQ, undefined, {
    detail: '每個池各自發號碼牌（#N），嚴格照號碼放行；池標題下一行是容量（共享池：VRAM 上限、使用中、常駐保留、剩餘與同時執行數）。等待中的工作右側有 ↑、↓ 可調整先後（號碼牌不變），調好後按該佇列的「套用順序」；按「暫存」可先移出佇列，之後「恢復排隊」會排到最後。執行中的工作不能移動。',
  });
  await s.step('獨占池佇列：執行中的工作與區塊用量', p.getByRole('region', { name: 'GPU 獨占池（gpu-exclusive）' }), undefined, { zoom: false });

  // 前面完成後自動開始
  await tabs.getByRole('link', { name: '測試工作' }).click();
  await picker.selectOption({ label: SHARED });
  const row3 = list.locator('tbody tr').filter({ has: p.getByRole('rowheader', { name: String(sh3.id), exact: true }) });
  await s.wait(`前面的工作完成後，第 ${sh3.id} 號工作自動開始（約 ${RUN_SEC / 60} 分鐘）`, () =>
    expect(async () => {
      await p.reload();
      await expect(row3).toHaveAttribute('data-status', /running|succeeded/, { timeout: 3000 });
    }).toPass({ timeout: (2 * RUN_SEC + 240) * 1000, intervals: [10_000] }),
  );
  await s.step('等待中的工作自動變成「執行中」', row3, undefined, {
    zoom: false,
    detail: '不需要手動處理，Kueue 依佇列順序放行；工作列表的「開始時間」記錄實際開始的時間。',
  });

  // GPU 容量與區塊（只看不改）
  await s.step('按「GPU 容量與區塊」分頁', tabs.getByRole('link', { name: 'GPU 容量與區塊' }), 'click');
  const blocks = p.getByRole('table', { name: '區塊' });
  await expect(blocks).toBeVisible();
  await s.step('「區塊」列出每個區塊所在的卡、指派到的池、大小、常駐保留與任務上限', blocks, undefined, {
    detail: '「將 GPU 指派至獨佔池或共享池」在這裡設定。下方「兩個池的上限」寫明獨佔池一件工作最多幾張、每張多少 VRAM，共享池一件最多多少 VRAM、同時最多幾件；「其他設定」有驅動保留、安全緩衝、常駐服務保留與工作執行時限。',
  });
  await s.step('修改時按「編輯設定」，從右側滑出的面板填寫後按「儲存設定」', p.getByRole('button', { name: '編輯設定' }), undefined, {
    detail: '面板會即時試算每個區塊的任務上限；有排隊中的工作會超過新上限時，儲存前先列出並請確認。儲存後會重新設定節點的 GPU 資源與佇列配額，所有 GPU 工作都會受影響，必須與資訊室確認後再改。本節只示範查看，不儲存。',
  });

  s.section(
    '完成後的樣子',
    `「GPU 群組」列出共享（gpu-shared）與獨占（gpu-exclusive）群組，「專案列表」顯示每個專案綁的群組。送出的工作依專案的群組進入佇列並拿號碼牌：獨占池每件用獨佔區塊；共享池依 VRAM 與同時執行數上限共用共享區塊；放不下時在「佇列排程」顯示「第 N 位」與等待原因，前面完成後自動開始。「GPU Dashboard」隨時可看哪張卡、哪個區塊正被哪個專案、哪個人使用。示範專案「${EXCL}」「${SHARED}」可保留供下次示範，叢集的 GPU 區塊設定與佇列配額維持不變。`,
  );
  s.section(
    '常見問題',
    [
      '- 工作一直「等待中」：到「佇列排程」看等待原因（前面還有幾個號碼，或需要幾塊／多少 VRAM、目前可用多少）；各池上限見「GPU 容量與區塊」。也可確認專案綁的群組是否正確。',
      '- 刪除群組時出現「GPU 群組「…」仍綁定專案：…」：先到該專案的「基本資料與 GPU 群組」把「GPU 群組」改成其他群組或「不綁定」再刪除。',
      '- 佇列顯示「這個佇列沒有進行中的工作。」：目前沒有工作在排隊，不需要調整。',
      '- 調整順序後出現「順序已調整，尚未套用。」：要按「套用順序」才會生效；按「還原」放棄調整。「套用順序」只會調整等待中的工作，不會影響正在執行的工作。',
      '- GPU 型號：平台畫面不顯示型號；本平台 3 張皆為 NVIDIA RTX PRO 6000 Blackwell Server Edition。',
      '- 新增伺服器：節點清單直接讀取叢集，新伺服器加入叢集後會自動出現在「節點」分頁，不需另外設定。',
    ].join('\n'),
  );
  const after = clusterSnapshot();
  expect(after, '節點 capacity 或 ClusterQueue 配額在示範前後不同').toBe(before);
  await s.finish();
});
