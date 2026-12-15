// 招標第八項缺口修正：外部模型（OpenAI 相容 API）、預載模型清單說明、GPU 類型＝GPU 群組（含型號）、
// 全系統公開 Prompt、發布內部服務帶入 Playground 的設定。
import { describe, expect, it } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { server } from '../../src/mocks/server';
import { renderApp } from '../render';

const P = '*/api/projects/:pid/llm';

function installedCatalog() {
  return http.get(`${P}/models/catalog`, () =>
    HttpResponse.json([{ name: 'gemma-test', source: 'huggingface.co', repo: 'org/gemma-test', revision: 'a'.repeat(40), sha256: 'f'.repeat(64),
      license: 'gemma', requires_token: false, has_remote_code: false, installed: true, loaded: false, remote_code_approved: false }]));
}

describe('八-1 模型來源', () => {
  it('explains the preload list and the user-input → approval → download flow', async () => {
    await renderApp('/llm/models', 'ca01');
    expect(await screen.findByRole('heading', { name: '預載模型清單' })).toBeInTheDocument();
    const flow = screen.getByRole('list', { name: '自行輸入模型的流程' });
    const steps = within(flow).getAllByRole('listitem').map((li) => li.textContent);
    expect(steps[0]).toContain('新增模型');
    expect(steps[1]).toContain('管理者');
    expect(steps[2]).toContain('下載');
  });

  it('admin registers an external OpenAI-compatible model; the API key is never shown', async () => {
    const sent: Record<string, unknown>[] = [];
    server.use(
      http.post('*/api/admin/llm/external-models', async ({ request }) => {
        const b = (await request.json()) as Record<string, unknown>;
        sent.push(b);
        return HttpResponse.json({ name: b.name, base_url: b.base_url, host: 'api.openai.com', remote_model: b.remote_model, has_api_key: true,
          enabled: b.enabled, note: '', created_by: 'admin01', updated_by: null }, { status: 201 });
      }),
    );
    const { user } = await renderApp('/llm/models', 'admin01');
    await user.click(await screen.findByRole('tab', { name: '外部模型' }));
    expect(screen.getAllByText(/會送到外部服務/).length).toBeGreaterThan(0);
    expect(await screen.findByText('還沒有登錄外部模型。')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: '登錄外部模型' }));
    const form = screen.getByRole('form', { name: '登錄外部模型' });
    await user.type(within(form).getByLabelText('名稱（平台上顯示）'), 'openai-mini');
    await user.type(within(form).getByLabelText('服務網址（OpenAI 相容 API）'), 'https://api.openai.com/v1');
    await user.type(within(form).getByLabelText('模型名稱（外部服務上的）'), 'gpt-4o-mini');
    const key = within(form).getByLabelText(/API Key/);
    expect(key).toHaveAttribute('type', 'password');
    await user.type(key, 'sk-secret-123');
    await user.click(within(form).getByLabelText(/啟用/));
    await user.click(within(form).getByRole('button', { name: '登錄外部模型' }));
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]).toEqual({ name: 'openai-mini', base_url: 'https://api.openai.com/v1', remote_model: 'gpt-4o-mini', api_key: 'sk-secret-123', note: '', enabled: true });
  });

  it('non-admins see external models read-only', async () => {
    server.use(
      http.get(`${P}/models/external`, () =>
        HttpResponse.json([{ name: 'openai-mini', base_url: 'https://api.openai.com/v1', host: 'api.openai.com', remote_model: 'gpt-4o-mini',
          has_api_key: true, enabled: true, note: '', created_by: 'admin01', updated_by: null }])),
    );
    const { user } = await renderApp('/llm/models', 'ca01');
    await user.click(await screen.findByRole('tab', { name: '外部模型' }));
    const row = (await screen.findByRole('rowheader', { name: 'openai-mini' })).closest('tr')!;
    expect(row).toHaveTextContent('已設定（不顯示）');
    expect(row).not.toHaveTextContent('sk-');
    expect(screen.queryByRole('button', { name: '登錄外部模型' })).not.toBeInTheDocument();
    expect(within(row).queryByRole('button', { name: '刪除' })).not.toBeInTheDocument();
  });

  it('Playground marks an external model and warns that data leaves the hospital', async () => {
    server.use(
      http.get(`${P}/models/available`, () =>
        HttpResponse.json({ default: 'fake-llm-small', models: ['fake-llm-small', 'openai-mini'], configured: true, api: 'openai',
          embed_model: 'fake-embed-small', external: [{ name: 'openai-mini', host: 'api.openai.com', remote_model: 'gpt-4o-mini' }] })),
    );
    const { user } = await renderApp('/llm/chat', 'ca01');
    const select = await screen.findByLabelText('模型');
    expect(within(select).getByRole('option', { name: 'openai-mini（外部服務）' })).toBeInTheDocument();
    expect(screen.queryByText(/會送到 api.openai.com/)).not.toBeInTheDocument();
    await user.selectOptions(select, 'openai-mini');
    expect(await screen.findByText(/會送到 api.openai.com/)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /設定/ }));
    expect(await screen.findByText(/量化與 GPU 資源設定也不適用/)).toBeInTheDocument();
  });
});

