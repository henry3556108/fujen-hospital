import { describe, expect, it } from 'vitest';
import { importSourceLabel } from '../../src/pages/imaging/types';

describe('importSourceLabel', () => {
  it('分辨批次匯入程式與網頁上傳；舊資料沒有 source 視為網頁', () => {
    expect(importSourceLabel({ kind: 'dicom' })).toBe('從電腦上傳（DICOM）');
    expect(importSourceLabel({ kind: 'dicom', source: 'web' })).toBe('從電腦上傳（DICOM）');
    expect(importSourceLabel({ kind: 'dicom', source: 'importer' })).toBe('批次匯入程式（DICOM）');
    expect(importSourceLabel({ kind: 'files', source: 'importer' })).toBe('批次匯入程式（NIfTI／ITK／makesense）');
    expect(importSourceLabel({ kind: 'pacs', source: 'web' })).toBe('影像儲傳系統（PACS）');
  });
});
