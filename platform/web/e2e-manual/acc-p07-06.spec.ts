import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import { test } from '@playwright/test';
import { C_PROJECT, MANUAL, RUN_CLS, RUN_TCLS, downloadModel, evidPath, flat, openDownload } from './acc-common-C';
import { startScenario } from './kit';

// 七-6（ca01）：影像模型下載為 Keras .h5、結構式（CSV）模型下載為 .pkl。
test('P07-06 H5 與 PKL', async ({ browser }) => {
  const s = await startScenario(browser, { id: 'P07-06', title: '影像模型 H5、結構式模型 PKL', role: 'ca01', manual: MANUAL, project: C_PROJECT });
  const p = s.page;
  await openDownload(s, RUN_CLS);
  const region = p.getByRole('region', { name: '下載模型檔' });
  console.log(`[P07-06] 影像：${flat(await region.innerText())}`);
  await s.step('影像模型的檔案格式是 .h5（Keras）', region.locator('.trn-format--active'), undefined);
  const h5 = await downloadModel(s, '07', 'p07-06_F1', '按「下載模型」');
  await openDownload(s, RUN_TCLS);
  console.log(`[P07-06] 結構式：${flat(await region.innerText())}`);
  await s.step('結構式模型的檔案格式是 .pkl', region.locator('.trn-format--active'), undefined);
  const pkl = await downloadModel(s, '07', 'p07-06_F2', '按「下載模型」');
  const ls = execFileSync('ls', ['-l', h5, pkl], { encoding: 'utf8' });
  const sha = execFileSync('sha256sum', [h5, pkl], { encoding: 'utf8' });
  const fileOut = execFileSync('file', [h5, pkl], { encoding: 'utf8' });
  const out = `主機 ${os.hostname()}　時間 ${new Date().toLocaleString('zh-TW', { timeZone: 'Asia/Taipei' })}\n$ ls -l <h5> <pkl>\n${ls}$ sha256sum <h5> <pkl>\n${sha}$ file <h5> <pkl>\n${fileOut}`;
  fs.writeFileSync(evidPath('07', 'p07-06_C1.txt'), out);
  console.log(out);
  await s.note('兩個模型檔都下載到電腦');
  await s.finish();
});
