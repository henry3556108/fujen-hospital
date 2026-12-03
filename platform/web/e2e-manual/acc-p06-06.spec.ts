import path from 'node:path';
import { expect, test } from '@playwright/test';
import { C_PROJECT, MANUAL, RUN_CLS, applySetting, evidPath, flat, openRun, revealIn } from './acc-common-C';
import { startScenario } from './kit';

// 六-6（pi01）：骨幹網路與超參數欄位（套用六-3 的設定示範），訓練報表列出超參數實際值。
test('P06-06 超參數', async ({ browser }) => {
  const s = await startScenario(browser, { id: 'P06-06', title: '設定影像訓練超參數', role: 'pi01', manual: MANUAL, project: C_PROJECT });
  const p = s.page;
  const form = await applySetting(s, RUN_CLS);
  await s.step('展開「進階設定：訓練回合、學習率…」', form.locator('summary', { hasText: /^進階設定：訓練回合/ }), 'click');
  const hp = form.locator('fieldset').filter({ has: p.locator('legend', { hasText: '超參數' }) }).first();
  const bb = form.locator('#ts-hp-backbone');
  console.log(`[P06-06] 骨幹網路選項：${(await bb.locator('option').allInnerTexts()).join(' / ')}`);
  await bb.evaluate((e) => e.scrollIntoView({ block: 'center' }));
  await s.step('「骨幹網路」可選的網路', bb, { select: 'densenet121' }, {
    detail: '可選 DenseNet121、EfficientNetB0、ResNet50（ImageNet 預訓練），或不預訓練的「簡易小模型」。',
  });
  for (const [id, title, v] of [['#ts-hp-epochs', '訓練回合數', '3'], ['#ts-hp-batch_size', '批次大小', '8'], ['#ts-hp-learning_rate', '學習率', '0.0005']]) {
    const f = form.locator(id);
    await revealIn(s, hp, f, p.locator(id));
    await s.step(`「${title}」輸入 ${v}`, f, { fill: v });
  }
  console.log(`[P06-06] 超參數：${flat(await hp.innerText())}`);
  await s.step('超參數欄位一覽', hp, undefined, { zoom: false, detail: '每個欄位都附建議值說明；另有先凍結骨幹的回合數、每張影像的增強份數等。' });
  p.once('dialog', (d) => { console.log(`[確認視窗] ${d.message()}`); void d.accept(); });
  await s.step('本例這份設定已送出過訓練，按「取消」', form.getByRole('button', { name: '取消', exact: true }), 'click', { detail: '瀏覽器跳出確認視窗時按「確定」離開，不另送訓練。' });
  await expect(p).toHaveURL(/\/training$/);

  const runId = await openRun(s, RUN_CLS);
  const dl = p.waitForEvent('download');
  await s.step('按「下載報表（可列印）」', p.getByRole('button', { name: /下載報表/ }).first(), 'click');
  const file = evidPath('06', `p06-06_F1-訓練報表-${runId}.html`);
  await (await dl).saveAs(file);
  await p.goto(`file://${file}`);
  const table = p.locator('table').first();
  console.log(`[P06-06] 報表設定：${flat(await table.innerText())}`);
  await s.step('報表「設定」列出骨幹網路與超參數實際值', table, undefined, { zoom: false });
  console.log(path.basename(file));
  await s.finish();
});
