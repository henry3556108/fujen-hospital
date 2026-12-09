import { execSync } from 'node:child_process';
import { expect, test } from '@playwright/test';
import { sideNav } from '../e2e-acceptance/helpers';
import { psql, submitJob } from '../e2e-acceptance/ops';
import { startScenario } from './kit';
import { adminApi } from './ops-common';

// G2 管算力與排隊（admin01）：節點（3 張 GPU）→ GPU 群組（共享 gpu-shared、獨占 gpu-exclusive；新增並刪除一個示範群組）
// → 新增兩個示範專案分別綁既有的獨占、共享群組 → 用「測試工作」同時送出獨占 2 件＋共享 2 件＋多 1 件 → GPU Dashboard 看每件工作
// 在哪張卡、哪個時間片 → 佇列排程看「第 N 位」→ 前面完成後自動開始 → 共享排程設定（只看不改）。
// 正式機是方案 C（GPU0 切 4 份給共享池，其中 Ollama、MONAI Label 常駐占 2 份；GPU1／2 整張給獨占池）。
// GPU 群組的新增／刪除、專案綁群組只寫平台資料庫（api/app/scheduling/service.py），不動 Kueue 配額、節點 capacity 或 device plugin；
// 「儲存共享排程設定」會改節點 capacity 與 gpu-shared 配額，所以絕不按。群組 gpu-shared、gpu-exclusive 不編輯、不刪除。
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
      '- 本平台有 3 張 NVIDIA RTX PRO 6000 Blackwell：GPU 0 切成 4 份給共享池（gpu-shared），其中 2 份固定給大型語言模型與 MONAI Label 常駐使用，訓練工作可用 2 份；GPU 1、GPU 2 整張給獨占池（gpu-exclusive），一件工作用一整張卡。',
      `- 本節新增示範專案「${EXCL}」（綁 gpu-exclusive）與「${SHARED}」（綁 gpu-shared），用「測試工作」送出 5 件 GPU 工作觀察分配與排隊，每件約 ${RUN_SEC / 60} 分鐘。`,
      '- 調整排隊順序或共享排程設定前，先和相關研究人員確認；執行中的工作不會被中斷。',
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
  await s.step('摘要顯示節點數、實體 GPU 與可排程份數', p.getByRole('list', { name: '叢集摘要' }), undefined, {
    zoom: false,
    detail: '「實體 GPU」3 張即 3 張 RTX PRO 6000 Blackwell。「可排程 GPU 份數」6 份＝GPU 0 切成的 4 份時間片＋GPU 1、GPU 2 各 1 整張。',
  });
  await s.step('「叢集節點」列出伺服器、實體 GPU 與狀態', p.getByRole('table', { name: '叢集節點列表' }), undefined, {
    zoom: false,
    detail: '「節點池」列出這台伺服器上的 GPU 池：gpu-shared（GPU 共享）與 gpu-exclusive（GPU 獨占）。節點清單直接讀取叢集，新伺服器加入叢集後會自動出現，不需另外設定。狀態顯示「就緒」才會接工作。',
  });

  // GPU 群組
  await s.step('按「GPU 群組」分頁', tabs.getByRole('link', { name: 'GPU 群組' }), 'click');
  const groups = p.getByRole('table', { name: 'GPU 群組列表' });
  await expect(groups.getByRole('rowheader', { name: 'gpu-shared', exact: true })).toBeVisible();
  await s.step('gpu-exclusive：獨占模式，2 張卡', groups.getByRole('row', { name: /^gpu-exclusive / }), undefined, {
    detail: 'GPU 1、GPU 2 屬於獨占池，一件工作使用一整張卡，最多同時 2 件。',
  });
  await s.step('gpu-shared：共享（時間片）模式，1 張卡', groups.getByRole('row', { name: /^gpu-shared / }), undefined, {
    detail: 'GPU 0 屬於共享池，切成 4 份時間片讓多件工作輪流使用；其中 2 份給常駐服務，訓練工作同時最多 2 件。這兩個群組是平台的基本設定，請不要編輯或刪除。',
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
  await s.step('再多送 1 件，超過共享池可用份數', list, undefined, {
    zoom: false,
    detail: `共享池訓練工作同時最多 2 件，第 3 件（工作 ${sh3.id}）會在佇列等待。工作列表列出狀態、GPU 群組、佇列與開始時間。`,
  });
  expect(sh1.queue).toBe('gpu-shared');

  // GPU Dashboard：每件工作在哪張卡、哪個時間片
  await tabs.getByRole('link', { name: 'GPU Dashboard' }).click();
  const running = p.getByRole('table', { name: '執行中的 GPU 工作' });
  await s.wait('等工作開始執行（約 10～30 秒）', () =>
    expect(async () => {
      await p.getByRole('button', { name: '重新整理' }).click();
      await expect(running.getByRole('cell', { name: EXCL, exact: true })).toHaveCount(2, { timeout: 3000 });
      expect(await running.locator('tbody tr').count()).toBeGreaterThanOrEqual(4);
    }).toPass({ timeout: 180_000, intervals: [5000] }),
  );
  await s.step('「GPU Dashboard」三張卡都在使用中', board, undefined, {
    zoom: false,
    detail: '每張卡片列出時間片與正在執行的工作（工作編號與使用者）。共享池的工作排在 GPU 0 的時間片上；獨占池的工作各占 GPU 1、GPU 2 一整張。GPU 0 卡片前 2 份標「常駐服務（LLM、自動影像標注）」，是大型語言模型與 MONAI Label 固定占用的份數，訓練工作排在第 3、4 份。',
  });
  await s.step('下方表格列出每件工作所在的 GPU 編號與時間片', running, undefined, {
    zoom: false,
    detail: '每列顯示節點、GPU 編號、時間片、專案、Project ID、Job ID、Training ID、使用者與 Kubernetes Job 名稱。同時間若有研究人員的訓練在跑，也會一起列出，以畫面為準。',
  });

  // 佇列排程：第 N 位
  await s.step('按「佇列排程」分頁', tabs.getByRole('link', { name: '佇列排程' }), 'click');
  const sharedQ = p.getByRole('region', { name: 'GPU 共享池（gpu-shared）' });
  await expect(sharedQ).toContainText(/第 \d+ 位/);
  await s.step('共享池佇列：超過容量的工作顯示「第 N 位」等待', sharedQ, undefined, {
    detail: '等待中的工作右側有 ↑、↓ 可調整先後，調好後按該佇列的「套用順序」；按「暫存」可先移出佇列，之後「恢復排隊」會排到最後。執行中的工作不能移動。',
  });
  await s.step('獨占池佇列：2 件執行中', p.getByRole('region', { name: 'GPU 獨占池（gpu-exclusive）' }), undefined, { zoom: false });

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

  // 共享排程設定（只看不改）
  await s.step('按「共享排程設定」分頁', tabs.getByRole('link', { name: '共享排程設定' }), 'click');
  await expect(p.getByRole('region', { name: '目前設定' })).toBeVisible();
  await s.step('「目前設定」列出時間片份數與工作時限', p.getByRole('region', { name: '目前設定' }), undefined, {
    detail: '「時間片份數」是一張共享 GPU 切成的份數；「工作時限」是共享池單一工作最多可執行的分鐘數，超過會被結束並標為失敗。獨占池不受影響。',
  });
  await s.step('修改時在「共享排程設定」填寫後按「儲存設定」', p.getByRole('form', { name: '修改共享排程設定' }), undefined, {
    detail: '儲存後會重新設定共享 GPU 的份數與佇列配額，共享池的工作都會受影響，必須與資訊室確認後再改。本節只示範查看，不儲存。',
  });

  s.section(
    '完成後的樣子',
    `「GPU 群組」列出共享（gpu-shared）與獨占（gpu-exclusive）群組，「專案列表」顯示每個專案綁的群組。送出的工作依專案的群組進入佇列：獨占池同時 2 件、各占一張卡；共享池同時 2 件、輪流使用 GPU 0；超過時在「佇列排程」顯示「第 N 位」，前面完成後自動開始。「GPU Dashboard」隨時可看哪張卡、哪個時間片正被哪個專案、哪個人使用。示範專案「${EXCL}」「${SHARED}」可保留供下次示範，叢集的 GPU 份數與佇列配額維持不變。`,
  );
  s.section(
    '常見問題',
    [
      '- 工作一直「等待中」：到「佇列排程」看前面還有幾件；共享池同時最多 2 件訓練、獨占池最多 2 件。也可確認專案綁的群組是否正確。',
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
