import { describe, expect, it } from 'vitest';
import { screen, within } from '@testing-library/react';
import { renderApp } from '../render';
import { reasonOf, sourceLabel, targetLabel } from '../../src/pages/admin/AuditPage';
import { mockDb } from '../../src/mocks/handlers';

async function openPage() {
  const r = await renderApp('/admin/audit');
  const table = await screen.findByRole('table', { name: '稽核紀錄' });
  await within(table).findAllByRole('row', { name: /admin01/ });
  return { ...r, table };
}

describe('admin audit view (read-only)', () => {
  it('shows every required field; seeded rows read 本機指令', async () => {
    const { table } = await openPage();
    const headers = within(table).getAllByRole('columnheader').map((h) => h.textContent);
    expect(headers).toEqual(['編號', '時間', '操作者', '類別', '動作', '對象', '結果', '來源', '內容']);
    const row = within(table).getAllByRole('row')[1];
    expect(row).toHaveTextContent('admin01');
    expect(row).toHaveTextContent('成功');
    expect(row).toHaveTextContent('本機指令：建立測試基線');
    expect(row).toHaveTextContent('local:seed');
    expect(screen.getByRole('status')).toHaveTextContent(/共 \d+ 筆，第 1／1 頁/);
    // 唯讀：表格裡沒有任何按鈕
    expect(within(table).queryAllByRole('button')).toEqual([]);
  });

  it('filters by category and action, then paginates', async () => {
    const { user } = await openPage();
    await user.selectOptions(screen.getByLabelText('類別'), 'role');
    await user.click(screen.getByRole('button', { name: '查詢' }));
    expect(await screen.findByText('共 5 筆，第 1／1 頁')).toBeInTheDocument();
    const table = screen.getByRole('table', { name: '稽核紀錄' });
    expect(within(table).getAllByRole('row').slice(1).every((r) => r.textContent!.includes('角色'))).toBe(true);

    await user.selectOptions(screen.getByLabelText('類別'), '');
    await user.type(screen.getByLabelText('動作（開頭符合）'), 'gra');
    await user.click(screen.getByRole('button', { name: '查詢' }));
    expect(await screen.findByText('共 5 筆，第 1／1 頁')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: '清除條件' }));
    await user.selectOptions(screen.getByLabelText('每頁'), '20');
    expect(await screen.findByText('共 21 筆，第 1／2 頁')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: '下一頁' }));
    expect(await screen.findByText('共 21 筆，第 2／2 頁')).toBeInTheDocument();
    expect(within(screen.getByRole('table', { name: '稽核紀錄' })).getAllByRole('row')).toHaveLength(2);
    expect(screen.getByRole('button', { name: '下一頁' })).toBeDisabled();
  });

  it('a new admin action appears at the top with the browser source', async () => {
    const { user } = await renderApp('/admin/projects');
    // 專案頁的新增表單可能在滑出面板裡（按「新增專案 ＋」打開）
    await screen.findByRole('heading', { level: 1 });
    const opener = await screen.findByRole('button', { name: /^新增專案( ＋)?$/ });
    if (!screen.queryByRole('form', { name: '新增專案' })) await user.click(opener);
    const form = await screen.findByRole('form', { name: '新增專案' });
    await user.type(within(form).getByLabelText('專案名稱（必填）'), 'AUDIT-P');
    await user.click(within(form).getByRole('button', { name: '新增專案' }));
    await screen.findByText('已新增專案「AUDIT-P」');
    await user.click(within(screen.getByRole('navigation', { name: '管理後台選單' })).getByRole('link', { name: '稽核與審核' }));
    const table = await screen.findByRole('table', { name: '稽核紀錄' });
    const first = (await within(table).findAllByRole('row'))[1];
    expect(first).toHaveTextContent('專案');
    expect(first).toHaveTextContent('create');
    expect(first).toHaveTextContent('127.0.0.1');
  });

  it('clicking a row opens the detail in a slide-over (no inline JSON in the table)', async () => {
    const { user, table } = await openPage();
    expect(table.querySelector('pre')).toBeNull();
    const row = within(table).getAllByRole('row')[1];
    await user.click(row);
    const panel = await screen.findByRole('dialog', { name: '操作詳情' });
    expect(panel).toHaveTextContent('變更內容');
    expect(panel).toHaveTextContent('admin01');
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog', { name: '操作詳情' })).not.toBeInTheDocument();
  });

  it('labels sources', () => {
    expect(sourceLabel(null).text).toBe('（未記錄）');
    expect(sourceLabel('local:bootstrap_admin')).toEqual({ text: '本機指令：登記初始管理者', raw: 'local:bootstrap_admin' });
    expect(sourceLabel('local:other').text).toBe('本機指令：other');
    expect(sourceLabel('10.0.0.5')).toEqual({ text: '10.0.0.5', raw: null });
  });

  it('filters by project and shows the project name instead of project:<id> (G1-22)', async () => {
    const { user } = await openPage();
    const p1 = mockDb().projects[0];
    await user.selectOptions(screen.getByLabelText('專案'), p1.name);
    await user.click(screen.getByRole('button', { name: '查詢' }));
    // P1 的建立＋5 位成員的角色與權限＝11 筆；帳號建立（user:N）不屬於任何專案
    expect(await screen.findByText('共 11 筆，第 1／1 頁')).toBeInTheDocument();
    const rows = within(screen.getByRole('table', { name: '稽核紀錄' })).getAllByRole('row').slice(1);
    expect(rows.every((r) => r.textContent!.includes(`專案「${p1.name}」`))).toBe(true);
    expect(rows[0]).toHaveTextContent(`project:${p1.id}/user:`);
  });

  it('labels targets and reasons', () => {
    expect(targetLabel({ target: 'project:3/user:4', project_name: '肝癌 TACE 預後研究' })).toEqual({ text: '專案「肝癌 TACE 預後研究」', raw: 'project:3/user:4' });
    expect(targetLabel({ target: 'user:2', project_name: null })).toEqual({ text: 'user:2', raw: null });
    expect(reasonOf({ detail: { reason: '資料內容不符合 FHIR 規格：性別「woman」不是標準代碼' } })).toMatch(/woman/);
    expect(reasonOf({ detail: {} })).toBeNull();
  });
});
