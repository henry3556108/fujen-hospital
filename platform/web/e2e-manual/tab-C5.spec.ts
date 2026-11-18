import { expect, test, type Page } from '@playwright/test';
import { SIDE, sideNav } from '../e2e-acceptance/helpers';
import { startScenario } from './kit';
import { TAB_PROJECT } from './tab-common';

// C5 時間區間彙總：長格式量測 → 一列一次就診的特徵資料集（ra01，手冊 04-研究助理；影片 2 第 5 段）。
// 資料：synth nursing（40 次就診、長格式護理生命徵象 6 個項目，刻意放了非數字、時間錯誤、對不到就診號各 1 列；
// 長格式量測上傳時不擋這些列，由時間區間彙總略過並列出筆數）。
// 可重跑：同名上傳時鏡頭外選「取代舊的」；彙總出的資料集鏡頭外先刪除。
const DATA = `${process.env.MANUAL_DATA || '/home/manager/fujen-prod/manual/資料'}/synth/nursing`;
const ENC = { file: `${DATA}/encounters.csv`, name: '手冊-就診清單', csv: 'encounters.csv' };
const NUR = { file: `${DATA}/nursing.csv`, name: '手冊-護理生命徵象', csv: 'nursing.csv' };
const OUT = '手冊-就診_入院24小時特徵';

/** 鏡頭外：刪除同名資料集（重跑用） */
async function dropDataset(page: Page, name: string) {
  const list = page.getByRole('table', { name: '資料集列表' });
  const del = list.getByRole('button', { name: `刪除 ${name}`, exact: true });
  if (!(await del.count())) return;
  await del.click();
  await page.getByRole('dialog').getByRole('button', { name: '確認刪除' }).click();
  await expect(del).toHaveCount(0, { timeout: 30_000 });
}

