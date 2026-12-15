// 數據管理版面整理（2026-12-15 捲動與側欄整理）：動作在長表格上方、逐筆明細分頁、結果出現在按鈕下方或滑出面板。
import '../upload-env';
import { describe, expect, it, vi } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { fixtureFile, fixtureText } from '../fixtures';
import { renderApp } from '../render';
import { bodyRows } from '../table';
import { renderData } from './imaging-render';
import type { ImportJob } from '../../src/pages/imaging/types';

vi.mock('../../src/auth/SessionContext', async (orig) => {
  const real = await orig<typeof import('../../src/auth/SessionContext')>();
  return {
    ...real,
    // 只有直接渲染 ImportResult 的測試用得到這個假的 session；其他測試走真的 SessionProvider
    useSession: (...args: Parameters<typeof real.useSession>) => {
      try {
        return real.useSession(...args);
      } catch {
        return { project: { id: 1, name: '測試專案' } } as ReturnType<typeof real.useSession>;
      }
    },
  };
});

const { ImportResult } = await import('../../src/pages/imaging/ImportResult');

const follows = (a: Element, b: Element) => (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;

describe('ImportResult：動作在逐檔表格上方、逐檔結果分頁', () => {
  const files = Array.from({ length: 45 }, (_, i) => ({
    filename: `IM${String(i + 1).padStart(4, '0')}.dcm`,
    status: i < 5 ? ('failed' as const) : ('imported' as const),
    reason: i < 5 ? '不是 DICOM' : '',
  }));
  const job: ImportJob = {
    id: 9,
    kind: 'dicom',
    status: 'partial',
    created_by: 'ra01',
    created_at: '2026-12-15T01:00:00Z',
    counts: { imported: 40, duplicate: 0, failed: 5 },
    files,
  };

  it('下載失敗清單在表格之前；表格一頁 20 筆，可換頁，篩選失敗回到第 1 頁', async () => {
    const user = userEvent.setup();
    render(
      <MemoryRouter>
        <ImportResult job={job} title="DICOM 匯入結果" retryHref="/data/imaging/import" />
      </MemoryRouter>,
    );
    const table = screen.getByRole('table', { name: 'DICOM 匯入結果逐檔結果' });
    const download = screen.getByRole('button', { name: /下載失敗清單/ });
    expect(follows(download, table)).toBe(true);
    expect(follows(screen.getByRole('link', { name: /重新上傳/ }), table)).toBe(true);
    expect(bodyRows(table)).toHaveLength(20);
    const pager = screen.getByRole('navigation', { name: 'DICOM 匯入結果逐檔結果分頁' });
    await user.click(within(pager).getByRole('button', { name: '第 3 頁' }));
    expect(bodyRows(table)).toHaveLength(5);
    await user.click(screen.getByRole('button', { name: '失敗（5）' }));
    expect(bodyRows(table).map((r) => r[0])).toEqual(['IM0001.dcm', 'IM0002.dcm', 'IM0003.dcm', 'IM0004.dcm', 'IM0005.dcm']);
    expect(screen.queryByRole('navigation', { name: 'DICOM 匯入結果逐檔結果分頁' })).toBeNull();
  });
});

describe('PACS 取回結果用滑出面板顯示', () => {
  it('按「取回」後在「取回結果」面板看到匯入結果，關閉後回到查詢結果', async () => {
    const { user } = await renderData('/data/imaging/pacs', 'ra01');
    await user.click(await screen.findByRole('button', { name: '查詢 PACS' }));
    const table = await screen.findByRole('table', { name: 'PACS 查詢結果' });
    await user.click(within(table).getByRole('button', { name: '取回 ACC0001' }));
    const panel = await screen.findByRole('dialog', { name: '取回結果' });
    expect(within(panel).getByRole('region', { name: 'PACS 取像結果' })).toHaveTextContent('新增 3、重複 0、失敗 0');
    await user.click(within(panel).getByRole('button', { name: '關閉' }));
    expect(screen.queryByRole('dialog', { name: '取回結果' })).toBeNull();
    expect(screen.getByRole('table', { name: 'PACS 查詢結果' })).toBeInTheDocument();
  });
});

describe('結構式資料上傳：結果在按鈕正下方、成功用浮動提示', () => {
  it('上傳結果接在「上傳並驗證」後面（同一張表單內），成功訊息是 Toast', async () => {
    const { user } = await renderApp('/data/tabular', 'pi01');
    const form = await screen.findByRole('form', { name: '上傳 CSV' });
    await user.upload(within(form).getByLabelText(/^CSV 檔案/), fixtureFile('tabular/bad.csv'));
    await within(form).findByRole('table', { name: '欄位確認' });
    const name = within(form).getByLabelText('資料集名稱');
    await user.clear(name);
    await user.type(name, 'bad');
    await user.click(within(form).getByText('進階：自行提供結構定義（JSON）'));
    within(form).getByLabelText('結構定義（JSON）').focus();
    await user.paste(fixtureText('tabular/schema.json'));
    const button = within(form).getByRole('button', { name: '上傳並驗證' });
    await user.click(button);
    const result = await within(form).findByRole('region', { name: '「bad」的上傳結果' });
    expect(follows(within(form).getByRole('button', { name: '上傳並驗證' }), result)).toBe(true);
    expect(within(result).getByRole('table', { name: '「bad」的上傳結果：被拒絕的資料列' })).toBeInTheDocument();
    const toast = screen.getAllByRole('status').find((s) => s.classList.contains('ui-toast'));
    expect(toast).toHaveTextContent('已建立資料集「bad」');
  });

  it('列上的「驗證報告」在滑出面板顯示', async () => {
    const { user } = await renderApp('/data/tabular', 'pi01');
    const list = await screen.findByRole('table', { name: '資料集列表' });
    await user.click(await within(list).findByRole('button', { name: '驗證報告 lung-clinical' }));
    const panel = await screen.findByRole('dialog', { name: '驗證報告' });
    expect(await within(panel).findByRole('region', { name: '「lung-clinical」的驗證報告' })).toHaveTextContent('全部通過');
  });
});