describe('八-4 GPU 類型＝平台管理的 GPU 群組', () => {
  it('lists GPU groups with their GPU model; groups without the model service are disabled', async () => {
    server.use(installedCatalog());
    const { user } = await renderApp('/llm/models', 'ca01');
    await user.click(within((await screen.findByRole('rowheader', { name: 'gemma-test' })).closest('tr')!).getByRole('button', { name: '載入設定' }));
    const form = await screen.findByRole('form', { name: 'gemma-test 載入設定' });
    const group = await within(form).findByRole('group', { name: 'GPU 類型' });
    const shared = await within(group).findByLabelText(/gpu-shared（共享・NVIDIA-RTX-PRO-6000-Blackwell-Workstation-Edition・1 張）/);
    expect(shared).toBeEnabled();
    expect(within(group).getByLabelText(/gpu-exclusive（獨占・型號未設定・2 張）/)).toBeDisabled();
    expect(within(group).getByText('模型服務在 GPU 池 gpu-shared，不在這個群組')).toBeInTheDocument();
    expect(within(group).getByLabelText('只用 CPU')).toBeEnabled();
    expect(within(form).getByText(/模型佔用記憶體的上限/)).toBeInTheDocument();
  });

  it('choosing 只用 CPU sets the GPU count to 0', async () => {
    const sent: Record<string, unknown>[] = [];
    server.use(
      installedCatalog(),
      http.put(`${P}/models/:name/load-config`, async ({ request }) => {
        const b = (await request.json()) as Record<string, unknown>;
        sent.push(b);
        return HttpResponse.json(b);
      }),
    );
    const { user } = await renderApp('/llm/models', 'ca01');
    await user.click(within((await screen.findByRole('rowheader', { name: 'gemma-test' })).closest('tr')!).getByRole('button', { name: '載入設定' }));
    const form = await screen.findByRole('form', { name: 'gemma-test 載入設定' });
    await user.click(await within(form).findByLabelText('只用 CPU'));
    await user.click(within(form).getByRole('button', { name: '儲存載入設定' }));
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]).toMatchObject({ gpu_type: 'cpu', gpu_count: 0 });
  });

  it('GPU 群組 shows and edits the GPU model', async () => {
    const { user } = await renderApp('/admin/scheduling/groups', 'admin01');
    const table = await screen.findByRole('table', { name: 'GPU 群組列表' });
    const shared = (await within(table).findByRole('rowheader', { name: 'gpu-shared' })).closest('tr')!;
    expect(shared).toHaveTextContent('NVIDIA-RTX-PRO-6000-Blackwell-Workstation-Edition（節點標籤偵測）');
    const exclusive = within(table).getByRole('rowheader', { name: 'gpu-exclusive' }).closest('tr')!;
    expect(exclusive).toHaveTextContent('未設定');
    await user.click(within(exclusive).getByRole('button', { name: '編輯 gpu-exclusive' }));
    const form = screen.getByRole('form', { name: '編輯 GPU 群組' });
    await user.type(within(form).getByLabelText('GPU 型號（選填）'), 'NVIDIA H100');
    await user.click(within(form).getByRole('button', { name: '儲存' }));
    await waitFor(() => expect(within(table).getByRole('rowheader', { name: 'gpu-exclusive' }).closest('tr')!).toHaveTextContent('NVIDIA H100'));
  });
});

