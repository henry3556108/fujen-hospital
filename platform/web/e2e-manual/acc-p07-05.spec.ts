import { test } from '@playwright/test';
import { C_PROJECT, MANUAL, RUN_CLS, downloadModel, openDownload } from './acc-common-C';
import { startScenario } from './kit';

// 七-5（ca01）：「模型下載」頁，下載訓練完成的模型。
test('P07-05 模型下載', async ({ browser }) => {
  const s = await startScenario(browser, { id: 'P07-05', title: '下載訓練完成的模型', role: 'ca01', manual: MANUAL, project: C_PROJECT });
  const p = s.page;
  await openDownload(s, RUN_CLS);
  await s.step('「下載模型檔」依模型類型提供下載', p.getByRole('region', { name: '下載模型檔' }), undefined, { zoom: false });
  await downloadModel(s, '07', 'p07-05_F1', '按「下載模型」');
  await s.note('模型檔下載到電腦');
  await s.finish();
});
