import { execSync } from 'node:child_process';
import fs from 'node:fs';
import { expect, test, type Locator } from '@playwright/test';
import { SIDE, sideNav } from '../e2e-acceptance/helpers';
import { C_PROJECT, MANUAL, RUN_CLS, confirmSettings, evidPath, flat, modelTabs, searchSetting, waitRun } from './acc-common-C';
import { pageFetch, projectIdOf } from './acc-common-B';
import { startScenario, type Scenario } from './kit';
import { prep, dropSettings } from './acc-common-A2R6';
import { waitJobsIdle } from './acc-common-A2R7';

// 六-5（pi01）：複製六-3 的設定後套用複本，資料增強填 6 項（旋轉 360、寬／長位移、Shear、Zoom、水平／垂直翻轉），另取名送出訓練並完成；
// 這次訓練的增強參數：訓練設定「各階段處理程式碼」的前處理設定檔、模型「匯出訓練原始程式碼」的 config.json（C1）。
const RUN_AUG = `${RUN_CLS}-資料增強`;
const AUG: [string, string, string][] = [
  ['#ts-aug-rotation_range', '旋轉角度範圍（度）', '360'],
  ['#ts-aug-width_shift_range', '寬度位移比例', '0.1'],
  ['#ts-aug-height_shift_range', '長度位移比例', '0.1'],
  ['#ts-aug-shear_range', 'Shear 角度範圍（度）', '5'],
  ['#ts-aug-zoom_range', 'Zoom 比例範圍', '0.1'],
];

async function shown(s: Scenario, caption: string, loc: Locator, value: string, detail?: string) {
  await loc.fill(value);
  await s.step(caption, loc, undefined, detail ? { detail } : {});
}

