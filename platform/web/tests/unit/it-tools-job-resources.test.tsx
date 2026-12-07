import { describe, expect, it } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import { renderApp } from '../render';
import { checkProfile } from '../../src/pages/scheduling/JobResourcesPage';
import type { JobResourceProfile } from '../../src/pages/scheduling/types';

describe('帳號選單的「資訊人員工具」', () => {
  it.each([
    ['admin01', '/admin/it-tools'],
    ['ca01', '/it-tools'],
  ])('%s 看得到，連到 %s', async (name, href) => {
    const { user } = await renderApp('/account', name);
    await user.click(await screen.findByRole('button', { name: new RegExp(name) }));
    expect(screen.getByRole('link', { name: '資訊人員工具' })).toHaveAttribute('href', href);
  });

  it.each(['ra01', 'md01', 'vw01', 'pi01'])('%s 看不到', async (name) => {
    const { user } = await renderApp('/account', name);
    await user.click(await screen.findByRole('button', { name: new RegExp(name) }));
    expect(screen.getByRole('link', { name: 'API 存取權杖' })).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: '資訊人員工具' })).toBeNull();
  });
});

describe('GPU／CPU 伺服器管理 → 工作資源設定', () => {
  it('列出每種工作、所屬佇列與配額、CPU 與記憶體', async () => {
    await renderApp('/admin/compute/resources', 'admin01');
    const tabs = await screen.findByRole('navigation', { name: 'GPU／CPU 伺服器管理分頁' });
    expect(within(tabs).getByRole('link', { name: '工作資源設定' })).toBeInTheDocument();
    const table = await screen.findByRole('table', { name: '工作資源設定' });
    const clean = await within(table).findByTestId('job-resource-data-cleaning');
    expect(clean).toHaveTextContent('資料清洗（CPU）');
    expect(clean).toHaveTextContent('cpu-data');
    expect(clean).toHaveTextContent('16 核');
    expect(clean).toHaveTextContent('0.1 核');
    expect(clean).toHaveTextContent('512 MB');
    expect(clean).toHaveTextContent('預設值');
    expect(within(table).getByTestId('job-resource-training-image')).toHaveTextContent('8 GB');
  });

  it('修改後顯示新值與修改人，只影響之後送出的工作；可恢復預設值', async () => {
    const { user } = await renderApp('/admin/compute/resources', 'admin01');
    await user.click(await screen.findByRole('button', { name: '編輯「資料清洗（CPU）」' }));
    const form = screen.getByRole('form', { name: '修改「資料清洗（CPU）」的資源' });
    const req = within(form).getByLabelText('CPU 需求（核）');
    await user.clear(req);
    await user.type(req, '2');
    const lim = within(form).getByLabelText(/CPU 上限/);
    await user.type(lim, '4');
    const mem = within(form).getByLabelText('記憶體上限（MB）');
    await user.clear(mem);
    await user.type(mem, '2048');
    await user.click(within(form).getByRole('button', { name: '儲存' }));
    expect(await screen.findByRole('status')).toHaveTextContent('之後新送出的工作套用新設定');
    const row = screen.getByTestId('job-resource-data-cleaning');
    expect(row).toHaveTextContent('2 核');
    expect(row).toHaveTextContent('4 核');
    expect(row).toHaveTextContent('2 GB');
    expect(row).toHaveTextContent('admin01');

    await user.click(screen.getByRole('button', { name: '編輯「資料清洗（CPU）」' }));
    await user.click(screen.getByRole('button', { name: '恢復預設值' }));
    await waitFor(() => expect(screen.getByTestId('job-resource-data-cleaning')).toHaveTextContent('預設值'));
    expect(screen.getByTestId('job-resource-data-cleaning')).toHaveTextContent('512 MB');
  });

  it('超過佇列配額時擋下並說明會排不進去', async () => {
    const { user } = await renderApp('/admin/compute/resources', 'admin01');
    await user.click(await screen.findByRole('button', { name: '編輯「資料清洗（CPU）」' }));
    const form = screen.getByRole('form', { name: '修改「資料清洗（CPU）」的資源' });
    const req = within(form).getByLabelText('CPU 需求（核）');
    await user.clear(req);
    await user.type(req, '20');
    await user.click(within(form).getByRole('button', { name: '儲存' }));
    expect(await within(form).findByRole('alert')).toHaveTextContent('永遠排不進去');
    expect(screen.getByTestId('job-resource-data-cleaning')).toHaveTextContent('0.1 核');
  });

  it('非 Admin 進不去', async () => {
    await renderApp('/admin/compute/resources', 'ca01');
    await waitFor(() => expect(screen.queryByRole('table', { name: '工作資源設定' })).toBeNull());
  });

  it('畫面檢查規則', () => {
    const p = {
      queues: [{ queue: 'cpu-data', cpu_quota: 16, memory_quota_mb: 24576 }],
    } as unknown as JobResourceProfile;
    expect(checkProfile(p, 0.05, null, 512)).toBe('CPU 需求最少 0.1 核');
    expect(checkProfile(p, 2, 1, 512)).toBe('CPU 上限不能小於 CPU 需求');
    expect(checkProfile(p, 1, null, 128)).toBe('記憶體上限最少 256 MB');
    expect(checkProfile(p, 1, null, 30000)).toMatch(/永遠排不進去/);
    expect(checkProfile(p, 1, 2, 1024)).toBeNull();
  });
});
