import '../upload-env';
import { describe, expect, it } from 'vitest';
import { cleanup, screen, within } from '@testing-library/react';
import { setMockAllowlist } from '../../src/mocks/imaging';
import { fixtureFile } from '../fixtures';
import { bodyRows } from '../table';
import { renderData } from './imaging-render';

const STUDY1 = [1, 2, 3].map((s) => `imaging/study_0001/series_001/IM000${s}.dcm`);

/** 專案 1 只核准 ACC9999；ra01 上傳 ACC0001 的 3 張影像 → 待審核。 */
async function uploadOutside() {
  setMockAllowlist(1, ['ACC9999']);
  const { user } = await renderData('/data/imaging/import', 'ra01');
  const form = await screen.findByRole('form', { name: '從電腦上傳' });
  await user.upload(within(form).getByLabelText(/^加入檔案/), STUDY1.map((p) => fixtureFile(p)));
  await user.click(await within(form).findByRole('button', { name: /^開始上傳（/ }));
  const table = await within(form).findByRole('table', { name: 'DICOM 匯入結果逐檔結果' });
  return table;
}

describe('Accession 待審核區', () => {
  it('上傳清單外的影像：逐檔結果是「待審核」，並說明要等審核', async () => {
    const table = await uploadOutside();
    expect(bodyRows(table).map((r) => r.slice(0, 2))).toEqual([
      ['IM0001.dcm', '待審核'],
      ['IM0002.dcm', '待審核'],
      ['IM0003.dcm', '待審核'],
    ]);
    const region = screen.getByRole('region', { name: 'DICOM 匯入結果' });
    expect(region).toHaveTextContent('新增 0、待審核 3、重複 0、失敗 0');
    expect(within(region).getByRole('note')).toHaveTextContent('要等計畫主持人或系統管理者審核通過');
  });

  it('送審人只看到自己的紀錄、沒有審核按鈕', async () => {
    await uploadOutside();
    cleanup();
    await renderData('/data/imaging/reviews', 'ra01');
    const table = await screen.findByRole('table', { name: 'Accession 審核紀錄' });
    expect(bodyRows(table)[0][0]).toBe('ACC0001');
    expect(bodyRows(table)[0][1]).toContain('審核中');
    expect(within(table).queryByRole('button', { name: '通過' })).toBeNull();
    expect(screen.getByText(/這裡只列出你送審的紀錄/)).toBeInTheDocument();
  });

  it('計畫主持人通過：單號加入清單，影像出現在影像清單', async () => {
    await uploadOutside();
    cleanup();
    const { user } = await renderData('/data/imaging/reviews', 'pi01');
    const table = await screen.findByRole('table', { name: 'Accession 審核紀錄' });
    await user.click(within(table).getByRole('button', { name: '通過' }));
    const dialog = await screen.findByRole('dialog');
    expect(dialog).toHaveTextContent('ACC0001 會加入本專案的 Accession Number 清單');
    await user.click(within(dialog).getByRole('button', { name: '通過' }));
    expect(await screen.findByText(/已通過 ACC0001/)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: '審核通過' }));
    const done = await screen.findByRole('table', { name: 'Accession 審核紀錄' });
    expect(await within(done).findByText('pi01')).toBeInTheDocument();
    cleanup();
    await renderData('/data/imaging/allowlist', 'ra01');
    expect(await screen.findByText('ACC0001')).toBeInTheDocument();
  });

  it('系統管理者駁回：原因必填，駁回後送審人看得到原因', async () => {
    await uploadOutside();
    cleanup();
    const { user } = await renderData('/data/imaging/reviews', 'admin01');
    const table = await screen.findByRole('table', { name: 'Accession 審核紀錄' });
    await user.click(within(table).getByRole('button', { name: '駁回' }));
    const form = screen.getByRole('form', { name: '駁回 ACC0001' });
    await user.click(within(form).getByRole('button', { name: '確認駁回' }));
    expect(within(form).getByRole('alert')).toHaveTextContent('請填寫駁回原因');
    await user.type(within(form).getByLabelText(/駁回原因/), '不在 IRB 核准範圍');
    await user.click(within(form).getByRole('button', { name: '確認駁回' }));
    expect(await screen.findByText(/已駁回 ACC0001/)).toBeInTheDocument();
    cleanup();
    const ra = await renderData('/data/imaging/reviews', 'ra01');
    await ra.user.click(await screen.findByRole('button', { name: '已駁回' }));
    expect(await screen.findByText('原因：不在 IRB 核准範圍')).toBeInTheDocument();
  });
});
