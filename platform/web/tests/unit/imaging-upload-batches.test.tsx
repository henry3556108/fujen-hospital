import '../upload-env';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { server } from '../../src/mocks/server';
import { fixtureFile } from '../fixtures';
import { renderData as renderApp } from './imaging-render';
import { bodyRows } from '../table';
import { BATCH_LIMITS, buildPlan, confirmLeave, makeBatches, setUploading, skipReason, type Item, type PreflightFile } from '../../src/pages/imaging/importPlan';

const STUDY1 = [1, 2, 3].map((s) => `imaging/study_0001/series_001/IM000${s}.dcm`);
const withPath = (f: File, path: string) => Object.defineProperty(f, 'webkitRelativePath', { value: path });
const item = (path: string, size = 10): Item => ({ key: `${path}\u0000${size}`, path, file: new File([new Uint8Array(size)], path.split('/').pop()!) });

describe('importPlan', () => {
  it('skips junk the same way as the API', () => {
    expect(skipReason('a/Thumbs.db')).toMatch(/系統產生/);
    expect(skipReason('a/.DS_Store')).toMatch(/隱藏/);
    expect(skipReason('.git/config')).toMatch(/隱藏/);
    expect(skipReason('a/desktop.ini')).toMatch(/系統產生/);
    expect(skipReason('a/notes.txt')).toMatch(/\.txt/);
    expect(skipReason('a/IM0001')).toBeNull();
    expect(skipReason('a/IM0001.dcm')).toBeNull();
    expect(skipReason('a/case_label.nii.gz')).toBeNull();
  });

  it('batches DICOM first, then label files, by count and size', () => {
    const send = [item('x/a_label.nii.gz', 5), ...Array.from({ length: 5 }, (_, i) => item(`s/IM${i}.dcm`, 40)), item('x/m.json', 5)];
    const batches = makeBatches(send, 2, 100);
    expect(batches.map((b) => [b.endpoint, b.items.length])).toEqual([
      ['dicom', 2],
      ['dicom', 2],
      ['dicom', 1],
      ['files', 2],
    ]);
    // 單檔超過大小上限也自成一批
    expect(makeBatches([item('big.dcm', 500), item('s.dcm', 1)], 50, 100).map((b) => b.items.length)).toEqual([1, 1]);
  });

  it('counts patients/studies/series, dedupes SOP within the batch and warns about unpaired labels', () => {
    const dicom = (path: string, sop: string, extra: Partial<PreflightFile> = {}): [Item, PreflightFile] => [
      item(path),
      { name: path, kind: 'dicom', status: 'new', patient_id: 'P1', study_instance_uid: 'S1', series_instance_uid: 'SE1', sop_instance_uid: sop, accession_number: 'A1', ...extra },
    ];
    const rows: [Item, PreflightFile][] = [
      dicom('a/1.dcm', '1'),
      dicom('a/2.dcm', '2', { series_instance_uid: 'SE2' }),
      dicom('copy/1.dcm', '1'),
      dicom('b/1.dcm', '9', { status: 'duplicate', reason: '已在專案' }),
      dicom('c/1.dcm', '10', { status: 'pending_review', patient_id: 'P2', study_instance_uid: 'S2', accession_number: 'ZZ1' }),
      [item('n/case9_label.nii.gz'), { name: 'n/case9_label.nii.gz', kind: 'nifti', status: 'new', role: 'label', case: 'case9', image_in_project: false }],
      [item('m/boxes.json'), { name: 'm/boxes.json', kind: 'makesense', status: 'new', role: 'label', file_names: ['a/1.dcm', 'gone/9.dcm'], matched_in_project: [] }],
      [item('Thumbs.db'), { name: 'Thumbs.db', kind: 'skip', status: 'skip', reason: '系統產生的檔案，略過' }],
    ];
    const items = rows.map(([i]) => i);
    const results = new Map(rows.map(([i, r]) => [i.key, r]));
    const plan = buildPlan(items, results, false);
    expect(plan.send.map((i) => i.path)).toEqual(['a/1.dcm', 'a/2.dcm', 'c/1.dcm', 'n/case9_label.nii.gz', 'm/boxes.json']);
    expect(plan.dicom).toEqual({ patients: 2, studies: 2, series: 3, images: 3 });
    expect(plan.counts).toMatchObject({ new: 4, duplicate: 2, pending: 1, skip: 1 });
    expect(plan.pendingAccessions).toEqual(['ZZ1']);
    expect(plan.warnings.join('\n')).toMatch(/case9_label.*找不到對應的影像/);
    expect(plan.warnings.join('\n')).toMatch(/boxes\.json：有 1 張影像.*gone\/9\.dcm/);
    // 勾「已在專案的檔案也送出」：已在專案的照送，本批內重複的仍只送一次
    expect(buildPlan(items, results, true).send.map((i) => i.path)).toContain('b/1.dcm');
    expect(buildPlan(items, results, true).send.map((i) => i.path)).not.toContain('copy/1.dcm');
  });

  it('confirmLeave asks only while uploading', () => {
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
    expect(confirmLeave()).toBe(true);
    setUploading(true);
    expect(confirmLeave()).toBe(false);
    setUploading(false);
    expect(confirm).toHaveBeenCalledTimes(1);
    confirm.mockRestore();
  });
});

