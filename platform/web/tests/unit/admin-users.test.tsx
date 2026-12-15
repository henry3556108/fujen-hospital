import { describe, expect, it } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { server } from '../../src/mocks/server';
import { mockDb } from '../../src/mocks/handlers';
import { renderApp } from '../render';

async function userTable() {
  const t = await screen.findByRole('table', { name: '帳號列表' });
  await within(t).findByText('admin01');
  return t;
}
/** 按頁首「新增帳號 ＋」打開滑出面板，回傳面板裡的表單 */
async function openCreate(user: { click: (el: Element) => Promise<void> }) {
  await user.click(screen.getByRole('button', { name: '新增帳號 ＋' }));
  const panel = await screen.findByRole('dialog', { name: '新增帳號' });
  return within(panel).getByRole('form', { name: '新增帳號' });
}
const row = (t: HTMLElement, name: string) => within(t).getByRole('row', { name: new RegExp(`^${name}\\b`) });

describe('admin users', () => {
  it('lists users with their account type', async () => {
    await renderApp('/admin/users');
    const t = await userTable();
    expect(within(row(t, 'vw01')).getByRole('combobox', { name: 'vw01 的帳號類型' })).toHaveValue('user');
    expect(within(row(t, 'admin01')).getByRole('combobox', { name: 'admin01 的帳號類型' })).toHaveValue('admin');
  });

  it('TC-A03-02 creates a user', async () => {
    const { user } = await renderApp('/admin/users');
    await userTable();
    const form = await openCreate(user);
    await user.type(within(form).getByLabelText("帳號（必填）"), 'nurse01');
    await user.type(within(form).getByLabelText(/^初始密碼/), 'S3cret!pw');
    await user.selectOptions(within(form).getByLabelText('帳號類型'), 'user');
    await user.click(within(form).getByRole('button', { name: '新增帳號' }));
    expect(await screen.findByRole('status')).toHaveTextContent('已新增帳號「nurse01」');
    // 成功後面板直接關閉（不問是否放棄修改）
    await waitFor(() => expect(screen.queryByRole('dialog', { name: '新增帳號' })).not.toBeInTheDocument());
    expect(within(await userTable()).getByText('nurse01')).toBeInTheDocument();
    expect(mockDb().users.find((u) => u.username === 'nurse01')?.account_type).toBe('user');
  });

  it('409 duplicate username is shown inline', async () => {
    const { user } = await renderApp('/admin/users');
    await userTable();
    const form = await openCreate(user);
    await user.type(within(form).getByLabelText("帳號（必填）"), 'md01');
    await user.type(within(form).getByLabelText(/^初始密碼/), 'x');
    await user.click(within(form).getByRole('button', { name: '新增帳號' }));
    const alert = await within(form).findByRole('alert');
    expect(alert).toHaveTextContent('資料衝突');
    expect(alert).toHaveTextContent('帳號「md01」已存在');
  });

  it('422 missing password is shown inline and the field marked invalid', async () => {
    const { user } = await renderApp('/admin/users');
    await userTable();
    const form = await openCreate(user);
    await user.type(within(form).getByLabelText("帳號（必填）"), 'nopw');
    await user.click(within(form).getByRole('button', { name: '新增帳號' }));
    const alert = await within(form).findByRole('alert');
    expect(alert).toHaveTextContent('密碼：不可空白');
    expect(within(form).getByLabelText(/^初始密碼/)).toHaveAttribute('aria-invalid', 'true');
  });

  it('TC-A03-02 changes account type with PATCH {account_type}', async () => {
    let body: unknown = null;
    server.events.on('request:start', async ({ request }) => {
      if (request.method === 'PATCH') body = await request.clone().json();
    });
    const { user } = await renderApp('/admin/users');
    const t = await userTable();
    await user.selectOptions(within(row(t, 'ra01')).getByRole('combobox', { name: 'ra01 的帳號類型' }), 'admin');
    expect(await screen.findByText('已將「ra01」改為 Admin')).toBeInTheDocument();
    expect(body).toEqual({ account_type: 'admin' });
    expect(mockDb().users.find((u) => u.username === 'ra01')?.account_type).toBe('admin');
    server.events.removeAllListeners();
  });

  it('409 when demoting the last admin reverts the select and explains why', async () => {
    const { user } = await renderApp('/admin/users');
    const t = await userTable();
    const select = within(row(t, 'admin01')).getByRole('combobox', { name: 'admin01 的帳號類型' });
    await user.selectOptions(select, 'user');
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('至少要保留 1 個 Admin');
    await waitFor(() => expect(select).toHaveValue('admin'));
  });

  it('TC-A03-08 resets a password', async () => {
    const { user } = await renderApp('/admin/users');
    const t = await userTable();
    await user.click(within(row(t, 'ra01')).getByRole('button', { name: '重設 ra01 的密碼' }));
    const form = screen.getByRole('form', { name: '重設密碼：ra01' });
    await user.type(within(form).getByLabelText(/^新密碼/), 'N3w-pass');
    await user.click(within(form).getByRole('button', { name: '確認重設' }));
    expect(await screen.findByText('已重設「ra01」的密碼')).toBeInTheDocument();
    const ra = mockDb().users.find((u) => u.username === 'ra01')!;
    expect(mockDb().passwords[ra.id]).toBe('N3w-pass');
  });

  it('TC-A03-02 deletes a user after confirmation', async () => {
    const { user } = await renderApp('/admin/users');
    const t = await userTable();
    await user.click(within(row(t, 'user02')).getByRole('button', { name: '刪除 user02' }));
    const dialog = screen.getByRole('dialog', { name: '刪除帳號' });
    expect(dialog).toHaveTextContent('user02');
    await user.click(within(dialog).getByRole('button', { name: '確認刪除' }));
    expect(await screen.findByText('已刪除帳號「user02」')).toBeInTheDocument();
    expect(mockDb().users.some((u) => u.username === 'user02')).toBe(false);
  });

  it('409 when deleting yourself is shown inline', async () => {
    const { user } = await renderApp('/admin/users');
    const t = await userTable();
    await user.click(within(row(t, 'admin01')).getByRole('button', { name: '刪除 admin01' }));
    await user.click(within(screen.getByRole('dialog')).getByRole('button', { name: '確認刪除' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('不能刪除自己的帳號');
  });

  it('403 while loading the list shows a no-permission message', async () => {
    server.use(http.get('*/api/admin/users', () => HttpResponse.json({ detail: '需要 Admin 權限' }, { status: 403 })));
    await renderApp('/admin/users');
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('沒有權限');
    expect(alert).toHaveTextContent('需要 Admin 權限');
  });

  it.each(['手冊示範帳號', 'demo user', 'Demo'])('rejects username %s before sending, with the rule', async (name) => {
    let posted = false;
    server.use(
      http.post('*/api/admin/users', () => {
        posted = true;
        return HttpResponse.json({}, { status: 500 });
      }),
    );
    const { user } = await renderApp('/admin/users');
    await userTable();
    const form = await openCreate(user);
    await user.type(within(form).getByLabelText('帳號（必填）'), name);
    await user.type(within(form).getByLabelText(/^初始密碼/), 'S3cret!pw');
    await user.click(within(form).getByRole('button', { name: '新增帳號' }));
    const alert = await within(form).findByRole('alert');
    expect(alert).toHaveTextContent('帳號：帳號需為 3～64 個字元，只能使用英文小寫字母、數字');
    expect(alert).not.toHaveTextContent('HTTP 500');
    expect(within(form).getByLabelText('帳號（必填）')).toHaveAttribute('aria-invalid', 'true');
    expect(posted).toBe(false);
  });

  it('server-side username rule (422 value_error) is shown without the English prefix', async () => {
    server.use(
      http.post('*/api/admin/users', () =>
        HttpResponse.json(
          { detail: [{ type: 'value_error', loc: ['body', 'username'], msg: 'Value error, 帳號需為 3～64 個字元' }] },
          { status: 422 },
        ),
      ),
    );
    const { user } = await renderApp('/admin/users');
    await userTable();
    const form = await openCreate(user);
    await user.type(within(form).getByLabelText('帳號（必填）'), 'ok-name');
    await user.type(within(form).getByLabelText(/^初始密碼/), 'S3cret!pw');
    await user.click(within(form).getByRole('button', { name: '新增帳號' }));
    const alert = await within(form).findByRole('alert');
    expect(alert).toHaveTextContent('帳號：帳號需為 3～64 個字元');
    expect(alert).not.toHaveTextContent('Value error');
  });

  it('400 from the identity provider shows its message instead of HTTP 500', async () => {
    server.use(
      http.post('*/api/admin/users', () =>
        HttpResponse.json({ detail: '身分提供者（Keycloak）不接受這個帳號或密碼：invalidPasswordMinLengthMessage' }, { status: 400 }),
      ),
    );
    const { user } = await renderApp('/admin/users');
    await userTable();
    const form = await openCreate(user);
    await user.type(within(form).getByLabelText('帳號（必填）'), 'ok-name');
    await user.type(within(form).getByLabelText(/^初始密碼/), 'x');
    await user.click(within(form).getByRole('button', { name: '新增帳號' }));
    const alert = await within(form).findByRole('alert');
    expect(alert).toHaveTextContent('身分提供者（Keycloak）不接受這個帳號或密碼');
    expect(alert).not.toHaveTextContent('HTTP 500');
  });

  it('closing the create panel with typed input asks before discarding', async () => {
    const { user } = await renderApp('/admin/users');
    await userTable();
    const form = await openCreate(user);
    await user.type(within(form).getByLabelText('帳號（必填）'), 'half');
    await user.click(screen.getByTestId('slideover-backdrop'));
    const ask = await screen.findByRole('dialog', { name: '還沒儲存，確定要關閉嗎？' });
    await user.click(within(ask).getByRole('button', { name: '繼續編輯' }));
    expect(screen.getByRole('dialog', { name: '新增帳號' })).toBeInTheDocument();
    await user.click(screen.getByTestId('slideover-backdrop'));
    await user.click(within(await screen.findByRole('dialog', { name: '還沒儲存，確定要關閉嗎？' })).getByRole('button', { name: '不儲存，關閉' }));
    expect(screen.queryByRole('dialog', { name: '新增帳號' })).not.toBeInTheDocument();
  });

  it('edits account type in the slide-over, closes it and shows a toast', async () => {
    const { user } = await renderApp('/admin/users');
    const t = await userTable();
    await user.click(within(row(t, 'vw01')).getByRole('button', { name: '編輯 vw01' }));
    const panel = await screen.findByRole('dialog', { name: 'vw01' });
    await user.selectOptions(within(panel).getByLabelText('類型'), 'admin');
    await user.click(within(panel).getByRole('button', { name: '儲存變更' }));
    expect(await screen.findByRole('status')).toHaveTextContent('已將「vw01」改為 Admin');
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'vw01' })).not.toBeInTheDocument());
  });

  it('paginates a long account list', async () => {
    const many = Array.from({ length: 25 }, (_, i) => ({ id: 1000 + i, username: `bulk${String(i).padStart(2, '0')}`, account_type: 'user', enabled: true }));
    server.use(http.get('*/api/admin/users', () => HttpResponse.json([{ id: 1, username: 'admin01', account_type: 'admin', enabled: true }, ...many])));
    const { user } = await renderApp('/admin/users');
    const t = await userTable();
    expect(within(t).queryByText('bulk22')).not.toBeInTheDocument();
    const nav = screen.getByRole('navigation', { name: '帳號列表分頁' });
    await user.click(within(nav).getByRole('button', { name: /2/ }));
    expect(await within(t).findByText('bulk22')).toBeInTheDocument();
  });

  it('disables (with confirmation) and re-enables an account', async () => {
    const { user } = await renderApp('/admin/users');
    const t = await userTable();
    expect(within(row(t, 'vw01')).getByText('啟用')).toBeInTheDocument();
    await user.click(within(row(t, 'vw01')).getByRole('button', { name: '編輯 vw01' }));
    await user.click(screen.getByRole('button', { name: '停用帳號' }));
    const dialog = screen.getByRole('dialog', { name: '停用帳號' });
    expect(dialog).toHaveTextContent('確定要停用帳號「vw01」嗎？');
    await user.click(within(dialog).getByRole('button', { name: '確認停用' }));
    expect(await screen.findByText('已停用帳號「vw01」')).toBeInTheDocument();
    expect(mockDb().users.find((u) => u.username === 'vw01')?.enabled).toBe(false);
    await waitFor(() => expect(within(row(t, 'vw01')).getByText('已停用')).toBeInTheDocument());

    await user.click(await screen.findByRole('button', { name: '重新啟用帳號' }));
    expect(await screen.findByText('已重新啟用帳號「vw01」')).toBeInTheDocument();
    expect(mockDb().users.find((u) => u.username === 'vw01')?.enabled).toBe(true);
  });

  it('cannot disable your own account', async () => {
    const { user } = await renderApp('/admin/users');
    const t = await userTable();
    await user.click(within(row(t, 'admin01')).getByRole('button', { name: '編輯 admin01' }));
    await user.click(screen.getByRole('button', { name: '停用帳號' }));
    await user.click(within(screen.getByRole('dialog', { name: '停用帳號' })).getByRole('button', { name: '確認停用' }));
    expect(await screen.findByText('不能停用自己的帳號')).toBeInTheDocument();
    expect(mockDb().users.find((u) => u.username === 'admin01')?.enabled).not.toBe(false);
  });
});
