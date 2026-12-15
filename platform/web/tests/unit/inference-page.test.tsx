// 推論服務管理頁（元件層級，模擬 API）。TC-B06-01、02、03、04。批次推論：送出 → 輪詢 → 結果、取消。
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import { models as mockModels, resetInferenceMock, storeOnline } from '../../src/mocks/inference';
import { inferencePolling, waitForRecord, type InferenceRecord } from '../../src/pages/inference/api';
import { renderApp } from '../render';

const polling = { ...inferencePolling };
beforeEach(() => Object.assign(inferencePolling, { firstMs: 1, maxMs: 5 }));
afterEach(() => {
  resetInferenceMock();
  Object.assign(inferencePolling, polling);
});

async function openModel(name: RegExp | string, username = 'vw01') {
  const utils = await renderApp('/inference', username);
  const table = await screen.findByRole('table', { name: '模型清單' });
  await utils.user.click(within(table).getByRole('link', { name: typeof name === 'string' ? new RegExp(name) : name }));
  await utils.user.click(await screen.findByRole('link', { name: '推論' }));
  await screen.findByRole('heading', { name: `預測：${name}` });
  return utils;
}

describe('inference page', () => {
  it('lists trained models with their kind; the file format (PKL/H5) is only shown when exporting', async () => {
    await renderApp('/inference', 'vw01');
    const table = await screen.findByRole('table', { name: '模型清單' });
    expect(within(table).getByRole('row', { name: /diagnosis-rf-run1.*結構式資料分類/ })).toBeInTheDocument();
    expect(within(table).getByRole('row', { name: /modality-cnn-run2.*影像分類/ })).toBeInTheDocument();
    expect(table).not.toHaveTextContent(/PKL|H5/);
  });

  it('TC-B06-01 / 04 batch inference on tabular data adds a prediction column to every row', async () => {
    const { user } = await openModel('diagnosis-rf-run1');
    await user.click(screen.getByRole('button', { name: '多位病人一起預測' }));
    const table = await screen.findByRole('table', { name: '預測結果' });
    expect(screen.queryByTestId('batch-status')).not.toBeInTheDocument();
    const header = within(table).getAllByRole('columnheader').map((h) => h.textContent);
    // 畫面上用中文欄名，病歷號與實際值、預測放前面
    expect(header.slice(0, 6)).toEqual(['patient_id', 'diagnosis（實際）', '預測結果', 'diagnosis＝1 的機率', '預測對／錯', '說明']);
    const rows = within(table).getAllByRole('row').slice(1);
    expect(rows).toHaveLength(20);
    for (const row of rows) {
      const cells = within(row).getAllByRole('cell').map((c) => c.textContent);
      expect(cells[2] !== '' || cells[5] === '特徵含缺值，無法推論').toBe(true);
    }
    expect(screen.getByRole('heading', { name: /^預測結果 #1（20 筆）/ })).toBeInTheDocument();
  });

  it('TC-B06-02 / 04 uploaded images each show a classification result', async () => {
    const { user } = await openModel('modality-cnn-run2');
    const files = Array.from({ length: 9 }, (_, i) => new File([`dicom-${i}`], `IM${i + 1}.dcm`));
    await user.upload(screen.getByLabelText('影像檔'), files);
    await user.click(screen.getByRole('button', { name: '上傳並推論' }));
    const grid = await screen.findByRole('list', { name: '影像推論結果' });
    const cards = within(grid).getAllByTestId('image-result');
    expect(cards).toHaveLength(9);
    for (const [i, card] of cards.entries()) {
      expect(within(card).getByRole('img', { name: `IM${i + 1}.dcm 切片 1` })).toBeInTheDocument();
      expect(within(card).getByTestId('result-label')).toHaveTextContent(/^分類：(CT|MR)（\d+\.\d%）$/);
    }
  });

  it('files with the same name each get their own card, numbered in upload order', async () => {
    const { user } = await openModel('modality-cnn-run2');
    await user.upload(screen.getByLabelText('影像檔'), [new File(['a'], 'IM0001.dcm'), new File(['b'], 'IM0001.dcm')]);
    await user.click(screen.getByRole('button', { name: '上傳並推論' }));
    const grid = await screen.findByRole('list', { name: '影像推論結果' });
    const titles = within(grid).getAllByTestId('result-title').map((t) => t.textContent);
    expect(titles).toEqual(['#1 IM0001.dcm', '#2 IM0001.dcm']);
    // 兩類別的機率都列出，一位小數
    for (const scores of within(grid).getAllByTestId('result-scores')) {
      expect(scores).toHaveTextContent(/^CT \d+\.\d%・MR \d+\.\d%$/);
    }
  });

  it('dataset batch results are titled with Accession and patient id, not the SOP UID (manual 七-1)', async () => {
    const { user } = await openModel('modality-cnn-run2');
    await user.click(screen.getByRole('button', { name: '多張影像一起預測' }));
    const grid = await screen.findByRole('list', { name: '影像推論結果' });
    const cards = within(grid).getAllByTestId('image-result');
    expect(cards).toHaveLength(20);
    expect(within(cards[0]).getByTestId('result-title')).toHaveTextContent('#1 Accession ACC0001・病歷號 P0001');
    expect(within(cards[19]).getByTestId('result-title')).toHaveTextContent('#20 Accession ACC0020・病歷號 P0020');
    expect(within(cards[0]).getByTestId('result-title')).not.toHaveTextContent('2.25.');
    expect(within(cards[0]).getByTestId('result-file')).toHaveTextContent('影像 UID 2.25.10000001');
  });

  it('detection results draw boxes scaled to the model input size', async () => {
    const { user } = await openModel('nodule-det-run3');
    await user.upload(screen.getByLabelText('影像檔'), [new File(['x'], 'a.dcm')]);
    await user.click(screen.getByRole('button', { name: '上傳並推論' }));
    const box = await screen.findByTestId('result-box');
    expect(box.style.top).toBe(`${(6 / 32) * 100}%`);
    expect(box.style.height).toBe(`${(12 / 32) * 100}%`);
    expect(screen.getByTestId('result-label')).toHaveTextContent(/^偵測：nodule \d+\.\d%$/);
  });

  it('segmentation results draw the mask overlay on the preview; slices with no finding have none', async () => {
    const { render } = await import('@testing-library/react');
    const { ImageResults } = await import('../../src/pages/inference/InferencePage');
    const png = 'data:image/png;base64,AAAA';
    render(
      <ImageResults
        size={[32, 32]}
        results={[
          { name: 'IM0001.dcm', slice: 0, index: 0, preview: png, mask: { background: 0.9, tumor: 0.1 }, overlay: png },
          { name: 'IM0002.dcm', slice: 0, index: 1, preview: png, mask: { background: 1, tumor: 0 } },
        ]}
      />,
    );
    const cards = screen.getAllByTestId('image-result');
    expect(within(cards[0]).getByTestId('result-overlay')).toHaveAttribute('src', png);
    expect(within(cards[0]).getByTestId('result-label')).toHaveTextContent('分割：background 90.0%、tumor 10.0%');
    expect(within(cards[1]).queryByTestId('result-overlay')).toBeNull();
  });

  it('TC-B06-03 history lists every run and reopens a result', async () => {
    const { user } = await openModel('diagnosis-rf-run1');
    for (let i = 0; i < 3; i += 1) {
      await user.click(screen.getByRole('button', { name: /^(多位病人|多張影像)一起預測$/ }));
      await screen.findByRole('heading', { name: new RegExp(`^預測結果 #${i + 1}（20 筆）`) });
    }
    await user.click(screen.getByRole('link', { name: '推論服務歷史紀錄' }));
    const history = await screen.findByRole('table', { name: '推論服務歷史紀錄' });
    await waitFor(() => expect(within(history).getAllByRole('row')).toHaveLength(4));
    await user.click(within(history).getByRole('button', { name: '檢視 #1' }));
    // 結果在右側滑出面板，不插在紀錄表上方
    const sheet = await screen.findByRole('dialog', { name: '推論結果 #1' });
    expect(await within(sheet).findByRole('heading', { name: /^預測結果 #1（20 筆）/ })).toBeInTheDocument();
    expect(within(sheet).getByTestId('table-summary')).toHaveTextContent(/^共 20 位/);
    expect(within(history).getAllByRole('button', { name: /^下載 #/ })).toHaveLength(3);
    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('dialog', { name: '推論結果 #1' })).toBeNull());
  });

  it('推論服務歷史紀錄分頁顯示（每頁 20 筆）', async () => {
    const model = mockModels(1).find((m) => m.name === 'diagnosis-rf-run1')!;
    for (let i = 0; i < 25; i += 1) storeOnline(1, model, 'vw01', 1, 1, '{}');
    const { user } = await openModel('diagnosis-rf-run1');
    await user.click(screen.getByRole('link', { name: '推論服務歷史紀錄' }));
    const history = await screen.findByRole('table', { name: '推論服務歷史紀錄' });
    await waitFor(() => expect(within(history).getAllByRole('row')).toHaveLength(21));
    const pager = screen.getByRole('navigation', { name: '推論服務歷史紀錄分頁' });
    await user.click(within(pager).getByRole('button', { name: '第 2 頁' }));
    await waitFor(() => expect(within(history).getAllByRole('row')).toHaveLength(6));
    expect(within(history).getByRole('row', { name: /#1\b/ })).toBeInTheDocument();
  });

  it('files blocked by the virus scanner are listed and not inferred', async () => {
    const { user } = await openModel('modality-cnn-run2');
    await user.upload(screen.getByLabelText('影像檔'), [new File(['a'], 'ok.dcm'), new File(['b'], 'eicar.dcm')]);
    await user.click(screen.getByRole('button', { name: '上傳並推論' }));
    expect(await screen.findAllByTestId('image-result')).toHaveLength(1);
    expect(screen.getByText(/1 個檔案未預測：eicar\.dcm（掃毒攔截：Eicar-Signature）/)).toBeInTheDocument();
  });

  it('server errors are shown in Chinese', async () => {
    const { user } = await openModel('diagnosis-rf-run1');
    await user.upload(screen.getByLabelText('CSV 檔'), new File(['foo,bar\n1,2\n'], 'x.csv', { type: 'text/csv' }));
    await user.click(screen.getByRole('button', { name: '上傳並推論' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('資料缺少 Feature 欄位：age、bmi、glucose、sbp');
  });

  it('a submitted batch shows its status while it runs in the background', async () => {
    Object.assign(inferencePolling, { firstMs: 60_000, maxMs: 60_000 });
    const { user } = await openModel('diagnosis-rf-run1');
    await user.click(screen.getByRole('button', { name: /^(多位病人|多張影像)一起預測$/ }));
    expect(await screen.findByTestId('batch-status')).toHaveTextContent('批次推論等待中…在背景執行');
    expect(screen.getByRole('heading', { name: /^預測結果 #1（20 筆）/ })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '下載推論結果' })).not.toBeInTheDocument();
    await user.click(screen.getByRole('link', { name: '推論服務歷史紀錄' }));
    const history = await screen.findByRole('table', { name: '推論服務歷史紀錄' });
    await waitFor(() => expect(within(history).getByRole('row', { name: /#1.*批次.*等待中/ })).toBeInTheDocument());
    // 從歷史重新檢視會繼續輪詢：模擬 API 每查一次往前一步（等待中 → 執行中）
    await user.click(within(history).getByRole('button', { name: '檢視 #1' }));
    expect(await screen.findByTestId('batch-status')).toHaveTextContent('批次推論執行中…');
  });

  it('a queued batch can be cancelled from the result panel and the history', async () => {
    Object.assign(inferencePolling, { firstMs: 60_000, maxMs: 60_000 });
    const { user } = await openModel('modality-cnn-run2');
    await user.click(screen.getByRole('button', { name: /^(多位病人|多張影像)一起預測$/ }));
    await screen.findByTestId('batch-status');
    await user.click(screen.getByRole('button', { name: '取消推論' }));
    expect(await screen.findByText('由 vw01 取消')).toBeInTheDocument();
    expect(screen.queryByTestId('batch-status')).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: /^(多位病人|多張影像)一起預測$/ }));
    await screen.findByRole('heading', { name: /^預測結果 #2（20 筆）/ });
    await user.click(screen.getByRole('link', { name: '推論服務歷史紀錄' }));
    const history = await screen.findByRole('table', { name: '推論服務歷史紀錄' });
    await user.click(await within(history).findByRole('button', { name: '取消 #2' }));
    await waitFor(() => expect(within(history).getByRole('row', { name: /#2.*已取消/ })).toBeInTheDocument());
    expect(within(history).getByRole('row', { name: /#1.*已取消/ })).toBeInTheDocument();
    expect(within(history).queryByRole('button', { name: /^取消 #/ })).not.toBeInTheDocument();
  });

  it('waitForRecord polls until the record is finished and can be stopped', async () => {
    const seen: string[] = [];
    const states: InferenceRecord['status'][] = ['queued', 'running', 'running', 'succeeded'];
    const api = { record: async (id: number) => ({ id, status: states.shift() }) as InferenceRecord };
    const done = await waitForRecord(api, 7, { onUpdate: (r) => seen.push(r.status) });
    expect(done?.status).toBe('succeeded');
    expect(seen).toEqual(['queued', 'running', 'running', 'succeeded']);
    const stop = new AbortController();
    stop.abort();
    expect(await waitForRecord(api, 7, { signal: stop.signal })).toBeNull();
  });

  it('needs Prediction permission', async () => {
    await renderApp('/models', 'user01');
    // 沒有專案（也就沒有 Prediction）：外框先擋下，不會進到模型清單
    expect(await screen.findByText('你尚未加入任何專案')).toBeInTheDocument();
    expect(screen.queryByRole('table', { name: '模型清單' })).toBeNull();
  });
});

describe('推論結果依切面順序排列', () => {
  it('DICOM 都有 Instance Number 時依影像編號、切面排序；缺任何一張就維持上傳順序', async () => {
    const { orderResults } = await import('../../src/pages/inference/InferencePage');
    const r = (name: string, acc: string, no?: string) => ({ name, slice: 0, preview: '', dicom: { accession_number: acc, instance_number: no } });
    const sorted = orderResults([r('c.dcm', 'ACC2', '1'), r('a.dcm', 'ACC1', '10'), r('b.dcm', 'ACC1', '2')]);
    expect(sorted.map((x) => x.name)).toEqual(['b.dcm', 'a.dcm', 'c.dcm']);
    const mixed = [r('x.png', 'ACC1'), r('y.dcm', 'ACC1', '1')];
    expect(orderResults(mixed)).toBe(mixed);
  });
});
