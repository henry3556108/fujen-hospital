// 影像標註工作台的「器官顯示篩選」：點器官只顯示它的分割顏色，純顯示、不改標註。
import { describe, expect, it } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import { MOCK_SIZE, MOCK_STUDIES, labelingMock } from '../../src/mocks/labeling';
import { maskCounts, paintDisc, rleCounts, rleEncode, toggleOnly } from '../../src/pages/labeling/imaging';
import type { SegmentationPayload } from '../../src/pages/labeling/types';
import { renderArea } from './area-render';

const STUDY = MOCK_STUDIES[0];
const workbench = `/labeling/studies/${STUDY.study_instance_uid}`;

/** 第 1 張影像上的多器官分割（像自動影像標注的結果）：liver 640、spleen 320、kidney 128 像素 */
function organPayload(): SegmentationPayload {
  const n = MOCK_SIZE;
  const mask = new Uint8Array(n * n);
  for (let y = 0; y < n; y++) {
    for (let x = 0; x < n; x++) {
      if (y < 10) mask[y * n + x] = 1;
      else if (y < 15) mask[y * n + x] = 2;
      else if (y >= 20 && y < 22) mask[y * n + x] = 3;
    }
  }
  return { shape: [n, n], encoding: 'rle', rle: rleEncode(mask), label_names: { background: 0, liver: 1, spleen: 2, kidney: 3 } };
}

function seedOrgans(): number {
  const s = labelingMock();
  const id = s.nextAnnotationId++;
  s.annotations.push({
    id, project_id: 1, study_instance_uid: STUDY.study_instance_uid, series_instance_uid: STUDY.series_instance_uid,
    sop_instance_uid: STUDY.sop_instance_uids[0], kind: 'segmentation', payload: organPayload(), source: 'autolabel', rating: null,
    version: 1, autolabel_run_id: null, created_by: 'md01', updated_by: 'md01', created_at: '2026-12-01T00:00:00Z',
    updated_at: '2026-12-01T00:00:00Z', status: 'draft',
  });
  return id;
}

async function openWorkbench(path = workbench) {
  const utils = await renderArea(path, 'md01');
  await screen.findByRole('heading', { level: 1, name: '影像標註工作台' });
  await waitFor(() => expect(screen.getByTestId('image-position')).toHaveTextContent('第 1 / 3 張'));
  return utils;
}

const organ = (name: string) =>
  within(screen.getByRole('list', { name: '這張影像的分割標籤' })).getByRole('button', { name: new RegExp(`^${name}`) });
const viewport = () => screen.getAllByTestId('viewport')[0];

