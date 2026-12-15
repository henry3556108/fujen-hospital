import { describe, expect, it } from 'vitest';
import { screen, within } from '@testing-library/react';
import { server } from '../../src/mocks/server';
import { renderApp } from '../render';

async function openTokenForm(user: { click: (el: Element) => Promise<void> }) {
  await user.click(await screen.findByRole('button', { name: '建立整合用權杖 ＋' }));
  return within(await screen.findByRole('dialog', { name: '建立整合用權杖' })).getByRole('form', { name: '建立整合用權杖' });
}
async function openRouteForm(user: { click: (el: Element) => Promise<void> }) {
  await user.click(await screen.findByRole('button', { name: '新增對應 ＋' }));
  return within(await screen.findByRole('dialog', { name: '新增 MLLP 對應' })).getByRole('form', { name: '新增 MLLP 對應' });
}

// 院方介接：整合用權杖（服務帳號）、HL7 MLLP 接收對應；FHIR SQL 來源可選資料庫種類
describe('admin integration page', () => {
  it('creates an integration token that never expires and shows it once', async () => {
    const { user } = await renderApp('/admin/integration', 'admin01');
    expect(await screen.findByRole('heading', { level: 1, name: '院方介接' })).toBeInTheDocument();
    const form = await openTokenForm(user);
    await within(form).findByRole('option', { name: 'P1-lung-ct' });
    await within(form).findByLabelText('生理監視器讀數');
    await user.type(within(form).getByLabelText('名稱（必填）'), '院方介面引擎');
    await user.selectOptions(within(form).getByLabelText('專案'), 'P1-lung-ct');
    await user.click(within(form).getByLabelText('生理監視器讀數'));
    await user.selectOptions(within(form).getByLabelText('有效期限'), 'never');
    await user.type(within(form).getByLabelText('限定來源 IP（選填）'), '10.1.2.3, 10.1.3.0/24');
    await user.click(within(form).getByRole('button', { name: '建立權杖' }));
    expect(await within(await screen.findByRole('dialog', { name: '新的整合用權杖' })).findByText(/這是唯一一次顯示完整權杖/)).toBeInTheDocument();
    expect(screen.getAllByText(/fji_mock0001/).length).toBeGreaterThan(0);
    const table = screen.getByRole('table', { name: '整合用權杖' });
    const row = (await within(table).findByRole('rowheader', { name: '院方介面引擎' })).closest('tr')!;
    expect(within(row).getByText('HL7 V2 即時送入、生理監視器讀數')).toBeInTheDocument();
    expect(within(row).getByText('不過期')).toBeInTheDocument();
    expect(within(row).getByText('fji_mock…')).toBeInTheDocument();   // 代號只有前綴＋4 碼
    expect(within(row).getByText('10.1.2.3、10.1.3.0/24')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: '我已複製，關閉' }));
    expect(screen.queryByText(/fji_mock0001abc/)).not.toBeInTheDocument();
    expect(screen.queryByRole('dialog', { name: '新的整合用權杖' })).not.toBeInTheDocument();

    await user.click(within(row).getByRole('button', { name: '撤銷 院方介面引擎' }));
    await user.click(await screen.findByRole('button', { name: '確認撤銷' }));
    expect(await screen.findByRole('status')).toHaveTextContent(/已撤銷「院方介面引擎」/);
    expect(await within(row).findByText('已撤銷')).toBeInTheDocument();
  });

  it('requires a name, project and at least one channel', async () => {
    const { user } = await renderApp('/admin/integration/tokens', 'admin01');
    const form = await openTokenForm(user);
    await within(form).findByLabelText('HL7 V2 即時送入');
    await user.click(within(form).getByRole('button', { name: '建立權杖' }));
    // 錯誤顯示在面板裡的送出鈕旁
    expect(await within(form).findByText('請輸入名稱、選擇專案，並至少勾選一個可用端點')).toBeInTheDocument();
  });

  it('adds an MLLP route, disables it and lists recent ACKs', async () => {
    const { user } = await renderApp('/admin/integration/mllp', 'admin01');
    expect(await screen.findByText(/AA＝已寫入；AE＝內容不合格或暫時無法寫入/)).toBeInTheDocument();
    const form = await openRouteForm(user);
    await within(form).findByRole('option', { name: 'P1-lung-ct' });
    await user.type(within(form).getByLabelText('名稱'), '院方介面引擎');
    await user.type(within(form).getByLabelText('來源 IP 或網段'), '10.1.2.3');
    await user.type(within(form).getByLabelText('傳送端應用程式（MSH-3）'), 'his');
    await user.selectOptions(within(form).getByLabelText('專案'), 'P1-lung-ct');
    await user.click(within(form).getByRole('button', { name: '新增對應' }));
    expect(await screen.findByRole('status')).toHaveTextContent(/已新增對應：10.1.2.3／HIS → P1-lung-ct/);
    expect(screen.queryByRole('dialog', { name: '新增 MLLP 對應' })).not.toBeInTheDocument();
    const table = screen.getByRole('table', { name: 'MLLP 來源對應' });
    const row = (await within(table).findByRole('rowheader', { name: '院方介面引擎' })).closest('tr')!;
    expect(within(row).getByText('不限')).toBeInTheDocument();
    await user.click(within(row).getByRole('button', { name: '停用' }));
    expect(await screen.findByText(/之後這個來源送來的訊息回 AR 拒收/)).toBeInTheDocument();

    const events = screen.getByRole('table', { name: '最近收到的訊息' });
    expect(await within(events).findByText('AR 拒收')).toBeInTheDocument();
    expect(within(events).getByText('AA 已寫入')).toBeInTheDocument();
  });

  it('rejects a host name for the MLLP source', async () => {
    const { user } = await renderApp('/admin/integration/mllp', 'admin01');
    const form = await openRouteForm(user);
    await within(form).findByRole('option', { name: 'P1-lung-ct' });
    await user.type(within(form).getByLabelText('名稱'), 'x');
    await user.type(within(form).getByLabelText('來源 IP 或網段'), 'his.hospital.local');
    await user.type(within(form).getByLabelText('傳送端應用程式（MSH-3）'), 'HIS');
    await user.selectOptions(within(form).getByLabelText('專案'), 'P1-lung-ct');
    await user.click(within(form).getByRole('button', { name: '新增對應' }));
    // 錯誤訊息顯示後端的文字，不是 [object Object]（walk C M2）
    const alert = await within(form).findByRole('alert');
    expect(alert).toHaveTextContent('資料驗證失敗：來源需為 IP 位址（例如 10.1.2.3）或網段（例如 10.1.2.0/24），不接受主機名稱');
    expect(alert).not.toHaveTextContent('[object Object]');
  });
});

