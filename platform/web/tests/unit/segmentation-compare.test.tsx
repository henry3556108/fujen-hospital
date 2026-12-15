// G3-22：影像分割結果頁的「預測與標註比較」並排圖。
import { describe, expect, it } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import { SegmentationExamples } from '../../src/pages/training/ResultView';

const PNG = 'iVBORw0KGgo=';

describe('SegmentationExamples', () => {
  it('每張切片並排原圖、醫師標註、模型預測與 Dice', () => {
    render(
      <SegmentationExamples
        labels={['tumor']}
        colors={['#e63946']}
        examples={[
          { id: 'a#40', group: 'SYN-42-1004', dice: 0.812, image: PNG, truth: PNG, predicted: PNG },
          { id: 'b#12', group: 'SYN-42-1009', dice: null, image: PNG, truth: PNG, predicted: PNG },
        ]}
      />,
    );
    const region = screen.getByRole('region', { name: '預測與標註比較' });
    const row = within(region).getByRole('listitem', { name: 'SYN-42-1004 的切片比較' });
    expect(row).toHaveTextContent('Dice 0.81');
    for (const title of ['原圖', '醫師標註', '模型預測']) {
      expect(within(row).getByRole('img', { name: `SYN-42-1004 ${title}` })).toHaveAttribute('src', `data:image/png;base64,${PNG}`);
    }
    expect(within(region).getByRole('listitem', { name: 'SYN-42-1009 的切片比較' })).toHaveTextContent('Dice —');
    expect(within(region).getByRole('list', { name: '類別顏色' })).toHaveTextContent('tumor');
  });

  it('舊版訓練沒有比較圖、測試資料沒有標註切片時各有說明', () => {
    const { unmount } = render(<SegmentationExamples examples={null} />);
    expect(screen.getByRole('region', { name: '預測與標註比較' })).toHaveTextContent('舊版訓練不會產生');
    unmount();
    render(<SegmentationExamples examples={[]} />);
    expect(screen.getByRole('region', { name: '預測與標註比較' })).toHaveTextContent('沒有含標註範圍的切片');
  });
});
