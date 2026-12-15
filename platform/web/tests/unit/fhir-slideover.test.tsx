// 2026-12-15 捲動與側欄整理：FHIR 各頁的新增／編輯／詳情改成從右側滑出（SlideOver），成功用 Toast，長清單分頁。
import { describe, expect, it } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { server } from '../../src/mocks/server';
import { renderApp } from '../render';

describe('FHIR 版面：滑出面板與分頁', () => {
  it('流量告警超過一頁時分頁，點一筆從右側滑出詳情', async () => {
    const alerts = Array.from({ length: 25 }, (_, i) => ({
      id: i + 1,
      project_id: 1,
      actor: `user${String(i + 1).padStart(2, '0')}`,
      window_start: '2026-12-01T00:00:00Z',
      request_count: 200 + i,
      threshold: 120,
      notified: i % 2 === 0,
      created_at: `2026-12-01T00:${String(i).padStart(2, '0')}:00Z`,
    }));
    server.use(http.get('*/api/projects/:pid/fhir/alerts', () => HttpResponse.json(alerts)));
    const { user } = await renderApp('/fhir/alerts');
    const table = await screen.findByRole('table', { name: '流量告警' });
    await within(table).findByText('user01');
    expect(within(table).queryByText('user25')).not.toBeInTheDocument();
    const nav = screen.getByRole('navigation', { name: '流量告警分頁' });
    await user.click(within(nav).getByRole('button', { name: '第 2 頁' }));
    expect(await within(table).findByText('user25')).toBeInTheDocument();

    await user.click(within(table).getByRole('button', { name: /user25 的告警詳情/ }));
    const panel = await screen.findByRole('dialog', { name: '流量告警詳情' });
    expect(panel).toHaveTextContent('user25');
    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('dialog', { name: '流量告警詳情' })).not.toBeInTheDocument());
  });

  it('新增排程在滑出面板；有輸入時關閉先確認', async () => {
    const { user } = await renderApp('/fhir/schedules');
    await screen.findByRole('table', { name: '排程列表' });
    expect(screen.queryByRole('form', { name: '新增排程' })).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: '＋ 新增排程' }));
    const panel = await screen.findByRole('dialog', { name: '新增排程' });
    await user.type(within(panel).getByLabelText('排程名稱（必填）'), '每小時同步');
    await user.click(within(panel).getByRole('button', { name: '關閉' }));
    const ask = await screen.findByRole('dialog', { name: '還沒儲存，確定要關閉嗎？' });
    await user.click(within(ask).getByRole('button', { name: '繼續編輯' }));
    expect(within(screen.getByRole('dialog', { name: '新增排程' })).getByLabelText('排程名稱（必填）')).toHaveValue('每小時同步');
  });

  it('新增來源成功後關閉面板，結果用 Toast 顯示', async () => {
    const { user } = await renderApp('/fhir/sources');
    await user.click(await screen.findByRole('button', { name: '＋ 新增來源' }));
    const panel = await screen.findByRole('dialog', { name: '新增來源' });
    await user.type(within(panel).getByLabelText('來源名稱（必填）'), 'adt');
    await user.type(within(panel).getByLabelText('內容'), 'patient_id');
    await user.click(within(panel).getByRole('button', { name: '新增來源' }));
    expect(await screen.findByRole('status')).toHaveTextContent('已新增來源「adt」');
    expect(screen.queryByRole('dialog', { name: '新增來源' })).not.toBeInTheDocument();
    expect(within(screen.getByRole('table', { name: '來源列表' })).getByText('adt')).toBeInTheDocument();
  });
});
