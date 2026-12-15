// G3-12：標註資料集頁「匯入 DICOM-SEG」（模擬 API：每個檔對到一個研究的中間那張）。
import { describe, expect, it } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import { labelingMock } from '../../src/mocks/labeling';
import { renderArea } from './area-render';

const seg = (name: string) => new File([new Uint8Array([0x44, 0x49, 0x43, 0x4d])], name, { type: 'application/dicom' });

describe('import DICOM-SEG', () => {
  it('imports SEG files as confirmed segmentation labels with a label mapping, then a re-import skips', async () => {
    const { user } = await renderArea('/labeling/datasets', 'md01');
    await user.click(await screen.findByRole('button', { name: '匯入 DICOM-SEG' }));
    const panel = await screen.findByRole('dialog', { name: '匯入 DICOM-SEG 分割標註' });
    await user.upload(within(panel).getByLabelText('DICOM-SEG 檔（可多選）'), [seg('SEG1001.dcm'), seg('SEG1002.dcm')]);
    await user.type(within(panel).getByLabelText('類別對照（選填）'), 'Mass=tumor');
    await user.click(within(panel).getByRole('checkbox', { name: /只匯入有對照的類別/ }));
    await user.click(within(panel).getByRole('button', { name: '匯入' }));
    expect(await screen.findByText(/已匯入 DICOM-SEG 分割標註：新增 2 張、更新 0 張、內容相同略過 0 張；類別：tumor。/)).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByRole('dialog', { name: '匯入 DICOM-SEG 分割標註' })).toBeNull());
    const saved = labelingMock().annotations.filter((a) => a.source === 'dicom_seg');
    expect(saved).toHaveLength(2);
    expect(saved[0]).toMatchObject({ kind: 'segmentation', status: 'confirmed', payload: { label_names: { background: 0, tumor: 1 } } });
    // 第一次有分割標註時自動建了分割資料集
    await waitFor(() => expect(screen.getByRole('table', { name: '標註資料集' })).toHaveTextContent('分割標註'));

    await user.click(screen.getByRole('button', { name: '匯入 DICOM-SEG' }));
    const again = await screen.findByRole('dialog', { name: '匯入 DICOM-SEG 分割標註' });
    await user.upload(within(again).getByLabelText('DICOM-SEG 檔（可多選）'), [seg('SEG1001.dcm')]);
    await user.type(within(again).getByLabelText('類別對照（選填）'), 'Mass=tumor');
    await user.click(within(again).getByRole('button', { name: '匯入' }));
    expect(await screen.findByText(/新增 0 張、更新 0 張、內容相同略過 1 張/)).toBeInTheDocument();
    expect(labelingMock().annotations.filter((a) => a.source === 'dicom_seg')).toHaveLength(2);
  });

  it('keeps the panel open with reasons when a file is not a SEG', async () => {
    const { user } = await renderArea('/labeling/datasets', 'md01');
    await user.click(await screen.findByRole('button', { name: '匯入 DICOM-SEG' }));
    const panel = await screen.findByRole('dialog', { name: '匯入 DICOM-SEG 分割標註' });
    await user.upload(within(panel).getByLabelText('DICOM-SEG 檔（可多選）'), [seg('bad-ct.dcm')]);
    await user.click(within(panel).getByRole('button', { name: '匯入' }));
    const result = await within(panel).findByTestId('seg-result');
    expect(result).toHaveTextContent('1 個檔案無法匯入');
    expect(within(result).getByRole('list', { name: '沒有匯入的原因' })).toHaveTextContent('bad-ct.dcm：不是 DICOM-SEG');
    expect(labelingMock().annotations).toHaveLength(0);
  });

  it('asks for a file first', async () => {
    const { user } = await renderArea('/labeling/datasets', 'md01');
    await user.click(await screen.findByRole('button', { name: '匯入 DICOM-SEG' }));
    const panel = await screen.findByRole('dialog', { name: '匯入 DICOM-SEG 分割標註' });
    await user.click(within(panel).getByRole('button', { name: '匯入' }));
    expect(await within(panel).findByRole('alert')).toHaveTextContent('請選擇 DICOM-SEG 檔');
  });
});
