// 招標二-3：網頁登入後記「登入」稽核、按「登出」時記「登出」；稽核頁可用「登入」類別篩選並顯示瀏覽器。
import { describe, expect, it } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { server } from '../../src/mocks/server';
import { renderApp } from '../render';
import { browserOf } from '../../src/pages/admin/AuditPage';

describe('login audit', () => {
  it('reports the login after /api/me loads, and the logout before leaving', async () => {
    const calls: string[] = [];
    server.use(
      http.post('*/api/me/:event', ({ params }) => {
        calls.push(String(params.event));
        return HttpResponse.json({ recorded: true });
      }),
    );
    const { user } = await renderApp('/', 'pi01');
    await waitFor(() => expect(calls).toEqual(['login-event']));
    await user.click(await screen.findByRole('button', { name: '登出' }));
    await waitFor(() => expect(calls).toEqual(['login-event', 'logout-event']));
  });

  it('a failing login-event call does not block the app', async () => {
    server.use(http.post('*/api/me/login-event', () => HttpResponse.json({ detail: 'x' }, { status: 500 })));
    await renderApp('/', 'pi01');
    expect(await screen.findByRole('button', { name: '登出' })).toBeInTheDocument();
  });

  it('audit page offers the 登入 category and shows the browser', async () => {
    server.use(
      http.get('*/api/admin/audit', ({ request }) => {
        const category = new URL(request.url).searchParams.get('category');
        const items = [
          { id: 2, at: '2026-12-03T01:00:00Z', actor: 'md01', category: 'login', action: 'auth.login', target: 'session:b',
            result: 'success', source_ip: '10.0.0.8', detail: { browser: 'Firefox 133 / Linux', user_agent: 'Mozilla/5.0' } },
          { id: 1, at: '2026-12-03T01:00:00Z', actor: 'pi01', category: 'login', action: 'auth.login', target: 'session:a',
            result: 'success', source_ip: '10.0.0.7', detail: { browser: 'Chrome 131 / Windows', user_agent: 'Mozilla/5.0' } },
        ].filter((i) => !category || i.category === category);
        return HttpResponse.json({ total: items.length, page: 1, page_size: 50, items });
      }),
    );
    const { user } = await renderApp('/admin/audit');
    await user.selectOptions(await screen.findByLabelText('類別'), '登入（login）');
    await user.click(screen.getByRole('button', { name: '查詢' }));
    const table = await screen.findByRole('table', { name: '稽核紀錄' });
    const rows = (await within(table).findAllByRole('row')).slice(1);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toHaveTextContent('md01');
    expect(rows[0]).toHaveTextContent('登入');
    expect(rows[0]).toHaveTextContent('10.0.0.8');
    expect(rows[0]).toHaveTextContent('Firefox 133 / Linux');
    expect(rows[1]).toHaveTextContent('Chrome 131 / Windows');
  });

  it('browserOf only reads login entries', () => {
    expect(browserOf({ category: 'login', detail: { browser: 'Edge 131 / Windows' } })).toBe('Edge 131 / Windows');
    expect(browserOf({ category: 'project', detail: { browser: 'x' } })).toBeNull();
    expect(browserOf({ category: 'login', detail: {} })).toBeNull();
  });
});
