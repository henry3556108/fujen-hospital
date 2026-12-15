// 十一-3：送出的長時間操作連線中斷（瀏覽器沒收到回應、閘道 499／504）時，不直接說失敗，
// 重新讀取伺服器狀態：FHIR 執行轉換找回執行紀錄、刪除專案確認專案已不在清單。
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { server } from '../../src/mocks/server';
import { renderApp } from '../render';
import { ApiError, INTERRUPTED_MESSAGE, OFFLINE_MESSAGE, isInterrupted, networkError } from '../../src/api/client';
import { RECHECK_DELAYS_MS, recheck } from '../../src/api/recheck';
import { ApiErrorAlert } from '../../src/components/Alert';
import { INTERRUPTED_RUN_TEXT, recoverRun } from '../../src/pages/fhir/SourcesPage';
import type { FhirRun } from '../../src/pages/fhir/types';

const saved = [...RECHECK_DELAYS_MS];
beforeEach(() => {
  // 測試裡不等 2 分鐘：只讀兩次、間隔 10 毫秒
  RECHECK_DELAYS_MS.splice(0, RECHECK_DELAYS_MS.length, 0, 10);
});
afterEach(() => {
  RECHECK_DELAYS_MS.splice(0, RECHECK_DELAYS_MS.length, ...saved);
});

const run = (over: Partial<FhirRun>): FhirRun => ({
  id: 1, project_id: 1, trigger: 'manual', source_id: 3, mapping_id: 4, schedule_id: null, actor: 'admin01', status: 'succeeded',
  records_read: 1200, resources_written: { Patient: 1200 }, errors: [], planned_at: null, started_at: '2026-12-04T01:00:00Z',
  finished_at: '2026-12-04T01:00:30Z', deviation_seconds: null, duration_ms: 30000, records_per_second: 40, resources_total: 1200,
  resources_per_second: 40, timings: { read: 10, map: 500, write: 29000 }, ...over,
});

describe('連線中斷的判斷與訊息', () => {
  it('送出操作沒收到回應＝連線中斷（結果未知）；讀取時沒收到回應＝連線失敗', () => {
    expect(networkError('POST')).toMatchObject({ status: 0, code: 'interrupted', message: INTERRUPTED_MESSAGE });
    expect(networkError('delete').code).toBe('interrupted');
    expect(networkError()).toMatchObject({ status: 0, message: OFFLINE_MESSAGE });
    expect(networkError('GET').code).toBeUndefined();
    expect(isInterrupted(new ApiError(0, 'x'))).toBe(true);
    expect(isInterrupted(new ApiError(499, 'x'))).toBe(true);
    expect(isInterrupted(new ApiError(504, 'x'))).toBe(true);
    for (const status of [400, 422, 502, 503]) expect(isInterrupted(new ApiError(status, 'x'))).toBe(false);
    expect(isInterrupted(new Error('x'))).toBe(false);
  });

  it('錯誤訊息標題寫「連線中斷」，不是「連線失敗」', () => {
    render(<ApiErrorAlert error={networkError('POST')} />);
    expect(screen.getByRole('alert')).toHaveTextContent('連線中斷：連線中斷或無法連線到伺服器：如果剛才已經送出，伺服器可能仍在處理');
    expect(screen.getByRole('alert')).not.toHaveTextContent('連線失敗');
  });

  it('recheck：讀取失敗當成還沒有結果，照間隔重讀，找到就停；被取消或超過次數回 null', async () => {
    const waits: number[] = [];
    const sleep = async (ms: number) => void waits.push(ms);
    let calls = 0;
    const read = async () => {
      calls += 1;
      if (calls === 1) throw new Error('暫時讀不到');
      return calls;
    };
    expect(await recheck(read, (n) => (n >= 3 ? `第 ${n} 次` : null), { delays: [0, 5, 7, 9], sleep })).toBe('第 3 次');
    expect(waits).toEqual([5, 7]);
    expect(await recheck(async () => 1, () => null, { delays: [0, 1], sleep })).toBeNull();
    expect(await recheck(async () => 1, () => 'x', { cancelled: () => true, sleep })).toBeNull();
  });

  it('recoverRun 只認這次送出之後、同一來源與規則、自己手動執行的紀錄', async () => {
    const want = { afterId: 10, sourceId: 3, mappingId: 4, actor: 'admin01' };
    const list = [
      run({ id: 9 }), // 送出前就有的
      run({ id: 11, source_id: 5 }), // 別的來源
      run({ id: 12, mapping_id: 6 }), // 別的規則
      run({ id: 13, trigger: 'schedule' }), // 排程
      run({ id: 14, actor: 'ra01' }), // 別人
    ];
    expect(await recoverRun(async () => list, want, { delays: [0] })).toBeNull();
    expect((await recoverRun(async () => [run({ id: 16 }), run({ id: 15 }), ...list], want, { delays: [0] }))?.id).toBe(15);
  });
});

