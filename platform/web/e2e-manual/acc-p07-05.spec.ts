import path from 'node:path';
import { test } from '@playwright/test';
import { C_PROJECT, MANUAL, downloadModel } from './acc-common-C';
import { CLS_MODEL } from './acc-common-B2';
import { openDownloadB } from './acc-common-BR3';
import { startScenario } from './kit';
import { before } from './acc-common-BR6';

// 七-5（ca01）：「模型下載」頁，下載訓練完成的模型。
test('P07-05 模型下載', async ({ browser }) => {
  const s = await startScenario(browser, { id: 'P07-05', title: '下載訓練完成的模型', role: 'ca01', manual: MANUAL, project: C_PROJECT });
  const p = s.page;
  before(s, { user: 'ca01', project: C_PROJECT });
  await openDownloadB(s, CLS_MODEL);
  await s.step('「下載模型檔」依模型類型提供下載', p.getByRole('region', { name: '下載模型檔' }), undefined, { zoom: false });
  const file = await downloadModel(s, '07', 'p07-05_F1', '按「下載模型」');
  await s.note('模型檔下載到電腦', { detail: `檔名「${path.basename(file).replace(/^p07-05_F1-/, '')}」（設定名稱-run訓練編號.h5）。` });
  await s.finish();
});
