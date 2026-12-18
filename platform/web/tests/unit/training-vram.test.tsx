// 訓練記憶體不足（VRAM_OOM）：訓練紀錄與訓練明細顯示實際用量與建議值，「用建議值重新送出」走 rerun（docs/specs/gpu-ticket-vram.md 9.5）。
// 模擬：名稱含「記憶體不足」的 GPU 訓練實際要用第一次宣告的 1.1 倍；表格範本預設 2.0 GB → 建議 3.0 GB。
import { describe, expect, it, vi } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { server } from '../../src/mocks/server';
import { trainingMock, trainingMockOptions } from '../../src/mocks/training';
import type { TrainingConfig } from '../../src/pages/training/api';
import { renderApp } from '../render';

trainingMockOptions.stepMs = 0;
vi.setConfig({ testTimeout: 30_000 });

function tabularConfig(): TrainingConfig {
  return {
    version: 1, kind: 'tabular_classification', source: { type: 'tabular', dataset_id: 2 }, split: { train: 0.6, validation: 0.2, test: 0.2 },
    seed: 1, tabular: { target: 'diagnosis', features: ['age', 'bmi'], steps: [], algorithm: 'random_forest' }, hyperparameters: {},
  };
}

function addSetting(name: string) {
  const s = trainingMock();
  s.settings.push({ id: s.nextSetting++, project_id: 1, name, kind: 'tabular_classification', config: tabularConfig(),
    created_by: 'pi01', updated_by: 'pi01', created_at: '2026-10-01T00:00:00Z', updated_at: '2026-10-01T00:00:00Z' });
}

/** 送出設定並等到失敗（明細頁） */
async function submitAndFail(user: { click: (el: Element) => Promise<void> }, name: string) {
  await user.click(await screen.findByRole('button', { name: `送出訓練「${name}」` }));
  await waitFor(() => expect(screen.getByTestId('run-status')).toHaveTextContent('失敗'), { timeout: 10_000 });
}

describe('訓練：記憶體不足的建議值', () => {
  it('明細顯示實際用量與建議值；用建議值重新送出後以建議值重跑並成功', async () => {
    addSetting('表格記憶體不足');
    const { user } = await renderApp('/training/settings', 'pi01');
    await submitAndFail(user, '表格記憶體不足');
    const suggestion = screen.getByTestId('run-vram-suggestion');
    expect(suggestion).toHaveTextContent('GPU 記憶體不足：這次每張宣告 2.0 GB');
    expect(suggestion).toHaveTextContent('實際用到 2.0 GB，建議改成 3.0 GB');
    expect(screen.getByTestId('run-gpu')).toHaveTextContent('1 張 × 2.0 GB（範本預設）・號碼牌 #1・最高用量 2.0 GB');

    const calls: unknown[] = [];
    server.events.on('request:start', async ({ request }) => {
      if (request.method === 'POST' && request.url.endsWith('/rerun')) calls.push(await request.clone().json());
    });
    await user.click(screen.getByRole('button', { name: '用建議值 3.0 GB 重新送出訓練 #1' }));
    await waitFor(() => expect(screen.getByRole('heading', { level: 2 })).toHaveTextContent('訓練 #2'));
    expect(calls).toEqual([{ gpu_count: 1, vram_mib: 3072 }]);
    await waitFor(() => expect(screen.getByTestId('run-status')).toHaveTextContent('完成'), { timeout: 10_000 });
    expect(trainingMock().runs[1].gpu).toMatchObject({ vram_mib: 3072, vram_source: 'user', ticket_no: 2 });
    server.events.removeAllListeners();
  });

  it('訓練紀錄清單的失敗列也有建議值與重新送出', async () => {
    addSetting('清單記憶體不足');
    const first = await renderApp('/training/settings', 'pi01');
    await submitAndFail(first.user, '清單記憶體不足');
    first.unmount();

    const { user } = await renderApp('/training', 'pi01');
    const table = await screen.findByRole('table', { name: '訓練清單' });
    const suggestion = await within(table).findByTestId('vram-suggestion-1');
    expect(suggestion).toHaveTextContent('實際用到 2.0 GB，建議改成 3.0 GB');
    await user.click(within(table).getByRole('button', { name: '用建議值 3.0 GB 重新送出訓練 #1' }));
    expect(await screen.findByText('已用建議值 3.0 GB 重新送出：訓練 #2（重跑自 #1）。')).toBeInTheDocument();
    await within(table).findByRole('cell', { name: '#2' });
  });

  it('重新送出被 GPU 容量拒絕時顯示四段說明', async () => {
    addSetting('拒絕記憶體不足');
    const { user } = await renderApp('/training/settings', 'pi01');
    await submitAndFail(user, '拒絕記憶體不足');
    server.use(
      http.post('*/api/projects/:pid/training/runs/:rid/rerun', () =>
        HttpResponse.json({ detail: { code: 'vram_exceeds_block', title: '不允許送出：VRAM 需求超過獨佔區塊上限', reason: '獨佔池每個區塊最多 24.0 GB。',
          action: '把 VRAM 需求改成 24.0 GB 以下。', technical: 'vram_exceeds_block（需要 30720 MiB，上限 24576 MiB）' } }, { status: 422 })),
    );
    await user.click(screen.getByRole('button', { name: '用建議值 3.0 GB 重新送出訓練 #1' }));
    const r = await screen.findByTestId('capacity-rejection');
    expect(r).toHaveTextContent('不允許送出：VRAM 需求超過獨佔區塊上限');
    expect(r).not.toHaveTextContent('不允許：不允許');
    expect(r).toHaveTextContent('技術代碼：vram_exceeds_block（需要 30720 MiB，上限 24576 MiB）');
    expect(r).not.toHaveTextContent('vram_exceeds_block（vram_exceeds_block');
  });

  it('沒有記憶體不足的失敗不顯示建議值', async () => {
    addSetting('一般失敗');
    const { user } = await renderApp('/training/settings', 'pi01');
    await submitAndFail(user, '一般失敗');
    expect(screen.queryByTestId('run-vram-suggestion')).toBeNull();
    expect(screen.queryByRole('button', { name: /用建議值/ })).toBeNull();
  });
});

describe('訓練失敗的下一步（2026-12-18）', () => {
  it('卡在映像的失敗顯示類別與下一步、第幾次送出，並說明平台不會自動重試', async () => {
    addSetting('映像失敗');
    const { user, unmount } = await renderApp('/training/settings', 'pi01');
    await submitAndFail(user, '映像失敗');
    unmount();
    const run = trainingMock().runs[0] as unknown as Record<string, unknown>;
    run.attempt = 2;
    run.failure = { code: 'image', title: '訓練映像不在叢集', reason: '節點上找不到訓練映像', next_step: '請管理員重新啟動平台', demo: false };
    await renderApp(`/training/runs/${run.id as number}`, 'pi01');
    const next = await screen.findByTestId('run-failure-next');
    expect(next).toHaveTextContent('訓練映像不在叢集');
    expect(next).toHaveTextContent('為什麼：節點上找不到訓練映像');
    expect(next).toHaveTextContent('下一步：請管理員重新啟動平台');
    expect(screen.getByText(/平台不會自動重試/)).toBeInTheDocument();
    expect(screen.getByText(/第 2 次送出/)).toBeInTheDocument();
  });
});
