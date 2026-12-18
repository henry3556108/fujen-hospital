import { describe, expect, it } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { server } from '../../src/mocks/server';
import { renderApp } from '../render';

// 失敗工作（2026-12-18）：依原因分組、白話原因與下一步、示範用另計、標為已處理、Dashboard 只算未處理的真失敗
const failure = (code: string, title: string, demo = false, acked = false) => ({
  code, title, next_step: `${title}的下一步`, demo,
  acknowledged_at: acked ? '2026-12-18T08:00:00Z' : null, acknowledged_by: acked ? 'admin01' : null,
});
const job = (id: number, f: ReturnType<typeof failure>, extra: Record<string, unknown> = {}) => ({
  id, project_id: 1, project_name: 'P1-lung-ct', user: 'ra01', kind: f.demo ? 'data-cleaning' : 'training',
  gpu_group: 'gpu-exclusive', queue: 'gpu-exclusive', status: 'failed', k8s_name: `job-${id}-x`,
  message: '原始訊息', created_at: '2026-12-18T01:00:00Z', started_at: null, finished_at: '2026-12-18T01:05:00Z',
  failure: f, demo: f.demo, attempt: 1, resubmit_of: null, ...extra,
});

function mockFailures(items: ReturnType<typeof job>[]) {
  const acked: number[] = [];
  const summary = () => {
    const open = items.filter((j) => !j.failure.demo && !j.failure.acknowledged_at && !acked.includes(j.id));
    const groups = new Map<string, { code: string; title: string; count: number }>();
    for (const j of open) {
      const g = groups.get(j.failure.code) ?? { code: j.failure.code, title: j.failure.title, count: 0 };
      g.count += 1;
      groups.set(j.failure.code, g);
    }
    return {
      total: items.length, unacknowledged: open.length,
      demo_unacknowledged: items.filter((j) => j.failure.demo && !acked.includes(j.id)).length,
      acknowledged: acked.length, by_reason: [...groups.values()],
    };
  };
  const posted: number[][] = [];
  server.use(
    http.get('*/api/admin/jobs/failures', () => HttpResponse.json({
      summary: summary(),
      items: items.map((j) => (acked.includes(j.id)
        ? { ...j, failure: { ...j.failure, acknowledged_at: '2026-12-18T09:00:00Z', acknowledged_by: 'admin01' } } : j)),
    })),
    http.post('*/api/admin/jobs/failures/acknowledge', async ({ request }) => {
      const { job_ids } = (await request.json()) as { job_ids: number[] };
      posted.push(job_ids);
      acked.push(...job_ids);
      return HttpResponse.json({ acknowledged: job_ids.length, summary: summary() });
    }),
  );
  return posted;
}

describe('失敗工作頁', () => {
  it('依原因分組、顯示下一步，示範用另列；標為已處理後從要處理的清單移除', async () => {
    const posted = mockFailures([
      job(1, failure('image', '訓練映像不在叢集')),
      job(2, failure('program', '訓練程式出錯'), { attempt: 2 }),
      job(3, failure('demo', '示範用的失敗', true)),
    ]);
    const { user } = await renderApp('/admin/compute/failures', 'admin01');
    const summary = await screen.findByRole('region', { name: '失敗原因摘要' });
    expect(summary).toHaveTextContent('要處理的失敗 2 件');
    expect(summary).toHaveTextContent('示範用的失敗 1 件');
    expect(within(summary).getByRole('button', { name: '訓練映像不在叢集：1 件' })).toBeInTheDocument();

    const table = screen.getByRole('table', { name: '失敗工作列表' });
    expect(within(table).getByText('下一步：訓練映像不在叢集的下一步')).toBeInTheDocument();
    expect(table).toHaveTextContent('第 2 次送出');
    expect(within(table).queryByText(/示範用的失敗的下一步/)).toBeNull();    // 示範用不在「要處理」

    await user.click(within(summary).getByRole('button', { name: '訓練映像不在叢集：1 件' }));
    expect(within(table).getAllByRole('row')).toHaveLength(2);                 // 表頭 + 1 列

    await user.click(within(table).getByRole('button', { name: '把工作 1 標為已處理' }));
    await waitFor(() => expect(posted).toEqual([[1]]));
    await waitFor(() => expect(screen.getByRole('region', { name: '失敗原因摘要' })).toHaveTextContent('要處理的失敗 1 件'));

    await user.click(screen.getByRole('button', { name: '示範用的失敗' }));
    expect(await within(table).findByText('下一步：示範用的失敗的下一步')).toBeInTheDocument();
    expect(within(table).getByText('示範用')).toBeInTheDocument();
  });

  it('一般使用者不能進入', async () => {
    await renderApp('/admin/compute/failures', 'vw01');
    expect(await screen.findByRole('heading', { name: '無法存取此功能' })).toBeInTheDocument();
  });
});

