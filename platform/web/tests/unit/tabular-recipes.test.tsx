import '../upload-env';
import { describe, expect, it } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { server } from '../../src/mocks/server';
import { renderApp } from '../render';

async function addMeanImpute(user: Awaited<ReturnType<typeof renderApp>>['user']) {
  const form = await screen.findByRole('form', { name: '加入前處理步驟' });
  await user.selectOptions(within(form).getByLabelText('類別'), within(form).getByRole('option', { name: /^缺值處理/ }));
  await user.selectOptions(within(form).getByLabelText('方法'), '平均數補值');
  await user.click(within(form).getByRole('checkbox', { name: 'glucose' }));
  await user.click(within(form).getByRole('button', { name: '加入步驟' }));
}

describe('前處理範本（Recipe）', () => {
  it('存成範本 twice makes version 2; 套用範本 with an older version puts its steps back', async () => {
    const { user } = await renderApp('/data/tabular/2/prepare', 'ra01');
    await addMeanImpute(user);
    const save = screen.getByRole('group', { name: '存成範本' });
    await user.type(within(save).getByLabelText('範本名稱'), '血糖補值');
    await user.click(within(save).getByRole('button', { name: '存成範本' }));
    expect(await screen.findByText('已存成範本「血糖補值」第 1 版（1 個步驟）。')).toBeInTheDocument();

    expect(within(save).getByTestId('recipe-new-version')).toHaveTextContent('會存成第 2 版');
    await user.click(within(save).getByRole('button', { name: '存成範本' }));
    expect(await screen.findByText('已存成範本「血糖補值」第 2 版（1 個步驟）。')).toBeInTheDocument();

    const apply = screen.getByRole('group', { name: '套用範本' });
    await waitFor(() => expect(within(apply).getByLabelText('範本')).toHaveValue('血糖補值'));
    const versions = within(apply).getByLabelText('版本');
    expect(within(versions).getAllByRole('option').map((o) => o.textContent)).toEqual([
      expect.stringMatching(/^第 2 版/), expect.stringMatching(/^第 1 版/)]);
    await user.selectOptions(versions, within(versions).getAllByRole('option')[1]);
    expect(within(apply).getByTestId('recipe-detail')).toHaveTextContent('glucose');

    // 先清掉步驟，再用範本放回來
    const list = screen.getByRole('list', { name: '已加入的步驟' });
    await user.click(within(list).getByRole('button', { name: /刪除第 1 步|移除第 1 步/ }));
    await user.click(within(apply).getByRole('button', { name: '套用範本' }));
    const applied = await screen.findByText(/^已套用範本「血糖補值」第 1 版：1 個步驟已放進前處理步驟/);
    // 提示要按的按鈕名稱與頁面上的按鈕一致
    expect(applied).toHaveTextContent('請按「儲存前處理步驟」');
    expect(screen.getByRole('button', { name: '儲存前處理步驟' })).toBeInTheDocument();
    expect(within(screen.getByRole('list', { name: '已加入的步驟' })).getByText(/^平均數補值：glucose/)).toBeInTheDocument();
  });

  it('shows the missing columns when a recipe does not fit this dataset', async () => {
    server.use(http.post('*/api/projects/:pid/tabular/recipes/:rid/apply', () => HttpResponse.json(
      { detail: { code: 'recipe_columns_missing', message: '資料集「lung-clinical」缺少範本「血糖補值」（第 1 版）需要的欄位：hba1c', detail: { columns: ['hba1c'] } } },
      { status: 422 })));
    const { user } = await renderApp('/data/tabular/2/prepare', 'ra01');
    await addMeanImpute(user);
    const save = screen.getByRole('group', { name: '存成範本' });
    await user.type(within(save).getByLabelText('範本名稱'), '血糖補值');
    await user.click(within(save).getByRole('button', { name: '存成範本' }));
    const apply = await screen.findByRole('group', { name: '套用範本' });
    await waitFor(() => expect(within(apply).getByLabelText('範本')).toHaveValue('血糖補值'));
    await user.click(within(apply).getByRole('button', { name: '套用範本' }));
    expect(await screen.findByText(/缺少範本「血糖補值」（第 1 版）需要的欄位：hba1c/)).toBeInTheDocument();
  });

  it('a viewer sees recipes but cannot save, apply or delete them', async () => {
    const first = await renderApp('/data/tabular/2/prepare', 'ra01');
    await addMeanImpute(first.user);
    const save = screen.getByRole('group', { name: '存成範本' });
    await first.user.type(within(save).getByLabelText('範本名稱'), '血糖補值');
    await first.user.click(within(save).getByRole('button', { name: '存成範本' }));
    await screen.findByText(/^已存成範本/);
    first.unmount();

    const { user } = await renderApp('/data/tabular/2/prepare', 'vw01');
    const apply = await screen.findByRole('group', { name: '套用範本' });
    expect(screen.queryByRole('group', { name: '存成範本' })).toBeNull();
    await user.selectOptions(within(apply).getByLabelText('範本'), '血糖補值');
    expect(await within(apply).findByText(/只能查看範本/)).toBeInTheDocument();
    expect(within(apply).queryByRole('button', { name: '套用範本' })).toBeNull();
    expect(within(apply).queryByRole('button', { name: '刪除這個版本' })).toBeNull();
  });
});
