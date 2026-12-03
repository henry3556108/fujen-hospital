// 四-9：資料清洗「預覽處理結果」寫出缺值處理的結果
import { describe, expect, it } from 'vitest';
import { missingSummary } from '../../src/pages/tabular/PrepareTab';

describe('missingSummary', () => {
  it('補值：各欄補了幾筆、補什麼值，並說明訓練時用訓練集計算', () => {
    const text = missingSummary({ missing: 'impute', dropped_rows: 0, filled: [{ column: 'cholesterol', count: 11, method: 'median', value: 205 }] });
    expect(text).toBe('缺值處理：補值，cholesterol 補了 11 筆（中位數 205）。預覽用整份資料計算；訓練時改用訓練集的中位數，數字可能略有不同。');
  });
  it('補值但沒有缺值、不使用有缺值的病人、舊版 API', () => {
    expect(missingSummary({ missing: 'impute', dropped_rows: 0, filled: [] })).toContain('不需要補');
    expect(missingSummary({ missing: 'drop', dropped_rows: 11, filled: [] })).toBe('缺值處理：不使用有缺值的病人，共 11 列不使用。');
    expect(missingSummary(undefined)).toBe('');
  });
});