describe('Dashboard 失敗工作', () => {
  it('只算未處理的真失敗，分組原因與示範用另計顯示在說明', async () => {
    server.use(http.get('*/api/admin/dashboard', () => HttpResponse.json({
      generated_at: '2026-12-18T08:00:00Z', accounts: { total: 9, admin: 1, user: 8 }, projects: 37, memberships: 5,
      labeling_groups: 0, labeling_group_members: 0, tabular_datasets: 0, imaging_studies: 0, gpu_groups: 2,
      jobs: {
        total: 20, by_status: { queued: 0, running: 0, succeeded: 6, failed: 14, cancelled: 0, held: 0 },
        failures: { total: 14, unacknowledged: 1, demo_unacknowledged: 13, acknowledged: 0,
                    by_reason: [{ code: 'program', title: '訓練程式出錯', count: 1 }] },
      },
      per_project: [],
    })));
    await renderApp('/admin');
    const pending = await screen.findByRole('list', { name: '待處理事項' });
    const link = within(pending).getByRole('link', { name: '失敗工作（1 件）' });
    expect(link).toHaveAttribute('href', '/admin/compute/failures');
    expect(pending).toHaveTextContent('訓練程式出錯 1 件；示範用 13 件另計');
  });
});

describe('測試工作頁的失敗列', () => {
  it('顯示原因、下一步與第幾次送出；「重新送出」帶 resubmit_of', async () => {
    const failed = job(7, failure('image', '訓練映像不在叢集'), { attempt: 2, gpu_count: 1, vram_mib: 2048 });
    server.use(http.get('*/api/projects/:pid/jobs', () => HttpResponse.json([failed])));
    const bodies: unknown[] = [];
    server.use(http.post('*/api/projects/:pid/jobs', async ({ request }) => {
      bodies.push(await request.json());
      return HttpResponse.json({ ...failed, id: 8, status: 'queued', attempt: 3, failure: null, ticket_no: 3 }, { status: 201 });
    }));
    const { user } = await renderApp('/admin/compute/jobs', 'admin01');
    const table = await screen.findByRole('table', { name: '工作列表' });
    const note = await within(table).findByTestId('job-failure-7');
    expect(note).toHaveTextContent('訓練映像不在叢集');
    expect(note).toHaveTextContent('下一步：訓練映像不在叢集的下一步');
    expect(table).toHaveTextContent('第 2 次送出');
    await user.click(within(table).getByRole('button', { name: '重新送出工作 7' }));
    await waitFor(() => expect(bodies).toHaveLength(1));
    expect(bodies[0]).toMatchObject({ kind: 'training', resubmit_of: 7, gpu_count: 1, vram_mib: 2048, fail: false });
    expect(await screen.findByText(/已重新送出工作 7（第 3 次送出）/)).toBeInTheDocument();
  });
});

describe('常見錯誤的白話說明', () => {
  it('批次推論失敗時，顯示原因類別、為什麼、下一步與原始錯誤訊息', async () => {
    const { FailureExplain } = await import('../../src/components/FailureExplain');
    const { render } = await import('@testing-library/react');
    render(<FailureExplain failure={{ code: 'missing_values', title: '資料有缺值或無限大的數字', reason: '選來訓練的欄位裡有空白',
      next_step: '到「資料清洗」加上補值' }} />);
    const box = screen.getByTestId('failure-explain');
    expect(box).toHaveTextContent('資料有缺值或無限大的數字');
    expect(box).toHaveTextContent('為什麼：選來訓練的欄位裡有空白');
    expect(box).toHaveTextContent('下一步：到「資料清洗」加上補值');
  });
});
