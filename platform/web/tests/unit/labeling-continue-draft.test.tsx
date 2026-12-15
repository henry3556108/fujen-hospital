// G3-14：從一張影像的草稿開始編輯後換到另一張，那張也有自動影像標注草稿 → 直接塗抹是接著改那份草稿，
// 存檔＝更新同一筆（版本 2、仍是自動影像標注），不會另開一筆手動標註。
// G3-08：圖例只列專案實際用到的標籤（不列預設的 lung、nodule、normal）。G3-07：標註透明度滑桿。
import { describe, expect, it } from 'vitest';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { MOCK_SIZE, MOCK_STUDIES, labelingMock } from '../../src/mocks/labeling';
import { rleEncode } from '../../src/pages/labeling/imaging';
import type { SegmentationPayload } from '../../src/pages/labeling/types';
import { renderArea } from './area-render';

const STUDY = MOCK_STUDIES[0];
const workbench = `/labeling/studies/${STUDY.study_instance_uid}`;

function liverPayload(): SegmentationPayload {
  const n = MOCK_SIZE;
  const mask = new Uint8Array(n * n);
  for (let i = 0; i < n * 8; i++) mask[i] = 1;
  return { shape: [n, n], encoding: 'rle', rle: rleEncode(mask), label_names: { background: 0, liver: 1 } };
}

function seedDraft(slice: number): number {
  const s = labelingMock();
  const id = s.nextAnnotationId++;
  s.annotations.push({
    id, project_id: 1, study_instance_uid: STUDY.study_instance_uid, series_instance_uid: STUDY.series_instance_uid,
    sop_instance_uid: STUDY.sop_instance_uids[slice], kind: 'segmentation', payload: liverPayload(), source: 'autolabel', rating: null,
    version: 1, autolabel_run_id: null, created_by: 'md01', updated_by: 'md01', created_at: '2026-12-01T00:00:00Z',
    updated_at: '2026-12-01T00:00:00Z', status: 'draft',
  });
  return id;
}

const status = () => screen.getByTestId('workbench-status');
const canvas = () => within(screen.getAllByTestId('viewport')[0]).getByRole('img');

function paintAt(fx: number, fy: number) {
  const el = canvas();
  el.getBoundingClientRect = () => ({ left: 0, top: 0, width: 512, height: 512, right: 512, bottom: 512, x: 0, y: 0, toJSON: () => ({}) });
  fireEvent.pointerDown(el, { button: 0, pointerId: 1, clientX: fx * 512, clientY: fy * 512 });
  fireEvent.pointerUp(el, { button: 0, pointerId: 1, clientX: fx * 512, clientY: fy * 512 });
}

describe('G3-14 換張後接著編輯那張的草稿', () => {
  it('第 1 張開草稿 → 換到第 2 張（也有草稿）→ 塗抹、儲存 → 更新第 2 張的草稿，沒有新的一筆', async () => {
    const first = seedDraft(0);
    const second = seedDraft(1);
    const { user } = await renderArea(`${workbench}?annotation=${first}`, 'md01');
    await waitFor(() => expect(status()).toHaveTextContent(`編輯標註 #${first}`));
    await user.click(screen.getByRole('button', { name: '下一張' }));
    await waitFor(() => expect(screen.getByTestId('image-position')).toHaveTextContent('第 2 / 3 張'));
    expect(status()).toHaveTextContent(`有待確認的草稿 #${second}`);
    await waitFor(() => expect(screen.getAllByTestId('viewport')[0]).toHaveAttribute('data-ready', '1'));
    const brush = screen.getByRole('button', { name: '筆刷' });
    if (brush.getAttribute('aria-pressed') !== 'true') await user.click(brush);
    expect(brush).toHaveAttribute('aria-pressed', 'true');
    await user.clear(screen.getByLabelText('標籤', { exact: true }));
    await user.type(screen.getByLabelText('標籤', { exact: true }), 'tumor');
    const before = labelingMock().annotations.length;
    paintAt(0.5, 0.5);
    await waitFor(() => expect(status()).toHaveTextContent(`接著編輯這張的草稿 #${second}`));
    await user.click(screen.getByRole('button', { name: '只儲存' }));
    await waitFor(() => expect(status()).toHaveTextContent(`已儲存分割標註 #${second}（liver、tumor，版本 2）`));
    expect(labelingMock().annotations).toHaveLength(before);
    const saved = labelingMock().annotations.find((a) => a.id === second)!;
    expect(saved.source).toBe('autolabel');
    expect(saved.version).toBe(2);
  });
});

describe('G3-08／G3-07 圖例與透明度', () => {
  it('圖例只列用到的標籤；透明度滑桿改變遮罩不透明度', async () => {
    seedDraft(0);
    await renderArea(workbench, 'md01');
    await screen.findByRole('heading', { level: 1, name: '影像標註工作台' });
    const legend = await screen.findByRole('list', { name: '標籤顏色' });
    await waitFor(() => expect(within(legend).getAllByRole('listitem').map((li) => li.textContent)).toContain('liver'));
    const shown = within(legend).getAllByRole('listitem').map((li) => li.textContent);
    expect(shown).not.toContain('lung');
    expect(shown).not.toContain('normal');
    const slider = screen.getByRole('slider', { name: '標註透明度' });
    expect(slider).toHaveValue('55');
    fireEvent.change(slider, { target: { value: '80' } });
    expect(screen.getByText('80%')).toBeInTheDocument();
  });
});
