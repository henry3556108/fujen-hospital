import '../upload-env';
import { describe, expect, it } from 'vitest';
import { screen, within } from '@testing-library/react';
import { addFiles, decodeHeader, defaultGroupName, groupByHeader } from '../../src/pages/tabular/csvHeader';
import { renderApp } from '../render';

const csv = (name: string, text: string) => new File([text], name, { type: 'text/csv' });
const A1 = csv('檢驗_01.csv', '病歷號,年齡,診斷\nZZ001,40,正常\nZZ002,51,異常\n');
const A2 = csv('檢驗_02.csv', '診斷,病歷號,年齡\n異常,ZZ003,62\n正常,ZZ001,70\n');
const B = csv('基本.csv', '病歷號,身高,體重\nZZ001,170,60\n');

describe('CSV 標題列與分組（前端）', () => {
  it('reads UTF-8 with BOM and Big5 headers and groups by column names regardless of order', () => {
    expect(decodeHeader(new TextEncoder().encode('﻿"病歷號","年齡"\nx,1\n')).columns).toEqual(['病歷號', '年齡']);
    const big5 = new Uint8Array([0xaf, 0x66, 0xbe, 0xfa, 0xb8, 0xb9, 0x2c, 0x61, 0x0a]); // 「病歷號,a」的 Big5
    expect(decodeHeader(big5)).toEqual({ columns: ['病歷號', 'a'], encoding: 'big5' });
    const groups = groupByHeader([
      { columns: ['a', 'b', 'c'], encoding: 'utf-8' },
      { columns: ['c', 'a', 'b'], encoding: 'utf-8' },
      { columns: ['a', 'b', 'c', 'd'], encoding: 'utf-8' },
      { columns: [], encoding: '', error: '檔案是空的，沒有欄名' },
    ]);
    expect(groups.map((g) => g.files)).toEqual([[0, 1], [2], [3]]);
    expect(groups[0].similar).toEqual([{ group: 1, missing: ['d'], extra: [] }]);
  });

  it('names merged groups after the common prefix and replaces a re-picked file with the same name', () => {
    expect(defaultGroupName(['檢驗_2026-01.csv', '檢驗_2026-02.csv'])).toBe('檢驗_2026（合併 2 個檔案）');
    expect(defaultGroupName(['血糖_01.csv', '血糖_02.csv', '血糖_11.csv'])).toBe('血糖（合併 3 個檔案）');
    expect(defaultGroupName(['a.csv', 'b.csv'])).toBe('a 等 2 個檔案');
    const again = csv('檢驗_01.csv', 'x\n1\n');
    expect(addFiles([A1, B], [again]).map((f) => f.size)).toEqual([again.size, B.size]);
  });
});

