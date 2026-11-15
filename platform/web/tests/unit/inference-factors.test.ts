import { describe, expect, it } from 'vitest';
import { tableColumns } from '../../src/pages/inference/InferencePage';
import type { Model } from '../../src/pages/inference/api';

const model = { id: 1, name: 'm', kind: 'tabular_classification', format: 'pkl', sha256: '', filename: 'model.pkl', created_by: 'pi01',
  created_at: '', card: { target: 'diagnosis', classes: ['0', '1'] } } as unknown as Model;

describe('推論結果：每位病人的主要影響因素', () => {
  it('shows prediction_factors as 主要影響因素 after the probability, before the note', () => {
    const result = {
      prediction_column: 'prediction', positive_label: '1',
      columns: ['id', 'age', 'prediction_positive_probability', 'prediction_factors', 'prediction', 'prediction_probability', 'prediction_note'],
      rows: [['a', '72', '0.8', 'age 72 → 提高 diagnosis＝1 的機率', '1', '0.8', 'diagnosis＝1 的機率 80%']],
    };
    const shown = tableColumns(result, model);
    expect(shown.map((c) => c.head)).toEqual(['id', '預測結果', 'diagnosis＝1 的機率', '主要影響因素', '說明', 'age']);
    expect(shown.find((c) => c.key === 'factors')?.value(result.rows[0], 0)).toBe('age 72 → 提高 diagnosis＝1 的機率');
  });

  it('old results without the column look the same as before', () => {
    const result = { prediction_column: 'prediction', columns: ['id', 'prediction', 'prediction_note'], rows: [['a', '1.5', '']] };
    expect(tableColumns(result, { ...model, kind: 'tabular_regression' } as Model).map((c) => c.head)).toEqual(['id', '預測結果', '說明']);
  });
});
