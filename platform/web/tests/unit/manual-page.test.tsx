import { describe, expect, it } from 'vitest';
import { screen, within } from '@testing-library/react';
import { groupItems, sizeText, type ManualItem } from '../../src/pages/manual/ManualPage';
import { renderApp } from '../render';

describe('首頁「使用手冊」', () => {
  it('專案首頁與左側選單都有入口，頁面有目錄與各節', async () => {
    const { user } = await renderApp('/', 'pi01');
    await screen.findByRole('heading', { level: 1, name: '專案首頁' });
    expect(screen.getAllByRole('link', { name: /使用手冊/ }).length).toBeGreaterThanOrEqual(2);
    await user.click(screen.getAllByRole('link', { name: /使用手冊/ })[0]);
    expect(await screen.findByRole('heading', { level: 1, name: '使用手冊' })).toBeInTheDocument();
    const toc = screen.getByRole('navigation', { name: '手冊目錄' });
    expect(within(toc).getAllByRole('link')).toHaveLength(8);
    expect(screen.getByRole('heading', { name: '三、角色與可以使用的功能' })).toBeInTheDocument();
    expect(screen.getByRole('rowheader', { name: '檢視者（Viewer）' })).toBeInTheDocument();
  });

  it('一般帳號看不到管理者專用的檔案，可以下載公開檔案', async () => {
    await renderApp('/manual', 'pi01');
    expect(await screen.findByText('操作手冊（上冊）')).toBeInTheDocument();
    expect(screen.getByText('Windows 啟動程式')).toBeInTheDocument();
    expect(screen.queryByText('部署及還原說明')).not.toBeInTheDocument();
    expect(screen.getByText(/你的帳號不需要使用管理後台/)).toBeInTheDocument();
  });

  it('Admin 看得到管理者專用檔案與管理後台說明', async () => {
    await renderApp('/manual', 'admin01');
    expect(await screen.findByText('部署及還原說明')).toBeInTheDocument();
    expect(screen.getByText('管理者')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /前往管理後台/ })).toHaveAttribute('href', '/admin');
  });

  it('分組與檔案大小文字', () => {
    const base = { description: '', filename: 'a', size: 1, audience: 'all' as const };
    const items: ManualItem[] = [
      { ...base, id: 'a', title: 'A', group: '手冊' },
      { ...base, id: 'b', title: 'B', group: '程式' },
      { ...base, id: 'c', title: 'C', group: '手冊' },
      { ...base, id: 'd', title: 'D', group: '' },
    ];
    expect(groupItems(items).map((g) => [g.group, g.items.map((i) => i.id)])).toEqual([
      ['手冊', ['a', 'c']],
      ['程式', ['b']],
      ['其他', ['d']],
    ]);
    expect(sizeText(24_000_000)).toBe('22.9 MB');
    expect(sizeText(12_000)).toBe('12 KB');
  });
});
