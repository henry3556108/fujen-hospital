import '../upload-env';
import { describe, expect, it } from 'vitest';
import { http, HttpResponse } from 'msw';
import { screen, waitFor, within } from '@testing-library/react';
import { server } from '../../src/mocks/server';
import { renderApp } from '../render';

const col = (name: string, type = 'str') => ({ name, type, required: true });
const dataset = (id: number, name: string, columns: ReturnType<typeof col>[]) => ({
  id,
  project_id: 1,
  name,
  original_filename: `${name}.csv`,
  object_key: '',
  original_key: '',
  schema: { columns },
  total_rows: 40,
  valid_rows: 40,
  rejected_rows: 0,
  created_by: 'ra01',
  created_at: '2026-11-18T00:00:00+00:00',
});
const ENCOUNTERS = dataset(11, 'encounters', [col('encounter_id'), col('patient_id'), col('admit_time'), col('icu_transfer', 'int')]);
const NURSING = dataset(12, 'nursing', [col('record_id'), col('encounter_id'), col('item_code'), col('measured_at'), col('value', 'float'), col('unit')]);

const REPORT = {
  anchors: 2,
  anchors_missing_key: 0,
  anchors_bad_time: 0,
  events: 100,
  events_selected: 30,
  events_used: 20,
  events_non_numeric: 2,
  events_bad_time: 1,
  events_unmatched_key: 1,
  events_outside_windows: 10,
  items_without_events: [],
  features: [
    { name: 'HR_max_0_3h', item: 'HR', aggregation: 'max', window: { start: 0, end: 3 }, missing: 1 },
    { name: 'HR_max_0_12h', item: 'HR', aggregation: 'max', window: { start: 0, end: 12 }, missing: 0 },
    { name: 'HR_max_0_24h', item: 'HR', aggregation: 'max', window: { start: 0, end: 24 }, missing: 0 },
  ],
};

function mockApi() {
  const posted: { url: string; body: any }[] = [];
  server.use(
    http.get('*/api/projects/:pid/tabular/datasets', () => HttpResponse.json([ENCOUNTERS, NURSING])),
    http.get('*/api/projects/:pid/tabular/datasets/:id/value-counts', () =>
      HttpResponse.json({ column: 'item_code', missing: 0, distinct: 2, items: [{ value: 'HR', count: 20 }, { value: 'BT', count: 10 }] }),
    ),
    http.post('*/api/projects/:pid/tabular/window-aggregate/preview', async ({ request }) => {
      posted.push({ url: request.url, body: await request.json() });
      return HttpResponse.json({
        row_count: 2,
        columns: [],
        preview: {
          total_rows: 2,
          offset: 0,
          limit: 20,
          columns: ['encounter_id', 'admit_time', 'icu_transfer', 'HR_max_0_3h', 'HR_max_0_12h', 'HR_max_0_24h'],
          rows: [
            ['E1', '2026-11-01T08:00:00', 1, 120, 120, 120],
            ['E2', '2026-11-01T20:00:00', 0, null, 75, 75],
          ],
        },
        report: REPORT,
      });
    }),
    http.post('*/api/projects/:pid/tabular/window-aggregate', async ({ request }) => {
      posted.push({ url: request.url, body: await request.json() });
      return HttpResponse.json({ dataset: dataset(13, '就診_24h', [col('encounter_id')]), report: {}, derivation: {} }, { status: 201 });
    }),
  );
  return posted;
}

describe('時間區間彙總（長格式 → 一列一次就診）', () => {
  it('builds the spec from the form, previews and creates a dataset', async () => {
    const posted = mockApi();
    const { user } = await renderApp('/data/tabular', 'ra01');
    const panel = await screen.findByRole('region', { name: /時間區間彙總/ });
    const p = within(panel);
    await user.selectOptions(p.getByLabelText('起點資料集'), '11');
    await user.selectOptions(p.getByLabelText('量測資料集'), '12');

    // 依欄名自動帶入
    expect(p.getByLabelText('起點的對應欄位')).toHaveValue('encounter_id');
    expect(p.getByLabelText('起點時間欄位')).toHaveValue('admit_time');
    expect(p.getByLabelText('量測時間欄位')).toHaveValue('measured_at');
    expect(p.getByLabelText('項目代碼欄位')).toHaveValue('item_code');
    expect(p.getByLabelText('數值欄位')).toHaveValue('value');

    await user.click(await p.findByRole('checkbox', { name: 'HR' }));
    for (const agg of ['平均', '最後一筆']) await user.click(p.getByRole('checkbox', { name: agg })); // 只留「最大」
    await user.click(p.getByRole('checkbox', { name: 'icu_transfer' }));
    expect(p.getByRole('status')).toHaveTextContent('將產生 3 個特徵欄位');

    await user.click(p.getByRole('button', { name: '試算' }));
    await p.findByRole('table', { name: '彙總結果預覽（前 20 列）' });
    expect(posted[0].body).toEqual({
      anchor_dataset_id: 11,
      event_dataset_id: 12,
      limit: 20,
      spec: {
        anchor_key: 'encounter_id',
        anchor_time: 'admit_time',
        event_key: 'encounter_id',
        event_time: 'measured_at',
        windows: [
          { start: 0, end: 3 },
          { start: 0, end: 12 },
          { start: 0, end: 24 },
        ],
        aggregations: ['max'],
        keep_columns: ['icu_transfer'],
        item_column: 'item_code',
        value_column: 'value',
        items: ['HR'],
      },
    });
    expect(p.getByText('2 筆量測的數值不是數字，已略過')).toBeInTheDocument();
    expect(p.getByText('1 筆量測的時間無法解讀，已略過')).toBeInTheDocument();
    expect(p.getByText('1 筆量測在起點資料集找不到對應，已略過')).toBeInTheDocument();

    await user.type(p.getByLabelText('新資料集名稱'), '就診_24h');
    await user.click(p.getByRole('button', { name: '建立資料集' }));
    await waitFor(() => expect(posted).toHaveLength(2));
    expect(posted[1].body.name).toBe('就診_24h');
    expect(await p.findByText(/已建立資料集「就診_24h」/)).toBeInTheDocument();
  });

  it('adds and removes windows', async () => {
    mockApi();
    const { user } = await renderApp('/data/tabular', 'ra01');
    const p = within(await screen.findByRole('region', { name: /時間區間彙總/ }));
    await user.selectOptions(p.getByLabelText('起點資料集'), '11');
    await user.selectOptions(p.getByLabelText('量測資料集'), '12');
    await user.click(p.getByRole('button', { name: '新增時間區間' }));
    expect(p.getByLabelText('時間區間 4 結束')).toHaveValue(48);
    await user.click(p.getByRole('button', { name: '刪除時間區間 1' }));
    expect(p.getByLabelText('時間區間 1 結束')).toHaveValue(12);
  });
});
