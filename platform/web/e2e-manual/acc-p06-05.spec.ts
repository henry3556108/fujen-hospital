import { expect, test } from '@playwright/test';
import { C_PROJECT, MANUAL, RUN_CLS, applySetting, flat, revealIn } from './acc-common-C';
import { startScenario } from './kit';

// 六-5（pi01）：資料增強（旋轉、寬／長位移、Shear、Zoom、水平／垂直翻轉）設定位置；「各階段處理程式碼」的前處理設定檔有這些參數。
const AUG: [string, string, string][] = [
  ['#ts-aug-rotation_range', '旋轉角度範圍（度）', '30'],
  ['#ts-aug-width_shift_range', '寬度位移比例', '0.1'],
  ['#ts-aug-height_shift_range', '長度位移比例', '0.1'],
  ['#ts-aug-shear_range', 'Shear 角度範圍（度）', '5'],
  ['#ts-aug-zoom_range', 'Zoom 比例範圍', '0.1'],
];

test('P06-05 影像資料增強', async ({ browser }) => {
  const s = await startScenario(browser, { id: 'P06-05', title: '設定影像資料增強', role: 'pi01', manual: MANUAL, project: C_PROJECT });
  const p = s.page;
  const form = await applySetting(s, RUN_CLS);
  await s.step('展開「進階設定：訓練回合、學習率、資料增強…」', form.locator('summary', { hasText: /^進階設定：訓練回合/ }), 'click');
  const aug = form.locator('fieldset').filter({ has: p.locator('legend', { hasText: '資料增強' }) }).first();
  await aug.scrollIntoViewIfNeeded();
  console.log(`[P06-05] 資料增強：${flat(await aug.innerText())}`);
  for (const [id, title, v] of AUG) {
    const f = form.locator(id);
    await revealIn(s, aug, f, p.locator(id));
    await s.step(`「${title}」輸入 ${v}`, f, { fill: v }, id.includes('rotation') ? { detail: '可設定 0～180 度，代表訓練時每張影像隨機旋轉 ±角度（180 即 -180～+180 度，涵蓋 0～360 度）。' } : undefined);
  }
  for (const name of ['水平翻轉', '垂直翻轉']) {
    const box = form.getByRole('checkbox', { name });
    await revealIn(s, aug, box, p.getByRole('checkbox', { name }));
    if (!(await box.isChecked())) await s.step(`勾選「${name}」`, box, 'click');
    else await s.step(`「${name}」已勾選`, box);
  }
  await s.step('資料增強各項設定一覽', aug, undefined, { zoom: false, detail: '資料增強只套用在訓練集。' });
  p.once('dialog', (d) => { console.log(`[確認視窗] ${d.message()}`); void d.accept(); });
  await s.step('本例這份設定已送出過訓練，按「取消」', form.getByRole('button', { name: '取消', exact: true }), 'click', { detail: '瀏覽器跳出確認視窗時按「確定」離開，不另送訓練。' });
  await expect(p).toHaveURL(/\/training$/);

  // 設定紀錄：各階段處理程式碼 → 資料清理與前處理
  await s.step('點「訓練設定」分頁', p.getByRole('navigation', { name: '建模管理分頁' }).getByRole('link', { name: '訓練設定' }), 'click');
  const mine = p.getByRole('checkbox', { name: '只看我建立的' });
  await mine.waitFor();
  if (await mine.isChecked()) await mine.uncheck();
  await s.step(`按「${RUN_CLS}」的「各階段處理程式碼」`, p.getByRole('link', { name: `各階段處理程式碼「${RUN_CLS}」`, exact: true }).first(), 'click');
  const panel = p.getByRole('region', { name: `各階段處理程式碼「${RUN_CLS}」` });
  await expect(panel.getByRole('table', { name: '流程階段' })).toBeVisible();
  const view = panel.getByRole('button', { name: /^檢視(程式碼|設定檔)「資料清理與前處理」$/ });
  await s.step('在「資料清理與前處理」按「檢視程式碼」', view.first(), 'click');
  const json = panel.locator('textarea[id$=".json"]').first();
  await expect(json).toBeVisible();
  const text = await json.inputValue();
  console.log(`[P06-05] 前處理設定檔：${flat(text)}`);
  // 讓設定檔整份顯示（只調整顯示高度，內容不變）
  await json.evaluate((e) => { (e as HTMLTextAreaElement).style.height = `${e.scrollHeight + 4}px`; e.scrollIntoView({ block: 'center' }); });
  await s.step('設定檔記錄這次訓練的資料增強參數', json, undefined, {
    detail: 'augmentation 內的 rotation_range、width_shift_range、height_shift_range、shear_range、zoom_range、horizontal_flip、vertical_flip 就是送出訓練時的資料增強設定。',
  });
  await s.finish();
});