describe('organ display filter', () => {
  it('lists each organ on the slice with its pixel count; click shows only that organ, more clicks add / remove, 顯示全部 restores', async () => {
    seedOrgans();
    const { user } = await openWorkbench();
    const group = await screen.findByRole('group', { name: '器官顯示' });
    const items = within(within(group).getByRole('list', { name: '這張影像的分割標籤' })).getAllByRole('button');
    expect(items.map((b) => b.textContent)).toEqual(['kidney128 像素', 'liver640 像素', 'spleen320 像素']);
    expect(items.every((b) => b.getAttribute('aria-pressed') === 'false')).toBe(true);
    expect(within(group).getByRole('button', { name: '顯示全部' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByTestId('organ-filter-state')).toHaveTextContent('顯示全部 3 個器官');
    expect(viewport()).toHaveAttribute('data-only-labels', '');

    await user.click(organ('liver'));
    expect(organ('liver')).toHaveAttribute('aria-pressed', 'true');
    expect(organ('spleen')).toHaveAttribute('aria-pressed', 'false');
    expect(viewport()).toHaveAttribute('data-only-labels', 'liver');
    expect(screen.getByTestId('organ-filter-state')).toHaveTextContent('只顯示：liver');
    expect(within(group).getByRole('button', { name: '顯示全部' })).toHaveAttribute('aria-pressed', 'false');

    await user.click(organ('spleen'));
    expect(viewport()).toHaveAttribute('data-only-labels', 'liver,spleen');
    await user.click(organ('liver'));
    expect(viewport()).toHaveAttribute('data-only-labels', 'spleen');
    await user.click(organ('spleen')); // 全部取消＝回到顯示全部
    expect(viewport()).toHaveAttribute('data-only-labels', '');

    await user.click(organ('kidney'));
    await user.click(within(group).getByRole('button', { name: '顯示全部' }));
    expect(viewport()).toHaveAttribute('data-only-labels', '');
    expect(screen.getByTestId('workbench-status')).toHaveTextContent('顯示全部器官');
  });

  it('keeps the filter when moving to another slice and lists a filtered organ that is not on it', async () => {
    seedOrgans();
    const { user } = await openWorkbench();
    await screen.findByRole('group', { name: '器官顯示' });
    await user.click(organ('liver'));
    await user.click(screen.getByRole('button', { name: '下一張' }));
    await waitFor(() => expect(screen.getByTestId('image-position')).toHaveTextContent('第 2 / 3 張'));
    expect(viewport()).toHaveAttribute('data-only-labels', 'liver');
    expect(organ('liver')).toHaveTextContent('這張沒有');
    await user.click(organ('liver'));
    // 這張沒有分割標註，取消篩選後清單就不顯示
    expect(screen.queryByRole('group', { name: '器官顯示' })).not.toBeInTheDocument();
  });

  it('is display only: filtering while editing then saving keeps every organ unchanged', async () => {
    const id = seedOrgans();
    const before = structuredClone(labelingMock().annotations[0].payload);
    const { user } = await openWorkbench(`${workbench}?annotation=${id}`);
    await waitFor(() => expect(screen.getByTestId('workbench-status')).toHaveTextContent(`編輯標註 #${id}`));
    await user.click(organ('spleen'));
    expect(screen.getByTestId('organ-filter-edit-hint')).toHaveTextContent('隱藏的器官不會被筆刷或橡皮擦改到');
    expect(labelingMock().annotations[0].version).toBe(1); // 篩選本身不會存檔
    await user.click(screen.getByRole('button', { name: '只儲存' }));
    await waitFor(() => expect(screen.getByTestId('workbench-status')).toHaveTextContent('已儲存分割標註'));
    expect(screen.getByTestId('workbench-status')).toHaveTextContent('kidney、liver、spleen，版本 2');
    expect(labelingMock().annotations[0].payload).toEqual(before);
  });

  it('pure helpers: toggleOnly, pixel counts, and the brush leaves hidden labels alone', () => {
    let only = toggleOnly(null, 'liver');
    expect([...only!]).toEqual(['liver']);
    only = toggleOnly(only, 'spleen');
    expect([...only!].sort()).toEqual(['liver', 'spleen']);
    only = toggleOnly(toggleOnly(only, 'liver'), 'spleen');
    expect(only).toBeNull();

    const payload = organPayload();
    expect(Object.fromEntries(rleCounts(payload.rle))).toEqual({ 0: 64 * 64 - 640 - 320 - 128, 1: 640, 2: 320, 3: 128 });
    expect(maskCounts(new Uint8Array([0, 2, 2, 1])).get(2)).toBe(2);

    // 1 為隱藏的器官：橡皮擦與筆刷都只改得到背景與可見的 2
    const mask = new Uint8Array([1, 1, 2, 2, 0, 0, 0, 0, 0]);
    const visible = (v: number) => v !== 1;
    expect(paintDisc(mask, 3, 3, 1.5, 1.5, 5, 0, visible)).toBe(true);
    expect(Array.from(mask)).toEqual([1, 1, 0, 0, 0, 0, 0, 0, 0]);
    expect(paintDisc(mask, 3, 3, 1.5, 1.5, 5, 3, visible)).toBe(true);
    expect(Array.from(mask)).toEqual([1, 1, 3, 3, 3, 3, 3, 3, 3]);
  });
});
