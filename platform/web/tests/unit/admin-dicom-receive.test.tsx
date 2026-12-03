import { describe, expect, it } from 'vitest';
import { screen, within } from '@testing-library/react';
import { renderApp } from '../render';

// 招標四-4：管理後台「DICOM 接收」：AE Title 對應專案、待指派指派到專案、接收紀錄
describe('admin DICOM receive page', () => {
  it('adds an AE Title → project mapping', async () => {
    const { user } = await renderApp('/admin/dicom-receive', 'admin01');
    expect(await screen.findByRole('heading', { level: 1, name: 'DICOM 接收' })).toBeInTheDocument();
    const form = screen.getByRole('form', { name: '新增對應' });
    await within(form).findByRole('option', { name: 'P1-lung-ct' });
    await user.type(within(form).getByLabelText('呼叫端 AE Title'), 'CT01');
    await user.type(within(form).getByLabelText('設備 IP 或網段'), '192.168.10.21');
    await user.selectOptions(within(form).getByLabelText('專案'), 'P1-lung-ct');
    await user.click(within(form).getByRole('button', { name: '新增對應' }));
    expect(await screen.findByText(/已新增對應：CT01（192.168.10.21）→ P1-lung-ct/)).toBeInTheDocument();
    const table = screen.getByRole('table', { name: 'AE Title 對應' });
    expect(await within(table).findByRole('rowheader', { name: 'CT01' })).toBeInTheDocument();
    expect(within(table).getByText('192.168.10.21')).toBeInTheDocument();
  });

  it('explains receive-only DIMSE and DICOMweb for queries', async () => {
    await renderApp('/admin/dicom-receive', 'admin01');
    expect(await screen.findByText(/只收不查：C-ECHO（測試連線）、C-STORE（送影像）。不接受 C-FIND、C-MOVE、C-GET/)).toBeInTheDocument();
    expect(screen.getByText(/請用 DICOMweb（QIDO-RS），需帶平台權杖/)).toBeInTheDocument();
    expect(screen.queryByText(/C-FIND 查詢平台/)).not.toBeInTheDocument();
  });

  it('requires the device IP and rejects a host name', async () => {
    const { user } = await renderApp('/admin/dicom-receive', 'admin01');
    const form = await screen.findByRole('form', { name: '新增對應' });
    await within(form).findByRole('option', { name: 'P1-lung-ct' });
    await user.type(within(form).getByLabelText('呼叫端 AE Title'), 'CT01');
    await user.selectOptions(within(form).getByLabelText('專案'), 'P1-lung-ct');
    await user.click(within(form).getByRole('button', { name: '新增對應' }));
    expect(await screen.findByText('請輸入呼叫端 AE Title、設備 IP，並選擇專案')).toBeInTheDocument();
    await user.type(within(form).getByLabelText('設備 IP 或網段'), 'ct01.hospital.local');
    await user.click(within(form).getByRole('button', { name: '新增對應' }));
    expect(await screen.findByText(/設備來源需為 IP 位址/)).toBeInTheDocument();
  });

  it('rejects an AE Title with a backslash', async () => {
    const { user } = await renderApp('/admin/dicom-receive', 'admin01');
    const form = await screen.findByRole('form', { name: '新增對應' });
    await within(form).findByRole('option', { name: 'P1-lung-ct' });
    await user.type(within(form).getByLabelText('呼叫端 AE Title'), 'A\\B');
    await user.type(within(form).getByLabelText('設備 IP 或網段'), '192.168.10.21');
    await user.selectOptions(within(form).getByLabelText('專案'), 'P1-lung-ct');
    await user.click(within(form).getByRole('button', { name: '新增對應' }));
    expect(await screen.findByText(/AE Title 需為 1–16 個/)).toBeInTheDocument();
  });

  it('assigns a pending study to a project and the log shows it', async () => {
    const { user } = await renderApp('/admin/dicom-receive', 'admin01');
    const pending = await screen.findByRole('table', { name: '待指派' });
    await user.click(await within(pending).findByRole('checkbox', { name: '選取 ZZB0201' }));
    const target = screen.getByLabelText('指派到專案');
    await within(target).findByRole('option', { name: 'P1-lung-ct' });
    await user.selectOptions(target, 'P1-lung-ct');
    await user.click(screen.getByRole('button', { name: '指派' }));
    expect(await screen.findByText(/已指派 1 個研究（3 張影像）到專案「P1-lung-ct」/)).toBeInTheDocument();
    expect(await within(screen.getByRole('table', { name: '待指派' })).findByText('沒有待指派的影像')).toBeInTheDocument();
    const log = screen.getByRole('table', { name: '接收紀錄' });
    expect(await within(log).findAllByText('已登記到專案')).toHaveLength(3);
  });

  it('discards pending studies after confirmation', async () => {
    const { user } = await renderApp('/admin/dicom-receive', 'admin01');
    const pending = await screen.findByRole('table', { name: '待指派' });
    await user.click(await within(pending).findByRole('checkbox', { name: '選取 ZZB0201' }));
    await user.click(screen.getByRole('button', { name: '捨棄' }));
    await user.click(await screen.findByRole('button', { name: '確認捨棄' }));
    expect(await screen.findByText('已捨棄 3 張影像（不登記到任何專案）。')).toBeInTheDocument();
  });
});
