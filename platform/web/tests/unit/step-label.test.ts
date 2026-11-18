import { describe, expect, it } from 'vitest';
import { STEP_NAMES, stepLabel } from '../../src/pages/tabular/columnOverview';
import { CATALOGUE } from '../../src/mocks/tabularData';

describe('stepLabel：建立訓練說明帶入的前處理步驟寫白話（手冊附錄二）', () => {
  it('uses the Chinese method name instead of the program id', () => {
    expect(stepLabel({ id: 'scale_standard', columns: ['bmi'], params: {} })).toBe('標準化（Z 分數）：bmi');
    expect(stepLabel({ id: 'impute_median', columns: [], params: {} })).toBe('中位數補值：所有適用欄位');
  });

  it('covers every method in the preprocessing catalogue with the same name', () => {
    expect(STEP_NAMES).toEqual(Object.fromEntries(CATALOGUE.map((c) => [c.id, c.name_zh])));
  });
});