test('P06-05 影像資料增強', async ({ browser }) => {
  test.setTimeout(60 * 60_000);
  const s = await startScenario(browser, { id: 'P06-05', title: '設定影像資料增強並訓練', role: 'pi01', manual: MANUAL, project: C_PROJECT });
  const p = s.page;
  // 鏡頭外：刪掉上次重拍留下的同名設定（複本、資料增強），複製出來的名稱才會是「（複本）」
  await dropSettings(p, C_PROJECT, [RUN_AUG, `${RUN_CLS}（複本）`, `${RUN_CLS}（複本 2）`, `${RUN_CLS}（複本 3）`], 'P06-05');
  prep(s, 'pi01', C_PROJECT, [`本節複製訓練設定「${RUN_CLS}」（六-4 開始前有說明）。`]);
  await s.step('按左側選單的「建模管理」', sideNav(p).getByRole('link', { name: SIDE.training, exact: true }), 'click');
  await s.step('點「訓練設定」分頁', p.getByRole('navigation', { name: '建模管理分頁' }).getByRole('link', { name: '訓練設定' }), 'click');
  const mine0 = p.getByRole('checkbox', { name: '只看我建立的' });
  await mine0.waitFor();
  if (await mine0.isChecked()) await s.step('取消勾選「只看我建立的」', mine0, 'click');
  await searchSetting(s, RUN_CLS);
  await s.step(`點設定「${RUN_CLS}」右邊的「›」，右側滑出詳細設定`, p.getByRole('button', { name: `查看「${RUN_CLS}」的詳細設定`, exact: true }).first(), 'click');
  const detailPanel = p.getByRole('dialog', { name: RUN_CLS });
  await expect(detailPanel).toBeVisible();
  await s.step('按面板下方的「複製」', detailPanel.getByRole('button', { name: `複製「${RUN_CLS}」`, exact: true }), 'click', {
    detail: '先複製一份再修改，原來的設定保持不變。',
  });
  const copied = p.getByRole('status').filter({ hasText: /已複製為「.+」。/ }).first();
  await expect(copied).toBeVisible({ timeout: 30_000 });
  const COPY = /已複製為「(.+)」。/.exec(await copied.innerText())![1];
  console.log(`[P06-05] 複本：${COPY}`);
  await s.step(`右上角顯示「已複製為「${COPY}」。」`, copied, undefined, {
    detail: '提示約 5 秒後自動消失。已經有同名的複本時，會自動加上編號，例如「（複本 2）」。',
  });
  await s.step('按面板右上角的「✕」關閉詳細設定', detailPanel.getByRole('button', { name: '關閉', exact: true }), 'click', {
    detail: '複製後詳細設定面板不會自動關閉；面板開著時點不到後面的清單，要先關掉。',
  });
  await expect(detailPanel).toBeHidden();
  await expect(p.getByRole('link', { name: `套用「${COPY}」`, exact: true })).toBeVisible({ timeout: 30_000 });
  await s.step(`在剛複製出來的「${COPY}」按「套用」`, p.getByRole('link', { name: `套用「${COPY}」`, exact: true }).first(), 'click');
  const form = p.getByRole('form', { name: '確認並送出' });
  await expect(form).toBeVisible();
  await expect(p.getByText(`已套用訓練設定「${COPY}」`)).toBeVisible();
  await s.step('展開「進階設定：訓練回合、學習率、資料增強與其他超參數」', form.locator('summary', { hasText: /^進階設定：訓練回合/ }), 'click');
  const aug = form.locator('fieldset').filter({ has: p.locator('legend', { hasText: '資料增強' }) }).first();
  await expect(aug).toBeVisible();
  for (const [id, title, v] of AUG) {
    const f = form.locator(id);
    if (!(await f.isVisible())) {
      const d = aug.locator('details:not([open])').filter({ has: p.locator(id) }).last();
      await s.step('展開「進階設定（一般不需要調整）」', d.locator('> summary'), 'click');
    }
    await shown(s, `「${title}」填 ${v}`, f, v);
    if (id.includes('rotation')) {
      const hint = form.locator(`${id}-hint`);
      console.log(`[P06-05] 旋轉說明：${flat(await hint.innerText())}`);
      await s.step('欄位下方說明可填 0～360', f.locator('xpath=..'), undefined, {
        detail: '旋轉角度範圍可填 0～360 度；訓練時每張增強影像在「負設定值～正設定值」之間隨機旋轉，360 代表任意角度。',
      });
    }
  }
  for (const name of ['水平翻轉', '垂直翻轉']) {
    const box = form.getByRole('checkbox', { name });
    await box.check();
    await s.step(`勾選「${name}」`, box.locator('xpath=ancestor::label[1]').or(box).first(), undefined);
  }
  console.log(`[P06-05] 資料增強：${flat(await aug.innerText())}`);
  await s.step('資料增強 6 項都已設定', aug, undefined, { zoom: false, detail: '資料增強只套用在訓練集；驗證集與測試集用原始影像。' });
  const dlg = await confirmSettings(s, form, RUN_AUG, { nameCaption: `「設定名稱」改成 ${RUN_AUG}` });
  const saveHint = dlg.locator('#ts-name-save-hint');
  await expect(saveHint).toContainText('會另存成新的訓練設定');
  console.log(`[P06-05] 名稱提示：${flat(await saveHint.innerText())}`);
  await s.step('欄位下方提示會另存成新的訓練設定，原設定不變', saveHint, undefined, {
    detail: `送出時另存成新的訓練設定「${RUN_AUG}」，訓練紀錄也用這個名稱；複本「${COPY}」不變。`,
  });
  await waitJobsIdle('P06-05');
  await s.step('按面板下方的「開始訓練」', dlg.getByRole('button', { name: '開始訓練', exact: true }), 'click');
  await expect(p).toHaveURL(/\/training\/runs\/\d+$/, { timeout: 60_000 });
  const runId = /\/training\/runs\/(\d+)/.exec(p.url())![1];
  await s.wait('等待訓練完成（自動更新）', async () => {
    const final = await waitRun(p, 50);
    console.log(`[P06-05] 訓練 #${runId}：${final}`);
    expect(final).toContain('已完成');
  });
  await s.step('展開「這次訓練的資料與設定」', p.locator('summary', { hasText: '這次訓練的資料與設定' }), 'click');
  const facts = p.locator('dl.training-facts');
  await expect(facts).toContainText('360');
  console.log(`[P06-05] 訓練 #${runId}：${flat(await facts.innerText())}`);
  await s.step('「資料增強」列出這次訓練的 6 項設定（旋轉 360 等）', facts, undefined, {
    detail: '「影像前處理（Resize）」與「資料增強」兩列是這次訓練實際使用的值。',
  });
  await s.step('展開「詳細（各資料的數字…）」', p.locator('summary', { hasText: /^詳細/ }).first(), 'click');
  const all = p.locator('summary', { hasText: /^所有指標/ }).first();
  await s.step('展開「所有指標（訓練、驗證、測試）」', all, 'click');
  const allBox = p.locator('details').filter({ has: all }).first();
  console.log(`[P06-05] 所有指標：${flat(await allBox.innerText()).slice(0, 1500)}`);
  await s.step('訓練完成，各資料集的指標', allBox, undefined, { zoom: false });

  // 訓練報表的設定表同樣列出資料增強
  await p.evaluate(() => window.scrollTo(0, 0));
  const dlr = p.waitForEvent('download');
  await s.step('按「下載報表（可列印）」', p.getByRole('button', { name: /下載報表/ }).first(), 'click');
  const repFile = evidPath('06', `p06-05_F2-訓練報表-${runId}.html`);
  await (await dlr).saveAs(repFile);
  await p.goto(`file://${repFile}`);
  const repTable = p.locator('table').first();
  const rep = flat(await repTable.innerText());
  console.log(`[P06-05] 報表 #${runId} 設定：${rep}`);
  expect(rep).toContain('360');
  await s.step('下載的報表列出資料增強 6 項與 Resize 224×224', repTable, undefined, { zoom: false });
  await p.goBack();
  await expect(p.getByRole('link', { name: '前往模型部署與推論服務' })).toBeVisible();

  // 這次訓練的增強參數 1：模型的「匯出訓練原始程式碼」
  await p.evaluate(() => window.scrollTo(0, 0));
  await s.step('按「前往模型部署與推論服務」', p.getByRole('link', { name: '前往模型部署與推論服務' }), 'click');
  await s.step('點「模型部署」分頁', modelTabs(p).getByRole('link', { name: '模型部署', exact: true }), 'click');
  await s.step('點「模型下載」', p.getByRole('navigation', { name: '模型部署分頁' }).getByRole('link', { name: '模型下載' }), 'click');
  const dl = p.waitForEvent('download', { timeout: 120_000 });
  await s.step('按「匯出訓練原始程式碼」', p.getByRole('button', { name: '匯出訓練原始程式碼' }), 'click', {
    detail: '下載這次訓練的原始程式碼 zip，內含 config.json：這次訓練實際使用的設定（含 augmentation 資料增強參數與 image.resize）。',
  });
  const d = await dl;
  const zip = evidPath('06', `p06-05_F1-${d.suggestedFilename()}`);
  await d.saveAs(zip);
  const host = execSync('hostname').toString().trim();
  const when = new Date().toLocaleString('sv-SE', { timeZone: 'Asia/Taipei' });
  const list = execSync(`unzip -l '${zip}'`).toString();
  const cfgName = list.split('\n').map((l) => l.trim().split(/\s+/).pop() || '').find((n) => /(^|\/)config\.json$/.test(n))!;
  const cfg = execSync(`unzip -p '${zip}' '${cfgName}' | python3 -m json.tool --no-ensure-ascii`).toString();
  const base = zip.split('/').pop();
  fs.writeFileSync(evidPath('06', 'p06-05_C1.txt'),
    `# ${host}（MAIES） ${when}（台北時間）\n# 訓練 #${runId}「${RUN_AUG}」：模型頁「匯出訓練原始程式碼」下載的 zip\n$ unzip -l ${base}\n${list}\n$ unzip -p ${base} ${cfgName} | python3 -m json.tool --no-ensure-ascii\n${cfg}`);
  console.log(`[P06-05] config.json：${flat(cfg)}`);
  expect(cfg).toMatch(/"rotation_range": 360/);

  // 增強參數 2：訓練設定的「各階段處理程式碼」
  await s.step('按左側選單的「建模管理」', sideNav(p).getByRole('link', { name: SIDE.training, exact: true }), 'click');
  await s.step('點「訓練設定」分頁', p.getByRole('navigation', { name: '建模管理分頁' }).getByRole('link', { name: '訓練設定' }), 'click');
  const mine = p.getByRole('checkbox', { name: '只看我建立的' });
  await mine.waitFor();
  if (await mine.isChecked()) await mine.uncheck();
  await searchSetting(s, RUN_AUG);
  await s.step(`按「${RUN_AUG}」的「各階段處理程式碼」`, p.getByRole('link', { name: `各階段處理程式碼「${RUN_AUG}」`, exact: true }).first(), 'click');
  const panel = p.getByRole('region', { name: `各階段處理程式碼「${RUN_AUG}」` });
  await expect(panel.getByRole('table', { name: '流程階段' })).toBeVisible();
  const view = panel.getByRole('button', { name: /^檢視(程式碼|設定檔)「資料清理與前處理」$/ });
  await s.step('在「資料清理與前處理」按「檢視程式碼」', view.first(), 'click');
  const codeDlg = p.getByRole('dialog', { name: /^資料清理與前處理(程式碼|設定檔)$/ });
  await expect(codeDlg).toBeVisible();
  const json = codeDlg.locator('textarea[id$=".json"]').first();
  await expect(json).toBeVisible();
  const text = await json.inputValue();
  console.log(`[P06-05] 前處理設定檔：${flat(text)}`);
  expect(text).toMatch(/"rotation_range":\s*360/);
  await json.evaluate((e) => { (e as HTMLTextAreaElement).style.height = `${e.scrollHeight + 4}px`; e.scrollIntoView({ block: 'center' }); });
  await s.step('右側滑出的面板裡，設定檔記錄資料增強參數（rotation_range 360）', json, undefined, {
    detail: '面板看完按右上角「✕」或「不套用，關閉」關閉。augmentation 內的 rotation_range、width_shift_range、height_shift_range、shear_range、zoom_range、horizontal_flip、vertical_flip 就是這次訓練使用的資料增強設定。',
  });
  await s.finish();
});