describe('CSV 多檔上傳', () => {
  it('groups files, merges the same-column group with a 來源檔名 column, confirms each group once and shows a summary', async () => {
    const { user } = await renderApp('/data/tabular', 'pi01');
    const form = await screen.findByRole('form', { name: '上傳 CSV' });
    await user.upload(within(form).getByLabelText(/^CSV 檔案/), [A1, A2]);
    // 選檔可累加
    await user.upload(within(form).getByLabelText(/^CSV 檔案/), [B]);
    expect(within(within(form).getByRole('list', { name: '已選的 CSV 檔案' })).getAllByRole('listitem')).toHaveLength(3);
    const first = await within(form).findByRole('group', { name: '第 1 組' });
    expect(first).toHaveTextContent('欄位相同（3 欄），2 個檔案');
    expect(within(first).getByLabelText(/^合併成一個資料集/)).toBeChecked();
    expect(within(first).getByLabelText(/^加上「來源檔名」欄/)).toBeChecked();
    expect(within(form).getByRole('group', { name: '第 2 組' })).toHaveTextContent('基本.csv（3 欄）');
    // 單檔才有的欄位不顯示
    expect(within(form).queryByRole('button', { name: '上傳並驗證' })).not.toBeInTheDocument();

    await user.click(within(form).getByRole('button', { name: /下一步：上傳檔案並確認欄位（將建立 2 個資料集）/ }));
    expect(await within(form).findByRole('heading', { name: '欄位確認：第 1／2 組' })).toBeInTheDocument();
    const table = await within(form).findByRole('table', { name: '欄位確認' });
    expect(within(table).getByText('來源檔名')).toBeInTheDocument();
    const perFile = await within(form).findByRole('table', { name: '逐檔預檢' });
    expect(within(perFile).getAllByRole('row')).toHaveLength(3);
    await user.selectOptions(within(form).getByLabelText('識別欄（檢查跨檔重複，選填）'), '病歷號');
    await user.click(within(form).getByRole('button', { name: '重新預檢' }));
    expect(await within(form).findByText(/識別欄「病歷號」有 1 個值在不同檔案重複出現/)).toBeInTheDocument();
    await user.clear(within(form).getByLabelText('資料集名稱'));
    await user.type(within(form).getByLabelText('資料集名稱'), '檢驗合併');

    await user.click(within(form).getByRole('button', { name: '下一組' }));
    expect(await within(form).findByRole('heading', { name: '欄位確認：第 2／2 組' })).toBeInTheDocument();
    await within(form).findByRole('table', { name: '欄位確認' });
    await user.click(within(form).getByRole('button', { name: '建立 2 個資料集' }));

    const summary = await within(form).findByRole('table', { name: '建立結果' });
    const rows = within(summary).getAllByRole('row').slice(1);
    expect(rows[0]).toHaveTextContent('檢驗合併');
    expect(rows[0]).toHaveTextContent('檢驗_01.csv、檢驗_02.csv');
    expect(rows[0]).toHaveTextContent('已建立');
    expect(rows[1]).toHaveTextContent('基本');
    expect(within(rows[0]).getByRole('link', { name: '檢驗合併' })).toHaveAttribute('href', expect.stringMatching(/\/data\/tabular\/\d+$/));
    await user.click(within(form).getByRole('button', { name: '完成' }));
    expect(within(form).queryByRole('list', { name: '已選的 CSV 檔案' })).not.toBeInTheDocument();
    expect(await within(screen.getByRole('table', { name: '資料集列表' })).findByText('檢驗合併')).toBeInTheDocument();
  });

  it('can create the same-column files separately and remove a chosen file', async () => {
    const { user } = await renderApp('/data/tabular', 'pi01');
    const form = await screen.findByRole('form', { name: '上傳 CSV' });
    await user.upload(within(form).getByLabelText(/^CSV 檔案/), [A1, A2, B]);
    await user.click(within(form).getByRole('button', { name: '移除 基本.csv' }));
    const first = await within(form).findByRole('group', { name: '第 1 組' });
    await user.click(within(first).getByLabelText(/^分別建立 2 個資料集/));
    expect(within(form).getByRole('button', { name: /將建立 2 個資料集/ })).toBeInTheDocument();
    // 移除到剩一個檔：回到原本的單檔流程
    await user.click(within(form).getByRole('button', { name: '移除 檢驗_02.csv' }));
    expect(await within(form).findByRole('button', { name: '上傳並驗證' })).toBeInTheDocument();
  });
});

describe('CSV 大小上限（選檔當下就擋）', () => {
  const sized = (name: string, mb: number) => {
    const f = csv(name, 'a\n1\n');
    Object.defineProperty(f, 'size', { value: mb * 1024 * 1024 });
    return f;
  };

  it('rejects a file over 200 MB and a batch over 500 MB before uploading', async () => {
    const { user } = await renderApp('/data/tabular', 'pi01');
    const form = await screen.findByRole('form', { name: '上傳 CSV' });
    await user.upload(within(form).getByLabelText(/^CSV 檔案/), [sized('大檔.csv', 210)]);
    expect(await within(form).findByRole('alert')).toHaveTextContent('單一檔案上限 200 MB：「大檔.csv」210 MB');
    await user.upload(within(form).getByLabelText(/^CSV 檔案/), Array.from({ length: 11 }, (_, i) => sized(`f${i}.csv`, 49)));
    expect(await within(form).findByRole('alert')).toHaveTextContent('一次上傳合計上限 500 MB，目前 539 MB');
    expect(within(form).queryByRole('list', { name: '已選的 CSV 檔案' })).not.toBeInTheDocument();
  });
});