describe('從電腦上傳（分批）', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    BATCH_LIMITS.files = 50;
    server.events.removeAllListeners();
  });

  it('adds files and folders cumulatively, dedupes, removes and skips junk without counting it as failed', async () => {
    const { user } = await renderApp('/data/imaging/import', 'ra01');
    const form = await screen.findByRole('form', { name: '從電腦上傳' });
    await user.upload(within(form).getByLabelText(/^加入資料夾/), [
      ...STUDY1.slice(0, 2).map((p) => withPath(fixtureFile(p), p.replace('imaging/', ''))),
      withPath(fixtureFile('imaging/notes.txt', 'Thumbs.db'), 'study_0001/Thumbs.db'),
    ]);
    await user.upload(within(form).getByLabelText(/^加入檔案/), [fixtureFile(STUDY1[2]), fixtureFile('imaging/notes.txt', 'readme.txt')]);
    // 同一個資料夾再加一次不會重複
    await user.upload(within(form).getByLabelText(/^加入資料夾/), [withPath(fixtureFile(STUDY1[0]), 'study_0001/series_001/IM0001.dcm')]);
    // 「加入檔案」只列影像格式（readme.txt 不會被選到）；重複加入同一個檔案不重複
    expect(within(form).getByRole('status')).toHaveTextContent('已加入 4 個檔案');
    await user.click(within(form).getByRole('button', { name: '移除 IM0003.dcm' }));
    expect(within(form).getByRole('status')).toHaveTextContent('已加入 3 個檔案');

    const preflight = await within(form).findByRole('region', { name: '預檢結果' });
    expect(preflight).toHaveTextContent('DICOM：1 位病人、1 個檢查、1 個序列、2 張');
    expect(preflight).toHaveTextContent('略過 1 個不是影像的檔案');
    await user.click(within(preflight).getByText('展開明細（依病人 → 檢查 → 序列）'));
    expect(within(preflight).getByRole('list', { name: '預檢明細' })).toHaveTextContent('病人 PAT0001');
    expect(within(preflight).getByRole('list', { name: '預檢明細' })).toHaveTextContent('ACC0001');

    await user.click(within(form).getByRole('button', { name: '開始上傳（2 個檔案，分 1 批）' }));
    const table = await within(form).findByRole('table', { name: 'DICOM 匯入結果逐檔結果' });
    expect(bodyRows(table).map((r) => r[1])).toEqual(['新增', '新增']);
    expect(screen.getByRole('region', { name: 'DICOM 匯入結果' })).toHaveTextContent('新增 2、重複 0、失敗 0');
    expect(within(form).getByText(/沒有上傳的檔案（1）/)).toBeInTheDocument();
  });

  it('re-reads DICOM whose header is larger than 64 KB when the API answers need_more', async () => {
    let calls = 0;
    server.use(
      http.post('/api/projects/:pid/imaging/import/preflight', () => {
        calls += 1;
        if (calls === 1) {
          return HttpResponse.json({ files: [{ name: 'IM0001.dcm', kind: 'dicom', status: 'need_more' }], accession_list: false });
        }
        return undefined;
      }),
    );
    const { user } = await renderApp('/data/imaging/import', 'ra01');
    const form = await screen.findByRole('form', { name: '從電腦上傳' });
    await user.upload(within(form).getByLabelText(/^加入檔案/), [fixtureFile(STUDY1[0])]);
    const preflight = await within(form).findByRole('region', { name: '預檢結果' });
    expect(calls).toBe(2);
    expect(preflight).toHaveTextContent('DICOM：1 位病人、1 個檢查、1 個序列、1 張');
    expect(preflight).not.toHaveTextContent('讀不到內容');
  });

  it('sends later batches with job_id so one upload is one import record, and shows progress', async () => {
    const urls: string[] = [];
    server.events.on('request:start', ({ request }) => {
      if (/\/imaging\/(dicom|files)/.test(request.url)) urls.push(new URL(request.url).search);
    });
    BATCH_LIMITS.files = 1;
    const { user } = await renderApp('/data/imaging/import', 'ra01');
    const form = await screen.findByRole('form', { name: '從電腦上傳' });
    await user.upload(within(form).getByLabelText(/^加入檔案/), STUDY1.map((p) => fixtureFile(p)));
    await user.click(await within(form).findByRole('button', { name: '開始上傳（3 個檔案，分 3 批）' }));
    await within(form).findByRole('table', { name: 'DICOM 匯入結果逐檔結果' });
    expect(urls).toEqual(['', '?job_id=1', '?job_id=1']);
    expect(screen.getByRole('region', { name: 'DICOM 匯入結果' })).toHaveTextContent('新增 3、重複 0、失敗 0');
    await user.click(within(screen.getByRole('navigation', { name: '影像分頁' })).getByRole('link', { name: '匯入紀錄' }));
    const jobs = await screen.findByRole('table', { name: '匯入紀錄' });
    expect(bodyRows(jobs)).toHaveLength(1);
  });

  it('retries a failed batch once automatically, then offers 重傳失敗的檔案', async () => {
    let calls = 0;
    server.use(
      http.post('/api/projects/:pid/imaging/dicom', () => {
        calls++;
        return HttpResponse.json({ detail: '伺服器忙碌' }, { status: 503 });
      }, { once: false }),
    );
    const { user } = await renderApp('/data/imaging/import', 'ra01');
    const form = await screen.findByRole('form', { name: '從電腦上傳' });
    await user.upload(within(form).getByLabelText(/^加入檔案/), [fixtureFile(STUDY1[0])]);
    await user.click(await within(form).findByRole('button', { name: /^開始上傳（1 個檔案/ }));
    expect(await within(form).findByText(/^1 個檔案送不出去/)).toBeInTheDocument();
    expect(calls).toBe(2);
    server.resetHandlers();
    await user.click(within(form).getByRole('button', { name: '重傳失敗的檔案' }));
    const table = await within(form).findByRole('table', { name: 'DICOM 匯入結果逐檔結果' });
    expect(bodyRows(table)[0].slice(0, 2)).toEqual(['IM0001.dcm', '新增']);
    expect(within(form).queryByText(/個檔案送不出去/)).toBeNull();
  });

  it('stop leaves the remaining batches unsent; leaving mid-upload asks first', async () => {
    BATCH_LIMITS.files = 1;
    let release: () => void = () => {};
    server.use(
      http.post('/api/projects/:pid/imaging/dicom', async () => {
        await new Promise<void>((r) => (release = r));
        return undefined as unknown as Response;
      }, { once: true }),
    );
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
    const { user } = await renderApp('/data/imaging/import', 'ra01');
    const form = await screen.findByRole('form', { name: '從電腦上傳' });
    await user.upload(within(form).getByLabelText(/^加入檔案/), STUDY1.map((p) => fixtureFile(p)));
    await user.click(await within(form).findByRole('button', { name: '開始上傳（3 個檔案，分 3 批）' }));
    const progress = await within(form).findByRole('progressbar', { name: /^上傳中：第 1／3 批/ });
    expect(progress).toHaveAttribute('aria-valuemax', '3');
    expect(confirmLeave()).toBe(false);
    // 上傳中按其他頁的連結：先問，取消就留在原頁
    await user.click(within(screen.getByRole('navigation', { name: '影像分頁' })).getByRole('link', { name: '匯入紀錄' }));
    expect(confirm).toHaveBeenCalled();
    expect(screen.getByRole('form', { name: '從電腦上傳' })).toBeInTheDocument();
    // 瀏覽器「上一頁」：有緩衝的同網址紀錄；按了先問，取消就把緩衝補回去、留在原頁
    expect(window.history.state?.uploadGuard).toBe(true);
    const asked = confirm.mock.calls.length;
    const push = vi.spyOn(window.history, 'pushState');
    window.dispatchEvent(new PopStateEvent('popstate'));
    expect(confirm.mock.calls.length).toBe(asked + 1);
    expect(push).toHaveBeenCalledWith(expect.objectContaining({ uploadGuard: true }), '', window.location.href);
    push.mockRestore();
    expect(screen.getByRole('form', { name: '從電腦上傳' })).toBeInTheDocument();
    await user.click(within(form).getByRole('button', { name: '停止' }));
    release();
    expect(await within(form).findByText(/^已停止/)).toBeInTheDocument();
    expect(form).toHaveTextContent('其餘 2 個沒有上傳');
    await waitFor(() => expect(screen.getByRole('region', { name: 'DICOM 匯入結果' })).toHaveTextContent('新增 1'));
  });
});