test('C5 時間區間彙總', async ({ browser }) => {
  test.setTimeout(15 * 60_000);
  const s = await startScenario(browser, { id: 'C5', title: '時間區間彙總：把量測紀錄變成特徵', role: 'ra01', manual: '04-研究助理', project: TAB_PROJECT });
  const p = s.page;
  s.section(
    '目的',
    '護理生命徵象、監視器讀數這類資料是「量一次一列」，同一次住院有很多列，不能直接拿來統計或建模。時間區間彙總以入院時間為起點，算出每次就診在各時間區間（例如入院後 24 小時）內的最大、最小、平均、最後一筆，產生「一次就診一列」的新資料集。',
  );
  s.section(
    '開始前準備',
    [
      `- 帳號已加入專案「${TAB_PROJECT}」，角色為研究助理（建立新資料集需要訓練權限）。`,
      '- 兩份 CSV：',
      '  - 起點資料（本節 encounters.csv）：一列一次就診，有就診號與入院時間，可附帶結局（例如是否轉加護病房）。',
      '  - 量測資料（本節 nursing.csv）：一次量測一列，有就診號、項目代碼（HR、SBP…）、量測時間與數值。',
      '- 時間寫成 2026-10-08T09:45:00 或 2026-10-08 09:45；沒有時區的時間視為台灣時間。',
      '- 示範檔為合成資料：40 次就診、約 4,500 筆護理紀錄（心跳、收縮壓、體溫、呼吸、血氧、疼痛分數），刻意放了幾列有問題的資料。',
    ].join('\n'),
  );

  // 鏡頭外：清掉上一輪彙總出的資料集
  await p.goto('/data/tabular');
  await p.waitForLoadState('networkidle').catch(() => undefined);
  await expect(p.getByRole('table', { name: '資料集列表' }).getByRole('status').filter({ hasText: '載入中…' })).toHaveCount(0, { timeout: 30_000 });
  await dropDataset(p, OUT);
  await p.goto('/');
  await p.waitForLoadState('networkidle').catch(() => undefined);

  await s.step('按左側選單的「數據管理」', sideNav(p).getByRole('link', { name: SIDE.data, exact: true }), 'click');
  await s.step('點上方分頁「結構式資料」', p.getByRole('navigation', { name: '數據管理分頁' }).getByRole('link', { name: '結構式資料', exact: true }), 'click');
  const list = p.getByRole('table', { name: '資料集列表' });
  await expect(list.getByRole('status').filter({ hasText: '載入中…' })).toHaveCount(0, { timeout: 30_000 });

  // 上傳兩份 CSV
  const form = p.getByRole('form', { name: '上傳 CSV' });
  for (const [i, f] of [ENC, NUR].entries()) {
    const first = i === 0;
    await s.step(first ? '按右上角「上傳 CSV」' : '再按一次「上傳 CSV」', p.locator('main').getByRole('link', { name: /上傳 CSV/ }), 'click');
    await s.step(`按「選擇檔案」，選 ${f.csv}`, form.getByRole('button', { name: '選擇檔案' }).first(), { upload: f.file });
    await expect(form.getByRole('table', { name: '欄位確認' })).toBeVisible({ timeout: 60_000 });
    if (!first) {
      const longNote = form.getByTestId('long-layout-note');
      await expect(longNote).toBeVisible();
      await s.step('「欄位確認」上方寫出這是長格式量測', longNote, undefined, {
        detail: '平台從欄名認出項目欄 item_code、數值欄 value、時間欄 measured_at。數值與時間先以文字保存，數值不是數字、時間寫錯或就診號對不到的列上傳時不會被拒絕，之後由「時間區間彙總」略過並寫出筆數。',
      });
    }
    await s.step(`在「資料集名稱」輸入 ${f.name}`, form.getByLabel('資料集名稱', { exact: true }), { fill: f.name });
    const replace = form.getByRole('radio', { name: /^取代舊的/ });
    if (await replace.count()) await replace.check(); // 重跑時同名資料集已存在（鏡頭外）
    await s.step('按「上傳並驗證」', form.getByRole('button', { name: '上傳並驗證', exact: true }), 'click');
    const result = p.getByRole('region', { name: `「${f.name}」的上傳結果` });
    await s.wait(first ? '等待上傳完成' : '等待護理紀錄上傳完成', () => expect(result).toBeVisible({ timeout: 180_000 }), { manual: false });
    if (!first) {
      await expect(result).toContainText('拒絕 0 列');
      await result.scrollIntoViewIfNeeded();
      await s.step('上傳結果：全部通過，拒絕 0 列', result, undefined, {
        detail: '示範檔刻意放了 3 列有問題的資料：數值寫成「無法測量」、時間寫成 2026/13/45 25:00、就診號寫成 ENC-UNKNOWN。長格式量測上傳時不會擋下這些列，全部 4,533 列都進入資料集；試算時才略過並列出筆數。',
      });
    }
    await expect(list.getByRole('link', { name: f.name, exact: true })).toBeVisible({ timeout: 30_000 });
  }

  // 時間區間彙總
  const panel = p.locator('section').filter({ has: p.getByRole('heading', { name: /^時間區間彙總/ }) });
  await panel.getByRole('heading', { name: /^時間區間彙總/ }).scrollIntoViewIfNeeded();
  await s.step('往下捲到「時間區間彙總」', panel.getByRole('heading', { name: /^時間區間彙總/ }), undefined, {
    detail: '專案裡有資料集時，結構式資料頁下方會出現這個區塊。',
  });
  const anchor = panel.locator('#wa-anchor');
  await s.step(`「起點資料集」選 ${ENC.name}`, anchor, { select: { label: ENC.name } });
  await s.step(`「量測資料集」選 ${NUR.name}`, panel.locator('#wa-event'), { select: { label: NUR.name } });
  const map = panel.getByRole('group', { name: '對應與時間' });
  await expect(panel.locator('#wa-anchor-time')).toHaveValue('admit_time');
  await expect(panel.locator('#wa-event-time')).toHaveValue('measured_at');
  await s.step('對應欄位與時間欄位已自動帶入', map, undefined, {
    zoom: false,
    detail: '平台依欄名猜出：起點以 encounter_id 對應、admit_time（入院時間）為起點；量測以 encounter_id 對應、measured_at 為量測時間。猜錯時請自行在下拉選單修改。',
  });

  // 項目
  const items = panel.getByRole('group', { name: '要彙總的項目' });
  await expect(panel.locator('#wa-item')).toHaveValue('item_code');
  await expect(panel.locator('#wa-value')).toHaveValue('value');
  await items.scrollIntoViewIfNeeded();
  await s.step('資料格式是「長格式」，項目與數值欄已帶入', items, undefined, {
    zoom: false,
    detail: '長格式是「一欄寫項目代碼、一欄寫數值」；監視器匯出那種每個項目一欄的檔案請選「寬格式」，再勾選要彙總的數值欄。',
  });
  const picker = items.locator('[aria-label="項目"]');
  for (const code of ['HR', 'SBP']) {
    const box = picker.getByRole('checkbox', { name: code, exact: true });
    await expect(box).toBeVisible({ timeout: 30_000 });
    await s.step(`勾選項目 ${code}`, box, 'click', code === 'HR' ? undefined : { detail: 'HR 是心跳、SBP 是收縮壓；項目清單直接從量測資料集讀出。' });
  }

  // 時間區間：只留 0～24 小時
  const windowsSet = panel.getByRole('group', { name: '時間區間（小時，相對起點時間）' });
  await windowsSet.scrollIntoViewIfNeeded();
  await s.step('預設有 0～3、0～12、0～24 小時三個區間', windowsSet, undefined, {
    zoom: false,
    detail: '時間以小時計、相對入院時間；含開始、不含結束。負數代表入院之前，例如 -24～0 是入院前一天。可按「新增時間區間」再加。',
  });
  await s.step('這次只看入院後 24 小時：刪除第 1 個區間', windowsSet.getByRole('button', { name: '刪除時間區間 1' }), 'click');
  await s.step('再刪除 0～12 小時', windowsSet.getByRole('button', { name: '刪除時間區間 1' }), 'click');
  await expect(windowsSet.getByLabel('時間區間 1 結束')).toHaveValue('24');
  await s.step('剩下「0～24 小時」', windowsSet.getByRole('group', { name: '時間區間 1' }));

  // 統計量：最大、最小、平均、最後一筆
  const aggs = panel.getByRole('group', { name: '統計量' });
  await aggs.scrollIntoViewIfNeeded();
  await s.step('「統計量」預設勾了最大、平均、最後一筆', aggs, undefined, {
    detail: '可選最大、最小、平均、中位數、第一筆、最後一筆、筆數、標準差、總和。',
  });
  await s.step('再勾選「最小」', aggs.getByRole('checkbox', { name: '最小', exact: true }), 'click');

  // 保留結局欄位
  const keep = panel.getByRole('group', { name: /一併保留的起點欄位/ });
  await keep.scrollIntoViewIfNeeded();
  await s.step('「一併保留」勾選 icu_transfer', keep.getByRole('checkbox', { name: 'icu_transfer', exact: true }), 'click', {
    detail: 'icu_transfer 是否轉加護病房，之後可當作要預測的結果；ward（病房）等其他欄位也可以一起帶過去。',
  });
  const count = panel.getByRole('status').filter({ hasText: '將產生' });
  await expect(count).toHaveText(/將產生 8 個特徵欄位/);
  await s.step('下方寫出將產生 8 個特徵欄位', count, undefined, { detail: '2 個項目 × 1 個時間區間 × 4 個統計量 = 8 欄。' });

  // 試算
  await s.step('按「試算」', panel.getByRole('button', { name: '試算', exact: true }), 'click');
  const tiles = panel.getByRole('list', { name: '彙總結果' });
  await s.wait('等待試算結果', () => expect(tiles).toBeVisible({ timeout: 120_000 }), { manual: false });
  await tiles.scrollIntoViewIfNeeded();
  await s.step('產生 40 列（一次就診一列）、8 個特徵', tiles, undefined, {
    detail: '「使用的量測筆數」是落在時間區間內、真的拿來計算的筆數；入院前或 24 小時之後的量測不會用到。',
  });
  const warn = panel.locator('.alert--warning').filter({ hasText: '已略過' });
  await expect(warn).toBeVisible();
  await s.step('黃色提示列出略過的量測筆數與原因', warn, undefined, {
    detail: '例如「1 筆量測的數值不是數字，已略過」「1 筆量測在起點資料集找不到對應，已略過」：只計算勾選的項目，所以時間寫錯的那筆（體溫 BT）這次沒有出現。略過的列不影響其他就診的計算；實際資料請回頭確認原始紀錄。',
  });
  const details = panel.locator('details').filter({ hasText: '各特徵欄位的空白數' });
  await s.step('展開「各特徵欄位的空白數」', details.locator('summary'), 'click');
  await s.step('每個新欄位的項目、區間、統計量與空白數', details.getByRole('table', { name: '特徵欄位' }), undefined, {
    zoom: false,
    detail: '新欄名的寫法是「項目_統計量_開始_結束h」，例如 HR_max_0_24h 是入院後 0～24 小時的最高心跳。區間內沒有量測的就診會留空白，這裡寫出有幾列空白。',
  });
  const preview = panel.getByRole('table', { name: /彙總結果預覽/ });
  await preview.scrollIntoViewIfNeeded();
  await s.step('預覽前 20 列：每次就診一列', preview, undefined, { zoom: false });

  // 建立資料集
  await s.step(`「新資料集名稱」輸入 ${OUT}`, panel.locator('#wa-name'), { fill: OUT });
  await s.step('按「建立資料集」', panel.getByRole('button', { name: '建立資料集', exact: true }), 'click');
  const done = panel.getByText(new RegExp(`已建立資料集「${OUT}」`));
  await s.wait('等待建立完成', () => expect(done).toBeVisible({ timeout: 120_000 }), { manual: false });
  await s.step(`畫面寫出已建立「${OUT}」（40 列）`, done);
  await expect(list.getByRole('link', { name: OUT, exact: true })).toBeVisible({ timeout: 30_000 });

  // 開啟新資料集
  await s.step('按「開啟資料集」', panel.getByRole('link', { name: '開啟資料集', exact: true }), 'click');
  await expect(p.getByRole('heading', { name: `資料集：${OUT}` })).toBeVisible({ timeout: 30_000 });
  await s.note('新資料集和上傳的資料集一樣可以查看與分析');

  s.section(
    '完成後的樣子',
    `結構式資料清單多了三個資料集：「${ENC.name}」「${NUR.name}」，以及彙總出的「${OUT}」（40 列、11 欄：encounter_id、admit_time、icu_transfer，加上 HR、SBP 在入院後 0～24 小時的最大、最小、平均、最後一筆共 8 欄）。新資料集可以和上傳的資料集一樣做資料視覺化、資料清洗、醫學統計分析，或直接用來訓練預測轉加護病房的模型。原本的兩份資料不會被改動。`,
  );
  s.section(
    '常見問題',
    [
      '- 某些就診的新欄位是空白：那次就診在該時間區間內沒有這個項目的量測（例如入院後 3 小時內沒量心跳）。統計或建模前可在「資料清洗」選擇補值方式。',
      '- 量測檔有數值不是數字、時間無法解讀或就診號對不到的列：長格式量測上傳時不會拒絕這些列（上傳結果寫「拒絕 0 列」），試算時黃色提示會寫出各略過幾筆。少數幾筆是原始紀錄的問題，請回頭確認；略過的筆數很多時，通常是數值欄、時間欄選錯，或兩份資料的就診號寫法不一致，請檢查設定。',
      '- 出現「起點的對應欄位每個值只能出現一次」之類的錯誤：起點資料必須一列一次就診（或一位病人），同一個就診號重複時請先整理原始檔。',
      '- 時間沒有時區：一律當作台灣時間；跨日、跨月都會依實際時間差計算。',
      '- 看不到「建立資料集」：帳號沒有訓練權限，只能試算看結果，請聯絡計畫主持人。',
      '- 按「試算」不會建立任何東西，可以放心調整項目、區間與統計量再試。',
    ].join('\n'),
  );
  await s.finish();
});
