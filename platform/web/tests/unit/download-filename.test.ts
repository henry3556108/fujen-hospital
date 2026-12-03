// 招標六／七：下載檔名保留中文。Content-Disposition 有 filename*=UTF-8''… 時優先採用，否則用 filename="…"。
import { describe, expect, it } from 'vitest';
import { filenameFromDisposition } from '../../src/api/client';
import { contentDisposition } from '../../src/mocks/training';

describe('filenameFromDisposition', () => {
  it('prefers the RFC 5987 filename* and keeps Chinese', () => {
    expect(filenameFromDisposition(`attachment; filename="download.h5"; filename*=UTF-8''%E8%82%BA%E7%B5%90%E7%AF%80.h5`, 'x'))
      .toBe('肺結節.h5');
  });

  it('falls back to the plain filename, then to the given name', () => {
    expect(filenameFromDisposition('attachment; filename="inference-3.json"', 'x')).toBe('inference-3.json');
    expect(filenameFromDisposition('attachment; filename=report.html', 'x')).toBe('report.html');
    expect(filenameFromDisposition(null, 'model.pkl')).toBe('model.pkl');
    expect(filenameFromDisposition(`attachment; filename="a.zip"; filename*=UTF-8''%E0%A4`, 'x')).toBe('a.zip');
  });

  it('round-trips the header the server sends (same rule as the API)', () => {
    const header = contentDisposition('糖尿病-分類-train.zip');
    expect(header).toBe(`attachment; filename="train.zip"; filename*=UTF-8''${encodeURIComponent('糖尿病-分類-train.zip')}`);
    expect(filenameFromDisposition(header, 'x')).toBe('糖尿病-分類-train.zip');
    expect(filenameFromDisposition(contentDisposition('training-run-1-report.html'), 'x')).toBe('training-run-1-report.html');
  });
});
