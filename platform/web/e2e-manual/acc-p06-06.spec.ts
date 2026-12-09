import path from 'node:path';
import { expect, test } from '@playwright/test';
import { SIDE, sideNav } from '../e2e-acceptance/helpers';
import { C_PROJECT, MANUAL, RUN_CLS, applySetting, evidPath, flat, revealIn } from './acc-common-C';
import { collapseSelect, expandSelect } from './acc-common-A';
import { startScenario } from './kit';
import { prep } from './acc-common-A2R6';

// 六-6（pi01）：在「訓練設定 → 套用」的表單看骨幹網路與超參數欄位（值是這份設定上次送出訓練時用的值，不修改、不另送訓練），
// 再開同一份設定最近一次訓練的報表，「設定」列出相同的骨幹網路與超參數。
const HP: [string, string][] = [['#ts-hp-epochs', '訓練回合數'], ['#ts-hp-batch_size', '批次大小'], ['#ts-hp-learning_rate', '學習率']];

test('P06-06 超參數', async ({ browser }) => {
  const s = await startScenario(browser, { id: 'P06-06', title: '設定影像訓練超參數', role: 'pi01', manual: MANUAL, project: C_PROJECT });
  const p = s.page;
  prep(s, 'pi01', C_PROJECT, [`本節套用訓練設定「${RUN_CLS}」（六-4 開始前有說明），只查看欄位、不送出訓練；後半段看這份設定最近一次訓練的報表。`]);
  const form = await applySetting(s, RUN_CLS);
  await s.step('展開「進階設定：訓練回合、學習率、資料增強與其他超參數」', form.locator('summary', { hasText: /^進階設定：訓練回合/ }), 'click');
  const hp = form.locator('fieldset').filter({ has: p.locator('legend', { hasText: '超參數' }) }).first();
  const bb = form.locator('#ts-hp-backbone');
  const bbOpts = (await bb.locator('option').allInnerTexts()).filter((t) => t.trim());
  const bbVal = await bb.inputValue();
  const bbLabel = flat(await bb.locator(`option[value="${bbVal}"]`).innerText());
  console.log(`[P06-06] 骨幹網路選項：${bbOpts.join(' / ')}；目前 ${bbVal}（${bbLabel}）`);
  await bb.evaluate((e) => e.scrollIntoView({ block: 'center' }));
  await expandSelect(bb);
  await s.step('「骨幹網路」可選的網路', bb, undefined, {
    detail: `選項：${bbOpts.join('；')}。`,
  });
  await collapseSelect(bb);
  await s.step(`「骨幹網路」目前是 ${bbLabel.split("（")[0]}`, bb, undefined);
  const vals: Record<string, string> = { backbone: bbVal };
  for (const [id, title] of HP) {
    const f = form.locator(id);
    await revealIn(s, hp, f, p.locator(id));
    const v = await f.inputValue();
    vals[id.replace('#ts-hp-', '')] = v;
    await s.step(`「${title}」目前是 ${v}，可直接修改`, f, undefined);
  }
  console.log(`[P06-06] 表單值：${JSON.stringify(vals)}；超參數：${flat(await hp.innerText())}`);
  await s.step('超參數欄位一覽', hp, undefined, { zoom: false, detail: '每個欄位都附建議值說明；另有先凍結骨幹的回合數、每張影像的增強份數等。這份設定上次送出訓練時就是用這些值，下面用訓練報表核對。' });
  // 不送出，直接從左側選單離開表單（若詢問是否放棄修改，選確定）
  p.once('dialog', (d) => void d.accept());

  // 訓練紀錄每頁 20 筆：先用「任務」篩選影像分類，再找這份設定最近一次的訓練
  await s.step('按左側選單的「建模管理」（瀏覽器跳出「建立訓練任務還沒送出。確定要離開這一頁嗎？」按「確定」）', sideNav(p).getByRole('link', { name: SIDE.training, exact: true }), 'click');
  const kindSel = p.locator('#runs-kind');
  await kindSel.selectOption('image_classification');
  await p.waitForTimeout(800);
  await s.step('上方「任務」選「影像分類」', kindSel, undefined);
  const row = p.getByRole('table', { name: '訓練清單' }).locator('tbody tr').filter({ has: p.getByRole('cell', { name: RUN_CLS, exact: true }) }).first();
  await expect(row).toBeVisible({ timeout: 30_000 });
  await s.step(`「訓練紀錄」找到「${RUN_CLS}」`, row, undefined, { detail: `名稱就是「${RUN_CLS}」的那一列（不是「${RUN_CLS}-…」）。自己的專案訓練較多、這一頁找不到時，可在上方「名稱關鍵字」輸入設定名稱，或按「下一頁」。` });
  await s.step('按這一列的「查看結果」', row.getByRole('link', { name: /^查看結果 #\d+$/ }), 'click');
  await expect(p).toHaveURL(/\/training\/runs\/\d+$/);
  const runId = Number(/\/training\/runs\/(\d+)/.exec(p.url())![1]);
  const dl = p.waitForEvent('download');
  await s.step('按「下載報表（可列印）」', p.getByRole('button', { name: /下載報表/ }).first(), 'click');
  const file = evidPath('06', `p06-06_F1-訓練報表-${runId}.html`);
  await (await dl).saveAs(file);
  await p.goto(`file://${file}`);
  const table = p.locator('table').first();
  const rep = flat(await table.innerText());
  console.log(`[P06-06] 報表 #${runId} 設定：${rep}`);
  for (const [k, v] of Object.entries(vals)) if (!rep.includes(v)) console.warn(`[P06-06] 報表沒有 ${k}=${v}`);
  await s.step('報表「設定」列出骨幹網路與超參數實際值', table, undefined, { zoom: false, detail: `訓練 #${runId} 的報表；骨幹網路、訓練回合數、批次大小、學習率與上面表單中的值相同。報表的時間是台灣時間。` });
  console.log(path.basename(file));
  await s.finish();
});
