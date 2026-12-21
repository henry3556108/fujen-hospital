// 刪除已匯入的影像（檢查／序列／單張）與檔案；匯入預檢的非 DICOM 與欄位不一致防呆。
import { describe, expect, it } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { server } from '../../src/mocks/server';
import { seriesProblem } from '../../src/pages/labeling/rejection';
import { deletedText } from '../../src/pages/imaging/DeleteImagingDialog';
import type { DeleteResult } from '../../src/pages/imaging/types';
import { buildPlan, findConflicts, skipReason, type Item, type PreflightFile } from '../../src/pages/imaging/importPlan';
import { renderData as renderApp } from './imaging-render';
import { bodyRows } from '../table';

const item = (path: string, size = 10): Item => ({ key: `${path}\u0000${size}`, path, file: new File([new Uint8Array(size)], path.split('/').pop()!) });

describe('影像刪除', () => {
  it('deletes a study after a confirm that states counts and that it cannot be undone; success is a toast', async () => {
    const { user } = await renderApp('/data/imaging', 'admin01');
    await screen.findByText(/^共 6 筆影像/);
    await user.click(screen.getByRole('button', { name: '刪除 ACC0011' }));
    const dialog = await screen.findByRole('dialog', { name: '刪除檢查 ACC0011' });
    const impact = await within(dialog).findByTestId('delete-impact');
    expect(impact).toHaveTextContent('將刪除 1 個檢查、1 個序列、4 張影像');
    expect(impact).toHaveTextContent('此動作無法復原');
    await user.click(within(dialog).getByRole('button', { name: '確認刪除' }));
    await waitFor(() => expect(screen.getByText(/已刪除 檢查 ACC0011：1 個檢查、1 個序列、4 張影像/)).toBeInTheDocument());
    await screen.findByText(/^共 5 筆影像/);
    const rows = bodyRows(await screen.findByRole('table', { name: '影像清單' }));
    expect(rows.map((r) => r[0])).not.toContain('ACC0011');
  });

  it('a viewer has no delete button', async () => {
    await renderApp('/data/imaging', 'vw01');
    await screen.findByText(/^共 6 筆影像/);
    expect(screen.queryByRole('button', { name: /^刪除 / })).not.toBeInTheDocument();
  });

  it('study detail: pick single images of a series in the side panel and delete them', async () => {
    const { user } = await renderApp('/data/imaging', 'admin01');
    await screen.findByText(/^共 6 筆影像/);
    await user.click(screen.getByRole('link', { name: '預覽 ACC0011' }));
    await user.click(await screen.findByRole('button', { name: /^管理影像 / }));
    const panel = await screen.findByRole('dialog', { name: /^管理影像：/ });
    await within(panel).findByRole('table', { name: '序列影像列表' });
    await user.click(within(panel).getByRole('checkbox', { name: '勾選第 1 張' }));
    await user.click(within(panel).getByRole('button', { name: '刪除選取的影像（1）' }));
    const dialog = await screen.findByRole('dialog', { name: /的 1 張影像$/ });
    expect(await within(dialog).findByTestId('delete-impact')).toHaveTextContent('將刪除 1 張影像');
    await user.click(within(dialog).getByRole('button', { name: '確認刪除' }));
    await waitFor(() => expect(screen.getByText(/已刪除 序列 .* 的 1 張影像：1 張影像/)).toBeInTheDocument());
  });
});

describe('影像刪除：送出時影響範圍變了', () => {
  it('a 409 at submit reloads the impact and asks for the acknowledgement again', async () => {
    const { user } = await renderApp('/data/imaging', 'admin01');
    await screen.findByText(/^共 6 筆影像/);
    const changed = {
      level: 'study',
      study: { study_instance_uid: 'x', accession_number: 'ACC0011', patient_id: 'P', study_date: '', study_description: '' },
      series_instance_uid: null,
      counts: { studies: 1, series: 1, instances: 4 },
      annotations: { total: 2, by_status: { draft: 2 } },
      label_datasets: [],
      training_runs: [],
      preparing_runs: [],
      autolabel_pending: 0,
      requires_acknowledgement: true,
      blocked: false,
      blocked_reason: '',
    };
    server.use(
      http.post('*/api/projects/:pid/imaging/delete', () =>
        HttpResponse.json({ detail: { message: '這些影像有標註或訓練引用，請先確認影響範圍再刪除', impact: changed } }, { status: 409 }),
      ),
    );
    await user.click(screen.getByRole('button', { name: '刪除 ACC0011' }));
    const dialog = await screen.findByRole('dialog', { name: '刪除檢查 ACC0011' });
    await within(dialog).findByTestId('delete-impact');
    expect(within(dialog).queryByRole('checkbox')).not.toBeInTheDocument();
    await user.click(within(dialog).getByRole('button', { name: '確認刪除' }));
    const ack = await within(dialog).findByRole('checkbox', { name: /我已確認上述影響/ });
    expect(ack).not.toBeChecked();
    expect(within(dialog).getByTestId('delete-impact')).toHaveTextContent('標註 2 筆');
    expect(within(dialog).getByRole('button', { name: '確認刪除' })).toBeDisabled();
    expect(dialog).toHaveTextContent('請先確認影響範圍再刪除');
  });
});

