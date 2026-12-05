import { render, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { describe, expect, it, vi } from 'vitest';

const login = vi.fn(() => Promise.resolve());
let status = 'anonymous';
vi.mock('../../src/auth/SessionContext', () => ({
  useSession: () => ({ auth: { mode: 'oidc' }, status, expired: false, login }),
}));

import { LoginPage } from '../../src/pages/LoginPage';

describe('LoginPage ?auto=1（院內電腦啟動程式）', () => {
  it('帶 auto=1 時直接轉到本系統帳號登入，只一次', async () => {
    login.mockClear(); status = 'anonymous';
    const { rerender } = render(<MemoryRouter initialEntries={['/login?auto=1']}><LoginPage /></MemoryRouter>);
    await waitFor(() => expect(login).toHaveBeenCalledTimes(1));
    rerender(<MemoryRouter initialEntries={['/login?auto=1']}><LoginPage /></MemoryRouter>);
    expect(login).toHaveBeenCalledTimes(1);
  });
  it('沒帶 auto 時停在本頁等使用者按「前往登入」', async () => {
    login.mockClear(); status = 'anonymous';
    render(<MemoryRouter initialEntries={['/login']}><LoginPage /></MemoryRouter>);
    await new Promise((r) => setTimeout(r, 50));
    expect(login).not.toHaveBeenCalled();
  });
  it('還在確認登入狀態（loading）時不自動轉', async () => {
    login.mockClear(); status = 'loading';
    render(<MemoryRouter initialEntries={['/login?auto=1']}><LoginPage /></MemoryRouter>);
    await new Promise((r) => setTimeout(r, 50));
    expect(login).not.toHaveBeenCalled();
  });
});
