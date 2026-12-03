// 標註資料集刪除（walk A2）：可刪除的才有「刪除」；被訓練用過的寫明不能刪；刪除前確認；伺服器拒絕時顯示原因。
import { describe, expect, it } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { server } from '../../src/mocks/server';
import { renderArea } from './area-render';

const DS = '*/api/projects/:pid/labels/datasets';
const counts = { annotations: 3, studies: 3, by_class: { a: 3 }, by_source: { manual: 3 }, drafts_excluded: 0 };

function ds(id: number, name: string, extra: Record<string, unknown>) {
  return { id, name, task: 'classification', scope_id: null, classes: [], created_by: 'md01', created_at: '2026-12-01T00:00:00Z',
    current: counts, latest_version: null, ...extra };
}

describe('標註資料集刪除', () => {
  it('依權限與訓練使用顯示刪除；確認後刪除', async () => {
    let list = [
      ds(1, 'ZZ驗操_診斷-影像編號', { can_delete: true, used_by_runs: [] }),
      ds(2, '訓練用', { can_delete: true, used_by_runs: [94, 95] }),
      ds(3, '別人的', { can_delete: false, used_by_runs: [] }),
    ];
    const deleted: string[] = [];
    server.use(
      http.get(DS, () => HttpResponse.json(list)),
      http.delete(`${DS}/:id`, ({ params }) => {
        deleted.push(String(params.id));
        list = list.filter((d) => String(d.id) !== String(params.id));
        return new HttpResponse(null, { status: 204 });
      }),
    );
    const { user } = await renderArea('/labeling/datasets', 'md01');
    const table = await screen.findByRole('table', { name: '標註資料集' });
    const row = (name: string) => within(table).getByRole('rowheader', { name }).closest('tr')!;
    expect(within(row('別人的')).queryByRole('button', { name: /刪除/ })).toBeNull();
    expect(within(row('訓練用')).queryByRole('button', { name: /刪除/ })).toBeNull();
    expect(row('訓練用')).toHaveTextContent('已被訓練 #94、#95 使用，不能刪除');

    await user.click(within(row('ZZ驗操_診斷-影像編號')).getByRole('button', { name: '刪除資料集 ZZ驗操_診斷-影像編號' }));
    const dialog = await screen.findByRole('dialog');
    expect(dialog).toHaveTextContent('標註本身不會刪除');
    await user.click(within(dialog).getByRole('button', { name: '刪除' }));
    await waitFor(() => expect(deleted).toEqual(['1']));
    expect(await screen.findByText(/已刪除標註資料集「ZZ驗操_診斷-影像編號」/)).toBeInTheDocument();
    await waitFor(() => expect(within(table).queryByRole('rowheader', { name: 'ZZ驗操_診斷-影像編號' })).toBeNull());
  });

  it('伺服器拒絕（例如剛被訓練使用）時顯示原因', async () => {
    server.use(
      http.get(DS, () => HttpResponse.json([ds(1, '剛被用', { can_delete: true, used_by_runs: [] })])),
      http.delete(`${DS}/:id`, () => HttpResponse.json({ detail: '標註資料集「剛被用」已被訓練 #99 使用，不能刪除。' }, { status: 409 })),
    );
    const { user } = await renderArea('/labeling/datasets', 'md01');
    await user.click(await screen.findByRole('button', { name: '刪除資料集 剛被用' }));
    await user.click(within(await screen.findByRole('dialog')).getByRole('button', { name: '刪除' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('資料衝突：標註資料集「剛被用」已被訓練 #99 使用');
  });
});