describe('刪除完成提示', () => {
  it('untried node files are "cleaned later", not "cannot be deleted"', () => {
    const r = { counts: { studies: 1, series: 1, instances: 4 }, annotations_deleted: 0,
      node: { deleted: 1, failed: 0, deferred: 3, kept_shared: 0 } } as unknown as DeleteResult;
    expect(deletedText('檢查 A', r)).toBe('已刪除 檢查 A：1 個檢查、1 個序列、4 張影像（影像節點有 3 張稍後清理）');
  });
});

describe('自動影像標注送出前檢查：影像類型', () => {
  it('an explicit empty modalities list means no restriction; only slice count is checked', () => {
    const req = { volume: true, min_slices: 8, modalities: [] as string[] };
    expect(seriesProblem(req, { modality: 'MR', images: 20 })).toBeNull();
    const p = seriesProblem(req, { modality: 'MR', images: 1 });
    expect(p?.code).toBe('too_few_slices');
    expect(p?.text).toContain('請改選切面數 ≥ 8 張的序列');
    expect(seriesProblem({ volume: true, min_slices: 8, modalities: ['CT'] }, { modality: 'MR', images: 20 })?.code).toBe('not_ct');
  });
});

describe('匯入預檢防呆', () => {
  it('field differences ignore files that will not be uploaded (conflict / duplicate / invalid)', () => {
    const base = { kind: 'dicom' as const, study_instance_uid: 'S1', series_instance_uid: 'SE1', patient_sex: 'F', study_date: '20260101', accession_number: 'A1' };
    const rows: [Item, PreflightFile][] = [
      [item('a/1.dcm'), { ...base, name: 'a/1.dcm', status: 'new', sop_instance_uid: '1', patient_id: 'P1' }],
      [item('a/2.dcm'), { ...base, name: 'a/2.dcm', status: 'conflict', sop_instance_uid: '2', patient_id: 'OTHER' }],
      [item('a/3.dcm'), { ...base, name: 'a/3.dcm', status: 'duplicate', sop_instance_uid: '3', patient_id: 'OLD' }],
    ];
    expect(findConflicts(rows.map(([i]) => i), new Map(rows.map(([i, r]) => [i.key, r])))).toEqual([]);
  });

  it('DICOMDIR is skipped like other junk', () => {
    expect(skipReason('cd/DICOMDIR')).toMatch(/DICOMDIR/);
  });

  it('files whose content does not match the extension are listed and not sent; the rest still go', () => {
    const rows: [Item, PreflightFile][] = [
      [item('a/1.dcm'), { name: 'a/1.dcm', kind: 'dicom', status: 'new', study_instance_uid: 'S1', series_instance_uid: 'SE1', sop_instance_uid: '1', patient_id: 'P1' }],
      [item('a/fake.dcm'), { name: 'a/fake.dcm', kind: 'dicom', status: 'invalid', reason: '副檔名是 .dcm，但內容是JPEG 圖片，不是 DICOM；不會上傳' }],
      [item('a/x.dcm'), { name: 'a/x.dcm', kind: 'dicom', status: 'conflict', study_instance_uid: 'S9', sop_instance_uid: '9', reason: '上傳會被拒收' }],
    ];
    const plan = buildPlan(rows.map(([i]) => i), new Map(rows.map(([i, r]) => [i.key, r])), false);
    expect(plan.send.map((i) => i.path)).toEqual(['a/1.dcm']);
    expect(plan.rejected.map((r) => r.item.path)).toEqual(['a/fake.dcm', 'a/x.dcm']);
    expect(plan.counts).toMatchObject({ notDicom: 1, conflict: 1 });
  });

  it('lists field differences within one study, including the study already in the project', () => {
    const dicom = (path: string, extra: Partial<PreflightFile>): [Item, PreflightFile] => [
      item(path),
      { name: path, kind: 'dicom', status: 'new', study_instance_uid: 'S1', series_instance_uid: 'SE1', sop_instance_uid: path,
        patient_id: 'P1', patient_sex: 'F', accession_number: 'A1', study_date: '20240101', ...extra },
    ];
    const rows = [
      dicom('a/1.dcm', {}),
      dicom('a/2.dcm', { patient_sex: 'M' }),
      dicom('a/3.dcm', { existing_study: { patient_id: 'P1', patient_sex: 'F', accession_number: 'A1', study_date: '20231231' } }),
    ];
    const conflicts = findConflicts(rows.map(([i]) => i), new Map(rows.map(([i, r]) => [i.key, r])));
    expect(conflicts.map((c) => c.field)).toEqual(['patient_sex', 'study_date']);
    const sex = conflicts[0];
    expect(sex.values).toEqual([
      { value: 'F', files: ['a/1.dcm', 'a/3.dcm'], existing: true },
      { value: 'M', files: ['a/2.dcm'], existing: false },
    ]);
    expect(conflicts[1].values[0]).toEqual({ value: '20231231', files: [], existing: true });
    expect(conflicts[1].rejects).toBe(false);
  });
});
