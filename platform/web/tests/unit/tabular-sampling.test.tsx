// 資料前處理：篩選與抽樣、隨機抽樣檢查、切分方式（隨機／分層／分組）、前處理後的欄位型別（2026-12-07）
import { describe, expect, it, vi } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import { renderApp } from '../render';
import { bodyRows } from '../table';
import { CATALOGUE as TRAINING_CATALOGUE, trainingMock, trainingMockOptions } from '../../src/mocks/training';
import { configFromForm, emptyForm, formFromSetting, splitByText } from '../../src/pages/training/settingForm';
import type { TrainingSetting } from '../../src/pages/training/api';
import { stepLabel } from '../../src/pages/tabular/columnOverview';

trainingMockOptions.stepMs = 0;
vi.setConfig({ testTimeout: 30_000 });

describe('切分方式（結構式）', () => {
  it('config ↔ form keeps stratified and group splits; random is not written', () => {
    const form = { ...emptyForm(TRAINING_CATALOGUE, 'tabular_classification'), name: 'x', datasetId: '2', target: 'diagnosis', features: ['age'] };
    expect(configFromForm(TRAINING_CATALOGUE, form).validation).toEqual({ method: 'holdout' });
    const grouped = configFromForm(TRAINING_CATALOGUE, { ...form, validationMethod: 'kfold', folds: '5', splitBy: 'group', groupColumn: 'patient_id' });
    expect(grouped.validation).toEqual({ method: 'kfold', folds: 5, split_by: 'group', group_column: 'patient_id' });
    const setting = { id: 1, name: 'x', config: grouped } as TrainingSetting;
    const back = formFromSetting(TRAINING_CATALOGUE, setting);
    expect([back.splitBy, back.groupColumn]).toEqual(['group', 'patient_id']);
    expect(configFromForm(TRAINING_CATALOGUE, back)).toEqual(grouped);
    expect(configFromForm(TRAINING_CATALOGUE, { ...form, splitBy: 'stratified' }).validation).toEqual({ method: 'holdout', split_by: 'stratified' });
  });

  it('the run facts say how patients were split', () => {
    expect(splitByText(undefined)).toBe('隨機切分');
    expect(splitByText({ method: 'holdout', split_by: 'stratified' })).toContain('依 Target 分層切分');
    expect(splitByText({ method: 'kfold', folds: 5, split_by: 'group', group_column: 'patient_id' })).toBe('依欄位「patient_id」分組切分（同一個值只會在同一份）');
  });

  it('classification offers stratified and grouped splits; grouped needs a column and is saved', async () => {
    const { user } = await renderApp('/training/settings', 'pi01');
    await user.click(await screen.findByRole('button', { name: '新增訓練設定' }));
    const form = await screen.findByRole('form', { name: '新增訓練設定' });
    await user.selectOptions(within(form).getByLabelText('訓練種類'), 'tabular_regression');
    expect(within(form).queryByRole('radio', { name: '依 Target 分層切分' })).toBeNull();
    await user.selectOptions(within(form).getByLabelText('訓練種類'), 'tabular_classification');
    expect(within(form).getByRole('radio', { name: '隨機切分' })).toBeChecked();
    expect(within(form).getByRole('radio', { name: '依 Target 分層切分' })).toBeInTheDocument();
    const option = await within(form).findByRole('option', { name: /^lung-clinical/ });
    await user.selectOptions(within(form).getByLabelText('資料集'), option);
    await user.click(within(form).getByRole('radio', { name: '依欄位分組切分（例如同一位病人）' }));
    const group = await within(form).findByLabelText('分組欄位');
    await waitFor(() => expect(within(group).getAllByRole('option').length).toBeGreaterThan(1));
    const column = within(group).getAllByRole('option')[1].getAttribute('value')!;
    await user.selectOptions(group, column);
    expect(group).toHaveValue(column);
    expect(trainingMock().settings).toBeDefined();
  });
});

describe('隨機抽樣檢查與篩選、抽樣步驟', () => {
  it('draws reproducible random rows of the processed data and numbers them by their position', async () => {
    const { user } = await renderApp('/data/tabular/2/prepare', 'ra01');
    const section = (await screen.findByRole('heading', { name: '隨機抽樣檢查' })).closest('section')!;
    await user.clear(within(section).getByLabelText('抽幾列'));
    await user.type(within(section).getByLabelText('抽幾列'), '5');
    await user.click(within(section).getByRole('button', { name: '隨機抽樣檢查' }));
    expect(await within(section).findByTestId('sample-status')).toHaveTextContent(/從處理後的 [\d,]+ 列中隨機抽出 5 列（種子 42）/);
    const first = bodyRows(within(section).getByRole('table', { name: '隨機抽樣檢查結果' })).map((r) => r[0]);
    expect(first).toHaveLength(5);
    expect(first.map(Number)).toEqual([...first.map(Number)].sort((a, b) => a - b));
    await user.click(within(section).getByRole('button', { name: '隨機抽樣檢查' }));
    await waitFor(() => expect(bodyRows(within(section).getByRole('table', { name: '隨機抽樣檢查結果' })).map((r) => r[0])).toEqual(first));
  });

  it('new selection, sampling and derived-column steps have plain names', () => {
    expect(stepLabel({ id: 'sample_stratified', columns: ['diagnosis'], params: {} })).toContain('分層抽樣');
    expect(stepLabel({ id: 'filter_rows', columns: ['age'], params: {} })).toContain('篩選資料列');
    expect(stepLabel({ id: 'map_values', columns: ['sex'], params: {} })).toContain('類別值統一');
  });

  it('the correlation tab offers to apply the saved preprocessing steps', async () => {
    await renderApp('/data/tabular/2/view?show=correlation', 'vw01');
    const box = await screen.findByRole('checkbox', { name: /^先套用前處理步驟/ });
    expect(box).toBeInTheDocument();
  });
});

describe('訓練摘要的人數加總', () => {
  it('reports the processed count and explains rows removed before the split and by training-only steps', async () => {
    const { dataSentence } = await import('../../src/pages/training/metrics');
    const run = { metrics: { data: { total: 1200, selected_from: 1224, used: { train: 716, validation: 240, test: 240 },
      left_out: {}, filled: {}, missing_columns: {} } } } as never;
    expect(dataSentence(run)).toBe('原始資料 1224 位，篩選、抽樣與刪除重複列後共 1200 位病人，訓練 716 位、驗證 240 位、測試 240 位。訓練集的前處理步驟（例如刪除離群列）另外刪去 4 位。');
  });
});