describe('admin integration slide-over panels', () => {
  it('asks before closing the MLLP form with typed input', async () => {
    const { user } = await renderApp('/admin/integration/mllp', 'admin01');
    const form = await openRouteForm(user);
    await user.type(within(form).getByLabelText('名稱'), 'half');
    await user.keyboard('{Escape}');
    const ask = await screen.findByRole('dialog', { name: '還沒儲存，確定要關閉嗎？' });
    await user.click(within(ask).getByRole('button', { name: '不儲存，關閉' }));
    expect(screen.queryByRole('dialog', { name: '新增 MLLP 對應' })).not.toBeInTheDocument();
  });
});

describe('FHIR SQL source database type', () => {
  it('sends the chosen database type with the connection string', async () => {
    let sent: Record<string, unknown> | null = null;
    server.events.on('request:start', async ({ request }) => {
      if (request.method === 'POST' && request.url.endsWith('/fhir/sources')) sent = (await request.clone().json()) as Record<string, unknown>;
    });
    const { user } = await renderApp('/fhir/sources');
    await user.click(await screen.findByRole('button', { name: '＋ 新增來源' }));
    await user.type(await screen.findByLabelText('來源名稱（必填）'), 'his');
    await user.selectOptions(screen.getByLabelText('來源類型'), 'sql');
    expect(screen.getByLabelText('資料庫種類')).toHaveValue('postgresql');
    await user.selectOptions(screen.getByLabelText('資料庫種類'), 'mssql');
    expect(screen.getByText(/例如 mssql:\/\/帳號@主機:1433\/HISDB/)).toBeInTheDocument();
    await user.type(screen.getByLabelText('連線字串'), 'mssql://reader@10.1.2.3:1433/HISDB');
    expect(screen.getByLabelText('密碼')).toHaveAttribute('type', 'password');
    await user.type(screen.getByLabelText('密碼'), 'pw');
    await user.click(screen.getByRole('button', { name: '新增來源' }));
    expect(await screen.findByText('已新增來源「his」')).toBeInTheDocument();
    server.events.removeAllListeners();
    expect(sent).toMatchObject({ kind: 'sql', config: { db_type: 'mssql', dsn: 'mssql://reader@10.1.2.3:1433/HISDB', password: 'pw' } });
    const row = within(screen.getByRole('table', { name: '來源列表' })).getByRole('rowheader', { name: 'his' }).closest('tr')!;
    expect(row).toHaveTextContent('密碼：****');
    expect(row).not.toHaveTextContent('pw@');
  });

  it('貼上含密碼的連線字串時，密碼立刻移到密碼欄並遮蔽，連線字串欄不顯示密碼', async () => {
    const { user } = await renderApp('/fhir/sources');
    await user.click(await screen.findByRole('button', { name: '＋ 新增來源' }));
    await user.selectOptions(await screen.findByLabelText('來源類型'), 'sql');
    const dsn = screen.getByLabelText('連線字串');
    await user.click(dsn);
    await user.paste('mysql://zzreader:S3cr%40t@db:3306/his');
    expect(dsn).toHaveValue('mysql://zzreader@db:3306/his');
    expect(screen.getByLabelText('密碼')).toHaveValue('S3cr@t');
    expect(screen.queryByDisplayValue(/S3cr/)).toBe(screen.getByLabelText('密碼'));
  });
});

