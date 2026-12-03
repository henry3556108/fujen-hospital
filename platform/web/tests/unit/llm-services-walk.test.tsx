// 內部服務（walk B #16、#17）：「取消發布」先確認；RESTful API 範例依選取的服務顯示正確代號。
import { describe, expect, it } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { server } from '../../src/mocks/server';
import { renderApp } from '../render';

const P = '*/api/projects/:pid/llm';

function svc(id: number, slug: string, name: string) {
  return { id, slug, name, model: 'fake-llm-small', kb_id: null, enabled: true, grants: ['md01'], endpoint: `/api/llm-services/${slug}/invoke` };
}

describe('內部服務', () => {
  it('取消發布要先確認；按「保留服務」不會刪除', async () => {
    const deleted: string[] = [];
    let list = [svc(1, 'rules-qa', '院內規定問答')];
    server.use(
      http.get(`${P}/services`, () => HttpResponse.json(list)),
      http.delete(`${P}/services/:id`, ({ params }) => {
        deleted.push(String(params.id));
        list = [];
        return new HttpResponse(null, { status: 204 });
      }),
    );
    const { user } = await renderApp('/llm/services', 'ca01');
    const row = (await screen.findByRole('rowheader', { name: '院內規定問答' })).closest('tr')!;
    await user.click(within(row).getByRole('button', { name: '取消發布' }));
    const dialog = await screen.findByRole('dialog');
    expect(dialog).toHaveTextContent('取消發布「院內規定問答」？');
    await user.click(within(dialog).getByRole('button', { name: '保留服務' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(deleted).toEqual([]);
    await user.click(within(row).getByRole('button', { name: '取消發布' }));
    await user.click(within(await screen.findByRole('dialog')).getByRole('button', { name: '取消發布' }));
    await waitFor(() => expect(deleted).toEqual(['1']));
  });

  it('呼叫範例預設最新的服務，可切換到其他服務，剛發布的服務自動選上', async () => {
    const list = [svc(1, 'rules-qa', '院內規定問答'), svc(5, 'drug-qa', '藥品問答')];
    server.use(
      http.get(`${P}/services`, () => HttpResponse.json(list)),
      http.post(`${P}/services`, async ({ request }) => {
        const b = (await request.json()) as { slug: string; name: string };
        const s = svc(3, b.slug, b.name);
        list.push(s);
        return HttpResponse.json(s, { status: 201 });
      }),
    );
    const { user } = await renderApp('/llm/services', 'ca01');
    expect(await screen.findByText('呼叫「藥品問答」')).toBeInTheDocument();
    expect(document.body.textContent).toContain('/api/llm-services/drug-qa/invoke');
    await user.selectOptions(screen.getByLabelText('要呼叫的服務'), '1');
    expect(screen.getByText('呼叫「院內規定問答」')).toBeInTheDocument();
    expect(document.body.textContent).toContain('/api/llm-services/rules-qa/invoke');
    // 發布新服務（id 比較小也一樣）：範例切到剛發布的
    await user.type(screen.getByLabelText('服務代號（小寫英數字與 -）'), 'new-svc');
    await user.type(screen.getByLabelText('名稱'), '新服務');
    await user.click(screen.getByRole('button', { name: '發布' }));
    expect(await screen.findByText('呼叫「新服務」')).toBeInTheDocument();
    expect(document.body.textContent).toContain('/api/llm-services/new-svc/invoke');
  });
});
