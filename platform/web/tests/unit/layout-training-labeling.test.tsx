// 2026-12-15 捲動與側欄整理（建模管理、影像標註）：長表單的主要按鈕在最下面、按下後滑出「送出前確認」；
// 訓練設定的修改／新增在滑出面板（有修改時關閉要確認）；自動影像標注的紀錄分頁。
import { describe, expect, it } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { server } from '../../src/mocks/server';
import { trainingMock, trainingMockOptions } from '../../src/mocks/training';
import { featureSummary } from '../../src/pages/training/NewTrainingPage';
import { renderApp } from '../render';
import { renderArea } from './area-render';

trainingMockOptions.stepMs = 0;

describe('建立訓練任務：送出前確認', () => {
  it('第三步最下面的「確認設定」打開送出前確認，設定名稱與開始訓練在面板裡，送出後進入訓練頁', async () => {
    const { user } = await renderApp('/training/new', 'ra01');
    await user.click(await screen.findByRole('radio', { name: /影像分類/ }));
    // 下一步在左側表單裡（不是右側摘要）
    const side = screen.getByRole('complementary', { name: '設定摘要' });
    expect(within(side).queryByRole('button')).toBeNull();
    await user.click(screen.getByRole('button', { name: '下一步：確認資料' }));
    await user.click(await screen.findByRole('button', { name: '下一步：確認並送出' }));
    const form = await screen.findByRole('form', { name: '確認並送出' });
    await user.type(within(form).getByLabelText('Label（以逗號分隔）'), 'a, b');
    // 面板打開前沒有「開始訓練」與設定名稱
    expect(screen.queryByRole('button', { name: '開始訓練' })).toBeNull();
    expect(screen.queryByLabelText('設定名稱')).toBeNull();
    const buttons = within(form).getAllByRole('button').map((b) => b.textContent);
    expect(buttons.indexOf('確認設定')).toBeGreaterThan(buttons.indexOf('修改訓練種類'));
    await user.click(within(form).getByRole('button', { name: '確認設定' }));
    const dialog = await screen.findByRole('dialog', { name: '送出前確認' });
    expect(dialog).toHaveTextContent('影像分類');
    await user.type(within(dialog).getByLabelText('設定名稱'), '面板送出');
    // 「返回修改」關閉面板，填的名稱保留
    await user.click(within(dialog).getByRole('button', { name: '返回修改' }));
    expect(screen.queryByRole('dialog', { name: '送出前確認' })).toBeNull();
    await user.click(within(form).getByRole('button', { name: '確認設定' }));
    const again = await screen.findByRole('dialog', { name: '送出前確認' });
    expect(within(again).getByLabelText('設定名稱')).toHaveValue('面板送出');
    await user.click(within(again).getByRole('button', { name: '開始訓練' }));
    expect(await screen.findByRole('heading', { name: /訓練 #\d+：面板送出/ })).toBeInTheDocument();
    expect(trainingMock().runs).toHaveLength(1);
  }, 20_000);

  it('沒填設定名稱就送出：錯誤顯示在面板裡', async () => {
    const { user } = await renderApp('/training/new', 'ra01');
    await user.click(await screen.findByRole('radio', { name: /影像分類/ }));
    await user.click(screen.getByRole('button', { name: '下一步：確認資料' }));
    await user.click(await screen.findByRole('button', { name: '下一步：確認並送出' }));
    const form = await screen.findByRole('form', { name: '確認並送出' });
    await user.click(within(form).getByRole('button', { name: '確認設定' }));
    const dialog = await screen.findByRole('dialog', { name: '送出前確認' });
    await user.click(within(dialog).getByRole('button', { name: '開始訓練' }));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('請輸入設定名稱');
    expect(trainingMock().runs).toHaveLength(0);
  });

  it('摘要的 Feature 欄位只列前幾個', () => {
    expect(featureSummary(['a', 'b'])).toBe('a、b（2 個）');
    expect(featureSummary(['a', 'b', 'c', 'd', 'e', 'f', 'g'])).toBe('a、b、c、d、e…等 7 個');
  });
});

describe('訓練設定：滑出面板', () => {
  it('新增訓練設定有修改時，關閉前會問；繼續編輯保留內容，不儲存就關閉', async () => {
    const { user } = await renderApp('/training/settings', 'ra01');
    await user.click(await screen.findByRole('button', { name: '新增訓練設定' }));
    const panel = await screen.findByRole('dialog', { name: '新增訓練設定' });
    // 沒改過：直接關閉
    await user.click(within(panel).getByRole('button', { name: '關閉' }));
    expect(screen.queryByRole('dialog', { name: '新增訓練設定' })).toBeNull();

    await user.click(screen.getByRole('button', { name: '新增訓練設定' }));
    const reopened = await screen.findByRole('dialog', { name: '新增訓練設定' });
    await user.type(within(reopened).getByLabelText('設定名稱'), '未存');
    await user.keyboard('{Escape}');
    const ask = await screen.findByRole('dialog', { name: '還沒儲存，確定要關閉嗎？' });
    await user.click(within(ask).getByRole('button', { name: '繼續編輯' }));
    expect(within(screen.getByRole('dialog', { name: '新增訓練設定' })).getByLabelText('設定名稱')).toHaveValue('未存');
    await user.click(within(screen.getByRole('dialog', { name: '新增訓練設定' })).getByRole('button', { name: '關閉' }));
    await user.click(within(await screen.findByRole('dialog', { name: '還沒儲存，確定要關閉嗎？' })).getByRole('button', { name: '不儲存，關閉' }));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: '新增訓練設定' })).toBeNull());
    expect(trainingMock().settings).toHaveLength(0);
  });

  it('儲存成功：關閉面板並用浮動提示通知', async () => {
    const { user } = await renderApp('/training/settings', 'ra01');
    await user.click(await screen.findByRole('button', { name: '新增訓練設定' }));
    const form = await screen.findByRole('form', { name: '新增訓練設定' });
    await user.type(within(form).getByLabelText('設定名稱'), '存好了');
    await user.click(within(form).getByRole('button', { name: '儲存設定' }));
    expect(await screen.findByRole('status')).toHaveTextContent('已新增訓練設定「存好了」。');
    expect(screen.queryByRole('dialog', { name: '新增訓練設定' })).toBeNull();
  });
});

