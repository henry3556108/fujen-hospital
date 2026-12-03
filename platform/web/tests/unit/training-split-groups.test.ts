// 六-1：影像訓練以病例／研究為單位切分。3 個病例、每個 16 張切片時三組都是 16 張，畫面要說明是不同病例、沒有重疊；
// 切不出驗證或測試集時明講「資料不足」。
import { describe, expect, it } from 'vitest';
import type { TrainingRun } from '../../src/pages/training/api';
import { splitCountText, splitSentence } from '../../src/pages/training/metrics';

function run(kind: TrainingRun['kind'], samples: Record<string, number>): TrainingRun {
  return { id: 47, kind, metrics: { samples } } as unknown as TrainingRun;
}

describe('影像訓練的切分說明', () => {
  it('三個病例各一組：說明各組不重疊、病例很少', () => {
    const r = run('image_segmentation', { train: 16, validation: 16, test: 16 });
    const text = splitSentence(r, { train: 1, validation: 1, test: 1 });
    expect(text).toContain('以病例為單位切分');
    expect(text).toContain('訓練 1 個病例（16 張）、驗證 1 個病例（16 張）、測試 1 個病例（16 張），各組沒有重疊');
    expect(text).toContain('病例數很少（共 3 個）');
    expect(splitCountText(r, 'validation', { train: 1, validation: 1, test: 1 })).toBe('1 個病例、16 張');
  });

  it('偵測以研究為單位；病例足夠時不加提醒', () => {
    const r = run('image_detection', { train: 30, validation: 10, test: 10 });
    const text = splitSentence(r, { train: 6, validation: 3, test: 3 });
    expect(text).toContain('以研究為單位切分');
    expect(text).not.toContain('很少');
  });

  it('只有 2 個病例：明講資料不足、切不出驗證集與測試集', () => {
    const r = run('image_segmentation', { train: 32, validation: 0, test: 0 });
    const text = splitSentence(r, { train: 2, validation: 0, test: 0 });
    expect(text).toContain('資料不足：只有 2 個病例，切不出驗證集與測試集');
  });

  it('結構式或舊版 API（沒有病例數）維持原本的筆數', () => {
    const r = run('tabular_classification', { train: 6, validation: 2, test: 2 });
    expect(splitSentence(r, null)).toBe('');
    expect(splitCountText(r, 'test', null)).toBe('2 筆');
    expect(splitCountText(run('image_segmentation', { test: 16 }), 'test', undefined)).toBe('16 筆');
  });
});
