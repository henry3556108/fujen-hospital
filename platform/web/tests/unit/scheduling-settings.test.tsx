// GPU 容量與區塊（取代原「共享排程設定」；docs/specs/gpu-ticket-vram.md 第 2、3 節、9.7）。
// 模擬：驗收模式，1 張 RTX PRO 6000（97,887 MiB）切成獨佔 24 GB × 2＋共享其餘；常駐保留 Ollama 16 GB＋MONAI Label 8 GB。
import { describe, expect, it } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import { mockJobs, setSchedulingAvailable } from '../../src/mocks/scheduling';
import { createApiClient } from '../../src/api/client';
import { renderApp } from '../render';

const PAGE = '/admin/compute/capacity';

async function openEdit(user: { click: (el: Element) => Promise<void> }) {
  await user.click(await screen.findByRole('button', { name: '編輯設定' }));
  const panel = await screen.findByRole('dialog', { name: '編輯 GPU 容量設定' });
  return { panel, form: within(panel).getByRole('form', { name: '修改 GPU 容量設定' }) };
}

const blockRow = (n: number) => within(screen.getByRole('table', { name: '區塊' })).getByRole('row', { name: new RegExp(`^區塊 ${n} `) });

/** 直接以 API 送出 n 件訓練工作（P1-lung-ct 綁獨佔池） */
async function submitJobs(n: number) {
  const api = createApiClient({ base: 'http://localhost', getToken: async () => 'test-token:pi01', onUnauthorized: () => {} });
  for (let i = 0; i < n; i++) await api.post('/api/projects/1/jobs', { kind: 'training', duration_seconds: 30 });
}

