import { execSync } from 'node:child_process';
import { expect, test } from '@playwright/test';
import { SIDE, sideNav } from '../e2e-acceptance/helpers';
import { psql } from '../e2e-acceptance/ops';
import { PROJECT, SMOKE, importExpertTumors, writeSubs, type Sub } from './demo-hcc-common';
import { flat } from './img-common';
import { startScenario } from './kit';

// 演示 08　訓練腫瘤分割模型（GPU 號碼牌與 VRAM）（B-05、C-01）：pi01 新增訓練 → 影像分割、已確認的 tumor 標註
// → ResNet50、Resize 256 → VRAM 預估 → 號碼牌 → 排隊順位 → 完成看 Dice 與預測對照。
// 訓練中每分鐘記一次 GPU 功耗（nvidia-smi），超過 POWER_LIMIT_W（預設 380）就從頁面取消訓練。
// DEMO_SMOKE=1：開頭（鏡頭外）自動匯入專家腫瘤標註（importExpertTumors，已有的略過），訓練回合數 1。
// 正式錄影前請先跑 demo-08-probe-expert-labels（或從「標註資料集 → 匯入 DICOM-SEG」匯入），旁白「其他病人的腫瘤由專家事先標好」。
export const SUBS: Sub[] = [
  { zh: '接著用醫師確認過的標註，訓練腫瘤分割模型。', en: 'Next, train a tumor segmentation model using doctor-confirmed annotations.' },
  { zh: '平台會依模型和影像大小，預估需要多少 GPU 記憶體，並照預估保留，實際用量通常更少。', en: 'The platform estimates the GPU memory the job needs and reserves it; actual use is usually lower.' },
  { zh: '每個訓練都會拿到一個號碼牌，照號碼順序使用 GPU。', en: 'Each job gets a ticket number and uses the GPU in that order.' },
  { zh: '排隊時可以看到前面還有幾位，以及在等什麼資源。', en: 'While waiting, you can see your position and which resource you are waiting for.' },
  { zh: '完成後，測試資料的切片並排比較：醫師標的腫瘤和模型畫的腫瘤。', en: "When done, test slices are shown side by side: the doctor's tumor outline and the model's." },
];
writeSubs('08', SUBS);

const NAME = process.env.DEMO_SEG_RUN || `腫瘤分割-${new Date().toISOString().slice(11, 16).replace(':', '')}`;
const EPOCHS = process.env.DEMO_EPOCHS || (SMOKE ? '1' : '');
const LIMIT_W = Number(process.env.POWER_LIMIT_W || 380);
const power = () => {
  try {
    return Number(execSync('nvidia-smi --query-gpu=power.draw --format=csv,noheader,nounits', { encoding: 'utf8' }).trim().split('\n')[0]);
  } catch {
    return NaN;
  }
};

