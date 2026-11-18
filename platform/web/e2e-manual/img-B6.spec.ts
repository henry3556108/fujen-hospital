import path from 'node:path';
import { expect, test } from '@playwright/test';
import { SIDE, sideNav } from '../e2e-acceptance/helpers';
import { psql } from '../e2e-acceptance/ops';
import { IMG_PROJECT, flat } from './img-common';
import { startScenario } from './kit';

// B6（pi01）：建立訓練任務精靈：影像分類 → 標註資料集 → 骨幹網路 DenseNet121、訓練回合 20 → 開始訓練，等到完成 → 下載訓練報表並打開。
import { RUN1 } from './img-common';

test('B6 送出訓練', async ({ browser }) => {
  test.setTimeout(45 * 60_000);
  const s = await startScenario(browser, { id: 'B6', title: '送出訓練', role: 'pi01', manual: '02-計畫主持人', project: IMG_PROJECT });
  const p = s.page;
  // 鏡頭外：重跑時把上次同名的訓練設定改名（同名會被擋下「訓練設定「…」已存在」）
  psql(`UPDATE training_settings SET name = name || '-重跑前' || id WHERE name='${RUN1}' AND project_id=(SELECT id FROM projects WHERE name='${IMG_PROJECT}')`);
  s.section('目的', '用標註好的影像訓練分類模型，不用寫程式；可以選擇用哪一種預訓練的「骨幹網路」，訓練完下載可列印的訓練報表。');
  s.section('開始前準備', [
    '專案裡已有確認過的分類標註，且至少有 2 種類別（本專案是 normal 與 abnormal，共 20 個研究）。',
    '訓練會在專案綁定的 GPU 群組上執行：本專案綁共享池「gpu-shared」（GPU 0 切成多份共用），需要整張 GPU 的專案可由系統管理者改綁獨占群組；第一次試跑請用小的訓練回合數（例如 10），幾分鐘內就會完成。',
  ].join('\n'));

  await s.step('按左側選單的「建模管理」', sideNav(p).getByRole('link', { name: SIDE.training, exact: true }), 'click');
  await s.step('按右上角「建立訓練任務」', p.getByRole('link', { name: '建立訓練任務', exact: true }).first(), 'click');
  await expect(p.getByRole('heading', { level: 1, name: '建立訓練任務' })).toBeVisible();
  await s.step('在「影像」選「影像分類」', p.locator('label.ui-option').filter({ hasText: '影像分類' }), 'click', {
    detail: '影像有「影像分類」（判斷正常／異常等類別）、「物件偵測」（圈出病灶位置）、「影像分割」（標出病灶範圍）；結構式資料有分類與迴歸。',
  });
  await s.step('按「下一步：確認資料」', p.getByRole('button', { name: '下一步：確認資料' }), 'click');
  const ds = p.getByLabel('標註資料集', { exact: true });
  await expect(ds).toBeVisible();
  const options = await ds.locator('option').allInnerTexts();
  console.log(`[B6] 標註資料集選項：${options.join(' / ')}`);
  const pick = options.find((o) => o.includes('分類標註')) ?? options.find((o) => o.includes('胸部影像診斷'))!;
  await s.step('「標註資料集」選分類標註', ds, { select: { label: pick } }, {
    detail: '專案的分類標註會自動整理成「<專案名稱> 分類標註」；也可以選研究助理匯入診斷時建立的資料集。選「不指定」則使用全部已確認的標註。',
  });
  const card = p.getByTestId('label-dataset-summary');
  await expect(card).toBeVisible();
  console.log(`[B6] 資料集：${flat(await card.innerText())}`);
  await s.step('確認筆數與類別分布', card, undefined, { detail: '右側「送出前確認」隨時列出目前選的訓練種類、資料集與筆數。' });
  await s.step('按「下一步：確認並送出」', p.getByRole('button', { name: '下一步：確認並送出' }), 'click');
  const form = p.getByRole('form', { name: '確認並送出' });
  await expect(form).toBeVisible();
  await s.note('第 3 步設定訓練、驗證、測試的比例', { detail: '三者合計必須是 100%；不熟悉可以直接用預設值。' });
  const adv = form.locator('summary', { hasText: /^進階設定：訓練回合/ });
  await s.step('展開「進階設定：訓練回合、學習率…」', adv, 'click');
  const backbone = form.getByLabel('骨幹網路', { exact: true });
  await expect(backbone).toBeVisible();
  const bbOptions = await backbone.locator('option').allInnerTexts();
  console.log(`[B6] 骨幹網路選項：${bbOptions.join(' / ')}`);
  await s.step('「骨幹網路」選 DenseNet121', backbone, { select: 'densenet121' }, {
    detail: '骨幹網路是模型的主體。預訓練網路已經用上百萬張一般照片（ImageNet）學過辨認邊緣、紋理、形狀，再用您的影像微調，資料少時也比從頭訓練好得多。分類建議 DenseNet121；EfficientNetB0 較小、較快；分割與偵測建議 ResNet50；「簡易小模型」不預訓練，只適合確認流程。',
  });
  const epochs = form.getByLabel('訓練回合數', { exact: true });
  console.log(`[B6] 預設訓練回合數：${await epochs.inputValue()}`);
  await s.step('「訓練回合數」填 10', epochs, { fill: '10' }, {
    detail: '模型把全部訓練影像看過幾遍；先用小的數字試跑，再視結果調整（常見 10～50，上限 1000）。',
  });
  await s.step(`在「設定名稱」輸入 ${RUN1}`, form.getByLabel('設定名稱'), { fill: RUN1 });
  await s.step('按「開始訓練」', form.getByRole('button', { name: '確認並送出訓練', exact: true }), 'click');
  await expect(p).toHaveURL(/\/training\/runs\/\d+$/, { timeout: 60_000 });
  const runId = /\/training\/runs\/(\d+)/.exec(p.url())![1];
  const st = p.getByTestId('run-status');
  console.log(`[B6] 已送出訓練 #${runId}：${flat(await st.innerText())}`);
  await s.step('畫面顯示這次訓練與目前狀態', st, undefined, {
    detail: '訓練排進專案綁定的 GPU 群組執行。本專案用共享池「gpu-shared」（GPU 0 切成多份給多個工作共用）；前面有工作時會顯示「排在第 N 位」。各張 GPU 的使用情形由系統管理者在「GPU／CPU 伺服器管理」的「GPU Dashboard」查看。',
  });
  await s.wait('等待訓練完成（自動更新）', () => expect(st).toHaveText(/目前狀態：(已完成|失敗|已取消)/, { timeout: 40 * 60_000 }));
  const final = flat(await st.innerText());
  console.log(`[B6] 訓練 #${runId}：${final}`);
  expect(final).toContain('已完成');
  const verdict = p.getByTestId('verdict');
  await expect(verdict.first()).toBeVisible();
  console.log(`[B6] 結果：${flat(await verdict.first().innerText())}`);
  await s.step('「模型好不好？」顯示結論', verdict.first(), undefined);
  const scope = p.getByText(/^以下是.+（\d+ 張，訓練時沒看過）的結果。$/).first();
  await expect(scope).toBeVisible();
  console.log(`[B6] ${flat(await scope.innerText())}`);
  await s.step('說明指標用哪些影像算出來', scope, undefined, {
    detail: '影像訓練的一筆是一張影像（DICOM 的一個切面），所以結果頁的數量都以「張」計算，例如「測試集的 20 張中猜對 17 張」。',
  });
  await s.step('下方卡片列出各項重點指標', p.getByRole('list', { name: `訓練 #${runId} 的重點指標` }).or(p.getByLabel(`訓練 #${runId} 的重點指標`)).first(), undefined, { zoom: false });

  // 訓練報表：下載後在瀏覽器打開
  const dl = p.waitForEvent('download');
  await s.step('按「下載報表（可列印）」', p.getByRole('button', { name: /下載報表/ }).first(), 'click');
  const file = path.join(process.env.MANUAL_OUT || 'test-results/manual', `B6-report-${runId}.html`);
  await (await dl).saveAs(file);
  const runUrl = p.url();
  await p.goto(`file://${file}`);
  await expect(p.getByRole('heading', { level: 1 })).toContainText('訓練報表');
  console.log(`[B6] 報表：${flat(await p.locator('body').innerText()).slice(0, 600)}`);
  await s.note('用瀏覽器打開下載的訓練報表', { detail: '報表是一個 HTML 檔，用瀏覽器的「列印」可存成 PDF。' });
  await s.step('「設定」列出演算法、骨幹網路與超參數', p.locator('table').first(), undefined, {
    zoom: false,
    detail: '「演算法」寫明用了哪個骨幹網路（例如 DenseNet121 骨幹（ImageNet 預訓練）＋分類），「超參數」列出 backbone、epochs 等實際值；另有資料版本、亂數種子、模型檔 SHA-256，方便日後重現。',
  });
  await s.step('「模型表現」列出各資料集的指標', p.getByRole('heading', { name: '模型表現' }), undefined, {
    detail: '每個指標都附「怎麼看」的白話說明，並分別列出測試集、驗證集、訓練集的數值。',
  });
  const charts = p.getByRole('heading', { name: '圖表' });
  if (await charts.count()) {
    await s.step('「圖表」有混淆矩陣與 ROC 曲線', charts, undefined, { detail: '圖表以測試集（訓練時沒看過的資料）計算。' });
  }
  await p.goto(runUrl);

  s.section('完成後的樣子', `訓練頁顯示「目前狀態：已完成」，下方「模型好不好？」列出結論與重點指標；按「下載報表（可列印）」可下載訓練報表（設定、骨幹網路、模型表現、混淆矩陣與 ROC 曲線）。左側選單「建模管理」的訓練紀錄裡可以找到「${RUN1}」。`);
  s.section('常見問題', [
    '- 送出時被擋下「分類至少要有 2 個類別」：標註只有一種類別，請先補標另一類，或在「進階設定：影像範圍、Label、Resize」確認兩類都有列出。',
    '- 按「開始訓練」後出現「訓練設定「…」已存在」：設定名稱不能重複，請換一個名稱。',
    '- 該選哪個骨幹網路？分類用預設的 DenseNet121 即可；想要快一點選 EfficientNetB0。使用預訓練網路時 Resize 建議 224×224 或 256×256。',
    '- 送出後不知道去哪看：送出後會直接打開這次訓練的頁面，狀態會自動更新；之後也可以在「建模管理」的訓練紀錄找到。排隊時會顯示「排在第 N 位」。',
  ].join('\n'));
  await s.finish();
});
