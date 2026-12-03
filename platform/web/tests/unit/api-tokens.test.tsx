import { describe, expect, it } from 'vitest';
import { http, HttpResponse } from 'msw';
import { screen, waitFor, within } from '@testing-library/react';
import { server } from '../../src/mocks/server';
import { renderApp } from '../render';
import type { ApiTokenRow } from '../../src/pages/global/ApiTokensPage';

const row = (over: Partial<ApiTokenRow> = {}): ApiTokenRow => ({
  id: 1,
  name: '每週統計腳本',
  prefix: 'fjp_AbCdEfGh',
  scope: 'read',
  user_id: 4,
  username: 'ra01',
  project_id: 1,
  project_name: 'P1-lung-ct',
  created_at: '2026-11-18T01:00:00+00:00',
  expires_at: '2026-12-18T01:00:00+00:00',
  last_used_at: null,
  last_used_ip: null,
  disabled_at: null,
  disabled_by: null,
  disabled_reason: null,
  status: 'active',
  ...over,
});

function mock({ canManage = false, mine = [] as ApiTokenRow[], managed = [] as ApiTokenRow[] } = {}) {
  const calls: { method: string; url: string; body?: unknown }[] = [];
  server.use(
    http.get('*/api/me/api-tokens', () =>
      HttpResponse.json({ tokens: mine, max_days: 90, day_choices: [1, 7, 30, 90], can_manage: canManage }),
    ),
    http.post('*/api/me/api-tokens', async ({ request }) => {
      const body = await request.json();
      calls.push({ method: 'POST', url: request.url, body });
      return HttpResponse.json({ token: 'fjp_AbCdEfGh-secret-value', api_token: row() }, { status: 201 });
    }),
    http.get('*/api/api-tokens', ({ request }) => {
      calls.push({ method: 'GET', url: request.url });
      return HttpResponse.json({ tokens: managed });
    }),
    http.patch('*/api/api-tokens/:id', async ({ request, params }) => {
      const body = await request.json();
      calls.push({ method: 'PATCH', url: request.url, body });
      return HttpResponse.json(row({ id: Number(params.id), status: 'disabled' }));
    }),
    http.delete('*/api/api-tokens/:id', ({ request }) => {
      calls.push({ method: 'DELETE', url: request.url });
      return new HttpResponse(null, { status: 204 });
    }),
  );
  return calls;
}

