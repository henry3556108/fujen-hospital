// 訓練設定「套用」後在精靈改名再送出：另存新設定，原設定不變；名稱不變則更新原設定。
import { describe, expect, it } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import { trainingMock, trainingMockOptions } from '../../src/mocks/training';
import { renderApp } from '../render';
import { augmentationText, resizeText } from '../../src/pages/training/settingForm';

trainingMockOptions.stepMs = 0;

async function saveOriginal(user: Awaited<ReturnType<typeof renderApp>>['user'], name: string) {
  await user.click(await screen.findByRole('radio', { name: /影像分類/ }));
  await user.click(screen.getByRole('button', { name: '下一步：確認資料' }));
  await user.click(await screen.findByRole('button', { name: '下一步：確認並送出' }));
  const form = await screen.findByRole('form', { name: '確認並送出' });
  await user.click(within(form).getByRole('button', { name: '確認設定' }));
  await user.type(screen.getByLabelText('設定名稱'), name);
  await user.type(within(form).getByLabelText('Label（以逗號分隔）'), 'a, b');
  await user.click(screen.getByRole('button', { name: '儲存設定' }));
  await screen.findByText(`已儲存訓練設定「${name}」。`);
}

describe('套用訓練設定後改名送出', () => {
  it('改了名稱就另存新設定，原設定保留', async () => {
    const first = await renderApp('/training/new', 'ra01');
    await saveOriginal(first.user, '原設定');
    first.unmount();
    const id = trainingMock().settings[0].id;

    const { user } = await renderApp(`/training/new?setting=${id}`, 'ra01');
    const form = await screen.findByRole('form', { name: '確認並送出' });
    await user.click(within(form).getByRole('button', { name: '確認設定' }));
    const name = screen.getByLabelText('設定名稱');
    expect(screen.getByText(/會一併更新訓練設定「原設定」/)).toBeInTheDocument();
    await user.clear(name);
    await user.type(name, '新設定');
    expect(screen.getByText('名稱和「原設定」不同：會另存成新的訓練設定「新設定」，原設定不變。')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: '開始訓練' }));
    await waitFor(() => expect(trainingMock().runs).toHaveLength(1));
    expect(trainingMock().settings.map((s) => s.name).sort()).toEqual(['原設定', '新設定']);
  });

  it('名稱不變就更新原設定，不會多出一份', async () => {
    const first = await renderApp('/training/new', 'ra01');
    await saveOriginal(first.user, '同名');
    first.unmount();
    const id = trainingMock().settings[0].id;

    const { user } = await renderApp(`/training/new?setting=${id}`, 'ra01');
    const form = await screen.findByRole('form', { name: '確認並送出' });
    await user.click(within(form).getByRole('button', { name: '確認設定' }));
    await user.click(screen.getByRole('button', { name: '開始訓練' }));
    await waitFor(() => expect(trainingMock().runs).toHaveLength(1));
    expect(trainingMock().settings.map((s) => s.name)).toEqual(['同名']);
  });
});

describe('結果頁列出影像前處理與資料增強（招標六-4、六-5）', () => {
  it('影像訓練的「這次訓練的資料與設定」有 Resize 與各項增強參數', async () => {
    const first = await renderApp('/training/new', 'ra01');
    await first.user.click(await screen.findByRole('radio', { name: /影像分類/ }));
    await first.user.click(screen.getByRole('button', { name: '下一步：確認資料' }));
    await first.user.click(await screen.findByRole('button', { name: '下一步：確認並送出' }));
    const form = await screen.findByRole('form', { name: '確認並送出' });
    await first.user.click(within(form).getByRole('button', { name: '確認設定' }));
    await first.user.type(screen.getByLabelText('設定名稱'), '前處理');
    await first.user.type(within(form).getByLabelText('Label（以逗號分隔）'), 'a, b');
    await first.user.click(screen.getByRole('button', { name: '開始訓練' }));
    await waitFor(() => expect(screen.getByTestId('run-status')).toHaveTextContent('已完成'), { timeout: 10_000 });
    const facts = screen.getByText('這次訓練的資料與設定').closest('details') as HTMLElement;
    expect(within(facts).getByText('影像前處理（Resize）')).toBeInTheDocument();
    expect(within(facts).getByText('224×224（高×寬，像素）')).toBeInTheDocument();
    expect(within(facts).getByText(/^每張影像的增強份數 \d+.*旋轉角度範圍（度） .*水平翻轉 (是|否)、垂直翻轉 (是|否)$/)).toBeInTheDocument();
  });
});

describe('resizeText／augmentationText', () => {
  it('結構式回 null；影像列出全部 7 項', () => {
    const base = { kind: 'tabular_classification', split: { train: 0.6, validation: 0.2, test: 0.2 }, seed: 1, hyperparameters: {} } as never;
    expect(resizeText(base)).toBeNull();
    expect(augmentationText(base)).toBeNull();
    const img = { kind: 'image_classification', split: { train: 0.6, validation: 0.2, test: 0.2 }, seed: 1,
      image: { resize: [128, 96], labels: null }, augmentation: { rotation_range: 15, horizontal_flip: true },
      hyperparameters: { augmentation_copies: 2 } } as never;
    expect(resizeText(img)).toBe('128×96（高×寬，像素）');
    expect(augmentationText(img)).toBe('每張影像的增強份數 2、旋轉角度範圍（度） 15、寬度位移比例 0、長度位移比例 0、Shear 角度範圍（度） 0、Zoom 比例範圍 0、水平翻轉 是、垂直翻轉 否');
  });
});
