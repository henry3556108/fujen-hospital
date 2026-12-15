import { describe, expect, it } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { server } from '../../src/mocks/server';
import { renderApp } from '../render';

/** 按「新增對應 ＋」打開滑出面板，回傳面板裡的表單 */
async function openAddRoute(user: { click: (el: Element) => Promise<void> }) {
  await user.click(await screen.findByRole('button', { name: '新增對應 ＋' }));
  return within(await screen.findByRole('dialog', { name: '新增對應' })).getByRole('form', { name: '新增對應' });
}

/** 勾選後按「指派到專案…」打開面板，回傳面板 */
async function openAssign(user: { click: (el: Element) => Promise<void> }) {
  await user.click(screen.getByRole('button', { name: '指派到專案…' }));
  return screen.findByRole('dialog', { name: '指派到專案' });
}

// 招標四-4：管理後台「DICOM 接收」：AE Title 對應專案、待指派指派到專案、接收紀錄
describe('admin DICOM receive page', () => {
  it('adds an AE Title → project mapping', async () => {
    const { user } = await renderApp('/admin/dicom-receive', 'admin01');
    expect(await screen.findByRole('heading', { level: 1, name: 'DICOM 接收' })).toBeInTheDocument();
    const form = await openAddRoute(user);
    await within(form).findByRole('option', { name: 'P1-lung-ct' });
    await user.type(within(form).getByLabelText('呼叫端 AE Title'), 'CT01');
    await user.type(within(form).getByLabelText('設備 IP 或網段'), '192.168.10.21');
    await user.selectOptions(within(form).getByLabelText('專案'), 'P1-lung-ct');
    await user.click(within(form).getByRole('button', { name: '新增對應' }));
    expect(await screen.findByRole('status')).toHaveTextContent(/已新增對應：CT01（192.168.10.21）→ P1-lung-ct/);
    await waitFor(() => expect(screen.queryByRole('dialog', { name: '新增對應' })).not.toBeInTheDocument());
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
    const form = await openAddRoute(user);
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
    const form = await openAddRoute(user);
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
    const panel = await openAssign(user);
    const target = within(panel).getByLabelText('指派到專案');
    await within(target).findByRole('option', { name: 'P1-lung-ct' });
    await user.selectOptions(target, 'P1-lung-ct');
    await user.click(within(panel).getByRole('button', { name: '指派' }));
    expect(await screen.findByText(/已指派 1 個研究（3 張影像）到專案「P1-lung-ct」/)).toBeInTheDocument();
    expect(await within(screen.getByRole('table', { name: '待指派' })).findByText('沒有待指派的影像')).toBeInTheDocument();
    const log = screen.getByRole('table', { name: '接收紀錄' });
    expect(await within(log).findAllByText('已登記到專案')).toHaveLength(3);
  });

  it('says assigned images outside the accession list went to review', async () => {
    server.use(
      http.post('*/api/admin/dicom-receive/pending/assign', () =>
        HttpResponse.json({ jobs: [{ counts: { imported: 0, duplicate: 0, failed: 0, pending: 3 } }] }),
      ),
    );
    const { user } = await renderApp('/admin/dicom-receive', 'admin01');
    const pending = await screen.findByRole('table', { name: '待指派' });
    await user.click(await within(pending).findByRole('checkbox', { name: '選取 ZZB0201' }));
    const panel = await openAssign(user);
    const target = within(panel).getByLabelText('指派到專案');
    await within(target).findByRole('option', { name: 'P1-lung-ct' });
    await user.selectOptions(target, 'P1-lung-ct');
    await user.click(within(panel).getByRole('button', { name: '指派' }));
    expect(await screen.findByText(/0 張可在該專案的「數據管理 → 影像清單」看到；3 張的 Accession Number 不在該專案清單內/)).toBeInTheDocument();
  });

  it('discards pending studies after confirmation', async () => {
    const { user } = await renderApp('/admin/dicom-receive', 'admin01');
    const pending = await screen.findByRole('table', { name: '待指派' });
    await user.click(await within(pending).findByRole('checkbox', { name: '選取 ZZB0201' }));
    await user.click(screen.getByRole('button', { name: '捨棄' }));
    await user.click(await screen.findByRole('button', { name: '確認捨棄' }));
    expect(await screen.findByText('已捨棄 3 張影像（不登記到任何專案）。')).toBeInTheDocument();
  });

  it('paginates the receive log', async () => {
    const rows = Array.from({ length: 30 }, (_, i) => ({
      id: i + 1, sop_instance_uid: `2.25.1.${i}`, study_instance_uid: '2.25.1', accession_number: `ACC${String(i).padStart(3, '0')}`,
      patient_id: 'P1', modality: 'CT', remote_aet: 'CT01', remote_ip: '10.0.0.5', status: 'assigned', status_label: '已登記到專案',
      project_id: 1, project_name: 'P1-lung-ct', reason: '', handled_by: 'dicom:CT01', received_at: '2026-12-04T03:00:00Z',
    }));
    server.use(http.get('*/api/admin/dicom-receive/received', () => HttpResponse.json(rows)));
    const { user } = await renderApp('/admin/dicom-receive', 'admin01');
    const log = await screen.findByRole('table', { name: '接收紀錄' });
    await within(log).findByText('ACC000');
    expect(within(log).queryByText('ACC025')).not.toBeInTheDocument();
    await user.click(within(screen.getByRole('navigation', { name: '接收紀錄分頁' })).getByRole('button', { name: '第 2 頁' }));
    expect(await within(log).findByText('ACC025')).toBeInTheDocument();
  });

  it('reports re-sent images that already exist and shows them in the log', async () => {
    const row = {
      id: 9, sop_instance_uid: '2.25.9001.1', study_instance_uid: '2.25.9001', accession_number: 'ZZB0211',
      patient_id: 'P0211', modality: 'CT', remote_aet: 'ZZSUCAI', remote_ip: '10.0.0.5', status: 'existing',
      status_label: '已存在', project_id: 1, project_name: 'P1-lung-ct', reason: '已存在，專案 P1-lung-ct 已有此影像',
      handled_by: 'dicom:ZZSUCAI', received_at: '2026-12-04T03:00:00Z',
    };
    server.use(
      http.post('*/api/admin/dicom-receive/sync', () =>
        HttpResponse.json({ changes: 3, assigned: 0, pending: 0, failed: 0, existing: 3, ignored: 0 }),
      ),
      http.get('*/api/admin/dicom-receive/received', () => HttpResponse.json([row])),
    );
    const { user } = await renderApp('/admin/dicom-receive', 'admin01');
    await user.click(await screen.findByRole('button', { name: '立即檢查' }));
    expect(
      await screen.findByText('已檢查：新登記到專案 0 張，待指派 0 張，失敗 0 張，已存在（專案已有或已在待指派）3 張。'),
    ).toBeInTheDocument();
    const log = screen.getByRole('table', { name: '接收紀錄' });
    expect(await within(log).findByText('已存在')).toBeInTheDocument();
    expect(within(log).getByText('已存在，專案 P1-lung-ct 已有此影像')).toBeInTheDocument();
  });
});
