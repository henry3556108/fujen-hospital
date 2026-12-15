// 招標三-4：專案的計畫主持人（PI）在研究區「專案設定」管理自己主持的專案。
import { describe, expect, it } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import { renderApp } from '../render';
import { mockDb } from '../../src/mocks/handlers';

const nav = () => screen.getByRole('navigation', { name: '功能選單' });

describe('project settings (PI)', () => {
  it('PI sees 專案設定 in the sidebar; viewer does not and is blocked by URL', async () => {
    await renderApp('/', 'pi01');
    expect(await within(await screen.findByRole('navigation', { name: '功能選單' })).findByRole('link', { name: '專案設定' })).toBeInTheDocument();
  });

  it('viewer is blocked', async () => {
    await renderApp('/project-settings', 'vw01');
    expect(await screen.findByText('無法存取此功能')).toBeInTheDocument();
    expect(screen.getByText(/只有專案「P1-lung-ct」的計畫主持人（PI）或系統管理者可以使用「專案設定」/)).toBeInTheDocument();
    expect(within(nav()).queryByRole('link', { name: '專案設定' })).toBeNull();
  });

  it('PI edits the description, adds, adjusts and removes a member', async () => {
    const { user } = await renderApp('/project-settings', 'pi01');
    const desc = await screen.findByLabelText('專案說明');
    await user.clear(desc);
    await user.type(desc, '肺部 CT 研究');
    await user.click(screen.getByRole('button', { name: '儲存說明' }));
    expect(await screen.findByText('已儲存專案說明')).toBeInTheDocument();
    expect(mockDb().projects[0].description).toBe('肺部 CT 研究');

    // 自己與 PI 只能由系統管理者調整
    const table = screen.getByRole('table', { name: '專案成員' });
    const piRow = within(table).getByRole('row', { name: /pi01/ });
    expect(piRow).toHaveTextContent('由系統管理者調整');
    // 加入成員：按成員卡的「加入成員」打開滑出面板
    await user.click(screen.getByRole('button', { name: '加入成員' }));
    let sheet = screen.getByRole('dialog', { name: '加入成員' });
    // 角色選單沒有 PI
    expect(within(within(sheet).getByLabelText('角色')).queryByRole('option', { name: 'Principal Investigator' })).toBeNull();
    // 沒填帳號：錯誤顯示在面板內
    await user.click(within(sheet).getByRole('button', { name: '加入成員' }));
    expect(within(sheet).getByRole('alert')).toHaveTextContent('請輸入要加入的帳號');

    // 加入 user01 為 Research Assistant
    await user.type(within(sheet).getByLabelText('帳號'), 'user01');
    await user.selectOptions(within(sheet).getByLabelText('角色'), 'research_assistant');
    await user.click(within(sheet).getByRole('button', { name: '加入成員' }));
    expect(await screen.findByText(/已加入「user01」：Research Assistant/)).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByRole('dialog', { name: '加入成員' })).toBeNull());
    await within(table).findByRole('row', { name: /user01/ });

    // 調整：改成 Viewer；有修改時關閉要先確認
    await user.click(screen.getByRole('button', { name: '調整 user01' }));
    sheet = screen.getByRole('dialog', { name: '調整成員 user01' });
    expect(within(sheet).getByLabelText('帳號')).toHaveValue('user01');
    await user.selectOptions(within(sheet).getByLabelText('角色'), 'viewer');
    await user.keyboard('{Escape}');
    const ask = await screen.findByRole('dialog', { name: '還沒儲存，確定要關閉嗎？' });
    await user.click(within(ask).getByRole('button', { name: '繼續編輯' }));
    await user.click(within(sheet).getByRole('button', { name: '儲存變更' }));
    expect(await screen.findByText(/已調整「user01」：Viewer/)).toBeInTheDocument();
    const uid = mockDb().users.find((u) => u.username === 'user01')!.id;
    expect(mockDb().memberships.find((m) => m.user_id === uid && m.project_id === 1)?.role).toBe('viewer');

    // 移除
    await user.click(await screen.findByRole('button', { name: '移除 user01' }));
    const dialog = await screen.findByRole('dialog');
    await user.click(within(dialog).getByRole('button', { name: '移除' }));
    expect(await screen.findByText('已將「user01」移出專案')).toBeInTheDocument();
    await waitFor(() => expect(mockDb().memberships.some((m) => m.user_id === uid && m.project_id === 1)).toBe(false));
    // 稽核：操作者是 pi01
    expect(mockDb().audit.filter((a) => a.actor === 'pi01').map((a) => `${a.category}:${a.action}`)).toEqual([
      'project:update', 'role:assign', 'permission:grant', 'role:change', 'permission:change', 'role:revoke',
    ]);
  });
});

describe('四-4 專案 ID 與 DICOMweb／FHIR 網址', () => {
  it('專案設定的「專案資訊」顯示專案 ID、DICOMweb 與 FHIR 網址，附「複製」', async () => {
    const { user } = await renderApp('/project-settings', 'pi01');
    const box = await screen.findByTestId('project-access');
    const pid = mockDb().projects[0].id;
    expect(box).toHaveTextContent(`專案 ID${pid}`);
    expect(box).toHaveTextContent(`/dicomweb/projects/${pid}/`);
    expect(box).toHaveTextContent(`/fhir/projects/${pid}/`);
    await user.click(within(box).getByRole('button', { name: '複製DICOMweb 網址' }));
    expect(await within(box).findByText('已複製')).toBeInTheDocument();
  });

  it('PI sees only this project\'s audit records in 專案設定 (G4-05)', async () => {
    await renderApp('/project-settings', 'pi01');
    const table = await screen.findByRole('table', { name: '稽核紀錄' });
    expect(screen.getByRole('heading', { name: /本專案稽核紀錄/ })).toBeInTheDocument();
    await waitFor(() => expect(within(table).getAllByRole('row').length).toBeGreaterThan(1));
    const rows = within(table).getAllByRole('row').slice(1);
    expect(rows.every((r) => r.textContent!.includes('專案「P1-lung-ct」'))).toBe(true);
    // 沒有專案下拉（專案由路徑決定）
    expect(screen.queryByLabelText('專案')).toBeNull();
  });
});