describe('八-2 全系統公開的 Prompt', () => {
  it('offers a 全系統公開 scope when creating and a tab to filter', async () => {
    const sent: Record<string, unknown>[] = [];
    server.use(
      http.post(`${P}/prompts`, async ({ request }) => {
        const b = (await request.json()) as Record<string, unknown>;
        sent.push(b);
        return HttpResponse.json({ id: 9, owner: 'ca01', ...b }, { status: 201 });
      }),
      http.get(`${P}/prompts`, () =>
        HttpResponse.json([
          { id: 1, owner: 'ca01', visibility: 'public', title: '出院摘要', content: 'x', tags: [] },
          { id: 2, owner: 'ca09', visibility: 'global', title: '全院衛教', content: 'y', tags: ['衛教'] },
        ])),
    );
    const { user } = await renderApp('/llm/prompts', 'ca01');
    await user.click(await screen.findByRole('button', { name: '新增 Prompt Template' }));
    const form = await screen.findByRole('form', { name: '新增 Prompt Template' });
    expect(within(form).getByRole('option', { name: '全系統公開（所有登入的帳號都看得到）' })).toBeInTheDocument();
    await user.type(within(form).getByLabelText('標題（必填）'), '全院範本');
    await user.type(within(form).getByLabelText(/內容（必填/), '請說明');
    await user.selectOptions(within(form).getByLabelText('可見範圍'), 'global');
    await user.click(within(screen.getByRole('dialog', { name: '新增 Prompt Template' })).getByRole('button', { name: '新增' }));
    await waitFor(() => expect(sent[0]).toMatchObject({ visibility: 'global' }));
    await user.click(screen.getByRole('tab', { name: '全系統公開' }));
    const table = screen.getByRole('table', { name: 'Prompt Template' });
    expect(within(table).getByRole('rowheader', { name: '全院衛教' }).closest('tr')!).toHaveTextContent('全系統公開');
    expect(within(table).queryByRole('rowheader', { name: '出院摘要' })).not.toBeInTheDocument();
  });

  it('只有建立者（與 Admin）看得到「刪除」；別人的全系統公開範本只能檢視與套用', async () => {
    server.use(
      http.get(`${P}/prompts`, () =>
        HttpResponse.json([
          { id: 1, owner: 'ca01', visibility: 'global', title: '我的範本', content: 'x', tags: [], can_manage: true },
          { id: 2, owner: 'ra01', visibility: 'global', title: '別人的範本', content: 'y', tags: [], can_manage: false },
          // 舊版 API 沒有 can_manage：依建立者判斷
          { id: 3, owner: 'ra01', visibility: 'public', title: '舊資料', content: 'z', tags: [] },
        ])),
    );
    const { user } = await renderApp('/llm/prompts', 'ca01');
    await user.click(await screen.findByRole('tab', { name: '全系統公開' }));
    const table = screen.getByRole('table', { name: 'Prompt Template' });
    const mine = within(table).getByRole('rowheader', { name: '我的範本' }).closest('tr')!;
    const theirs = within(table).getByRole('rowheader', { name: '別人的範本' }).closest('tr')!;
    expect(within(mine).getByRole('button', { name: '刪除' })).toBeInTheDocument();
    expect(within(theirs).queryByRole('button', { name: '刪除' })).not.toBeInTheDocument();
    expect(theirs).toHaveTextContent('僅供檢視與套用');
    await user.click(screen.getByRole('tab', { name: '全部' }));
    const legacy = within(screen.getByRole('table', { name: 'Prompt Template' })).getByRole('rowheader', { name: '舊資料' }).closest('tr')!;
    expect(within(legacy).queryByRole('button', { name: '刪除' })).not.toBeInTheDocument();
  });

  it('the Playground picker has a 全系統公開 tab', async () => {
    server.use(
      http.get(`${P}/prompts`, () => HttpResponse.json([{ id: 2, owner: 'ca09', visibility: 'global', title: '全院衛教', content: 'y', tags: [] }])),
    );
    const { user } = await renderApp('/llm/chat', 'ca01');
    await user.click(await screen.findByRole('tab', { name: '全系統公開' }));
    expect(await screen.findByRole('button', { name: '全院衛教' })).toBeInTheDocument();
  });
});

