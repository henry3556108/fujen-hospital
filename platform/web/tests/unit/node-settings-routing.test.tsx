// 招標九-5／C-01-6 節點納管設定（儲存後重新載入一致）與九-4 工作負載路由檢查。
import { describe, expect, it } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import { renderApp } from '../render';

describe('節點納管設定', () => {
  it('編輯用途、所屬池、備註後儲存，重新載入仍一致', async () => {
    const first = await renderApp('/admin/compute/nodes', 'admin01');
    const table = await screen.findByRole('table', { name: '節點納管設定列表' });
    await first.user.click(await within(table).findByRole('button', { name: '編輯節點 ai-platform-worker2 的納管設定' }));
    const form = await screen.findByRole('form', { name: '節點納管設定「ai-platform-worker2」' });
    await first.user.selectOptions(within(form).getByLabelText('用途'), 'CPU 資料處理');
    await first.user.selectOptions(within(form).getByLabelText('所屬池'), 'cpu-data（資料清洗）');
    await first.user.type(within(form).getByLabelText('備註'), '資料清洗主機');
    await first.user.click(within(form).getByRole('button', { name: '儲存' }));
    expect(await screen.findByText('已儲存節點「ai-platform-worker2」的納管設定')).toBeInTheDocument();
    first.unmount();

    const again = await renderApp('/admin/compute/nodes', 'admin01');
    const reloaded = await screen.findByRole('table', { name: '節點納管設定列表' });
    const row = () => within(reloaded).getByRole('rowheader', { name: 'ai-platform-worker2' }).closest('tr') as HTMLElement;
    await waitFor(() => expect(row()).toHaveTextContent('CPU 資料處理'));
    expect(row()).toHaveTextContent('cpu-data');
    expect(row()).toHaveTextContent('資料清洗主機');
    await again.user.click(within(row()).getByRole('button', { name: /編輯節點/ }));
    const form2 = await screen.findByRole('form', { name: '節點納管設定「ai-platform-worker2」' });
    expect(within(form2).getByLabelText('用途')).toHaveValue('cpu-data');
    expect(within(form2).getByLabelText('備註')).toHaveValue('資料清洗主機');
  });
});

describe('工作負載路由檢查', () => {
  it('列出網頁功能、平台基礎服務與資料清洗應去的池與實際節點，可重新檢查', async () => {
    const jobs = await renderApp('/admin/compute/jobs', 'admin01');
    const form = await screen.findByRole('form', { name: '送出工作' });
    await jobs.user.selectOptions(within(form).getByLabelText('工作種類'), 'data-cleaning');
    await jobs.user.click(within(form).getByRole('button', { name: '送出工作' }));
    await screen.findByText(/已送出工作 1/);
    jobs.unmount();

    const { user } = await renderApp('/admin/compute/nodes', 'admin01');
    const table = await screen.findByRole('table', { name: '工作負載路由檢查' });
    const api = within(table).getByRole('rowheader', { name: 'api' }).closest('tr') as HTMLElement;
    expect(api).toHaveTextContent('網頁功能');
    expect(api).toHaveTextContent('cpu-web');
    expect(api).toHaveTextContent('符合');
    expect(screen.getByText(/第 1 次檢查：網頁功能 3／3 符合，平台基礎服務 3／3 符合，資料清洗 \d／1 符合/)).toBeInTheDocument();
    // B9：資料庫、物件儲存、身分驗證列在「平台基礎服務」，不在「網頁功能」
    const pg = within(table).getByRole('rowheader', { name: 'postgres' }).closest('tr') as HTMLElement;
    expect(pg).toHaveTextContent('平台基礎服務');
    expect(pg).not.toHaveTextContent('網頁功能');
    const data = within(table).getAllByRole('row').find((r) => r.textContent?.startsWith('資料清洗')) as HTMLElement;
    expect(data).toHaveTextContent('cpu-data');
    await user.click(screen.getByRole('button', { name: '重新檢查' }));
    expect(await screen.findByText(/第 2 次檢查/)).toBeInTheDocument();
  });
});
