import { describe, expect, it } from 'vitest';
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { server } from '../../src/mocks/server';
import { renderApp } from '../render';

const chatForm = () => screen.findByRole('form', { name: '送出訊息' });

async function send(user: ReturnType<typeof import('@testing-library/user-event').default.setup>, text: string) {
  const form = await chatForm();
  await user.type(within(form).getByLabelText('訊息'), text);
  await user.click(within(form).getByRole('button', { name: '送出' }));
}

describe('LLM No-code 開發與應用', () => {
  it('/llm opens the 對話 tab for a coder', async () => {
    await renderApp('/llm', 'ca01');
    // 各分頁的大標題就是分頁名稱（不再全部叫「LLM No-code 開發與應用」）
    expect(await screen.findByRole('heading', { level: 1, name: 'LLM Playground' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'LLM Playground' })).toHaveAttribute('aria-current', 'page');
    // Free Chat／Chat with Knowledge Base 兩個頁內分頁，預設 Free Chat
    expect(screen.getByRole('tab', { name: 'Free Chat' })).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByRole('tab', { name: 'Chat with Knowledge Base' })).toHaveAttribute('aria-selected', 'false');
  });

  it.each([
    ['/llm/docs', 'RAG 知識庫'],
    ['/llm/prompts', 'Prompt Template'],
    ['/llm/services', '內部服務'],
    ['/llm/models', 'LLM 模型管理'],
  ])('%s is titled with its tab name %s', async (path, title) => {
    await renderApp(path, 'ca01');
    expect(await screen.findByRole('heading', { level: 1, name: title })).toBeInTheDocument();
    expect(screen.queryByRole('heading', { level: 1, name: 'LLM No-code 開發與應用' })).toBeNull();
  });

  it('playground can switch to another loaded chat model; switching starts a new conversation', async () => {
    let sent: unknown = 'unset';
    server.use(
      http.post('*/api/projects/:pid/llm/chat', async ({ request }) => {
        const b = (await request.json()) as { model?: string | null; message: string; session_id?: number | null };
        sent = b.model;
        return HttpResponse.json({ session_id: 7, mode: 'free', model: b.model || 'fake-llm-small',
          message: { id: 1, role: 'assistant', content: `[${b.model || 'default'}] ${b.message}`, sources: [], call_id: 1 }, call_id: 1, latency_ms: 1 });
      }),
    );
    const { user } = await renderApp('/llm/chat', 'ca01');
    const picker = await screen.findByLabelText('模型');
    await waitFor(() => expect(within(picker).getAllByRole('option').map((o) => o.textContent)).toEqual(['fake-llm-small（預設）', 'fake-llm-chat']));
    await send(user, '你好');
    const log = screen.getByRole('list', { name: '對話內容' });
    expect(await within(log).findByText('[default] 你好')).toBeInTheDocument();
    expect(sent).toBeNull();
    await user.selectOptions(picker, 'fake-llm-chat');
    expect(within(log).queryByText('[default] 你好')).toBeNull();          // 換模型開新對話
    await send(user, '再問');
    expect(await within(log).findByText('[fake-llm-chat] 再問')).toBeInTheDocument();
    expect(sent).toBe('fake-llm-chat');
  });

  it('settings panel points to the LLM 模型管理 tab', async () => {
    const { user } = await renderApp('/llm/chat', 'ca01');
    await user.click(await screen.findByRole('button', { name: '設定' }));
    expect(await screen.findByTestId('chat-settings')).toHaveTextContent('在「LLM 模型管理」分頁設定');
    expect(screen.getByTestId('chat-settings')).not.toHaveTextContent('「模型」分頁');
  });

  it('admin approves a user 新增模型 application', async () => {
    const { user } = await renderApp('/llm/models', 'ca01');
    await user.click(await screen.findByRole('button', { name: '新增模型' }));
    await user.type(screen.getByLabelText('Hugging Face 模型名稱'), 'org/clinic-GGUF');
    await user.click(screen.getByRole('button', { name: '送出申請' }));
    await screen.findByText(/已送出「clinic-GGUF」的新增申請/);
    await user.click(screen.getByRole('tab', { name: '下載申請' }));
    const mine = await screen.findByRole('table', { name: '新增模型申請' });
    expect(within(mine).getByRole('row', { name: /clinic-GGUF/ })).toHaveTextContent('待審核');
    cleanup();

    const admin = await renderApp('/admin/approvals', 'admin01');
    const table = await screen.findByRole('table', { name: '待審核的新增模型申請' });
    expect(within(table).getByRole('row', { name: /clinic-GGUF/ })).toHaveTextContent('org/clinic-GGUF@eeeeeeee');
    await admin.user.click(within(table).getByRole('button', { name: '核准新增 clinic-GGUF' }));
    expect(await screen.findByText('目前沒有待審核的新增模型申請。')).toBeInTheDocument();
  });

  it('empty download approvals point to the LLM 模型管理 tab', async () => {
    await renderApp('/admin/approvals', 'admin01');
    expect(await screen.findByText('目前沒有待審核的申請。')).toBeInTheDocument();
    expect(screen.getByText('使用者在大型語言模型「LLM 模型管理」分頁申請下載後，會出現在這裡。')).toBeInTheDocument();
  });

  it('publish summary lists only the models the service uses', async () => {
    const { user } = await renderApp('/llm/services', 'ca01');
    await user.click(await screen.findByRole('button', { name: '發布為內部服務' }));
    const summary = await screen.findByTestId('publish-summary');
    await waitFor(() => expect(summary).toHaveTextContent('模型fake-llm-small（對話）'));
    expect(summary).not.toHaveTextContent('fake-llm-chat');
    expect(summary).not.toHaveTextContent('fake-embed-small');
    // 選了 RAG 知識庫，才列出該知識庫的向量模型
    await user.selectOptions(screen.getByLabelText('RAG 知識庫'), '1');
    expect(summary).toHaveTextContent('fake-embed-small（RAG 知識庫檢索）');
    // 選別的對話模型，摘要跟著換
    await user.selectOptions(screen.getByLabelText('模型'), 'fake-llm-chat');
    expect(summary).toHaveTextContent('fake-llm-chat（對話）');
    expect(summary).not.toHaveTextContent('fake-llm-small');
  });

  it('TC-A03-05 viewer typing /llm/playground is denied', async () => {
    await renderApp('/llm/playground', 'vw01');
    expect(await screen.findByRole('heading', { name: '無法存取此功能' })).toBeInTheDocument();
    expect(screen.getByText(/沒有 Coding 權限/)).toBeInTheDocument();
  });

  it('TC-B07-03 free chat and chat with knowledge base show replies and sources', async () => {
    const { user } = await renderApp('/llm/playground', 'ca01');
    await send(user, '你好');
    const log = screen.getByRole('list', { name: '對話內容' });
    expect(await within(log).findByText('[fake-llm] echo: 你好')).toBeInTheDocument();
    await user.click(screen.getByRole('tab', { name: 'Chat with Knowledge Base' }));
    expect(within(log).queryByText('[fake-llm] echo: 你好')).toBeNull();          // 換模式開新對話
    expect(screen.getByText('請先選擇 RAG 知識庫。')).toBeInTheDocument();
    await user.selectOptions(await screen.findByLabelText('RAG 知識庫'), '1');
    await send(user, '門診時間');
    expect(await within(log).findByText('outpatient_hours.pdf · 段落 1')).toBeInTheDocument();
  });

  it('TC-B07-08 model outage shows a retry prompt, keeps the message and retries', async () => {
    let calls = 0;
    server.use(
      http.post('*/api/projects/:pid/llm/chat', () => {
        calls++;
        if (calls === 1) {
          return HttpResponse.json({ detail: { code: 'llm_unavailable', message: '模型服務中斷，請稍後重試', retry: true } }, { status: 503 });
        }
        return HttpResponse.json({ session_id: 1, mode: 'free', model: 'm', call_id: 2, latency_ms: 1,
          message: { id: 2, role: 'assistant', content: '恢復了', sources: [], call_id: 2 } });
      }),
    );
    const { user } = await renderApp('/llm/playground', 'ca01');
    await send(user, '還在嗎');
    const failed = await screen.findByTestId('chat-failed');
    expect(within(failed).getByRole('alert')).toHaveTextContent('模型服務中斷，請稍後重試');
    expect(within(failed).getByRole('alert')).toHaveTextContent('可以直接重試');
    expect(within(await chatForm()).getByLabelText('訊息')).not.toBeDisabled();
    await user.click(within(failed).getByRole('button', { name: '重試' }));
    expect(await screen.findByText('恢復了')).toBeInTheDocument();
    expect(screen.queryByTestId('chat-failed')).toBeNull();
  });

  it('TC-B07-05 generation params are saved with PUT and shown after reload', async () => {
    const { user, unmount } = await renderApp('/llm/playground', 'ca01');
    await user.click(await screen.findByRole('button', { name: '設定' }));
    const form = await screen.findByRole('form', { name: '文字產生設定參數' });
    const temp = within(form).getByLabelText('Temperature');
    await user.clear(temp);
    await user.type(temp, '0.35');
    await user.type(within(form).getByLabelText('System Prompt'), '院內助理');
    await user.click(within(form).getByRole('button', { name: '儲存設定' }));
    expect(await within(form).findByText(/已儲存文字產生設定參數（\d\d:\d\d）/)).toBeInTheDocument();
    unmount();
    const second = await renderApp('/llm/playground', 'ca01');
    await second.user.click(await screen.findByRole('button', { name: '設定' }));
    const again = await screen.findByRole('form', { name: '文字產生設定參數' });
    await waitFor(() => expect(within(again).getByLabelText('Temperature')).toHaveValue(0.35));
    expect(within(again).getByLabelText('System Prompt')).toHaveValue('院內助理');
  });

  it('TC-B07-06 uploading documents sends every file and shows per-file results', async () => {
    // jsdom 的 File 經 MSW 在 Node 解析 multipart 時會遺失檔名，所以這裡固定回應內容，只驗證送出的檔案數與畫面
    let parts = 0;
    server.use(
      http.post('*/api/projects/:pid/llm/knowledge-bases/:id/documents', async ({ request }) => {
        parts = (await request.formData()).getAll('files').length;
        return HttpResponse.json({ kb_id: 1, counts: { indexed: 1, duplicate: 0, failed: 1 }, results: [
          { filename: 'a.txt', status: 'indexed', reason: '', document: null },
          { filename: 'bad.exe', status: 'failed', reason: '不支援的檔案格式', document: null }] }, { status: 201 });
      }),
    );
    const { user } = await renderApp('/llm/docs', 'ca01');
    const table = await screen.findByRole('table', { name: 'RAG 知識庫' });
    await user.click(within(await within(table).findByRole('row', { name: /院內作業規範/ })).getByRole('button', { name: '管理文件' }));
    const input = await screen.findByLabelText(/選擇檔案/);
    // 直接觸發 change：瀏覽器的 accept 只是提示，使用者仍可選到其他格式，要由伺服器擋下
    fireEvent.change(input, { target: { files: [new File(['門診'], 'a.txt', { type: 'text/plain' }), new File(['MZ'], 'bad.exe')] } });
    await user.click(screen.getByRole('button', { name: '加入文件' }));
    expect(await screen.findByText('可使用 1 份、重複 0 份、未完成 1 份')).toBeInTheDocument();
    expect(parts).toBe(2);
    const results = screen.getByRole('list', { name: '上傳結果' });
    expect(within(results).getByText('bad.exe：未完成（不支援的檔案格式）')).toBeInTheDocument();
    expect(within(results).getByText('a.txt：可使用')).toBeInTheDocument();
  });

  it('TC-B07-02 creates and searches prompts', async () => {
    const { user } = await renderApp('/llm/prompts', 'ca01');
    await user.click(await screen.findByRole('button', { name: '新增 Prompt Template' }));
    const form = await screen.findByRole('form', { name: '新增 Prompt Template' });
    await user.type(within(form).getByLabelText('標題（必填）'), '衛教單張');
    await user.type(within(form).getByLabelText(/^內容/), '請寫衛教單張');
    await user.type(within(form).getByLabelText(/^tag/), '衛教, 病人');
    await user.click(within(screen.getByRole('dialog', { name: '新增 Prompt Template' })).getByRole('button', { name: '新增' }));
    // 新增成功：面板關閉，右上浮動提示
    expect(await screen.findByText('已新增 Prompt Template「衛教單張」')).toBeInTheDocument();
    expect(screen.queryByRole('form', { name: '新增 Prompt Template' })).toBeNull();
    await user.type(screen.getByLabelText('搜尋（標題、內容、tag）'), '衛教');
    await user.click(screen.getByRole('button', { name: '搜尋' }));
    const table = screen.getByRole('table', { name: 'Prompt Template' });
    await waitFor(() => expect(within(table).getAllByRole('row')).toHaveLength(2));
    expect(within(table).getByText('病人', { exact: false })).toBeInTheDocument();
  });

  it('TC-B08-02 / TC-B08-04 wiki create, edit, version and ask', async () => {
    const { user } = await renderApp('/llm/wiki', 'ca01');
    const create = await screen.findByRole('form', { name: '新增頁面' });
    await user.type(within(create).getByLabelText('頁面路徑'), 'sop/visiting');
    await user.type(within(create).getByLabelText('標題'), '探病規定');
    await user.type(within(create).getByLabelText(/^內容/), '探病時間 11 點');
    await user.click(within(create).getByRole('button', { name: '儲存文件' }));
    const edit = await screen.findByRole('form', { name: '編輯頁面' });
    await user.clear(within(edit).getByLabelText(/^內容/));
    await user.type(within(edit).getByLabelText(/^內容/), '探病時間 18 點');
    await user.click(within(edit).getByRole('button', { name: '儲存文件' }));
    await user.click(await screen.findByRole('button', { name: /^第 1 版/ }));
    expect(await screen.findByLabelText('舊版內容')).toHaveTextContent('探病時間 11 點');
    await user.click(screen.getByRole('button', { name: '以這頁提問' }));
    const ask = await screen.findByRole('form', { name: '以這頁提問' });
    await user.type(within(ask).getByLabelText('問題'), '晚上可以探病嗎');
    await user.click(within(ask).getByRole('button', { name: '送出' }));
    expect(await within(ask).findByText(/脈絡來源 wiki_api/)).toBeInTheDocument();
  });
});
