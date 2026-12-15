import '../upload-env';
import { afterEach, describe, expect, it } from 'vitest';
import { screen, within } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { server } from '../../src/mocks/server';
import { BATCH_LIMITS } from '../../src/pages/imaging/importPlan';
import { fixtureFile } from '../fixtures';
import { renderData as renderApp } from './imaging-render';

// G3-03：某一批第一次送出時連線中斷（閘道記 499），伺服器其實已經收下；自動重試撞到唯一鍵回 409「資料重複」。
// 這一批要算成功（重讀匯入工作），不能出現紅色「N 個檔案送不出去：資料重複」。
const FILES = [1, 2, 3].map((s) => `imaging/study_0001/series_001/IM000${s}.dcm`);
const saved = { ...BATCH_LIMITS };
afterEach(() => Object.assign(BATCH_LIMITS, saved));

function job(imported: number, names: string[]) {
  return {
    id: 900, kind: 'dicom', source: 'web', status: 'succeeded', created_by: 'ra01', created_at: '2026-12-16T00:00:00Z',
    counts: { imported, duplicate: 0, failed: 0 },
    files: names.map((n) => ({ filename: n, status: 'imported', reason: '' })),
  };
}

describe('上傳中斷後重試撞到 409', () => {
  it('視為已送達：重讀匯入工作，不顯示「送不出去」', async () => {
    BATCH_LIMITS.files = 1;   // 3 個檔案分成 3 批
    const names = FILES.map((p) => p.split('/').slice(-3).join('/'));
    let posts = 0;
    let jobReads = 0;
    server.use(
      http.post('*/api/projects/:pid/imaging/dicom', ({ request }) => {
        posts += 1;
        const withJob = new URL(request.url).searchParams.get('job_id');
        if (!withJob) return HttpResponse.json(job(1, names.slice(0, 1)), { status: 201 });
        if (posts === 2) return HttpResponse.error();                                      // 第 2 批：連線中斷
        if (posts === 3) return HttpResponse.json({ detail: '資料重複，請改用其他名稱' }, { status: 409 }); // 重試撞唯一鍵
        return HttpResponse.json(job(3, names), { status: 201 });                          // 第 3 批
      }),
      http.get('*/api/projects/:pid/imaging/jobs/900', () => {
        jobReads += 1;
        return HttpResponse.json(job(2, names.slice(0, 2)));
      }),
    );
    const { user } = await renderApp('/data/imaging/import', 'ra01');
    const form = await screen.findByRole('form', { name: '從電腦上傳' });
    await user.upload(within(form).getByLabelText(/^加入檔案/), FILES.map((p) => fixtureFile(p)));
    await user.click(await within(form).findByRole('button', { name: /^開始上傳（/ }));
    await within(form).findByRole('table', { name: 'DICOM 匯入結果逐檔結果' });
    expect(posts).toBe(4);
    expect(jobReads).toBeGreaterThanOrEqual(1);
    expect(form).not.toHaveTextContent('送不出去');
    expect(form).not.toHaveTextContent('資料重複');
    expect(screen.getByRole('region', { name: 'DICOM 匯入結果' })).toHaveTextContent('新增 3、重複 0、失敗 0');
  });

  it('第一次不是中斷（伺服器直接回 409）時照舊列為送不出去', async () => {
    BATCH_LIMITS.files = 1;
    const names = FILES.map((p) => p.split('/').slice(-3).join('/'));
    let posts = 0;
    server.use(
      http.post('*/api/projects/:pid/imaging/dicom', ({ request }) => {
        posts += 1;
        if (!new URL(request.url).searchParams.get('job_id')) return HttpResponse.json(job(1, names.slice(0, 1)), { status: 201 });
        if (posts === 2) return HttpResponse.json({ detail: '資料重複，請改用其他名稱' }, { status: 409 });
        return HttpResponse.json(job(2, [names[0], names[2]]), { status: 201 });
      }),
    );
    const { user } = await renderApp('/data/imaging/import', 'ra01');
    const form = await screen.findByRole('form', { name: '從電腦上傳' });
    await user.upload(within(form).getByLabelText(/^加入檔案/), FILES.map((p) => fixtureFile(p)));
    await user.click(await within(form).findByRole('button', { name: /^開始上傳（/ }));
    await within(form).findByRole('table', { name: 'DICOM 匯入結果逐檔結果' });
    expect(posts).toBe(3);   // 409 不重試
    expect(form).toHaveTextContent('送不出去');
  });
});

describe('上傳中斷後重試撞到 409，但等不到這一批寫完', () => {
  it('列為送不出去（結果未確認），不會無聲少掉', async () => {
    const { SETTLE } = await import('../../src/pages/imaging/ImportPage');
    const keep = { ...SETTLE };
    Object.assign(SETTLE, { tries: 2, intervalMs: 10 });
    try {
      BATCH_LIMITS.files = 1;
      const names = FILES.map((p) => p.split('/').slice(-3).join('/'));
      let posts = 0;
      server.use(
        http.post('*/api/projects/:pid/imaging/dicom', ({ request }) => {
          posts += 1;
          if (!new URL(request.url).searchParams.get('job_id')) return HttpResponse.json(job(1, names.slice(0, 1)), { status: 201 });
          if (posts === 2) return HttpResponse.error();
          if (posts === 3) return HttpResponse.json({ detail: '資料重複，請改用其他名稱' }, { status: 409 });
          return HttpResponse.json(job(2, [names[0], names[2]]), { status: 201 });
        }),
        http.get('*/api/projects/:pid/imaging/jobs/900', () => HttpResponse.json(job(1, names.slice(0, 1)))),   // 一直沒到齊
      );
      const { user } = await renderApp('/data/imaging/import', 'ra01');
      const form = await screen.findByRole('form', { name: '從電腦上傳' });
      await user.upload(within(form).getByLabelText(/^加入檔案/), FILES.map((p) => fixtureFile(p)));
      await user.click(await within(form).findByRole('button', { name: /^開始上傳（/ }));
      await within(form).findByRole('table', { name: 'DICOM 匯入結果逐檔結果' });
      expect(form).toHaveTextContent('結果未確認');
    } finally {
      Object.assign(SETTLE, keep);
    }
  });
});
