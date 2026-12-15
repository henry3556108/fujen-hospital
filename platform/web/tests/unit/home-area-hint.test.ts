// 專案首頁「可以做的事」：沒有 Labeling（不能匯入）時數據管理只寫「查看」（smoke G1-12：檢視者不能加入影像）
import { describe, expect, it } from 'vitest';
import { areaHint } from '../../src/pages/home/HomePage';

describe('areaHint', () => {
  it('data hint depends on whether the user can import', () => {
    expect(areaHint('data', true)).toBe('加入或查看影像與結構式資料');
    expect(areaHint('data', false)).toBe('查看影像與結構式資料');
    expect(areaHint('training', false)).toBe('用整理好的資料訓練模型');
  });
});
