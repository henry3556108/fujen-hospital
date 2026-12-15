// G3-19：訓練精靈的 Label 改成勾選（依標註資料集實際出現的類別、附筆數），可全選／全不選、一鍵取消標註很少的類別。
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { describe, expect, it } from 'vitest';
import { LabelPicker, labelChoices, rareLabels } from '../../src/pages/training/NewTrainingPage';

const organs = Object.fromEntries(['aorta', 'liver', 'spleen', 'kidney_left'].map((c, i) => [c, i + 1]));
const ds = {
  classes: [] as string[],
  current: { annotations: 640, studies: 20, by_class: { ...organs, tumor: 621, unused: 0 }, by_source: {}, drafts_excluded: 0 },
};

function Harness({ initial }: { initial: string }) {
  const [value, setValue] = useState(initial);
  return (
    <>
      <LabelPicker ds={ds} value={value} onChange={setValue} />
      <output data-testid="value">{value}</output>
    </>
  );
}

describe('labelChoices／rareLabels', () => {
  it('只列有標註的類別，依筆數多到少', () => {
    expect(labelChoices(ds).map((c) => c.name)).toEqual(['tumor', 'kidney_left', 'spleen', 'liver', 'aorta']);
  });
  it('有常見類別時，未達 10 筆的算少數類別；全部都少時不提示', () => {
    expect(rareLabels(labelChoices(ds))).toEqual(['kidney_left', 'spleen', 'liver', 'aorta']);
    expect(rareLabels([{ name: 'a', count: 3 }, { name: 'b', count: 2 }])).toEqual([]);
  });
  it('資料集有指定類別時照指定的順序', () => {
    expect(labelChoices({ ...ds, classes: ['liver', 'tumor'] }).map((c) => c.name)).toEqual(['liver', 'tumor']);
  });
});

describe('LabelPicker', () => {
  it('全不選後只勾 tumor；全選恢復全部', async () => {
    const user = userEvent.setup();
    render(<Harness initial="aorta, liver, spleen, kidney_left, tumor" />);
    const group = screen.getByRole('group', { name: 'Label 清單' });
    expect(within(group).getByLabelText('tumor（621 筆）')).toBeChecked();
    await user.click(screen.getByRole('button', { name: '全不選' }));
    expect(screen.getByTestId('value')).toHaveTextContent(/^$/);
    await user.click(within(group).getByLabelText('tumor（621 筆）'));
    expect(screen.getByTestId('value')).toHaveTextContent(/^tumor$/);
    await user.click(screen.getByRole('button', { name: '全選' }));
    expect(screen.getByTestId('value')).toHaveTextContent('tumor, kidney_left, spleen, liver, aorta');
  });

  it('一鍵取消標註很少的類別，只剩 tumor', async () => {
    const user = userEvent.setup();
    render(<Harness initial="aorta, liver, spleen, kidney_left, tumor" />);
    expect(screen.getByText(/4 類標註不到 10 筆/)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: '只保留 10 筆以上的類別' }));
    expect(screen.getByTestId('value')).toHaveTextContent(/^tumor$/);
    expect(screen.getByRole('button', { name: '只保留 10 筆以上的類別' })).toBeDisabled();
    expect(screen.getByRole('group', { name: /要訓練的 Label（已選 1／5 類）/ })).toBeInTheDocument();
  });
});