describe('API 存取權杖', () => {
  it('「我的權杖」下方有院內 CA 憑證下載與 SHA-256 指紋', async () => {
    mock();
    await renderApp('/api-tokens', 'ra01');
    const card = await screen.findByRole('region', { name: '院內 CA 憑證' });
    const link = await within(card).findByRole('link', { name: '下載院內 CA 憑證（ca.crt）' });
    expect(link.getAttribute('href')).toMatch(/\/api\/tools\/ca-cert\/download$/);
    expect(card).toHaveTextContent('SHA-256 指紋：D8:C0:86:27');
    expect(card).toHaveTextContent('不需登入');
  });

  it('申請權杖：選專案、期限、唯讀，完整權杖只顯示一次並附使用範例', async () => {
    const calls = mock();
    const { user } = await renderApp('/api-tokens', 'ra01');
    await screen.findByRole('heading', { name: 'API 存取權杖' });
    expect(screen.queryByRole('tab', { name: '專案權杖管理' })).not.toBeInTheDocument();
    const form = await screen.findByRole('form', { name: '申請新權杖' });
    await user.type(within(form).getByLabelText('名稱（必填）'), '每週統計腳本');
    await user.selectOptions(within(form).getByLabelText('有效期限'), '7');
    await user.click(within(form).getByRole('button', { name: '產生權杖' }));
    await screen.findByText('fjp_AbCdEfGh-secret-value');
    expect(calls[0].body).toEqual({ project_id: 1, name: '每週統計腳本', days: 7, scope: 'read' });
    expect(screen.getByText(/這是唯一一次顯示完整權杖/)).toBeInTheDocument();
    expect(screen.getByText(/\/api\/projects\/1\/tabular\/datasets"/)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: '我已複製，關閉' }));
    expect(screen.queryByText('fjp_AbCdEfGh-secret-value')).not.toBeInTheDocument();
  });

  it('沒有加入專案的帳號可申請「服務呼叫」權杖（不綁專案），範例是推論與 LLM 服務', async () => {
    const calls = mock();
    server.use(
      http.post('*/api/me/api-tokens', async ({ request }) => {
        const body = await request.json();
        calls.push({ method: 'POST', url: request.url, body });
        return HttpResponse.json(
          { token: 'fjp_ZzYyXxWw-secret', api_token: row({ scope: 'invoke', project_id: null, project_name: null, username: 'user01' }) },
          { status: 201 },
        );
      }),
    );
    const { user } = await renderApp('/api-tokens', 'user01');
    const form = await screen.findByRole('form', { name: '申請新權杖' });
    expect(within(form).queryByLabelText('專案')).not.toBeInTheDocument();
    expect(within(form).getByRole('radio', { name: /服務呼叫/ })).toBeChecked();
    expect(within(form).queryByRole('radio', { name: /唯讀/ })).not.toBeInTheDocument();
    await user.type(within(form).getByLabelText('名稱（必填）'), 'HIS 推論');
    await user.click(within(form).getByRole('button', { name: '產生權杖' }));
    await screen.findByText('fjp_ZzYyXxWw-secret');
    expect(calls.find((c) => c.method === 'POST')!.body).toEqual({ project_id: null, name: 'HIS 推論', days: 30, scope: 'invoke' });
    expect(screen.getByText(/\/api\/inference\/<部署名稱>\/predict/)).toBeInTheDocument();
    expect(screen.getByText(/\/api\/llm-services\/<服務代號>\/invoke/)).toBeInTheDocument();
  });

  it('我的權杖列表顯示狀態，可以停用', async () => {
    const calls = mock({ mine: [row(), row({ id: 2, name: '舊的', status: 'revoked' })] });
    const { user } = await renderApp('/api-tokens', 'ra01');
    const table = await screen.findByRole('table', { name: '我的權杖' });
    expect(within(table).getByText('已失效（移出專案）')).toBeInTheDocument();
    // 代號只顯示前綴＋4 碼（舊資料的代號較長也一樣截短）
    expect(within(table).getAllByText('fjp_AbCd…').length).toBe(2);
    expect(within(table).queryByText(/AbCdEfGh/)).not.toBeInTheDocument();
    await user.click(within(table).getByRole('button', { name: '停用權杖 每週統計腳本' }));
    await waitFor(() => expect(calls.some((c) => c.method === 'PATCH')).toBe(true));
    expect(calls.find((c) => c.method === 'PATCH')!.body).toEqual({ disabled: true });
  });

  it('PI 在「專案權杖管理」看到每張權杖的擁有人，並能刪除', async () => {
    const calls = mock({
      canManage: true,
      managed: [row({ last_used_at: '2026-11-18T02:00:00+00:00', last_used_ip: '10.1.2.3' })],
    });
    const { user } = await renderApp('/api-tokens', 'pi01');
    await user.click(await screen.findByRole('tab', { name: '專案權杖管理' }));
    const table = await screen.findByRole('table', { name: '專案權杖' });
    expect(within(table).getByRole('columnheader', { name: '擁有人' })).toBeInTheDocument();
    expect(within(table).getByText('ra01')).toBeInTheDocument();
    expect(within(table).getByText('10.1.2.3')).toBeInTheDocument();
    await user.click(within(table).getByRole('button', { name: '刪除權杖 每週統計腳本' }));
    const dialog = await screen.findByRole('dialog');
    await user.click(within(dialog).getByRole('button', { name: '刪除' }));
    await waitFor(() => expect(calls.some((c) => c.method === 'DELETE' && c.url.endsWith('/api/api-tokens/1'))).toBe(true));
  });

  it('使用者選單有「API 存取權杖」', async () => {
    mock();
    const { user } = await renderApp('/account', 'ra01');
    await user.click(await screen.findByRole('button', { name: /ra01/ }));
    expect(screen.getByRole('link', { name: 'API 存取權杖' })).toHaveAttribute('href', '/api-tokens');
  });
});

describe('四-4 API 存取權杖頁的目前專案', () => {
  it('API 存取權杖頁：一般成員（viewer）在「目前專案」看得到專案 ID 與網址；權杖申請的專案欄也寫專案 ID', async () => {
    mock();
    await renderApp('/api-tokens', 'vw01');
    const box = await screen.findByTestId('project-access');
    const pid = 1;
    expect(screen.getByRole('heading', { name: `目前專案：${'P1-lung-ct'}` })).toBeInTheDocument();
    expect(box).toHaveTextContent(`專案 ID${pid}`);
    expect(box).toHaveTextContent(`/dicomweb/projects/${pid}/`);
    expect(screen.getByText(new RegExp(`專案 ID：${pid}。權杖只能存取這個專案的資料`))).toBeInTheDocument();
  });

  it('沒有加入專案的帳號看不到', async () => {
    mock();
    await renderApp('/api-tokens', 'user01');
    await screen.findByRole('heading', { name: '申請新權杖' });
    expect(screen.queryByTestId('project-access')).toBeNull();
  });
});
