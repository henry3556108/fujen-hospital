// 模型清單管理：名稱關鍵字、任務類型篩選；有 Training 權限者刪除模型（部署中不可刪）。
// 訓練紀錄：名稱關鍵字篩選；結束的訓練可刪除（等待中／訓練中只能取消；產生的模型部署中不可刪）。MSW 模擬。
import { afterEach, describe, expect, it } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import { resetInferenceMock } from '../../src/mocks/inference';
import { trainingMock } from '../../src/mocks/training';
import type { RunStatus, TrainingRun } from '../../src/pages/training/api';
import { renderApp } from '../render';

afterEach(() => resetInferenceMock());

const names = (table: HTMLElement) => within(table).getAllByRole('rowheader').map((h) => h.textContent);

describe('模型清單：篩選與刪除', () => {
  it('filters by name keyword and task type', async () => {
    const { user } = await renderApp('/models', 'pi01');
    const table = await screen.findByRole('table', { name: '模型清單' });
    expect(names(table)).toHaveLength(3);
    const search = screen.getByRole('search', { name: '篩選模型' });
    expect(within(search).getByRole('status')).toHaveTextContent('共 3 個模型');

    await user.type(within(search).getByLabelText('名稱關鍵字'), 'CNN');
    expect(names(table)).toEqual([expect.stringContaining('modality-cnn-run2')]);
    expect(within(search).getByRole('status')).toHaveTextContent('符合 1 個（共 3 個）');

    await user.clear(within(search).getByLabelText('名稱關鍵字'));
    await user.selectOptions(within(search).getByLabelText('任務類型'), '物件偵測');
    expect(names(table)).toEqual([expect.stringContaining('nodule-det-run3')]);

    await user.type(within(search).getByLabelText('名稱關鍵字'), '試參');
    expect(within(table).getByText('沒有符合條件的模型。')).toBeInTheDocument();
  });

  it('deletes a model after confirmation and writes the success message', async () => {
    const { user } = await renderApp('/models', 'pi01');
    const table = await screen.findByRole('table', { name: '模型清單' });
    await user.click(within(table).getByRole('button', { name: '刪除模型 nodule-det-run3' }));
    const dialog = await screen.findByRole('dialog', { name: '刪除模型' });
    expect(dialog).toHaveTextContent('訓練紀錄（訓練 #103）仍會保留');
    await user.click(within(dialog).getByRole('button', { name: '刪除' }));
    expect(await screen.findByText('已刪除模型「nodule-det-run3」。訓練紀錄仍保留在建模管理。')).toBeInTheDocument();
    await waitFor(() => expect(names(screen.getByRole('table', { name: '模型清單' }))).toHaveLength(2));
    expect(screen.queryByText('nodule-det-run3')).toBeNull();
  });

  it('a deployed model shows why it cannot be deleted', async () => {
    trainingMock().deployments.push({ id: 1, project_id: 1, model_id: 101, name: 'model-101', allowed_users: ['pi01'], open_to_all: false,
      created_by: 'pi01', created_at: '2026-09-30T00:00:00Z' } as never);
    await renderApp('/models', 'pi01');
    const table = await screen.findByRole('table', { name: '模型清單' });
    const row = within(table).getByRole('row', { name: /diagnosis-rf-run1/ });
    expect(row).toHaveTextContent('部署中，要先停止部署才能刪除');
    expect(within(row).queryByRole('button', { name: /刪除模型/ })).toBeNull();
  });

  it('members without Training permission see no delete column', async () => {
    await renderApp('/models', 'vw01');
    const table = await screen.findByRole('table', { name: '模型清單' });
    expect(within(table).queryByRole('columnheader', { name: '操作' })).toBeNull();
    expect(within(table).queryByRole('button', { name: /刪除模型/ })).toBeNull();
    expect(screen.getByRole('search', { name: '篩選模型' })).toBeInTheDocument();
  });
});