test('demo-08 訓練腫瘤分割模型', async ({ browser }) => {
  test.setTimeout(150 * 60_000);
  {  // 鏡頭外匯入專家腫瘤標註（smoke 與正式錄影都要；已有的略過）
    const t = Date.now();
    const [ok, skipped, errors] = await importExpertTumors(browser);
    console.log(`[demo-08] smoke：匯入專家腫瘤標註 新增 ${ok}、已有略過 ${skipped}，${Math.round((Date.now() - t) / 1000)} 秒；錯誤：${errors.join(' | ') || '無'}`);
  }
  const s = await startScenario(browser, { id: 'demo-08', title: '訓練腫瘤分割模型（GPU 號碼牌與 VRAM）', role: 'pi01', manual: '演示影片', project: PROJECT });
  const p = s.page;

  console.log(`[demo-08] 已確認 tumor 分割標註：${psql(`SELECT count(*) FROM label_annotations WHERE project_id=(SELECT id FROM projects WHERE name='${PROJECT}') AND kind='segmentation' AND status='confirmed' AND superseded_by IS NULL AND payload::text LIKE '%"tumor"%'`)} 筆`);

  await s.step(SUBS[0].zh, sideNav(p).getByRole('link', { name: SIDE.training, exact: true }), 'click');
  await s.step('按「建立訓練任務」', p.getByRole('link', { name: '建立訓練任務', exact: true }).first(), 'click');
  await s.step('選「影像分割」', p.locator('label.ui-option').filter({ hasText: '影像分割' }), 'click');
  await s.step('按「下一步：確認資料」', p.getByRole('button', { name: '下一步：確認資料' }), 'click');
  const ds = p.getByLabel('標註資料集', { exact: true });
  if (await ds.count()) {
    const options = await ds.locator('option').allInnerTexts();
    console.log(`[demo-08] 標註資料集選項：${options.join(' / ')}`);
    const pick = options.find((o) => /分割/.test(o) && !/不指定/.test(o));
    if (pick) await s.step('標註資料集選分割標註', ds, { select: { label: pick } });
    const card = p.getByTestId('label-dataset-summary');
    if (await card.count()) console.log(`[demo-08] 資料集：${flat(await card.innerText())}`);
  } else console.log(`[demo-08] 第 2 步：${flat(await p.locator('main').innerText()).slice(0, 400)}`);
  // G3-19：Label 依資料集實際出現的類別列出（含筆數）；全不選後只勾 tumor
  const picker = p.getByRole('group', { name: 'Label 清單' });
  if (await picker.count()) {
    console.log(`[demo-08] Label 清單：${flat(await picker.innerText())}`);
    await s.step('Label 按「全不選」', p.getByRole('button', { name: '全不選', exact: true }), 'click');
    await s.step('只勾 tumor', picker.getByLabel(/^tumor（/), 'click');
  } else console.log('[demo-08] 沒有 Label 清單（沒有選標註資料集？）');
  await s.step('按「下一步：確認並送出」', p.getByRole('button', { name: '下一步：確認並送出' }), 'click');
  const form = p.getByRole('form', { name: '確認並送出' });
  await expect(form).toBeVisible();
  const advImg = form.locator('summary', { hasText: /^進階設定：影像範圍、Label、Resize/ });
  if ((await advImg.locator('..').getAttribute('open')) === null) await s.step('展開「影像範圍、Label、Resize」', advImg, 'click');
  console.log(`[demo-08] 預設 Label＝${await form.locator('#ts-labels').inputValue()}、Resize＝${await form.locator('#ts-resize-h').inputValue()}×${await form.locator('#ts-resize-w').inputValue()}`);
  if ((await form.locator('#ts-labels').inputValue()).trim() !== 'tumor') await s.step('Label 填 tumor', form.locator('#ts-labels'), { fill: 'tumor' });
  await s.step('Resize 高 256', form.locator('#ts-resize-h'), { fill: '256' });
  await s.step('Resize 寬 256', form.locator('#ts-resize-w'), { fill: '256' });
  const advTrain = form.locator('summary', { hasText: /^進階設定：訓練回合/ });
  if ((await advTrain.locator('..').getAttribute('open')) === null) await advTrain.click();
  await s.step('骨幹網路 ResNet50', form.getByLabel('骨幹網路', { exact: true }), { select: 'resnet50' });
  const epochs = form.getByLabel('訓練回合數', { exact: true });
  console.log(`[demo-08] 預設訓練回合數：${await epochs.inputValue()}`);
  if (EPOCHS) await s.step(`訓練回合數 ${EPOCHS}`, epochs, { fill: EPOCHS });
  const advGpu = form.locator('summary', { hasText: /^進階設定：GPU 張數與 VRAM 需求/ });
  if (await advGpu.count()) {
    if ((await advGpu.locator('..').getAttribute('open')) === null) await s.step('展開「GPU 張數與 VRAM 需求」', advGpu, 'click');
    const gpu = form.getByRole('group', { name: 'GPU 資源' });
    await p.waitForTimeout(1500);
    console.log(`[demo-08] GPU 資源：${flat(await gpu.innerText())}`);
    await s.step(SUBS[1].zh, gpu, undefined);
  } else console.log('[demo-08] 沒有「GPU 張數與 VRAM 需求」區塊');
  await s.step('按「確認設定」', form.getByRole('button', { name: '確認設定' }), 'click');
  const panel = p.getByRole('dialog', { name: '送出前確認' });
  await expect(panel).toBeVisible({ timeout: 30_000 });
  console.log(`[demo-08] 送出前確認：${flat(await panel.innerText()).slice(0, 800)}`);
  await s.step('設定名稱', panel.locator('#ts-name'), { fill: NAME });
  await s.step('按「開始訓練」', panel.getByRole('button', { name: '開始訓練', exact: true }), 'click');
  await expect(p).toHaveURL(/\/training\/runs\/\d+$/, { timeout: 60_000 });
  const runId = /\/training\/runs\/(\d+)/.exec(p.url())![1];
  const toast = p.getByRole('status').filter({ hasText: /號碼牌/ });
  if (await toast.count()) console.log(`[demo-08] 提示：${flat(await toast.first().innerText())}`);
  await s.step(SUBS[2].zh, p.getByTestId('run-status'), undefined);
  console.log(`[demo-08] 訓練 #${runId} 頁面：${flat(await p.locator('main').innerText()).slice(0, 700)}`);

  // 排隊資訊：建模管理的訓練清單
  await s.step('回「建模管理」看訓練清單', sideNav(p).getByRole('link', { name: SIDE.training, exact: true }), 'click');
  const list = p.getByRole('table', { name: '訓練清單' });
  await expect(list).toBeVisible({ timeout: 30_000 });
  const row = list.locator('tbody tr', { hasText: NAME }).first();
  console.log(`[demo-08] 清單列：${flat(await row.innerText())}`);
  await s.step(SUBS[3].zh, row, undefined);
  await s.step('點進這次訓練', row.getByRole('link').first(), 'click');
  const st = p.getByTestId('run-status');
  const t0 = Date.now();
  let cancelled = '';
  await s.wait('等待訓練完成', async () => {
    let lastLog = 0;
    for (;;) {
      const text = flat(await st.innerText());
      if (/已完成|失敗|已取消/.test(text)) break;
      if (Date.now() - lastLog > 60_000) {
        lastLog = Date.now();
        const w = power();
        console.log(`[demo-08] ${Math.round((Date.now() - t0) / 60000)} 分 ${text}；GPU ${w} W；${flat(execSync('nvidia-smi --query-gpu=memory.used,utilization.gpu --format=csv,noheader', { encoding: 'utf8' }))}`);
        if (w > LIMIT_W && !cancelled) {
          cancelled = `功耗 ${w} W 超過 ${LIMIT_W} W`;
          console.log(`[demo-08] ${cancelled}，取消訓練`);
          await p.getByTestId('run-actions').getByRole('button', { name: /取消/ }).click();
          const d = p.getByRole('dialog');
          if (await d.isVisible().catch(() => false)) await d.getByRole('button', { name: /取消訓練|確定|確認/ }).last().click();
        }
      }
      await p.waitForTimeout(10_000);
    }
  });
  const final = flat(await st.innerText());
  console.log(`[demo-08] 訓練 #${runId}：${final}；耗時 ${Math.round((Date.now() - t0) / 1000)} 秒；${cancelled}`);
  console.log(`[demo-08] 結果頁：${flat(await p.locator('main').innerText()).slice(0, 2500)}`);
  await p.screenshot({ path: `${process.env.MANUAL_ROOT}/demo-08-result.png`, fullPage: true });
  const verdict = p.getByTestId('verdict');
  if (await verdict.count()) await s.step('Dice：模型畫的腫瘤和醫師標的重疊程度', verdict.first(), undefined);
  // G3-22：結果頁「預測與標註比較」：每列 原圖／醫師標註／模型預測
  const compare = p.getByRole('region', { name: '預測與標註比較' });
  if (await compare.count()) {
    console.log(`[demo-08] 預測與標註比較：${flat(await compare.innerText()).slice(0, 400)}`);
    await s.step(SUBS[4].zh, compare, undefined, { zoom: false });
  } else await s.note(SUBS[4].zh);
  await s.finish();
});
