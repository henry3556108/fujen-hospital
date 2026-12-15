// LLM 演示實測發現的三個問題：知識庫分段設定、回答被截斷的提示、管理者指定預設模型。
import { describe, expect, it } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { server } from '../../src/mocks/server';
import { renderApp } from '../render';

const P = '*/api/projects/:pid/llm';

describe('LLM 演示修正', () => {
  it('新增知識庫預設 800／200、可自訂，重疊太大時擋下', async () => {
    let sent: Record<string, unknown> | null = null;
    server.use(
      http.post(`${P}/knowledge-bases`, async ({ request }) => {
        sent = (await request.json()) as Record<string, unknown>;
        return HttpResponse.json({ id: 9, name: sent.name, description: '', embed_model: 'e', documents: 0, chunks: 0,
          chunk_size: sent.chunk_size, chunk_overlap: sent.chunk_overlap }, { status: 201 });
      }),
    );
    const { user } = await renderApp('/llm/docs', 'ca01');
    // 新增表單在右側滑出面板，新增鈕在面板底部
    await user.click(await screen.findByRole('button', { name: '新增 RAG 知識庫' }));
    const form = await screen.findByRole('form', { name: '新增 RAG 知識庫' });
    const panel = screen.getByRole('dialog', { name: '新增 RAG 知識庫' });
    const size = within(form).getByLabelText('分段長度（字）');
    const overlap = within(form).getByLabelText('前後重疊（字）');
    expect(size).toHaveValue(800);
    expect(overlap).toHaveValue(200);
    expect(screen.getAllByText(/中文指引建議 800／200/).length).toBeGreaterThan(0);
    await user.clear(overlap);
    await user.type(overlap, '500');
    expect(screen.getByText('前後重疊需小於分段長度的一半')).toBeInTheDocument();
    expect(within(panel).getByRole('button', { name: '新增 RAG 知識庫' })).toBeDisabled();
    await user.clear(overlap);
    await user.type(overlap, '150');
    await user.clear(size);
    await user.type(size, '600');
    await user.type(within(form).getByLabelText('RAG 知識庫名稱'), '感染管制');
    await user.click(within(panel).getByRole('button', { name: '新增 RAG 知識庫' }));
    await waitFor(() => expect(sent).toMatchObject({ name: '感染管制', chunk_size: 600, chunk_overlap: 150 }));
    expect(await screen.findByText('已新增 RAG 知識庫「感染管制」，可以開始加入文件。')).toBeInTheDocument();
    expect(screen.queryByRole('dialog', { name: '新增 RAG 知識庫' })).toBeNull();
  });

  it('已有文件的知識庫改分段設定要確認，並重新建立索引', async () => {
    let patched: Record<string, unknown> | null = null;
    let reindexed = 0;
    server.use(
      http.patch(`${P}/knowledge-bases/:id`, async ({ request }) => {
        patched = (await request.json()) as Record<string, unknown>;
        return HttpResponse.json({ id: 1, name: '院內作業規範', description: '', embed_model: 'e', documents: 6, chunks: 4,
          chunk_size: 1000, chunk_overlap: 200, reindexed: { documents: 6, chunks: 4 } });
      }),
      http.post(`${P}/knowledge-bases/:id/reindex`, () => {
        reindexed++;
        return HttpResponse.json({ id: 1, name: '院內作業規範', documents: 6, chunks: 6, chunk_size: 800, chunk_overlap: 200,
          reindexed: { documents: 6, chunks: 6 } });
      }),
    );
    const { user } = await renderApp('/llm/docs', 'ca01');
    const row = (await screen.findByRole('rowheader', { name: '院內作業規範' })).closest('tr')!;
    await user.click(within(row).getByRole('button', { name: '管理文件' }));
    const settings = await screen.findByRole('region', { name: '分段設定' });
    await user.click(within(settings).getByRole('button', { name: '重新建立索引' }));
    await waitFor(() => expect(reindexed).toBe(1));
    expect(await within(settings).findByText('已重新建立索引：6 份文件、6 個片段。')).toBeInTheDocument();
    const size = within(settings).getByLabelText('分段長度（字）');
    await user.clear(size);
    await user.type(size, '1000');
    await user.click(within(settings).getByRole('button', { name: '儲存分段設定' }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText(/已有 6 份文件/)).toBeInTheDocument();
    await user.click(within(dialog).getByRole('button', { name: '儲存並重新建立索引' }));
    await waitFor(() => expect(patched).toEqual({ chunk_size: 1000, chunk_overlap: 200 }));
  });

  it('回答因長度上限被截斷時，在回答下方提示', async () => {
    await fetch('/api/__mock/llm-fault', { method: 'POST', body: JSON.stringify({ mode: 'truncate' }) });
    const { user } = await renderApp('/llm/playground', 'ca01');
    const form = await screen.findByRole('form', { name: '送出訊息' });
    await user.type(within(form).getByLabelText('訊息'), '寫一份衛教單');
    await user.click(within(form).getByRole('button', { name: '送出' }));
    expect(await screen.findByRole('note')).toHaveTextContent('回答因長度上限被截斷，可調高最大長度');
  });

  it('管理者在載入設定指定預設模型', async () => {
    server.use(http.get(`${P}/models/catalog`, () => HttpResponse.json([])));
    let put: unknown = null;
    server.use(
      http.get('*/api/admin/llm/default-model', () =>
        HttpResponse.json({ configured: null, effective: 'fake-llm-small', available: true, models: ['fake-llm-small', 'gemma-27b'], updated_by: null, updated_at: null })),
      http.put('*/api/admin/llm/default-model', async ({ request }) => {
        put = await request.json();
        return HttpResponse.json({ configured: 'gemma-27b', effective: 'gemma-27b', available: true, models: ['gemma-27b', 'fake-llm-small'],
          updated_by: 'admin01', updated_at: new Date().toISOString() });
      }),
    );
    const { user } = await renderApp('/llm/models', 'admin01');
    await user.click(await screen.findByRole('tab', { name: '載入設定' }));
    const picker = await screen.findByLabelText('各頁面預設使用的模型');
    await user.selectOptions(picker, 'gemma-27b');
    await user.click(screen.getByRole('button', { name: '設為預設模型' }));
    await waitFor(() => expect(put).toEqual({ model: 'gemma-27b' }));
    expect(await screen.findByText('已將預設模型設為 gemma-27b。')).toBeInTheDocument();
  });

  it('一般使用者的載入設定沒有預設模型設定', async () => {
    const { user } = await renderApp('/llm/models', 'ca01');
    await user.click(await screen.findByRole('tab', { name: '載入設定' }));
    await screen.findByRole('tabpanel');
    expect(screen.queryByLabelText('各頁面預設使用的模型')).toBeNull();
  });

  it('Playground 的模型選單預設是管理者指定的模型', async () => {
    server.use(
      http.get(`${P}/models/available`, () =>
        HttpResponse.json({ default: 'gemma-27b', models: ['gemma-27b', 'fake-llm-small'], configured: true, api: 'ollama', embed_model: 'e', external: [] })),
    );
    await renderApp('/llm/playground', 'ca01');
    const picker = await screen.findByLabelText('模型');
    await waitFor(() => expect(picker).toHaveValue('gemma-27b'));
    expect(within(picker).getAllByRole('option')[0]).toHaveTextContent('gemma-27b（預設）');
  });
});
