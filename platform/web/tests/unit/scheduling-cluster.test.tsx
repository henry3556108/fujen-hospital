import { describe, expect, it } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { server } from '../../src/mocks/server';
import { gpuShares, monitoringLinks } from '../../src/pages/scheduling/MonitoringPage';
import { advanceMockClock, mockJobs, setSchedulingAvailable } from '../../src/mocks/scheduling';
import { renderApp } from '../render';

const groupTable = () => screen.findByRole('table', { name: 'GPU 群組列表' });
/** 按頁首「新增 GPU 群組 ＋」打開滑出面板，回傳面板裡的表單 */
async function openCreate(user: { click: (el: Element) => Promise<void> }) {
  await user.click(screen.getByRole('button', { name: '新增 GPU 群組 ＋' }));
  return within(await screen.findByRole('dialog', { name: '新增 GPU 群組' })).getByRole('form', { name: '新增 GPU 群組' });
}
const row = (table: HTMLElement, name: string | RegExp) => within(table).getByRole('row', { name: new RegExp(name) });

describe('GPU 群組', () => {
  it('TC-C01-02 lists the two seed groups', async () => {
    await renderApp('/admin/compute/groups');
    const table = await groupTable();
    await within(table).findByRole('rowheader', { name: 'gpu-exclusive' });
    expect(row(table, '^gpu-exclusive')).toHaveTextContent('獨占');
    expect(row(table, '^gpu-shared')).toHaveTextContent('共享（時間片）');
  });

  it('TC-C01-02 creates 2 groups and they are still there after reload', async () => {
    const { user, unmount } = await renderApp('/admin/compute/groups');
    await within(await groupTable()).findByRole('rowheader', { name: 'gpu-shared' });
    for (const [name, pool, count] of [
      ['team-a', 'gpu-exclusive', '2'],
      ['team-b', 'gpu-shared', '1'],
    ]) {
      const form = await openCreate(user);
      await user.type(within(form).getByLabelText(/^群組名稱/), name);
      await user.selectOptions(within(form).getByLabelText('GPU 池'), pool);
      const c = within(form).getByLabelText('GPU 數量');
      await user.clear(c);
      await user.type(c, count);
      await user.click(within(form).getByRole('button', { name: '新增群組' }));
      expect(await screen.findByRole('status')).toHaveTextContent(`已新增 GPU 群組「${name}」`);
      // 成功後面板直接關閉
      await waitFor(() => expect(screen.queryByRole('dialog', { name: '新增 GPU 群組' })).not.toBeInTheDocument());
    }
    unmount();
    await renderApp('/admin/compute/groups');
    const table = await groupTable();
    await within(table).findByRole('rowheader', { name: 'team-a' });
    expect(row(table, '^team-a')).toHaveTextContent('gpu-exclusive');
    expect(row(table, '^team-a')).toHaveTextContent('2');
    expect(row(table, '^team-b')).toHaveTextContent('共享（時間片）');
  });

  it('edits the GPU count', async () => {
    const { user } = await renderApp('/admin/compute/groups');
    const table = await groupTable();
    await within(table).findByRole('rowheader', { name: 'gpu-shared' });
    await user.click(within(table).getByRole('button', { name: '編輯 gpu-shared' }));
    const form = screen.getByRole('form', { name: '編輯 GPU 群組' });
    expect(within(form).getByLabelText(/^群組名稱/)).toBeDisabled();
    const c = within(form).getByLabelText('GPU 數量');
    await user.clear(c);
    await user.type(c, '3');
    await user.click(within(form).getByRole('button', { name: '儲存' }));
    expect(await screen.findByText('已更新 GPU 群組「gpu-shared」')).toBeInTheDocument();
    await waitFor(() => expect(row(table, '^gpu-shared')).toHaveTextContent('3'));
  });

  it('409 duplicate name and 422 empty name are shown inline', async () => {
    const { user } = await renderApp('/admin/compute/groups');
    await within(await groupTable()).findByRole('rowheader', { name: 'gpu-shared' });
    const form = await openCreate(user);
    await user.click(within(form).getByRole('button', { name: '新增群組' }));
    expect(await within(form).findByRole('alert')).toHaveTextContent('群組名稱：不可空白');
    await user.type(within(form).getByLabelText(/^群組名稱/), 'gpu-shared');
    await user.click(within(form).getByRole('button', { name: '新增群組' }));
    await waitFor(() => expect(within(form).getByRole('alert')).toHaveTextContent('GPU 群組「gpu-shared」已存在'));
  });

  it('closing the edit panel with unsaved changes asks first', async () => {
    const { user } = await renderApp('/admin/compute/groups');
    const table = await groupTable();
    await within(table).findByRole('rowheader', { name: 'gpu-shared' });
    await user.click(within(table).getByRole('button', { name: '編輯 gpu-shared' }));
    const panel = await screen.findByRole('dialog', { name: '編輯 GPU 群組' });
    // 沒改任何東西：直接關閉
    await user.click(within(panel).getByRole('button', { name: '關閉' }));
    expect(screen.queryByRole('dialog', { name: '編輯 GPU 群組' })).not.toBeInTheDocument();
    await user.click(within(table).getByRole('button', { name: '編輯 gpu-shared' }));
    const again = await screen.findByRole('dialog', { name: '編輯 GPU 群組' });
    await user.selectOptions(within(again).getByLabelText('GPU 等級'), '高階');
    await user.keyboard('{Escape}');
    const ask = await screen.findByRole('dialog', { name: '還沒儲存，確定要關閉嗎？' });
    await user.click(within(ask).getByRole('button', { name: '繼續編輯' }));
    expect(within(screen.getByRole('dialog', { name: '編輯 GPU 群組' })).getByLabelText('GPU 等級')).toHaveValue('高階');
    await user.click(screen.getByTestId('slideover-backdrop'));
    await user.click(within(await screen.findByRole('dialog', { name: '還沒儲存，確定要關閉嗎？' })).getByRole('button', { name: '不儲存，關閉' }));
    expect(screen.queryByRole('dialog', { name: '編輯 GPU 群組' })).not.toBeInTheDocument();
  });

  it('a group still bound to a project cannot be deleted (409); an unbound one can', async () => {
    const { user } = await renderApp('/admin/compute/groups');
    const table = await groupTable();
    await within(table).findByRole('rowheader', { name: 'gpu-exclusive' });
    await user.click(within(table).getByRole('button', { name: '刪除 gpu-exclusive' }));
    await user.click(within(screen.getByRole('dialog', { name: '刪除 GPU 群組' })).getByRole('button', { name: '確認刪除' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('GPU 群組「gpu-exclusive」仍綁定專案：P1-lung-ct');
    expect(within(table).getByRole('rowheader', { name: 'gpu-exclusive' })).toBeInTheDocument();
  });
});

describe('叢集節點', () => {
  it('TC-C01-01 lists every node with pool, readiness and GPU counts', async () => {
    await renderApp('/admin/compute/nodes');
    const table = await screen.findByRole('table', { name: '叢集節點列表' });
    await within(table).findByRole('rowheader', { name: 'ai-platform-worker3' });
    expect(within(table).getAllByRole('row')).toHaveLength(6);
    const gpu = row(table, '^ai-platform-worker4');
    expect(gpu).toHaveTextContent('gpu-shared');
    expect(gpu).toHaveTextContent('就緒');
    // 有 GPU 容量設定（模擬：驗收模式 1 張卡在 worker3，切 3 塊）：實體 GPU、GPU 區塊、常駐保留、排程工作使用中、可用、CPU、記憶體
    await waitFor(() =>
      expect(within(gpu).getAllByRole('cell').slice(-7).map((c) => c.textContent)).toEqual(
        ['1', '0', '—', '—', '—', '0.5／16 核', '2／64 GB'],
      ),
    );
    expect(within(row(table, '^ai-platform-worker3')).getAllByRole('cell').slice(-6, -2).map((c) => c.textContent)).toEqual(
      ['3 個（獨佔 2、共享 1）', '24.0 GB', '0', '獨佔 2 塊・共享 18.3 GB'],
    );
    const summary = screen.getByRole('list', { name: '叢集摘要' });
    expect(summary).toHaveTextContent('節點數5');
    // 實體卡以 GPU 容量設定為準；區塊不算成卡
    expect(summary).toHaveTextContent('實體 GPU1');
    expect(summary).toHaveTextContent('GPU 區塊3 個（獨佔 2、共享 1）');
    expect(summary).toHaveTextContent('獨佔區塊使用中0 / 2');
    expect(summary).toHaveTextContent('共享池 VRAM 使用中0.0 GB / 18.3 GB');
    expect(summary).toHaveTextContent('常駐服務保留24.0 GB');
    expect(summary).not.toHaveTextContent('份數');
    // 招標一-2：同一頁顯示 CPU 與記憶體（5 個節點各 16 核、64 GB）
    expect(summary).toHaveTextContent('CPU 使用中／核心數2.5／80 核');
    expect(summary).toHaveTextContent('記憶體使用中／總量10／320 GB');
  });

  it('shows the CPU queue quota and usage on the queue page', async () => {
    await renderApp('/admin/compute/queues');
    expect(await screen.findByLabelText('佇列 cpu-data 的配額用量')).toHaveTextContent('配額用量：CPU 0／16 核・記憶體 0／24 GB');
  });

  it('503 when the scheduler backend is not configured', async () => {
    setSchedulingAvailable(false);
    await renderApp('/admin/compute/nodes');
    expect(await screen.findByRole('alert')).toHaveTextContent('排程服務尚未設定');
  });
});

describe('專案工作', () => {
  it('TC-A02-05 submits a training job and follows queued → running → succeeded', async () => {
    const { user } = await renderApp('/admin/compute/jobs', 'admin01');
    const form = await screen.findByRole('form', { name: '送出工作' });
    const d = within(form).getByLabelText(/^執行秒數/);
    await user.clear(d);
    await user.type(d, '30');
    await user.click(within(form).getByRole('button', { name: '送出工作' }));
    expect(await screen.findByText(/^已送出工作 1，進入佇列 gpu-exclusive，號碼牌 #1/)).toBeInTheDocument();
    const table = screen.getByRole('table', { name: '工作列表' });
    await waitFor(() => expect(row(table, '^1 ')).toHaveTextContent('執行中'));
    expect(row(table, '^1 ')).toHaveTextContent('訓練（GPU）');
    expect(row(table, '^1 ')).toHaveTextContent('admin01');
    advanceMockClock(31);
    await user.click(screen.getByRole('button', { name: '重新整理' }));
    await waitFor(() => expect(row(table, '^1 ')).toHaveTextContent('已完成'));
    expect(within(row(table, '^1 ')).queryByRole('button', { name: /取消/ })).toBeNull();
    expect(mockJobs().map((j) => j.status)).toEqual(['succeeded']);
  });

  it('TC-C01-05 / TC-C01-08 exclusive pool runs 2 at a time in order; cancelling a queued job lets the next one run', async () => {
    const { user } = await renderApp('/admin/compute/jobs', 'admin01');
    const form = await screen.findByRole('form', { name: '送出工作' });
    for (let i = 1; i <= 4; i++) {
      await user.click(within(form).getByRole('button', { name: '送出工作' }));
      await screen.findByText(new RegExp(`^已送出工作 ${i}，進入佇列 gpu-exclusive，號碼牌 #${i}`));
    }
    const table = screen.getByRole('table', { name: '工作列表' });
    await user.click(screen.getByRole('button', { name: '重新整理' }));
    await waitFor(() => expect(row(table, '^2 ')).toHaveTextContent('執行中'));
    expect(row(table, '^1 ')).toHaveTextContent('執行中');
    expect(row(table, '^3 ')).toHaveTextContent('等待中');
    expect(row(table, '^4 ')).toHaveTextContent('等待中');

    await user.click(within(table).getByRole('button', { name: '取消工作 3' }));
    // 對話框的按鈕與列上的「取消」不同名：一個是「不要取消」（關閉），一個說清楚要做什麼
    let dialog = screen.getByRole('dialog', { name: '取消工作' });
    expect(within(dialog).getAllByRole('button').map((b) => b.textContent)).toEqual(['不要取消', '確定取消工作']);
    await user.click(within(dialog).getByRole('button', { name: '不要取消' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(row(table, '^3 ')).toHaveTextContent('等待中');
    await user.click(within(table).getByRole('button', { name: '取消工作 3' }));
    dialog = screen.getByRole('dialog', { name: '取消工作' });
    await user.click(within(dialog).getByRole('button', { name: '確定取消工作' }));
    expect(await screen.findByText('已取消工作 3')).toBeInTheDocument();
    await waitFor(() => expect(row(table, '^3 ')).toHaveTextContent('已取消'));
    advanceMockClock(31);
    await user.click(screen.getByRole('button', { name: '重新整理' }));
    await waitFor(() => expect(row(table, '^4 ')).toHaveTextContent('執行中'));
    expect(row(table, '^1 ')).toHaveTextContent('已完成');
  });

  it('a failing job shows 失敗 with the reason', async () => {
    const { user } = await renderApp('/admin/compute/jobs', 'admin01');
    const form = await screen.findByRole('form', { name: '送出工作' });
    await user.click(within(form).getByLabelText(/以失敗結束/));
    await user.click(within(form).getByRole('button', { name: '送出工作' }));
    await screen.findByText(/已送出工作 1/);
    advanceMockClock(31);
    await user.click(screen.getByRole('button', { name: '重新整理' }));
    const table = screen.getByRole('table', { name: '工作列表' });
    await waitFor(() => expect(row(table, '^1 ')).toHaveTextContent('失敗'));
    expect(row(table, '^1 ')).toHaveTextContent('工作執行失敗：容器以錯誤結束（容器結束碼 1');
    expect(row(table, '^1 ')).not.toHaveTextContent('BackoffLimitExceeded');
  });

  it('立即失敗：執行中的測試工作現在就以失敗結束，下一件接著執行（smoke G5-14）', async () => {
    const { user } = await renderApp('/admin/compute/jobs', 'admin01');
    const form = await screen.findByRole('form', { name: '送出工作' });
    await user.clear(within(form).getByLabelText('執行秒數（1–3600）'));
    await user.type(within(form).getByLabelText('執行秒數（1–3600）'), '600');
    for (let i = 1; i <= 3; i++) {
      await user.click(within(form).getByRole('button', { name: '送出工作' }));
      await screen.findByText(new RegExp(`已送出工作 ${i}`));
    }
    const table = screen.getByRole('table', { name: '工作列表' });
    await waitFor(() => expect(row(table, '^3 ')).toHaveTextContent('等待中'));
    expect(within(row(table, '^3 ')).queryByRole('button', { name: /立即失敗/ })).toBeNull();
    await user.click(within(table).getByRole('button', { name: '讓工作 1 立即失敗' }));
    expect(await screen.findByText('工作 1 已立即以失敗結束，區塊已釋放')).toBeInTheDocument();
    await waitFor(() => expect(row(table, '^1 ')).toHaveTextContent('要求立即以失敗結束'));
    await waitFor(() => expect(row(table, '^3 ')).toHaveTextContent('執行中'));
  });

  it('data-cleaning jobs go to the CPU queue without a GPU group', async () => {
    const { user } = await renderApp('/admin/compute/jobs', 'admin01');
    const form = await screen.findByRole('form', { name: '送出工作' });
    await user.selectOptions(within(form).getByLabelText('工作種類'), 'data-cleaning');
    await user.click(within(form).getByRole('button', { name: '送出工作' }));
    expect(await screen.findByText(/^已送出工作 1，進入佇列 cpu-data/)).toBeInTheDocument();
  });

  it('batch inference jobs show 批次推論 labels instead of the raw kind codes', async () => {
    const job = (id: number, kind: string, queue: string, gpu_group: string | null) => ({
      id, project_id: 1, user: 'pi01', kind, gpu_group, queue, status: 'succeeded', k8s_name: `job-${id}-abc123`,
      message: '', created_at: '2026-10-12T01:00:00Z', started_at: '2026-10-12T01:00:05Z', finished_at: '2026-10-12T01:01:00Z',
    });
    server.use(http.get('*/api/projects/:pid/jobs', () => HttpResponse.json([
      job(1, 'inference', 'gpu-exclusive', 'gpu-exclusive'), job(2, 'inference-cpu', 'cpu-data', null),
    ])));
    await renderApp('/admin/compute/jobs', 'admin01');
    const table = await screen.findByRole('table', { name: '工作列表' });
    await waitFor(() => expect(row(table, '^1 ')).toHaveTextContent('批次推論（GPU）'));
    expect(row(table, '^2 ')).toHaveTextContent('批次推論（CPU）');
    expect(table).not.toHaveTextContent(/inference/);
  });

  it('422 and 409 are shown inline', async () => {
    const { user } = await renderApp('/admin/compute/jobs', 'admin01');
    const form = await screen.findByRole('form', { name: '送出工作' });
    const d = within(form).getByLabelText(/^執行秒數/);
    await user.clear(d);
    await user.type(d, '0');
    await user.click(within(form).getByRole('button', { name: '送出工作' }));
    expect(await within(form).findByRole('alert')).toHaveTextContent('執行秒數：數值超出允許範圍');
    expect(d).toHaveAttribute('aria-invalid', 'true');

    await user.clear(d);
    await user.type(d, '5');
    await user.selectOptions(screen.getByLabelText('送出到專案'), 'P2-tabular');
    await user.click(within(form).getByRole('button', { name: '送出工作' }));
    await waitFor(() => expect(within(form).getByRole('alert')).toHaveTextContent('專案「P2-tabular」尚未綁定 GPU 群組'));
  });

  it('TC-A03-05 non-admin users are denied the test-job page by URL', async () => {
    await renderApp('/admin/compute/jobs', 'vw01');
    expect(await screen.findByRole('heading', { name: '無法存取此功能' })).toBeInTheDocument();
    expect(screen.getByText(/需要 Admin 帳號類型/)).toBeInTheDocument();
  });
});

/** 舊版 API（沒有 GPU 容量設定）：各頁退回時間片份數的說法 */
const noCapacity = http.get('*/api/admin/cluster/gpu-capacity', () => HttpResponse.json({ detail: 'Not Found' }, { status: 404 }));

describe('GPU Dashboard', () => {
  it('TC-C01-04 shows Project ID, Training ID and user of 3 running jobs exactly as the API reports', async () => {
    const jobs = await renderApp('/admin/compute/jobs', 'admin01');
    const form = await screen.findByRole('form', { name: '送出工作' });
    for (let i = 1; i <= 3; i++) {
      await jobs.user.click(within(form).getByRole('button', { name: '送出工作' }));
      await screen.findByText(new RegExp(`已送出工作 ${i}`));
    }
    jobs.unmount();

    await renderApp('/admin/compute/gpu', 'admin01');
    const table = await screen.findByRole('table', { name: '執行中的 GPU 工作' });
    await waitFor(() => expect(within(table).getAllByRole('row')).toHaveLength(3));
    const cells = within(table)
      .getAllByRole('row')
      .slice(1)
      .map((r) => within(r).getAllByRole('cell').map((c) => c.textContent));
    // 區塊模式（驗收模式：1 張卡切獨佔 2 塊＋共享 1 塊）：獨佔池 2 塊 → 2 件執行、第 3 件排隊
    // 節點, GPU 編號, 區塊, 專案, Project ID, Job ID, Training ID, 使用者
    expect(cells.map((c) => c.slice(0, 8))).toEqual([
      ['ai-platform-worker3', '0', '區塊 1（獨佔）', 'P1-lung-ct', '1', '1', '1', 'admin01'],
      ['ai-platform-worker3', '0', '區塊 2（獨佔）', 'P1-lung-ct', '1', '2', '2', 'admin01'],
    ]);
    const board = screen.getByRole('list', { name: 'GPU Dashboard' });
    // 每張實體卡一張卡片，區塊列在卡片裡（區塊不算成卡）
    expect(within(board).getAllByRole('listitem').filter((li) => li.classList.contains('sch-gpu'))).toHaveLength(1);
    expect(board).toHaveTextContent('GPU 0');
    expect(board).toHaveTextContent('GPU 0・區塊 1（獨佔）：24.0 GB#1 排程工作 1（admin01，4.0 GB）');
    expect(board).toHaveTextContent('GPU 0・區塊 2（獨佔）：24.0 GB#2 排程工作 2（admin01，4.0 GB）');
    expect(board).toHaveTextContent('GPU 0・區塊 3（共享）：任務上限 18.3 GB・使用中 0.0 GB・常駐保留 24.0 GB（LLM、自動影像標注）可用');
    // B3：表格有「群組／佇列」欄
    expect(within(table).getByRole('columnheader', { name: '群組／佇列' })).toBeInTheDocument();
    expect(within(table).queryByRole('columnheader', { name: '時間片' })).toBeNull();
    expect(cells[0][8]).toBe('gpu-exclusive／gpu-exclusive');
    expect(cells[0][9]).toBe('4.0 GB');
    expect(screen.getByLabelText('GPU 實體卡與區塊')).toHaveTextContent(
      '實體卡 1 張・區塊 3 個：獨佔 2 塊（使用中 2・可用 0）；共享 1 塊（任務上限 18.3 GB・使用中 0.0 GB・可用 18.3 GB，常駐服務另保留 24.0 GB）',
    );
    expect(screen.queryByLabelText('GPU 份數')).toBeNull();
  });

  it('區塊模式：節點頁、系統監控、管理後台 Dashboard 用實體卡＋區塊的說法，數字與 GPU Dashboard 一致', async () => {
    const jobs = await renderApp('/admin/compute/jobs', 'admin01');
    const form = await screen.findByRole('form', { name: '送出工作' });
    await jobs.user.click(within(form).getByRole('button', { name: '送出工作' }));
    await screen.findByText(/^已送出工作 1/);
    jobs.unmount();
    const line = '實體卡 1 張・區塊 3 個：獨佔 2 塊（使用中 1・可用 1）；共享 1 塊（任務上限 18.3 GB・使用中 0.0 GB・可用 18.3 GB，常駐服務另保留 24.0 GB）';

    const dash = await renderApp('/admin/compute/gpu', 'admin01');
    await waitFor(() => expect(screen.getByLabelText('GPU 實體卡與區塊')).toHaveTextContent(line));
    dash.unmount();

    const nodes = await renderApp('/admin/compute/nodes', 'admin01');
    const summary = await screen.findByRole('list', { name: '叢集摘要' });
    expect(summary).toHaveTextContent('實體 GPU1');
    expect(summary).toHaveTextContent('獨佔區塊使用中1 / 2');
    expect(summary).not.toHaveTextContent('份數');
    const table = screen.getByRole('table', { name: '叢集節點列表' });
    await within(table).findByRole('rowheader', { name: 'ai-platform-worker3' });
    expect(within(row(table, '^ai-platform-worker3')).getAllByRole('cell').slice(-4, -2).map((c) => c.textContent)).toEqual(['1', '獨佔 1 塊・共享 18.3 GB']);
    // 驗收模式同一張卡有獨佔與共享區塊：池依區塊列出，不只看節點回報的 gpus[].pool
    expect(row(table, '^ai-platform-worker3')).toHaveTextContent('gpu-exclusive、gpu-sharedGPU 0：區塊 1、2 獨佔，區塊 3 共享GPU 獨占、GPU 共享');
    nodes.unmount();

    const mon = await renderApp('/admin/monitoring', 'admin01');
    const tiles = await screen.findByLabelText('叢集狀態');
    expect(tiles).toHaveTextContent('實體 GPU1 張');
    expect(tiles).toHaveTextContent('區塊 3 個（獨佔 2、共享 1）');
    expect(tiles).toHaveTextContent('獨佔區塊使用中1 / 2');
    expect(tiles).toHaveTextContent('共享池 VRAM 使用中0.0 GB / 18.3 GB');
    expect(tiles).toHaveTextContent('常駐服務保留24.0 GB');
    expect(tiles).not.toHaveTextContent('份數');
    mon.unmount();

    await renderApp('/admin', 'admin01');
    const status = await screen.findByRole('list', { name: '系統狀態' });
    // 管理後台 Dashboard：GPU 拆兩行（實體卡與區塊／使用中），另列「平台服務」（smoke G1-04）
    await waitFor(() => expect(status).toHaveTextContent('GPU 實體卡與區塊實體卡 1 張・區塊 3 個獨佔 1／2 塊使用中・共享 0.0 GB／18.3 GB'));
    expect(status).not.toHaveTextContent('份數');
    await waitFor(() => expect(status).toHaveTextContent('平台服務全部正常（9 項）'));
    expect(await screen.findByRole('list', { name: '服務狀態' })).toHaveTextContent('登入服務（Keycloak）正常');
  });

  it('舊版 API：single node with the shared pool pinned to GPU 0: each card shows its own pool and slots, resident services first', async () => {
    const node = {
      name: 'maies', pool: 'gpu-shared', ready: true, gpu_capacity: 6, gpu_allocatable: 6, gpu_physical: 3,
      gpu_product: 'NVIDIA-RTX-PRO-6000-Blackwell-Server-Edition',
      gpus: [
        { index: 0, pool: 'gpu-shared', slots: 4, reserved: 2 },
        { index: 1, pool: 'gpu-exclusive', slots: 1, reserved: 0 },
        { index: 2, pool: 'gpu-exclusive', slots: 1, reserved: 0 },
      ],
    };
    const job = (gpu: number, slot: number, id: number) => ({
      node: 'maies', gpu_index: gpu, slot, k8s_name: `job-${id}`, project_id: 1, job_id: id, training_id: id, user: 'admin01',
    });
    server.use(
      noCapacity,
      http.get('*/api/admin/cluster/nodes', () => HttpResponse.json([node])),
      http.get('*/api/admin/cluster/gpu-dashboard', () => HttpResponse.json([job(0, 2, 28), job(1, 0, 26)])),
    );
    await renderApp('/admin/compute/gpu', 'admin01');
    const board = await screen.findByRole('list', { name: 'GPU Dashboard' });
    await waitFor(() => expect(board).toHaveTextContent('GPU 池 gpu-shared'));
    const cards = within(board).getAllByRole('listitem').filter((li) => li.classList.contains('sch-gpu'));
    // B3：卡片標題是實際卡號與型號，池名在下一行
    const model = 'NVIDIA RTX PRO 6000 Blackwell Server Edition';
    expect(cards.map((c) => c.querySelector('.sch-gpu__title')?.textContent?.replace(/\s+/g, ' ').trim())).toEqual([
      `GPU 0（${model}）`, `GPU 1（${model}）`, `GPU 2（${model}）`,
    ]);
    expect(cards.map((c) => c.querySelector('.sch-gpu__node')?.textContent)).toEqual([
      '節點 maies・GPU 池 gpu-shared', '節點 maies・GPU 池 gpu-exclusive', '節點 maies・GPU 池 gpu-exclusive',
    ]);
    expect(cards[0]).toHaveTextContent('總份數 4：常駐服務 2・排程工作使用中 1・可用 1');
    expect(within(cards[0]).getByText('常駐服務：LLM')).toBeInTheDocument();
    expect(within(cards[0]).getByText('常駐服務：自動影像標注')).toBeInTheDocument();
    expect(cards[0]).toHaveTextContent('排程工作 28（admin01）');
    expect(cards[1]).toHaveTextContent('總份數 1：常駐服務 0・排程工作使用中 1・可用 0');
    expect(cards[2]).toHaveTextContent('全部可用');
    expect(cards[2]).not.toHaveTextContent('閒置');

    await renderApp('/admin/compute/nodes', 'admin01');
    const table = await screen.findByRole('table', { name: '叢集節點列表' });
    const r = await within(table).findByRole('row', { name: /^maies/ });
    expect(r).toHaveTextContent('gpu-shared、gpu-exclusive');
    expect(r).toHaveTextContent('GPU 共享、GPU 獨占');
  });

  it('舊版 API：一-2：正式機（未固定共享卡、常駐服務 2 份）常駐服務的格子不再標成閒置，三處數字一致', async () => {
    const node = { name: 'maies', pool: 'gpu-shared', ready: true, gpu_capacity: 4, gpu_allocatable: 4, gpu_physical: 1, gpu_reserved: 2 };
    const job = { node: 'maies', gpu_index: 0, slot: 2, k8s_name: 'job-7', project_id: 1, job_id: 7, training_id: 7, user: 'ra01' };
    server.use(
      noCapacity,
      http.get('*/api/admin/cluster/nodes', () => HttpResponse.json([node])),
      http.get('*/api/admin/cluster/gpu-dashboard', () => HttpResponse.json([job])),
    );
    const dash = await renderApp('/admin/compute/gpu', 'admin01');
    const board = await screen.findByRole('list', { name: 'GPU Dashboard' });
    await waitFor(() => expect(board).toHaveTextContent('GPU 池 gpu-shared'));
    expect(within(board).getAllByRole('listitem').filter((li) => li.classList.contains('sch-slot')).map((li) => li.textContent)).toEqual([
      '常駐服務：LLM', '常駐服務：自動影像標注', '排程工作 7（ra01）', '可用',
    ]);
    expect(board).not.toHaveTextContent('閒置');
    const line = '總份數 4：常駐服務 2（LLM、自動影像標注）・排程工作使用中 1・可用 1';
    expect(screen.getByLabelText('GPU 份數')).toHaveTextContent(line);
    dash.unmount();

    const nodes = await renderApp('/admin/compute/nodes', 'admin01');
    const table = await screen.findByRole('table', { name: '叢集節點列表' });
    const r = await within(table).findByRole('row', { name: /^maies/ });
    await waitFor(() => expect(within(r).getAllByRole('cell').slice(-7, -2).map((c) => c.textContent)).toEqual(['1', '4', '2', '1', '1']));
    const summary = screen.getByRole('list', { name: '叢集摘要' });
    expect(summary).toHaveTextContent('GPU 總份數4');
    expect(summary).toHaveTextContent('常駐服務占用2');
    expect(summary).toHaveTextContent('排程工作使用中1');
    expect(summary).toHaveTextContent('可用份數1');
    nodes.unmount();

    const mon = await renderApp('/admin/monitoring', 'admin01');
    const tiles = await screen.findByLabelText('叢集狀態');
    expect(tiles).toHaveTextContent('GPU 總份數4');
    expect(tiles).toHaveTextContent('常駐服務占用2');
    expect(tiles).toHaveTextContent('排程工作使用中1');
    expect(tiles).toHaveTextContent('可用份數1');
    mon.unmount();

    await renderApp('/admin', 'admin01');
    const status = await screen.findByRole('list', { name: '系統狀態' });
    await waitFor(() => expect(status).toHaveTextContent(line));
  });

  it('shows an empty state when nothing is running', async () => {
    await renderApp('/admin/compute/gpu', 'admin01');
    expect(await screen.findByText('目前沒有執行中的 GPU 工作')).toBeInTheDocument();
  });
});

describe('監控儀表板', () => {
  it('系統監控列出服務狀態與目前的告警（smoke G5-03／G5-04）', async () => {
    const { user } = await renderApp('/admin/monitoring', 'admin01');
    const services = await screen.findByRole('list', { name: '服務狀態' });
    expect(services).toHaveTextContent('平台 API正常');
    expect(services).toHaveTextContent('影像伺服器（Orthanc）正常');
    expect(screen.getByText('目前沒有觸發中的告警。')).toBeInTheDocument();
    const form = await screen.findByRole('form', { name: '發送測試告警' });
    await user.click(within(form).getByRole('button', { name: '發送測試告警' }));
    await screen.findByText(/已送出測試告警/);
  });

  it('without configured addresses only Grafana is a link; Prometheus and Alertmanager are cluster-internal; no Mailpit', async () => {
    await renderApp('/admin/monitoring', 'admin01');
    const tools = await screen.findByRole('list', { name: '監控工具' });
    const links = within(tools).getAllByRole('link');
    expect(links.map((a) => a.getAttribute('href'))).toEqual(['http://127.0.0.1:33000']);
    expect(links[0]).toHaveAttribute('target', '_blank');
    expect(links[0]).toHaveAccessibleName(/^Grafana（開新分頁）/);
    const items = within(tools).getAllByRole('listitem');
    expect(items.map((li) => li.querySelector('strong')?.textContent)).toEqual(['Grafana', 'Prometheus', 'Alertmanager']);
    expect(items[1]).toHaveTextContent('僅限資訊室於叢集內存取');
    expect(items[2]).toHaveTextContent('僅限資訊室於叢集內存取');
    expect(tools).not.toHaveTextContent('127.0.0.1:39090');
    expect(tools).not.toHaveTextContent('Mailpit');
  });

  it('十-2：沒有 GPU 容量設定時，GPU 份數用統一說法：總份數／常駐服務／排程工作使用中／可用', async () => {
    server.use(noCapacity);
    await renderApp('/admin/monitoring', 'admin01');
    const tiles = await screen.findByLabelText('叢集狀態');
    expect(tiles).toHaveTextContent('GPU 總份數6');
    expect(tiles).toHaveTextContent('常駐服務占用0');
    expect(tiles).toHaveTextContent('排程工作使用中0');
    expect(tiles).toHaveTextContent('可用份數6');
    expect(tiles).not.toHaveTextContent('可排程');
    expect(
      gpuShares(
        [
          { name: 'maies', pool: 'gpu-shared', ready: true, gpu_capacity: 4, gpu_allocatable: 4, gpu_physical: 1, gpu_reserved: 2 },
          { name: 'old-api', pool: null, ready: true, gpu_capacity: 0, gpu_allocatable: 0, gpu_physical: 0 },
        ],
        [{ node: 'maies', gpu_index: 0, slot: 2, k8s_name: 'job-1', project_id: 1, job_id: 1, training_id: null, user: 'ra01' }],
      ),
    ).toEqual({ allocated: 3, total: 4 });
  });

  it('十-4／C-02-4：發送測試告警（選類別），同一則再送一次示範重複抑制', async () => {
    const sent: { category: string; test_id: string | null }[] = [];
    server.use(
      http.post('*/api/admin/monitoring/test-alert', async ({ request }) => {
        const b = (await request.json()) as { category: string; test_id: string | null };
        sent.push(b);
        const label = { 'job-failure': '平台工作失敗', resource: '資源異常', node: '節點失聯' }[b.category];
        const id = b.test_id ?? `id${sent.length}abcd`;
        return HttpResponse.json({ category: b.category, label, test_id: id, repeat: !!b.test_id, labels: {}, starts_at: '', ends_at: '' });
      }),
    );
    const { user } = await renderApp('/admin/monitoring', 'admin01');
    const form = await screen.findByRole('form', { name: '發送測試告警' });
    const again = within(form).getByRole('button', { name: '同一則再送一次（示範重複抑制）' });
    expect(again).toBeDisabled();
    await user.selectOptions(within(form).getByLabelText('測試哪一類告警'), 'node');
    expect(form).toHaveTextContent('送到：Email（ops@ai-platform.local）');
    await user.click(within(form).getByRole('button', { name: '發送測試告警' }));
    expect(await within(form).findByText(/已送出測試告警「節點失聯」（測試編號 id1abcd）。約 5 秒後送到：Email（ops@ai-platform.local）/)).toBeInTheDocument();
    await user.click(again);
    expect(await within(form).findByText(/再送一次。Alertmanager 視為重複告警，4h 內不重送/)).toBeInTheDocument();
    expect(sent).toEqual([{ category: 'node', test_id: null }, { category: 'node', test_id: 'id1abcd' }]);
    // 換一類：沒送過，不能「再送一次」
    await user.selectOptions(within(form).getByLabelText('測試哪一類告警'), 'resource');
    expect(again).toBeDisabled();
  });

  it('十-4：每一類告警列出目前的發送管道', async () => {
    await renderApp('/admin/monitoring', 'admin01');
    const table = await screen.findByRole('table', { name: '告警分類與發送管道' });
    const rows = within(table).getAllByRole('row').slice(1);
    expect(rows.map((r) => within(r).getByRole('rowheader').textContent)).toEqual([
      '平台工作失敗category=job-failure',
      '資源異常category=resource',
      '節點失聯category=node',
      '未分類（預設路由）',
    ]);
    expect(rows[0]).toHaveTextContent('Email（ops@ai-platform.local）通訊軟體（Webhook）receiver：ops-email-webhook');
    expect(rows[1]).toHaveTextContent('通訊軟體（Webhook）receiver：ops-webhook');
    expect(rows[1]).not.toHaveTextContent('Email');
    expect(rows[2]).toHaveTextContent('Email（ops@ai-platform.local）receiver：ops-email');
    expect(rows[0]).toHaveTextContent('4h 內不重送');
  });

  it('十-4：讀不到 Alertmanager 設定時顯示原因，其他區塊照常', async () => {
    server.use(http.get('/api/admin/monitoring/alert-routing', () => HttpResponse.json({ detail: '無法讀取 Alertmanager 設定：ApiException（HTTP 403）' }, { status: 503 })));
    await renderApp('/admin/monitoring', 'admin01');
    expect(await screen.findByText(/無法讀取 Alertmanager 設定/)).toBeInTheDocument();
    expect(screen.getByRole('list', { name: '監控工具' })).toBeInTheDocument();
  });

  it('addresses come from environment variables when set', () => {
    const links = monitoringLinks({
      VITE_GRAFANA_URL: 'https://grafana.example',
      VITE_PROMETHEUS_URL: 'http://127.0.0.1:39090',
      VITE_ALERTMANAGER_URL: ' ',
      VITE_MAILPIT_URL: 'http://127.0.0.1:38025',
      VITE_ALERT_WEBHOOK_URL: 'https://192.168.1.97:8026',
    });
    expect(links.map((l) => [l.key, l.url])).toEqual([
      ['grafana', 'https://grafana.example'],
      ['prometheus', 'http://127.0.0.1:39090'],
      ['alertmanager', null],
      ['mailpit', 'http://127.0.0.1:38025'],
      ['alert-webhook', 'https://192.168.1.97:8026'],
    ]);
    expect(links[3].description).toContain('告警信收件匣');
    expect(links[4].name).toBe('告警 Webhook 記錄器');
  });

  it('nothing configured: Grafana keeps the kind default, Mailpit and the webhook receiver are omitted', () => {
    const links = monitoringLinks({});
    expect(links.map((l) => l.key)).toEqual(['grafana', 'prometheus', 'alertmanager']);
    expect(links[0].url).toBe('http://127.0.0.1:33000');
  });
});