describe('自動影像標注：紀錄分頁', () => {
  const at = '2026-12-01T00:00:00Z';
  const run = (id: number) => ({
    id, project_id: 1, model: 'mem_segmentation', model_type: 'segmentation', study_instance_uid: `1.2.${id}`, sop_instance_uid: `1.2.${id}.1`,
    annotation_id: 1000 + id, duration_ms: 10, created_by: 'md01', created_at: at, superseded_annotation_ids: [], annotation_status: null,
  });
  const batch = (id: number) => ({
    id, project_id: 1, model: 'mem_segmentation', replace: true, scope: `批次 ${id}`, status: 'done', total: 1, processed: 1, succeeded: 1,
    skipped: 0, failed: 0, created_by: 'md01', created_at: at, updated_at: at, finished_at: at, cancelled_by: null,
  });

  it('執行紀錄與批次紀錄超過一頁時分頁', async () => {
    server.use(
      http.get('*/api/projects/:pid/labels/autolabel/runs', () => HttpResponse.json(Array.from({ length: 25 }, (_, i) => run(i + 1)))),
      http.get('*/api/projects/:pid/labels/autolabel/batches', () => HttpResponse.json(Array.from({ length: 23 }, (_, i) => batch(i + 1)))),
    );
    const { user } = await renderArea('/labeling/auto', 'md01');
    const runs = await screen.findByRole('table', { name: '自動影像標注執行紀錄' });
    expect(within(runs).getAllByRole('row')).toHaveLength(21); // 表頭＋第 1 頁 20 筆
    const runPager = screen.getByRole('navigation', { name: '執行紀錄分頁' });
    await user.click(within(runPager).getByRole('button', { name: /^2$|第 2 頁/ }));
    await waitFor(() => expect(within(runs).getAllByRole('row')).toHaveLength(6));
    const batches = screen.getByRole('table', { name: '批次自動影像標注紀錄' });
    expect(within(batches).getAllByRole('row')).toHaveLength(21);
    expect(screen.getByRole('navigation', { name: '批次紀錄分頁' })).toBeInTheDocument();
  });
});