describe('十一-3 執行轉換時連線中斷', () => {
  async function prepare() {
    const { user } = await renderApp('/fhir/sources');
    await user.click(await screen.findByRole('button', { name: '＋ 新增來源' }));
    await user.type(await screen.findByLabelText('來源名稱（必填）'), 'encounters');
    await user.selectOptions(screen.getByLabelText('來源類型'), 'csv');
    await user.type(screen.getByLabelText('內容'), 'encounter_id,patient_id');
    await user.click(screen.getByRole('button', { name: '新增來源' }));
    await screen.findByText('已新增來源「encounters」');
    await user.selectOptions(screen.getByLabelText('內建規則'), 'csv-encounter');
    await user.click(screen.getByRole('button', { name: '加入' }));
    await screen.findByText('已加入對應規則「csv-encounter」');
    const form = screen.getByRole('form', { name: '執行轉換' });
    await user.selectOptions(within(form).getByLabelText('來源'), 'encounters');
    await user.selectOptions(within(form).getByLabelText('對應規則'), 'csv-encounter');
    return { user, form };
  }

  it('伺服器其實已完成：重新讀取該來源的執行紀錄，顯示那次的結果', async () => {
    const { user, form } = await prepare();
    let posted: { source_id: number; mapping_id: number } | null = null;
    const asked: string[] = [];
    server.use(
      http.post('*/api/projects/:pid/fhir/runs', async ({ request }) => {
        posted = (await request.json()) as { source_id: number; mapping_id: number };
        return HttpResponse.error(); // 瀏覽器沒收到回應
      }),
      http.get('*/api/projects/:pid/fhir/runs', ({ request }) => {
        asked.push(new URL(request.url).search);
        return HttpResponse.json(posted ? [run({ id: 147, source_id: posted.source_id, mapping_id: posted.mapping_id })] : []);
      }),
    );
    await user.click(within(form).getByRole('button', { name: '執行轉換' }));
    expect(await screen.findByText(/伺服器已完成這次轉換（執行紀錄 #147），結果如下，不需要重跑/)).toBeInTheDocument();
    expect(screen.getByText(/成功：讀取 1200 筆/)).toBeInTheDocument();
    expect(screen.queryByText(/無法連線到伺服器/)).toBeNull();
    expect(asked.some((q) => q.includes(`source_id=${posted!.source_id}`))).toBe(true);
  });

  it('還沒有紀錄：提示連線中斷、轉換可能仍在伺服器執行，請看執行紀錄再決定是否重跑', async () => {
    const { user, form } = await prepare();
    server.use(
      http.post('*/api/projects/:pid/fhir/runs', () => new HttpResponse(null, { status: 499 })),
      http.get('*/api/projects/:pid/fhir/runs', () => HttpResponse.json([])),
    );
    await user.click(within(form).getByRole('button', { name: '執行轉換' }));
    const alert = await screen.findByText(/還沒有出現這次的紀錄/);
    expect(alert.closest('.alert')).toHaveTextContent(INTERRUPTED_RUN_TEXT);
    expect(screen.queryByText(/連線失敗/)).toBeNull();
    expect(within(form).getByRole('button', { name: '執行轉換' })).toBeEnabled();
  });
});

describe('刪除專案時連線中斷', () => {
  it('專案已不在清單：顯示已刪除', async () => {
    const { user } = await renderApp('/admin/projects');
    server.use(
      http.delete('*/api/admin/projects/:id', () => HttpResponse.error()),
    );
    await user.click(await screen.findByRole('button', { name: '刪除 P1-lung-ct' }));
    // 伺服器那邊其實已刪除：之後讀到的清單沒有它
    server.use(http.get('*/api/admin/projects', () => HttpResponse.json([])));
    await user.click(within(screen.getByRole('dialog')).getByRole('button', { name: '確認刪除' }));
    expect(await screen.findByText('已刪除專案「P1-lung-ct」（連線曾中斷，已重新讀取專案清單確認）')).toBeInTheDocument();
  });

  it('專案還在：提示可能仍在刪除，不說失敗', async () => {
    const { user } = await renderApp('/admin/projects');
    server.use(http.delete('*/api/admin/projects/:id', () => HttpResponse.error()));
    await user.click(await screen.findByRole('button', { name: '刪除 P1-lung-ct' }));
    await user.click(within(screen.getByRole('dialog')).getByRole('button', { name: '確認刪除' }));
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('連線中斷：連線中斷，刪除專案「P1-lung-ct」可能仍在伺服器執行');
  });
});
