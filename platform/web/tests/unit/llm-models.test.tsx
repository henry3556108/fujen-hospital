// 模型管理：申請下載後的狀態、載入設定只送設定欄位（API 不接受多餘欄位）。
import { describe, expect, it } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { server } from '../../src/mocks/server';
import { renderApp } from '../render';

const P = '*/api/projects/:pid/llm';
const CONFIG_FIELDS = ['cpu', 'gpu_count', 'gpu_type', 'memory_gb', 'quantization'];

function catalog(installed: boolean, loaded: boolean, canManage?: boolean) {
  return http.get(`${P}/models/catalog`, () =>
    HttpResponse.json([{ name: 'gemma-test', source: 'huggingface.co', repo: 'org/gemma-test', revision: 'a'.repeat(40), sha256: 'f'.repeat(64),
      license: 'gemma', requires_token: false, has_remote_code: false, installed, loaded, remote_code_approved: false,
      ...(canManage === undefined ? {} : { can_manage: canManage }) }]));
}

describe('模型管理', () => {
  it('a requested download shows 申請中 and no second 申請下載 button', async () => {
    const downloads: Record<string, unknown>[] = [];
    server.use(
      catalog(false, false),
      http.get(`${P}/models/downloads`, () => HttpResponse.json(downloads)),
      http.post(`${P}/models/downloads`, async ({ request }) => {
        const { name } = (await request.json()) as { name: string };
        const d = { id: 1, name, status: 'pending', requested_by: 'ca01', reviewed_by: null, commit: null, sha256: null, created_at: '2026-10-13T00:00:00Z' };
        downloads.push(d);
        return HttpResponse.json(d, { status: 201 });
      }),
    );
    const { user } = await renderApp('/llm/models', 'ca01');
    const row = (await screen.findByRole('rowheader', { name: 'gemma-test' })).closest('tr')!;
    expect(within(row).getByText('可申請')).toBeInTheDocument();
    await user.click(within(row).getByRole('button', { name: '申請下載' }));
    await waitFor(() => expect(within(row).getByText('申請中')).toBeInTheDocument());
    expect(within(row).queryByRole('button', { name: '申請下載' })).not.toBeInTheDocument();
  });

  it('套用並重新載入 sends only the five load settings', async () => {
    const sent: Record<string, unknown>[] = [];
    let loads = 0;
    server.use(
      catalog(true, true),
      http.get(`${P}/models/:name/load-config`, () =>
        HttpResponse.json({ name: 'gemma-test', quantization: '4bit', cpu: 8, memory_gb: 16, gpu_type: 'gpu-exclusive', gpu_count: 1,
          updated_by: 'system-setup', updated_at: '2026-10-12T16:14:00Z' })),
      http.put(`${P}/models/:name/load-config`, async ({ request }) => {
        const body = (await request.json()) as Record<string, unknown>;
        sent.push(body);
        // 與 API 相同：多餘欄位回 422
        if (Object.keys(body).sort().join() !== CONFIG_FIELDS.join()) return HttpResponse.json({ detail: '多餘的欄位' }, { status: 422 });
        return HttpResponse.json(body);
      }),
      http.post(`${P}/models/:name/load`, () => { loads += 1; return HttpResponse.json({ loaded: true, trust_remote_code: false }); }),
      http.get(`${P}/models/:name/runtime`, () =>
        HttpResponse.json({ name: 'gemma-test', config: {}, runtime: { running: true, quantization_level: 'Q8_0', num_thread: 4, processor: 'gpu', vram_bytes: 0, runtime: 'ollama' } })),
    );
    const { user } = await renderApp('/llm/models', 'ca01');
    // 載入設定不會自己打開：按列上的「載入設定」才從右側滑出
    const row = (await screen.findByRole('rowheader', { name: 'gemma-test' })).closest('tr')!;
    expect(screen.queryByRole('form', { name: 'gemma-test 載入設定' })).toBeNull();
    await user.click(within(row).getByRole('button', { name: '載入設定' }));
    const form = await screen.findByRole('form', { name: 'gemma-test 載入設定' });
    await user.click(await within(form).findByLabelText('8-bit'));
    await user.click(within(form).getByRole('button', { name: '套用並重新載入' }));
    // 成功：面板關閉，右上浮動提示
    expect(await screen.findByText(/gemma-test：已依新設定重新載入/)).toBeInTheDocument();
    expect(screen.queryByRole('form', { name: 'gemma-test 載入設定' })).toBeNull();
    expect(sent).toEqual([{ quantization: '8bit', cpu: 8, memory_gb: 16, gpu_type: 'gpu-exclusive', gpu_count: 1 }]);
    expect(loads).toBe(1);
  });

  it('載入設定改過欄位後關閉要先確認；選「繼續編輯」留在面板，失敗訊息顯示在按鈕下方', async () => {
    server.use(
      catalog(true, false),
      http.get(`${P}/models/:name/load-config`, () =>
        HttpResponse.json({ name: 'gemma-test', quantization: '4bit', cpu: 8, memory_gb: 16, gpu_type: 'cpu', gpu_count: 0 })),
      http.put(`${P}/models/:name/load-config`, () => HttpResponse.json({ detail: '記憶體不足' }, { status: 422 })),
    );
    const { user } = await renderApp('/llm/models', 'ca01');
    const row = (await screen.findByRole('rowheader', { name: 'gemma-test' })).closest('tr')!;
    await user.click(within(row).getByRole('button', { name: '載入設定' }));
    const panel = await screen.findByRole('dialog', { name: '載入設定：gemma-test' });
    // 沒改過：直接關閉
    await user.click(within(panel).getByRole('button', { name: '關閉' }));
    expect(screen.queryByRole('dialog', { name: '載入設定：gemma-test' })).toBeNull();
    await user.click(within(row).getByRole('button', { name: '載入設定' }));
    const form = await screen.findByRole('form', { name: 'gemma-test 載入設定' });
    await user.click(await within(form).findByLabelText('8-bit'));
    await user.keyboard('{Escape}');
    const ask = await screen.findByRole('dialog', { name: '還沒儲存，確定要關閉嗎？' });
    await user.click(within(ask).getByRole('button', { name: '繼續編輯' }));
    expect(screen.getByRole('form', { name: 'gemma-test 載入設定' })).toBeInTheDocument();
    await user.click(within(form).getByRole('button', { name: '儲存載入設定' }));
    expect(await within(form).findByText(/記憶體不足/)).toBeInTheDocument();
    // 確認後關閉
    await user.click(screen.getByTestId('slideover-backdrop'));
    await user.click(within(await screen.findByRole('dialog', { name: '還沒儲存，確定要關閉嗎？' })).getByRole('button', { name: '不儲存，關閉' }));
    expect(screen.queryByRole('form', { name: 'gemma-test 載入設定' })).toBeNull();
  });

  it('admin adds a model by Hugging Face name after inspecting it', async () => {
    const inspected: Record<string, unknown>[] = [];
    const added: Record<string, unknown>[] = [];
    server.use(
      catalog(false, false),
      http.post('*/api/admin/llm/whitelist/inspect', async ({ request }) => {
        inspected.push((await request.json()) as Record<string, unknown>);
        return HttpResponse.json({ source: 'huggingface.co', repo: 'ggml-org/new-GGUF', commit: 'c'.repeat(40), sha256: 'd'.repeat(64),
          has_remote_code: false, gated: true, files: ['new-Q4_K_M.gguf'], sizes: {}, total_bytes: 2 * 1024 * 1024 });
      }),
      http.post('*/api/admin/llm/whitelist', async ({ request }) => {
        added.push((await request.json()) as Record<string, unknown>);
        return HttpResponse.json({}, { status: 201 });
      }),
    );
    const { user } = await renderApp('/llm/models', 'admin01');
    await user.click(await screen.findByRole('button', { name: '新增模型' }));
    await user.type(screen.getByLabelText('Hugging Face 模型名稱'), 'ggml-org/new-GGUF');
    await user.type(screen.getByLabelText('Token（選填）'), 'hf_x');
    await user.type(screen.getByLabelText('只下載這些檔案（選填）'), '*Q4_K_M.gguf');
    await user.click(screen.getByRole('button', { name: '檢查模型' }));
    await screen.findByRole('region', { name: '檢查結果' });
    expect(inspected).toEqual([{ repo: 'ggml-org/new-GGUF', token: 'hf_x', files: ['*Q4_K_M.gguf'] }]);
    await user.click(screen.getByRole('button', { name: '加入白名單' }));
    await screen.findByText(/已將 new-GGUF 加入白名單/);
    expect(added).toEqual([{ name: 'new-GGUF', source: 'huggingface.co', repo: 'ggml-org/new-GGUF', revision: 'c'.repeat(40),
      sha256: 'd'.repeat(64), requires_token: true, has_remote_code: false, files: ['*Q4_K_M.gguf'] }]);
  });

  it('editing the form after inspecting hides the old result', async () => {
    server.use(
      catalog(false, false),
      http.post('*/api/admin/llm/whitelist/inspect', () =>
        HttpResponse.json({ source: 'huggingface.co', repo: 'org/a', commit: 'c'.repeat(40), sha256: 'd'.repeat(64),
          has_remote_code: false, gated: false, files: ['config.json'], sizes: {}, total_bytes: 10 })),
    );
    const { user } = await renderApp('/llm/models', 'admin01');
    await user.click(await screen.findByRole('button', { name: '新增模型' }));
    await user.type(screen.getByLabelText('Hugging Face 模型名稱'), 'org/a');
    await user.click(screen.getByRole('button', { name: '檢查模型' }));
    await screen.findByText(/沒有 GGUF 檔案/);
    await user.type(screen.getByLabelText('Hugging Face 模型名稱'), 'b');
    expect(screen.queryByRole('button', { name: '加入白名單' })).not.toBeInTheDocument();
  });

  it('a user enters a Hugging Face model name and token to apply; the token is not kept or shown', async () => {
    const sent: Record<string, unknown>[] = [];
    server.use(
      catalog(false, false),
      http.post(`${P}/models/proposals`, async ({ request }) => {
        sent.push((await request.json()) as Record<string, unknown>);
        return HttpResponse.json({ id: 7, project_id: 3, name: 'new-GGUF', source: 'huggingface.co', repo: 'ggml-org/new-GGUF',
          revision: 'c'.repeat(40), sha256: 'd'.repeat(64), gated: true, has_remote_code: false, files: ['*Q4_K_M.gguf'], total_bytes: 10,
          note: '門診問答', status: 'pending', user: 'ca01', requested_at: '2026-12-03T01:00:00Z', reviewer: null, reviewed_at: null,
          message: '', download_id: null }, { status: 201 });
      }),
    );
    const { user } = await renderApp('/llm/models', 'ca01');
    await user.click(await screen.findByRole('button', { name: '新增模型' }));
    const form = screen.getByRole('form', { name: '申請新增模型' });
    // 一般使用者沒有「檢查模型／加入白名單」（那是管理者直接加入）
    expect(screen.queryByRole('button', { name: '加入白名單' })).not.toBeInTheDocument();
    await user.type(within(form).getByLabelText('Hugging Face 模型名稱'), 'ggml-org/new-GGUF');
    const token = within(form).getByLabelText('Token（選填）');
    expect(token).toHaveAttribute('type', 'password');
    expect(token).toHaveAttribute('autocomplete', 'off');
    await user.type(token, 'hf_secret_x');
    await user.type(within(form).getByLabelText('只下載這些檔案（選填）'), '*Q4_K_M.gguf');
    await user.type(within(form).getByLabelText('用途說明（選填）'), '門診問答');
    await user.click(within(form).getByRole('button', { name: '送出申請' }));
    expect(await screen.findByText(/已送出「new-GGUF」的新增申請/)).toBeInTheDocument();
    expect(sent).toEqual([{ repo: 'ggml-org/new-GGUF', token: 'hf_secret_x', files: ['*Q4_K_M.gguf'], note: '門診問答' }]);
    expect(document.body.innerHTML).not.toContain('hf_secret_x');
  });

  it('a second application for a model already awaiting review shows the 409 message and keeps the form open', async () => {
    server.use(
      catalog(false, false),
      http.post(`${P}/models/proposals`, () =>
        HttpResponse.json({ detail: '已有待審核的申請（#7），請等管理者審核' }, { status: 409 })),
    );
    const { user } = await renderApp('/llm/models', 'ca01');
    await user.click(await screen.findByRole('button', { name: '新增模型' }));
    const form = screen.getByRole('form', { name: '申請新增模型' });
    await user.type(within(form).getByLabelText('Hugging Face 模型名稱'), 'ggml-org/new-GGUF');
    await user.click(within(form).getByRole('button', { name: '送出申請' }));
    expect(await screen.findByText(/已有待審核的申請（#7），請等管理者審核/)).toBeInTheDocument();
    expect(screen.queryByText(/已送出「new-GGUF」的新增申請/)).not.toBeInTheDocument();
    expect(screen.getByRole('form', { name: '申請新增模型' })).toBeInTheDocument();
  });

  it('刪除模型 is a visible button on both the catalog and 載入設定 tabs', async () => {
    const deleted: string[] = [];
    server.use(
      catalog(true, false),
      http.get(`${P}/models/:name/load-config`, () =>
        HttpResponse.json({ name: 'gemma-test', quantization: '4bit', cpu: 8, memory_gb: 16, gpu_type: 'gpu-exclusive', gpu_count: 1 })),
      http.delete(`${P}/models/:name`, ({ params }) => {
        deleted.push(String(params.name));
        return new HttpResponse(null, { status: 204 });
      }),
    );
    const { user } = await renderApp('/llm/models', 'ca01');
    const row = (await screen.findByRole('rowheader', { name: 'gemma-test' })).closest('tr')!;
    expect(within(row).getByRole('button', { name: '刪除模型' })).toBeInTheDocument();
    await user.click(screen.getByRole('tab', { name: '載入設定' }));
    const loadRow = (await screen.findByRole('rowheader', { name: 'gemma-test' })).closest('tr')!;
    await user.click(within(loadRow).getByRole('button', { name: '刪除模型' }));
    await user.click(within(await screen.findByRole('dialog')).getByRole('button', { name: '刪除模型' }));
    await waitFor(() => expect(deleted).toEqual(['gemma-test']));
  });

  it('別人下載的模型（can_manage=false）不顯示「刪除模型」（walk B #15）', async () => {
    server.use(
      catalog(true, false, false),
      http.get(`${P}/models/:name/load-config`, () =>
        HttpResponse.json({ name: 'gemma-test', quantization: '4bit', cpu: 8, memory_gb: 16, gpu_type: 'gpu-exclusive', gpu_count: 1 })),
    );
    const { user } = await renderApp('/llm/models', 'ca01');
    const row = (await screen.findByRole('rowheader', { name: 'gemma-test' })).closest('tr')!;
    expect(within(row).getByRole('button', { name: '下載紀錄' })).toBeInTheDocument();
    expect(within(row).queryByRole('button', { name: '刪除模型' })).toBeNull();
    await user.click(screen.getByRole('tab', { name: '載入設定' }));
    const loadRow = (await screen.findByRole('rowheader', { name: 'gemma-test' })).closest('tr')!;
    expect(within(loadRow).getByRole('button', { name: '載入設定' })).toBeInTheDocument();
    expect(within(loadRow).queryByRole('button', { name: '刪除模型' })).toBeNull();
  });

  it('Admin 可「移出清單」；已下載的提示先刪除模型檔；一般使用者沒有這個按鈕', async () => {
    let listed = true;
    const removed: string[] = [];
    server.use(
      http.get(`${P}/models/catalog`, () =>
        HttpResponse.json([
          ...(listed ? [{ name: 'gemma-test', source: 'huggingface.co', repo: 'org/gemma-test', revision: 'a'.repeat(40), sha256: 'f'.repeat(64),
            license: 'gemma', requires_token: false, has_remote_code: false, installed: false, loaded: false, remote_code_approved: false }] : []),
          { name: 'gemma-done', source: 'huggingface.co', repo: 'org/gemma-done', revision: 'b'.repeat(40), sha256: 'e'.repeat(64),
            license: 'gemma', requires_token: false, has_remote_code: false, installed: true, loaded: false, remote_code_approved: false },
        ])),
      http.delete('*/api/admin/llm/whitelist/:name', ({ params }) => {
        removed.push(String(params.name));
        listed = false;
        return new HttpResponse(null, { status: 204 });
      }),
    );
    const { user } = await renderApp('/llm/models', 'admin01');
    const done = (await screen.findByRole('rowheader', { name: 'gemma-done' })).closest('tr')!;
    await user.click(within(done).getByRole('button', { name: '移出清單' }));
    expect(await screen.findByText('「gemma-done」已下載，不能移出清單。請先按「刪除模型」刪除模型檔，再按「移出清單」。')).toBeInTheDocument();
    expect(removed).toEqual([]);

    const row = screen.getByRole('rowheader', { name: 'gemma-test' }).closest('tr')!;
    await user.click(within(row).getByRole('button', { name: '移出清單' }));
    const dialog = await screen.findByRole('dialog');
    await user.click(within(dialog).getByRole('button', { name: '移出清單' }));
    expect(await screen.findByText('已將「gemma-test」移出預載模型清單。之後要使用，請按「新增模型」重新加入。')).toBeInTheDocument();
    expect(removed).toEqual(['gemma-test']);
    await waitFor(() => expect(screen.queryByRole('rowheader', { name: 'gemma-test' })).not.toBeInTheDocument());
  });

  it('一般使用者看不到「移出清單」', async () => {
    server.use(catalog(false, false));
    await renderApp('/llm/models', 'ca01');
    const row = (await screen.findByRole('rowheader', { name: 'gemma-test' })).closest('tr')!;
    expect(within(row).getByRole('button', { name: '申請下載' })).toBeInTheDocument();
    expect(within(row).queryByRole('button', { name: '移出清單' })).not.toBeInTheDocument();
  });
});
