import { test } from '@playwright/test';
import { apiAs } from './llm-common';
import { projectIdOf, LLM_PROJECT } from './acc-common-D';

// B 組第二輪：把 gemma-3-270m-it-GGUF 的載入設定改回原值（P08-04 前的設定）
test('B2 restore', async ({ browser }) => {
  const a = await apiAs(browser, 'admin01');
  const pid = projectIdOf(LLM_PROJECT);
  const r = await a.call('PUT', `/api/projects/${pid}/llm/models/gemma-3-270m-it-GGUF/load-config`, { quantization: '8bit', cpu: 4, memory_gb: 16, gpu_type: 'gpu-shared', gpu_count: 1 });
  console.log(`restore → ${r.status}`);
  console.log(JSON.stringify(await a.get(`/api/projects/${pid}/llm/models/catalog`)).replace(/"sha256":"\w+",?/g, '').slice(0, 1500));
  await a.close();
});