function seedRun(name: string, status: RunStatus, modelId: number | null = null): number {
  const s = trainingMock();
  const id = s.nextRun++;
  s.runs.push({
    id, project_id: 1, setting_id: null, name, kind: 'image_detection', executor: 'fake', status,
    message: status === 'failed' ? '訓練失敗：測試' : '', seed: 1,
    config: { kind: 'image_detection', source: { type: 'dicom', studies: 'all' }, split: { train: 0.6, validation: 0.2, test: 0.2 }, seed: 1, hyperparameters: {} },
    dataset_version_id: id, job_id: null, parent_run_id: null, metrics: {}, artifacts: {}, created_by: 'pi01',
    created_at: '2026-10-01T00:00:00Z', started_at: null, finished_at: null, custom_source: false, model_id: modelId,
    ticks: 0, fail: false, changedMs: 0,
  } as unknown as TrainingRun & { ticks: number; fail: boolean; changedMs: number });
  if (modelId !== null) {
    s.models.push({ id: modelId, run_id: id, project_id: 1, name: `${name}-run${id}`, kind: 'image_detection', format: 'h5', sha256: 'a'.repeat(64),
      filename: 'm.h5', created_by: 'pi01', created_at: '2026-10-01T00:00:00Z', card: {} } as never);
  }
  return id;
}

describe('訓練紀錄：名稱篩選與刪除', () => {
  it('filters by name keyword and deletes a failed run after confirmation', async () => {
    const failed = seedRun('ZZ素材_試參-偵測', 'failed');
    seedRun('肺結節偵測', 'succeeded');
    const { user } = await renderApp('/training', 'pi01');
    const table = await screen.findByRole('table', { name: '訓練清單' });
    await waitFor(() => expect(within(table).getAllByRole('row')).toHaveLength(3));
    await user.type(screen.getByLabelText('名稱關鍵字'), '試參');
    await waitFor(() => expect(within(table).getAllByRole('row')).toHaveLength(2));

    await user.click(within(table).getByRole('button', { name: `刪除 #${failed}` }));
    const dialog = await screen.findByRole('dialog', { name: '刪除訓練紀錄' });
    expect(dialog).toHaveTextContent(`確定要刪除訓練 #${failed}「ZZ素材_試參-偵測」（失敗）嗎？`);
    await user.click(within(dialog).getByRole('button', { name: '刪除' }));
    expect(await screen.findByText(`已刪除訓練 #${failed}「ZZ素材_試參-偵測」。`)).toBeInTheDocument();
    expect(trainingMock().runs.map((r) => r.name)).toEqual(['肺結節偵測']);
    expect(await screen.findByText('沒有符合篩選條件的訓練。')).toBeInTheDocument();
  });

  it('an unfinished run only offers 取消; a run whose model is deployed is refused with the reason', async () => {
    const queued = seedRun('排隊中', 'queued');
    const deployedRun = seedRun('已部署', 'succeeded', 9001);
    trainingMock().deployments.push({ id: 1, project_id: 1, model_id: 9001, name: 'det-1', allowed_users: [], open_to_all: false,
      created_by: 'pi01', created_at: '2026-10-01T00:00:00Z' } as never);
    const { user } = await renderApp('/training', 'pi01');
    const table = await screen.findByRole('table', { name: '訓練清單' });
    const row = await within(table).findByRole('row', { name: new RegExp(`#${queued}`) });
    expect(within(row).getByRole('button', { name: `取消 #${queued}` })).toBeInTheDocument();
    expect(within(row).queryByRole('button', { name: `刪除 #${queued}` })).toBeNull();

    await user.click(within(table).getByRole('button', { name: `刪除 #${deployedRun}` }));
    const dialog = await screen.findByRole('dialog', { name: '刪除訓練紀錄' });
    expect(dialog).toHaveTextContent('這次訓練產生的模型、推論服務歷史紀錄與訓練的日誌');
    await user.click(within(dialog).getByRole('button', { name: '刪除' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('請先到「模型部署」停止部署再刪除');
    expect(trainingMock().runs.some((r) => r.id === deployedRun)).toBe(true);
  });
});
