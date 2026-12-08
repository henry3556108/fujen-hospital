import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from '@playwright/test';
import { C_PROJECT, MANUAL, downloadModel, evidPath, flat } from './acc-common-C';
import { CLS_MODEL, TCLS_MODEL } from './acc-common-B2';
import { openDownloadB } from './acc-common-BR3';
import { startScenario } from './kit';
import { before } from './acc-common-BR6';

// 七-6（ca01）：影像模型下載為 Keras .h5、結構式（CSV）模型下載為 .pkl。
test('P07-06 H5 與 PKL', async ({ browser }) => {
  const s = await startScenario(browser, { id: 'P07-06', title: '影像模型 H5、結構式模型 PKL', role: 'ca01', manual: MANUAL, project: C_PROJECT });
  const p = s.page;
  before(s, { user: 'ca01', project: C_PROJECT });
  await openDownloadB(s, CLS_MODEL);
  const region = p.getByRole('region', { name: '下載模型檔' });
  console.log(`[P07-06] 影像：${flat(await region.innerText())}`);
  await s.step('影像模型的檔案格式是 .h5（Keras）', region.locator('.trn-format--active'), undefined);
  const h5 = await downloadModel(s, '07', 'p07-06_F1', '按「下載模型」');
  await openDownloadB(s, TCLS_MODEL);
  console.log(`[P07-06] 結構式：${flat(await region.innerText())}`);
  await s.step('結構式模型的檔案格式是 .pkl', region.locator('.trn-format--active'), undefined);
  const pkl = await downloadModel(s, '07', 'p07-06_F2', '按「下載模型」');
  const ls = execFileSync('ls', ['-l', h5, pkl], { encoding: 'utf8' });
  const sha = execFileSync('sha256sum', [h5, pkl], { encoding: 'utf8' });
  const fileOut = execFileSync('file', [h5, pkl], { encoding: 'utf8' });
  // pkl 的 file 只顯示 data：用 Python 標準函式庫 pickletools 只讀 opcode（不執行、不載入）確認是 pickle
  const PK = 'import pickletools,sys; ops=list(pickletools.genops(open(sys.argv[1],"rb"))); print("pickle protocol", ops[0][1], "／最後一個 opcode", ops[-1][0].name); print("引用的模組：", sorted({a for o,a,p in ops if o.name=="SHORT_BINUNICODE" and a.startswith(("sklearn.","numpy."))}))';
  const pk = execFileSync('python3', ['-I', '-c', PK, pkl], { encoding: 'utf8' });
  const out = `主機 ${os.hostname()}　時間 ${new Date().toLocaleString('zh-TW', { timeZone: 'Asia/Taipei' })}\n$ ls -l <h5> <pkl>\n${ls}$ sha256sum <h5> <pkl>\n${sha}$ file <h5> <pkl>\n${fileOut}$ python3 -c '${PK}' <pkl>\n${pk}`;
  fs.writeFileSync(evidPath('07', 'p07-06_C1.txt'), out);
  console.log(out);
  const base = (f: string) => path.basename(f).replace(/^p07-06_F\d-/, '');
  await s.note('兩個模型檔都下載到電腦', { detail: `檔名「${base(h5)}」與「${base(pkl)}」。` });
  await s.finish();
});
