// G1-14：FHIR Resource 頁「匯出成結構式資料集」：右側滑出面板填名稱 → 成功用 Toast，並連到結構式資料。
import { describe, expect, it } from 'vitest';
import { screen, within } from '@testing-library/react';
import { renderApp } from '../render';

describe('FHIR → 結構式資料集', () => {
  it('匯出後顯示病人數與欄位數', async () => {
    const { user } = await renderApp('/fhir/resources');
    await user.click(await screen.findByRole('button', { name: '匯出成結構式資料集' }));
    const form = await screen.findByRole('form', { name: '匯出成結構式資料集' });
    const name = within(form).getByLabelText('資料集名稱（必填）');
    expect((name as HTMLInputElement).value).toMatch(/^FHIR 病人與檢驗 \d{4}-\d{2}-\d{2}$/);
    await user.clear(name);
    await user.type(name, '肝癌 FHIR 匯出');
    await user.click(within(form).getByRole('button', { name: '開始匯出' }));
    expect(await screen.findByText(/已建立結構式資料集「肝癌 FHIR 匯出」：\d+ 位病人、\d+ 個欄位/)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: '到結構式資料查看' })).toHaveAttribute('href', '/data/tabular');
  });
});
