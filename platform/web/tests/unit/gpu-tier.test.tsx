// 招標九-2／九-3：GPU 群組依等級分群（等級欄可設定、列表顯示），GPU Dashboard 與專案選 GPU 群組顯示「等級・型號」。
import { describe, expect, it } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import { renderApp } from '../render';
import { poolGroupsText } from '../../src/pages/scheduling/GpuDashboardPage';

describe('GPU 等級', () => {
  it('新增群組設等級與型號，列表顯示、重新載入一致，GPU Dashboard 與專案下拉都看得到', async () => {
    const first = await renderApp('/admin/compute/groups', 'admin01');
    await first.user.click(await screen.findByRole('button', { name: '新增 GPU 群組 ＋' }));
    const form = await screen.findByRole('form', { name: '新增 GPU 群組' });
    await first.user.type(within(form).getByLabelText('群組名稱（必填）'), 'rtx-high');
    await first.user.type(within(form).getByLabelText('GPU 型號（選填）'), 'NVIDIA RTX PRO 6000');
    await first.user.selectOptions(within(form).getByLabelText('GPU 等級'), '高階');
    await first.user.click(within(form).getByRole('button', { name: '新增群組' }));
    await screen.findByText('已新增 GPU 群組「rtx-high」');
    const table = screen.getByRole('table', { name: 'GPU 群組列表' });
    const row = within(table).getByRole('rowheader', { name: 'rtx-high' }).closest('tr') as HTMLElement;
    expect(row).toHaveTextContent('高階');
    expect(within(table).getByRole('rowheader', { name: 'gpu-exclusive' }).closest('tr')).toHaveTextContent('未設定');
    first.unmount();

    const again = await renderApp('/admin/compute/groups', 'admin01');
    const reloaded = await screen.findByRole('table', { name: 'GPU 群組列表' });
    await waitFor(() => expect(within(reloaded).getByRole('rowheader', { name: 'rtx-high' }).closest('tr')).toHaveTextContent('高階'));
    await again.user.click(within(reloaded).getByRole('button', { name: '編輯 rtx-high' }));
    const edit = await screen.findByRole('form', { name: '編輯 GPU 群組' });
    expect(within(edit).getByLabelText('GPU 等級')).toHaveValue('高階');
    again.unmount();

    const third = await renderApp('/admin/projects', 'admin01');
    // 新增專案改為從右側滑出的面板：打開後才有 GPU 群組下拉
    await third.user.click(await screen.findByRole('button', { name: '新增專案 ＋' }));
    // 區塊模式：選項用區塊的說法，設了等級的群組前面加等級（型號在 GPU Dashboard；smoke G1-11）
    await waitFor(() => expect(screen.getAllByRole('option', { name: /^rtx-high（高階，(獨佔區塊|共享區塊)/ }).length).toBeGreaterThan(0));
    expect(screen.getAllByRole('option', { name: /^gpu-exclusive（獨佔區塊 ×\d+，/ }).length).toBeGreaterThan(0);
  });

  it('GPU Dashboard 每張卡列出所屬池的群組與等級・型號', () => {
    const groups = [
      { name: 'rtx-high', pool: 'gpu-exclusive', gpu_count: 1, mode: 'exclusive', queue: 'gpu-exclusive', gpu_tier: '高階', gpu_model: 'RTX', model_label: 'RTX' },
      { name: 'gpu-exclusive', pool: 'gpu-exclusive', gpu_count: 2, mode: 'exclusive', queue: 'gpu-exclusive', gpu_tier: '', model_label: '' },
      { name: 'gpu-shared', pool: 'gpu-shared', gpu_count: 1, mode: 'shared', queue: 'gpu-shared', gpu_tier: '入門', model_label: 'RTX' },
    ];
    expect(poolGroupsText(groups, 'gpu-exclusive')).toBe('rtx-high（高階・RTX）、gpu-exclusive（等級未設定）');
    expect(poolGroupsText(groups, 'gpu-shared')).toBe('gpu-shared（入門・RTX）');
  });

  it('GPU Dashboard 畫面顯示群組等級', async () => {
    await renderApp('/admin/compute/gpu', 'admin01');
    const board = await screen.findByRole('list', { name: 'GPU Dashboard' });
    await waitFor(() => expect(board).toHaveTextContent('GPU 群組：gpu-exclusive（等級未設定）'));
  });
});
