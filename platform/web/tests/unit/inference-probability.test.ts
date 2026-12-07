import { describe, expect, it } from 'vitest';
import { formatProb } from '../../src/pages/inference/probability';

describe('formatProb', () => {
  it('shows one decimal', () => {
    expect(formatProb(0.9998)).toBe('> 99.9%');
    expect(formatProb(0.9994)).toBe('99.9%');
    expect(formatProb(0.5)).toBe('50.0%');
    expect(formatProb(0.12345)).toBe('12.3%');
  });
  it('never claims exactly 100% or 0%', () => {
    expect(formatProb(1)).toBe('> 99.9%');
    expect(formatProb(0.99996)).toBe('> 99.9%');
    expect(formatProb(0.0002)).toBe('< 0.1%');
    expect(formatProb(0)).toBe('< 0.1%');
  });
  it('missing values show a dash', () => {
    expect(formatProb(undefined)).toBe('—');
    expect(formatProb(null)).toBe('—');
    expect(formatProb(Number.NaN)).toBe('—');
  });
});
