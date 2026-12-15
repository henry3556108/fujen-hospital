import { describe, expect, it } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { server } from '../../src/mocks/server';
import { mockDb } from '../../src/mocks/handlers';
import { renderApp } from '../render';

async function projectTable() {
  return screen.findByRole('table', { name: '專案列表' });
}

/** 按頁首「新增專案 ＋」打開滑出面板 */
async function openCreate(user: { click: (el: Element) => Promise<void> }) {
  await user.click(screen.getByRole('button', { name: '新增專案 ＋' }));
  const panel = await screen.findByRole('dialog', { name: '新增專案' });
  return within(panel).getByRole('form', { name: '新增專案' });
}

function rowFor(table: HTMLElement, name: string) {
  return within(table).getByRole('row', { name: new RegExp(name) });
}

describe('admin projects', () => {
  it('lists projects', async () => {
    await renderApp('/admin/projects');
    const table = await projectTable();
    await within(table).findByText('P1-lung-ct');
    expect(within(table).getByText('P2-tabular')).toBeInTheDocument();
    expect(within(table).getByText('P3-llm')).toBeInTheDocument();
  });

  it('TC-A03-01 creates a project', async () => {
    const { user } = await renderApp('/admin/projects');
    await projectTable();
    await openCreate(user);
    await user.type(screen.getByLabelText(/^專案名稱/), 'P4-new');
    await user.type(screen.getByLabelText('說明'), '新專案');
    await user.click(screen.getByRole('button', { name: '新增專案' }));
    expect(await screen.findByText('已新增專案「P4-new」')).toBeInTheDocument();
    expect(within(await projectTable()).getByText('P4-new')).toBeInTheDocument();
    expect(mockDb().projects.map((p) => p.name)).toContain('P4-new');
  });

  it('新增專案後不重新整理，「測試工作」的「送出到專案」就有新專案（walk A1 #20）', async () => {
    const { user } = await renderApp('/admin/projects');
    await projectTable();
    await openCreate(user);
    await user.type(screen.getByLabelText(/^專案名稱/), 'P5-測試工作');
    await user.click(screen.getByRole('button', { name: '新增專案' }));
    expect(await screen.findByText('已新增專案「P5-測試工作」')).toBeInTheDocument();
    await user.click(screen.getByRole('link', { name: /GPU／CPU 伺服器管理/ }));
    await user.click(await screen.findByRole('link', { name: '測試工作' }));
    const picker = await screen.findByLabelText('送出到專案');
    await waitFor(() => expect(within(picker).getByRole('option', { name: 'P5-測試工作' })).toBeInTheDocument());
  });

  it('四-6：新增專案時貼上 Accession Number 清單，建立後清單立即生效', async () => {
    const { user } = await renderApp('/admin/projects');
    await projectTable();
    await openCreate(user);
    const form = screen.getByRole('form', { name: '新增專案' });
    await user.type(within(form).getByLabelText(/^專案名稱/), 'P5-acc');
    await user.type(within(form).getByLabelText(/^限制專案能存取的影像/), 'ACC0001{enter}ACC0002{enter}ACC0001');
    expect(within(form).getByText(/目前輸入 2 筆/)).toBeInTheDocument();
    await user.click(within(form).getByRole('button', { name: '新增專案' }));
    expect(await screen.findByText('已新增專案「P5-acc」，檢查編號（Accession）清單共 2 筆')).toBeInTheDocument();
    const p = mockDb().projects.find((x) => x.name === 'P5-acc')!;
    const res = await fetch(`http://localhost/api/projects/${p.id}/imaging/accession-allowlist`, { headers: { Authorization: 'Bearer test-token:admin01' } });
    expect(await res.json()).toEqual({ accession_numbers: ['ACC0001', 'ACC0002'] });
    // 成功後面板直接關閉，結果用 Toast 顯示
    await waitFor(() => expect(screen.queryByRole('dialog', { name: '新增專案' })).toBeNull());
  });

  it('四-6：上傳 .csv 清單檔帶入文字框；格式不符時提示並由後端拒絕（不建立專案）', async () => {
    const { user } = await renderApp('/admin/projects');
    await projectTable();
    await openCreate(user);
    const form = screen.getByRole('form', { name: '新增專案' });
    await user.type(within(form).getByLabelText(/^專案名稱/), 'P6-csv');
    const file = new File(['accession_number,note\nZZB0301,a\nZZB0302,b\nBAD*1,c\n'], 'list.csv', { type: 'text/csv' });
    await user.upload(within(form).getByLabelText('或上傳清單檔（.csv、.txt）'), file);
    expect(await within(form).findByText('已讀入「list.csv」，共 3 筆（重複的已去掉）。')).toBeInTheDocument();
    expect(within(form).getByLabelText(/^限制專案能存取的影像/)).toHaveValue('ZZB0301\nZZB0302\nBAD*1');
    expect(within(form).getByText(/格式不符 1 筆：BAD\*1/)).toBeInTheDocument();
    await user.click(within(form).getByRole('button', { name: '新增專案' }));
    expect(await within(form).findByRole('alert')).toHaveTextContent('檢查編號（Accession）格式錯誤：BAD*1');
    expect(mockDb().projects.some((x) => x.name === 'P6-csv')).toBe(false);
  });

  it('新增專案在滑出面板：有輸入時關閉先確認；成功後關閉並以 Toast 顯示', async () => {
    const { user } = await renderApp('/admin/projects');
    await projectTable();
    let form = await openCreate(user);
    await user.type(within(form).getByLabelText(/^專案名稱/), 'P7-draft');
    await user.keyboard('{Escape}');
    const ask = await screen.findByRole('dialog', { name: '還沒儲存，確定要關閉嗎？' });
    await user.click(within(ask).getByRole('button', { name: '繼續編輯' }));
    form = screen.getByRole('form', { name: '新增專案' });
    expect(within(form).getByLabelText(/^專案名稱/)).toHaveValue('P7-draft');
    await user.click(within(form).getByRole('button', { name: '新增專案' }));
    expect(await screen.findByRole('status')).toHaveTextContent('已新增專案「P7-draft」');
    await waitFor(() => expect(screen.queryByRole('dialog', { name: '新增專案' })).toBeNull());
    expect(screen.queryByRole('dialog', { name: '還沒儲存，確定要關閉嗎？' })).toBeNull();
  });

  it('四-6：編輯專案表單沒有 Accession 欄位（改清單在專案的分頁）', async () => {
    const { user } = await renderApp('/admin/projects');
    const table = await projectTable();
    await within(table).findByText('P2-tabular');
    await user.click(within(rowFor(table, 'P2-tabular')).getByRole('button', { name: /編輯/ }));
    expect(within(screen.getByRole('form', { name: '編輯專案' })).queryByLabelText(/限制專案能存取的影像/)).toBeNull();
  });

  it('409 duplicate name shows an inline message with icon and text', async () => {
    const { user } = await renderApp('/admin/projects');
    await projectTable();
    await openCreate(user);
    await user.type(screen.getByLabelText(/^專案名稱/), 'P1-lung-ct');
    await user.click(screen.getByRole('button', { name: '新增專案' }));
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('資料衝突');
    expect(alert).toHaveTextContent('專案名稱「P1-lung-ct」已存在');
    expect(alert.querySelector('svg')).not.toBeNull();
  });

  it('422 validation error lists the field and marks the input invalid', async () => {
    const { user } = await renderApp('/admin/projects');
    await projectTable();
    await openCreate(user);
    await user.click(screen.getByRole('button', { name: '新增專案' }));
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('資料驗證失敗');
    expect(alert).toHaveTextContent('專案名稱：不可空白');
    expect(screen.getByLabelText(/^專案名稱/)).toHaveAttribute('aria-invalid', 'true');
  });

  it('403 is shown as a no-permission message', async () => {
    server.use(http.post('*/api/admin/projects', () => HttpResponse.json({ detail: '需要 Admin 權限' }, { status: 403 })));
    const { user } = await renderApp('/admin/projects');
    await projectTable();
    await openCreate(user);
    await user.type(screen.getByLabelText(/^專案名稱/), 'X');
    await user.click(screen.getByRole('button', { name: '新增專案' }));
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('沒有權限');
    expect(alert).toHaveTextContent('需要 Admin 權限');
  });

  it('TC-A03-01 edits a project name and description', async () => {
    const { user } = await renderApp('/admin/projects');
    const table = await projectTable();
    await within(table).findByText('P2-tabular');
    await user.click(within(rowFor(table, 'P2-tabular')).getByRole('button', { name: /編輯/ }));
    const form = screen.getByRole('form', { name: '編輯專案' });
    const name = within(form).getByLabelText(/^專案名稱/);
    await user.clear(name);
    await user.type(name, 'P2-renamed');
    await user.click(within(form).getByRole('button', { name: '儲存' }));
    expect(await screen.findByText('已更新專案「P2-renamed」')).toBeInTheDocument();
    expect(within(await projectTable()).getByText('P2-renamed')).toBeInTheDocument();
  });

  it('TC-A03-01 asks for confirmation before deleting; cancel keeps the project', async () => {
    const { user } = await renderApp('/admin/projects');
    const table = await projectTable();
    await within(table).findByText('P3-llm');
    await user.click(within(rowFor(table, 'P3-llm')).getByRole('button', { name: /刪除/ }));
    let dialog = screen.getByRole('dialog', { name: '刪除專案' });
    expect(dialog).toHaveTextContent('P3-llm');
    await user.click(within(dialog).getByRole('button', { name: '取消' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(mockDb().projects.some((p) => p.name === 'P3-llm')).toBe(true);

    await user.click(within(rowFor(table, 'P3-llm')).getByRole('button', { name: /刪除/ }));
    dialog = screen.getByRole('dialog', { name: '刪除專案' });
    await user.click(within(dialog).getByRole('button', { name: '確認刪除' }));
    expect(await screen.findByText('已刪除專案「P3-llm」')).toBeInTheDocument();
    await waitFor(() => expect(within(table).queryByText('P3-llm')).toBeNull());
    expect(mockDb().projects.some((p) => p.name === 'P3-llm')).toBe(false);
  });

  it('十一-3 刪除含大量 FHIR 資料的專案：等待時顯示「刪除中…」，完成後關閉視窗並顯示完成訊息', async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => { release = r; });
    server.use(http.delete('*/api/admin/projects/:id', async () => {
      await gate;
      const p = mockDb().projects.find((x) => x.name === 'P3-llm')!;
      mockDb().projects = mockDb().projects.filter((x) => x !== p);
      return new HttpResponse(null, { status: 204 });
    }));
    const { user } = await renderApp('/admin/projects');
    const table = await projectTable();
    await within(table).findByText('P3-llm');
    await user.click(within(rowFor(table, 'P3-llm')).getByRole('button', { name: /刪除/ }));
    const dialog = screen.getByRole('dialog', { name: '刪除專案' });
    await user.click(within(dialog).getByRole('button', { name: '確認刪除' }));
    const busy = await within(dialog).findByRole('button', { name: '刪除中…（含 FHIR 資料，可能需要數十秒）' });
    expect(busy).toBeDisabled();
    expect(within(dialog).getByRole('status')).toHaveTextContent('刪除中…（含 FHIR 資料，可能需要數十秒）');
    release();
    expect(await screen.findByText('已刪除專案「P3-llm」')).toBeInTheDocument();
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('confirm dialog closes with Escape and moves focus into the dialog', async () => {
    const { user } = await renderApp('/admin/projects');
    const table = await projectTable();
    await within(table).findByText('P3-llm');
    await user.click(within(rowFor(table, 'P3-llm')).getByRole('button', { name: /刪除/ }));
    const dialog = screen.getByRole('dialog', { name: '刪除專案' });
    expect(dialog.contains(document.activeElement)).toBe(true);
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('GPU group is picked from the defined groups (not typed)', async () => {
    const { user } = await renderApp('/admin/projects');
    await projectTable();
    await openCreate(user);
    const form = screen.getByRole('form', { name: '新增專案' });
    const picker = within(form).getByRole('combobox', { name: 'GPU 群組' });
    await waitFor(() =>
      // 有 GPU 區塊設定：選項用區塊的說法，與 GPU Dashboard 一致（smoke G1-11）
      expect(within(picker).getAllByRole('option').map((o) => o.textContent)).toEqual([
        '不綁定',
        expect.stringMatching(/^gpu-exclusive（獨佔區塊 ×\d+，每塊 \d+\.\d GB）$/),
        expect.stringMatching(/^gpu-shared（共享區塊，任務上限 \d+\.\d GB）$/),
      ]),
    );
    await user.type(within(form).getByLabelText(/^專案名稱/), 'P4-gpu');
    await user.selectOptions(picker, 'gpu-shared');
    await user.click(within(form).getByRole('button', { name: '新增專案' }));
    expect(await screen.findByText('已新增專案「P4-gpu」')).toBeInTheDocument();
    expect(mockDb().projects.find((p) => p.name === 'P4-gpu')?.gpu_group).toBe('gpu-shared');
  });

  it('searches projects by name or description (smoke G1-05)', async () => {
    const { user } = await renderApp('/admin/projects');
    const table = await projectTable();
    await within(table).findByText('P1-lung-ct');
    await user.type(screen.getByRole('searchbox', { name: '搜尋專案名稱或說明' }), 'lung');
    await waitFor(() => expect(within(table).queryByText('P2-tabular')).toBeNull());
    expect(within(table).getByText('P1-lung-ct')).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: /專案列表（符合 1／\d+ 個）/ })).toBeInTheDocument();
    await user.clear(screen.getByRole('searchbox', { name: '搜尋專案名稱或說明' }));
    await user.type(screen.getByRole('searchbox', { name: '搜尋專案名稱或說明' }), 'zzz-none');
    expect(await within(table).findByText('沒有符合「zzz-none」的專案。')).toBeInTheDocument();
  });

  it('editing shows the current group selected and can unbind it', async () => {
    const { user } = await renderApp('/admin/projects');
    const table = await projectTable();
    await within(table).findByText('P1-lung-ct');
    await user.click(within(rowFor(table, 'P1-lung-ct')).getByRole('button', { name: /編輯/ }));
    const form = screen.getByRole('form', { name: '編輯專案' });
    const picker = within(form).getByRole('combobox', { name: 'GPU 群組' });
    await waitFor(() => expect(picker).toHaveValue('gpu-exclusive'));
    await user.selectOptions(picker, '');
    await user.click(within(form).getByRole('button', { name: '儲存' }));
    expect(await screen.findByText('已更新專案「P1-lung-ct」')).toBeInTheDocument();
    expect(mockDb().projects.find((p) => p.name === 'P1-lung-ct')?.gpu_group).toBeNull();
  });

  it('a bound group that no longer exists stays selectable and is marked', async () => {
    mockDb().projects[0].gpu_group = 'gpu-removed';
    const { user } = await renderApp('/admin/projects');
    const table = await projectTable();
    await within(table).findByText('P1-lung-ct');
    await user.click(within(rowFor(table, 'P1-lung-ct')).getByRole('button', { name: /編輯/ }));
    const picker = within(screen.getByRole('form', { name: '編輯專案' })).getByRole('combobox', { name: 'GPU 群組' });
    await waitFor(() => expect(within(picker).getByRole('option', { name: 'gpu-removed（已不存在）' })).toBeInTheDocument());
    expect(picker).toHaveValue('gpu-removed');
  });

  it('when the group list cannot be loaded, the error is shown and only 不綁定 and the current value remain', async () => {
    server.use(
      http.get('*/api/admin/gpu-groups', () => HttpResponse.json({ detail: '排程服務尚未設定（JOB_BACKEND）' }, { status: 503 })),
    );
    const { user } = await renderApp('/admin/projects');
    const table = await projectTable();
    await within(table).findByText('P3-llm');
    await user.click(within(rowFor(table, 'P3-llm')).getByRole('button', { name: /編輯/ }));
    const form = screen.getByRole('form', { name: '編輯專案' });
    expect(await within(form).findByRole('alert')).toHaveTextContent('排程服務尚未設定');
    const picker = within(form).getByRole('combobox', { name: 'GPU 群組' });
    expect(within(picker).getAllByRole('option').map((o) => o.getAttribute('value'))).toEqual(['', 'gpu-shared']);
  });
});