describe('GPU 容量與區塊', () => {
  it('shows the physical card, the blocks with their pools and limits, and the other settings', async () => {
    await renderApp(PAGE);
    expect(await screen.findByRole('heading', { level: 1, name: 'GPU 容量與區塊' })).toBeInTheDocument();
    const cards = await screen.findByRole('table', { name: '實體卡' });
    const card = within(cards).getByRole('row', { name: /^GPU 0 / });
    expect(card).toHaveTextContent('ai-platform-worker3');
    // 總量 95.6 GB；扣驅動保留 0.5 GB、緩衝 5% 後任務空間 90.3 GB
    expect(card).toHaveTextContent('95.6 GB');
    expect(card).toHaveTextContent('90.3 GB');
    expect(blockRow(1)).toHaveTextContent('GPU 0獨佔池24.0 GB—24.0 GB');
    expect(blockRow(2)).toHaveTextContent('GPU 0獨佔池24.0 GB—24.0 GB');
    expect(blockRow(3)).toHaveTextContent('GPU 0共享池其餘全部（42.3 GB）24.0 GB18.3 GB');
    expect(screen.getByTestId('exclusive-limit')).toHaveTextContent('2 個區塊；一件工作最多 2 張，每張最多 24.0 GB');
    expect(screen.getByTestId('shared-limit')).toHaveTextContent('任務上限合計 18.3 GB（已扣常駐保留 24.0 GB）；一件工作最多 18.3 GB；同時最多 4 件');
    expect(screen.getByTestId('current-concurrent')).toHaveTextContent('4 件');
    expect(screen.getByTestId('current-timeout')).toHaveTextContent('60 分鐘');
    expect(screen.getByTestId('current-resident-ollama')).toHaveTextContent('16.0 GB');
    // 3 個區塊在同一張卡：說明不是硬體隔離
    expect(document.body).toHaveTextContent(/驗收模式.*記憶體是記帳＋框架層上限，不是硬體隔離/);
  });

  it('the old 共享排程設定 URL goes to this page', async () => {
    await renderApp('/admin/compute/shared');
    expect(await screen.findByRole('heading', { level: 1, name: 'GPU 容量與區塊' })).toBeInTheDocument();
  });

  it('editing previews the limits while typing; invalid sizes are listed and cannot be saved', async () => {
    const { user } = await renderApp(PAGE);
    const { form } = await openEdit(user);
    const size = within(form).getByLabelText('區塊 1 大小（GB，留空＝其餘全部）');
    expect(size).toHaveValue(24);
    await user.clear(size);
    await user.type(size, '20');
    // 共享區塊（其餘全部）跟著變大：任務上限 18.3 → 22.3 GB
    await waitFor(() => expect(within(form).getByTestId('preview-limit-b3')).toHaveTextContent('22.3 GB'));
    expect(within(form).getByTestId('preview-limit-b1')).toHaveTextContent('20.0 GB');
    await user.clear(size);
    await user.type(size, '80');
    await waitFor(() => expect(form).toHaveTextContent('設定不合法，不能儲存'));
    expect(form).toHaveTextContent(/GPU 0 的區塊合計 106,496 MiB，超過這張卡的任務空間 92,506 MiB/);
    await user.click(screen.getByRole('button', { name: '儲存設定' }));
    await waitFor(() => expect(form).toHaveTextContent('資料驗證失敗：GPU 0 的區塊合計 106,496 MiB'));
    // 沒存：頁面上的值不變
    expect(blockRow(1)).toHaveTextContent('24.0 GB');
  });

  it('TC-A02-07 saves 3 times and every reload shows the saved values', async () => {
    for (const [sizeGb, concurrent, timeout] of [
      ['20', '2', '30'],
      ['16', '8', '120'],
      ['24', '1', '1440'],
    ]) {
      const { user, unmount } = await renderApp(PAGE);
      const { form } = await openEdit(user);
      const size = within(form).getByLabelText('區塊 1 大小（GB，留空＝其餘全部）');
      const c = within(form).getByLabelText('共享池同時執行數上限（件）');
      const t = within(form).getByLabelText(/^工作執行時限/);
      await user.clear(size);
      await user.type(size, sizeGb);
      await user.clear(c);
      await user.type(c, concurrent);
      await user.clear(t);
      await user.type(t, timeout);
      await user.click(screen.getByRole('button', { name: '儲存設定' }));
      // 成功：面板關閉，以提示顯示結果
      expect(await screen.findByText('GPU 容量設定已儲存')).toBeInTheDocument();
      await waitFor(() => expect(screen.queryByRole('dialog', { name: '編輯 GPU 容量設定' })).toBeNull());
      unmount();

      // 重新載入：整個 App 重新掛載，值來自 API
      const again = await renderApp(PAGE);
      await screen.findByRole('table', { name: '區塊' });
      expect(blockRow(1)).toHaveTextContent(`獨佔池${Number(sizeGb).toFixed(1)} GB`);
      expect(screen.getByTestId('current-concurrent')).toHaveTextContent(`${concurrent} 件`);
      expect(screen.getByTestId('current-timeout')).toHaveTextContent(`${timeout} 分鐘`);
      expect(screen.getByText(/^admin01，/)).toBeInTheDocument();
      const { form: f2 } = await openEdit(again.user);
      expect(within(f2).getByLabelText('區塊 1 大小（GB，留空＝其餘全部）')).toHaveValue(Number(sizeGb));
      expect(within(f2).getByLabelText('共享池同時執行數上限（件）')).toHaveValue(Number(concurrent));
      expect(within(f2).getByLabelText(/^工作執行時限/)).toHaveValue(Number(timeout));
      again.unmount();
    }
  });

  it('422 out-of-range value names the field and marks it invalid', async () => {
    const { user } = await renderApp(PAGE);
    const { form } = await openEdit(user);
    const t = within(form).getByLabelText(/^工作執行時限/);
    await user.clear(t);
    await user.type(t, '1441');
    await user.click(screen.getByRole('button', { name: '儲存設定' }));
    await waitFor(() => expect(form).toHaveTextContent('工作時限（分鐘）：數值超出允許範圍'));
    expect(form).toHaveTextContent('資料驗證失敗');
    expect(t).toHaveAttribute('aria-invalid', 'true');
    expect(screen.getByTestId('current-timeout')).toHaveTextContent('60 分鐘');
  });

  it('503 from the scheduler is shown and the saved values stay', async () => {
    const { user } = await renderApp(PAGE);
    const { form } = await openEdit(user);
    setSchedulingAvailable(false);
    await user.click(screen.getByRole('button', { name: '儲存設定' }));
    await waitFor(() => expect(form).toHaveTextContent('排程服務尚未設定'));
    expect(screen.getByTestId('current-concurrent')).toHaveTextContent('4 件');
  });

  it('S5：queued jobs that would exceed the new limit are listed first; confirming fails them', async () => {
    await submitJobs(3);
    const { user } = await renderApp(PAGE);
    const { form } = await openEdit(user);
    for (const n of [1, 2]) {
      const size = within(form).getByLabelText(`區塊 ${n} 大小（GB，留空＝其餘全部）`);
      await user.clear(size);
      await user.type(size, '3');
    }
    // 試算就列出受影響的排隊工作（#3 每張 4.0 GB）
    await waitFor(() => expect(within(form).getByRole('list', { name: '受影響的排隊工作' })).toHaveTextContent('#3 工作 3'));
    await user.click(screen.getByRole('button', { name: '儲存設定' }));
    const ask = await screen.findByRole('dialog', { name: '有排隊中的工作會超過新上限' });
    expect(ask).toHaveTextContent('每張 4.0 GB，新設定每塊最多 3.0 GB');
    // 返回修改：什麼都沒變
    await user.click(within(ask).getByRole('button', { name: '返回修改' }));
    expect(mockJobs().find((j) => j.id === 3)?.status).toBe('queued');
    await user.click(screen.getByRole('button', { name: '儲存設定' }));
    await user.click(within(await screen.findByRole('dialog', { name: '有排隊中的工作會超過新上限' })).getByRole('button', { name: '確認儲存（這些工作會失敗）' }));
    expect(await screen.findByText('GPU 容量設定已儲存；受影響的排隊工作已標為失敗並通知送出者')).toBeInTheDocument();
    expect(mockJobs().find((j) => j.id === 3)?.status).toBe('failed');
    await waitFor(() => expect(blockRow(1)).toHaveTextContent('3.0 GB'));
  });

  it('closing the panel with unsaved changes asks first', async () => {
    const { user } = await renderApp(PAGE);
    const { form } = await openEdit(user);
    const c = within(form).getByLabelText('共享池同時執行數上限（件）');
    await user.clear(c);
    await user.type(c, '3');
    await user.click(screen.getByRole('button', { name: '取消' }));
    const ask = await screen.findByRole('dialog', { name: '還沒儲存，確定要關閉嗎？' });
    await user.click(within(ask).getByRole('button', { name: '不儲存，關閉' }));
    expect(screen.queryByRole('dialog', { name: '編輯 GPU 容量設定' })).toBeNull();
    expect(screen.getByTestId('current-concurrent')).toHaveTextContent('4 件');
  });

  it('TC-A03-03 non-admin is denied by URL', async () => {
    await renderApp(PAGE, 'pi01');
    expect(await screen.findByRole('heading', { name: '無法存取此功能' })).toBeInTheDocument();
    await renderApp('/admin/compute/gpu', 'vw01');
    await waitFor(() => expect(screen.getAllByRole('heading', { name: '無法存取此功能' })).toHaveLength(2));
  });

  it('tabs lead to the other scheduling pages', async () => {
    const { user } = await renderApp(PAGE);
    await screen.findByRole('navigation', { name: 'GPU／CPU 伺服器管理分頁' });
    for (const [name, title] of [
      ['GPU 群組', 'GPU／CPU 伺服器管理'],
      ['節點', 'GPU／CPU 伺服器管理'],
      ['GPU Dashboard', 'GPU／CPU 伺服器管理'],
      ['佇列排程', '佇列排程'],
      ['GPU 容量與區塊', 'GPU 容量與區塊'],
    ]) {
      await user.click(within(screen.getByRole('navigation', { name: 'GPU／CPU 伺服器管理分頁' })).getByRole('link', { name }));
      expect(await screen.findByRole('heading', { level: 1, name: title })).toBeInTheDocument();
      expect(within(screen.getByRole('navigation', { name: 'GPU／CPU 伺服器管理分頁' })).getByRole('link', { name })).toHaveAttribute(
        'aria-current',
        'page',
      );
    }
  });
});