describe('八-8 發布內部服務帶入 Playground 的設定', () => {
  it('the Playground link carries the model, knowledge base and prompt; the form is pre-filled', async () => {
    const sent: Record<string, unknown>[] = [];
    server.use(
      http.post(`${P}/services`, async ({ request }) => {
        const b = (await request.json()) as Record<string, unknown>;
        sent.push(b);
        return HttpResponse.json({ id: 5, slug: b.slug, name: b.name, model: 'fake-llm-chat', kb_id: b.kb_id, prompt_id: b.prompt_id, enabled: true,
          grants: [], endpoint: `/api/llm-services/${b.slug}/invoke` }, { status: 201 });
      }),
    );
    const { user } = await renderApp('/llm/chat', 'ca01');
    await user.selectOptions(await screen.findByLabelText('模型'), 'fake-llm-chat');
    await user.click(screen.getByRole('tab', { name: 'Chat with Knowledge Base' }));
    await user.selectOptions(await screen.findByLabelText('RAG 知識庫'), '1');
    await user.click(screen.getByRole('tab', { name: 'Free Chat' }));
    await user.click(screen.getByRole('tab', { name: '公開 Prompt' }));
    await user.click(await screen.findByRole('button', { name: '出院摘要' }));
    await user.click(screen.getByRole('tab', { name: 'Chat with Knowledge Base' }));
    await user.selectOptions(await screen.findByLabelText('RAG 知識庫'), '1');
    const link = screen.getByRole('link', { name: '發布內部服務' });
    expect(link.getAttribute('href')).toBe('/llm/services?model=fake-llm-chat&kb=1&prompt=1');
    await user.click(link);
    const form = await screen.findByRole('form', { name: '發布為內部服務' });
    expect(within(form).getByText(/已帶入 LLM Playground 目前的模型、RAG 知識庫與 Prompt Template/)).toBeInTheDocument();
    const summary = within(form).getByTestId('publish-summary');
    await waitFor(() => expect(summary).toHaveTextContent('Prompt Template出院摘要'));
    expect(summary).toHaveTextContent('fake-llm-chat（對話）');
    expect(summary).toHaveTextContent('RAG 知識庫院內作業規範');
    await user.type(within(form).getByLabelText('服務代號（小寫英數字與 -）'), 'desk-qa');
    await user.type(within(form).getByLabelText('名稱'), '服務台問答');
    // 發布鈕在滑出面板底部（表單外，以 form 屬性送出）
    await user.click(within(screen.getByRole('dialog', { name: '發布為內部服務' })).getByRole('button', { name: '發布' }));
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]).toMatchObject({ slug: 'desk-qa', model: 'fake-llm-chat', kb_id: 1, prompt_id: 1 });
  });
});

describe('G4-04 Chat with Knowledge Base 也能直接選 Prompt Template', () => {
  it('KB 模式左欄有 Prompt Template，選了之後送出帶 prompt_id 與 kb_id', async () => {
    const sent: Record<string, unknown>[] = [];
    server.use(
      http.post(`${P}/chat`, async ({ request }) => {
        const b = (await request.json()) as Record<string, unknown>;
        sent.push(b);
        return HttpResponse.json({ session_id: 1, mode: 'kb', model: 'm', call_id: 2, latency_ms: 1,
          message: { id: 2, role: 'assistant', content: '時間軸', sources: [], call_id: 2 } });
      }),
    );
    const { user } = await renderApp('/llm/chat', 'ca01');
    await user.click(await screen.findByRole('tab', { name: 'Chat with Knowledge Base' }));
    await user.selectOptions(await screen.findByLabelText('RAG 知識庫'), '1');
    await user.click(screen.getByRole('tab', { name: '公開 Prompt' }));
    await user.click(await screen.findByRole('button', { name: '出院摘要' }));
    expect(screen.getByText('使用 Prompt：')).toBeInTheDocument();
    await user.type(screen.getByRole('textbox', { name: /訊息|輸入/ }), '整理時間軸');
    await user.click(screen.getByRole('button', { name: /^送出/ }));
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]).toMatchObject({ mode: 'kb', kb_id: 1, prompt_id: 1 });
  });
});

describe('B14 Prompt 下拉選單不重複可見範圍', () => {
  it('標題已以「（公開）」結尾時不再加一次', async () => {
    const { promptOptionLabel } = await import('../../src/pages/llm/api');
    expect(promptOptionLabel({ title: '院內問答（公開）', visibility: 'public' })).toBe('院內問答（公開）');
    expect(promptOptionLabel({ title: '院內問答(公開)', visibility: 'public' })).toBe('院內問答(公開)');
    expect(promptOptionLabel({ title: '院內問答', visibility: 'public' })).toBe('院內問答（公開）');
    expect(promptOptionLabel({ title: '全院通用回覆（全系統公開）', visibility: 'global' })).toBe('全院通用回覆（全系統公開）');
    // 標題寫的範圍和實際不同時仍標實際範圍，避免誤會
    expect(promptOptionLabel({ title: '出院衛教（個人）', visibility: 'public' })).toBe('出院衛教（個人）（公開）');
  });
});
