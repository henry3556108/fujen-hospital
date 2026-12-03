import fs from 'node:fs';
import { expect, test, type Page } from '@playwright/test';
import { SIDE, sideNav } from '../e2e-acceptance/helpers';
import { B, EVIDENCE, MANUAL, P_IMG, flat } from './acc-common-B';
import { startScenario } from './kit';

// 五-6（ra01）：在 ZZ素材_影像「匯入診斷結果」：用影像編號（Accession Number）與病歷號各匯入一次 CSV，各建一份標註資料集，看類別統計。
// 資料集名稱加執行時間，重跑不撞名。用這份資料集送出訓練在 acc-p05-04（同一個訓練任務，避免重複佔用 GPU）。
test('P05-06 匯入診斷結果 CSV 建立標註資料集', async ({ browser }) => {
  test.setTimeout(10 * 60_000);
  const s = await startScenario(browser, { id: 'P05-06', title: '匯入診斷結果 CSV，建立影像分類標註資料集', role: 'ra01', manual: MANUAL, project: P_IMG });
  const p = s.page;
  const t = new Date().toLocaleString('sv-SE', { timeZone: 'Asia/Taipei' }).slice(5, 16).replace(/[-: ]/g, '');
  const DS_ACC = `ZZ素材_診斷-影像編號_${t}`;
  const DS_PID = `ZZ素材_診斷-病歷號_${t}`;
  const head = (f: string) => fs.readFileSync(f, 'utf8').trim().split('\n').slice(0, 4).join('\n');
  s.section('說明', `診斷表是 CSV，第一列是欄名。本節用兩份合成診斷表：\n\n「診斷結果-影像編號.csv」（12 列，影像編號對照）：\n\n\`\`\`\n${head(B.diagAcc)}\n…\n\`\`\`\n\n「診斷結果-病歷號.csv」（6 列，病歷號對照）：\n\n\`\`\`\n${head(B.diagPid)}\n…\n\`\`\``);

  async function importCsv(pg: Page, file: string, key: 'accession_number' | 'patient_id', keyText: string, name: string) {
    await s.step('按左側選單的「影像標註」', sideNav(pg).getByRole('link', { name: SIDE.labeling, exact: true }), 'click');
    await s.step('點上方分頁「標註資料集」', pg.locator('main').getByRole('link', { name: '標註資料集', exact: true }), 'click');
    const form = pg.getByRole('form', { name: '匯入診斷結果' });
    await expect(form).toBeVisible({ timeout: 30_000 });
    await s.step('「匯入診斷結果」按「選擇檔案」，選診斷表 CSV', form.getByRole('button', { name: '選擇檔案' }), { upload: file });
    await s.step(`「用哪一種編號對照影像」選「${keyText}」`, form.locator('#csv-key'), { select: key }, {
      detail: '「編號在哪一欄」「診斷在哪一欄」預設自動辨識，欄名不同時可手動指定。',
    });
    const preview = pg.getByTestId('csv-preview');
    await expect(preview).toBeVisible({ timeout: 15_000 });
    console.log(`[P05-06] ${keyText} 預覽：${flat(await preview.innerText()).slice(0, 300)}`);
    await s.step('預覽：對照到幾筆影像、各診斷幾筆', preview, undefined, { zoom: false });
    await s.step('「匯入到哪一份標註資料集」選「建立新資料集」', form.getByRole('radio', { name: /建立新資料集/ }), 'click');
    await s.step(`「新資料集名稱」輸入 ${name}`, form.locator('#csv-dataset-name'), { fill: name });
    await s.step('按「匯入」', form.getByRole('button', { name: /^匯入/ }), 'click');
    const result = pg.getByTestId('csv-result');
    await expect(result).toBeVisible({ timeout: 60_000 });
    const txt = flat(await result.innerText());
    console.log(`[P05-06] ${keyText} 結果：${txt.slice(0, 400)}`);
    await s.step('匯入結果：建立的分類標註筆數', result, undefined, { zoom: false });
    return txt;
  }

  const r1 = await importCsv(p, B.diagAcc, 'accession_number', '影像編號（Accession Number）', DS_ACC);
  await s.step('按「查看這份標註資料集」', p.getByTestId('csv-result').getByRole('link', { name: '查看這份標註資料集' }), 'click');
  const sum = p.getByTestId('dataset-summary');
  await expect(sum).toBeVisible({ timeout: 30_000 });
  console.log(`[P05-06] 資料集摘要：${flat(await sum.innerText()).slice(0, 400)}`);
  await s.step('資料集摘要：類別與各類別筆數', sum, undefined);
  const detail = p.getByRole('table', { name: '資料集內的標註' });
  if (await detail.count()) {
    await detail.scrollIntoViewIfNeeded();
    await s.step('下方明細列出每一筆影像與診斷', detail, undefined, { zoom: false });
  }
  const url1 = p.url();

  const r2 = await importCsv(p, B.diagPid, 'patient_id', '病歷號', DS_PID);
  await s.step('按「查看這份標註資料集」', p.getByTestId('csv-result').getByRole('link', { name: '查看這份標註資料集' }), 'click');
  await expect(sum).toBeVisible({ timeout: 30_000 });
  console.log(`[P05-06] 資料集摘要（病歷號）：${flat(await sum.innerText()).slice(0, 400)}`);
  await s.step('資料集摘要：類別與各類別筆數', sum, undefined);

  fs.mkdirSync(`${EVIDENCE}/05`, { recursive: true });
  fs.writeFileSync(`${EVIDENCE}/05/p05-06_datasets.json`, JSON.stringify({ DS_ACC, DS_PID, url_acc: url1, url_pid: p.url(), r1, r2 }, null, 2));
  await s.finish();
});
