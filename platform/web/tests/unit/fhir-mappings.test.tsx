// 招標十一-3：對應規則的自訂、編輯、刪除（內建規則唯讀可複製），以及資料交換的處理筆數／耗時／吞吐量。
import { describe, expect, it } from 'vitest';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { renderApp } from '../render';
import { durationText, rateText, throughputSummary } from '../../src/pages/fhir/SourcesPage';
import type { FhirRun } from '../../src/pages/fhir/types';

const mappingTable = () => screen.findByRole('table', { name: '對應規則列表' });
const setRules = (text: string) => fireEvent.change(screen.getByLabelText('規則內容（JSON）'), { target: { value: text } });

describe('對應規則：自訂、編輯、刪除', () => {
  it('新增自訂規則：檢查格式、儲存，列表顯示「自訂」；再編輯與刪除', async () => {
    const { user } = await renderApp('/fhir/sources');
    await mappingTable();
    await user.click(screen.getByRole('button', { name: '新增自訂規則' }));
    const form = screen.getByRole('form', { name: '新增自訂規則' });
    await user.type(within(form).getByLabelText('規則名稱（必填）'), '病人-自訂');
    await user.selectOptions(within(form).getByLabelText('適用來源類型'), 'csv');
    fireEvent.change(within(form).getByLabelText(/^試算資料/), { target: { value: '[{"patient_id": "SYN-1"}]' } });
    await user.click(within(form).getByRole('button', { name: '檢查格式' }));
    const ok = await within(form).findByRole('list', { name: '檢查結果' });
    expect(ok).toHaveTextContent('規則格式正確。');
    expect(ok).toHaveTextContent('試算 1 筆：1 筆可轉換、0 筆不合格。');
    await user.click(within(form).getByRole('button', { name: '儲存規則' }));
    expect(await screen.findByText('已新增對應規則「病人-自訂」')).toBeInTheDocument();
    const row = within(await mappingTable()).getByRole('row', { name: /病人-自訂/ });
    expect(row).toHaveTextContent('自訂');
    expect(row).toHaveTextContent('CSV');
    expect(row).toHaveTextContent('Patient');

    await user.click(within(row).getByRole('button', { name: '編輯 病人-自訂' }));
    const edit = screen.getByRole('form', { name: '編輯對應規則「病人-自訂」' });
    expect(within(edit).getByLabelText('適用來源類型')).toBeDisabled();
    setRules('{"resources": [{"resourceType": "Encounter", "key": {"system": "urn:x", "from": "id"}, "fields": []}]}');
    await user.click(within(edit).getByRole('button', { name: '儲存規則' }));
    expect(await screen.findByText('已儲存對應規則「病人-自訂」')).toBeInTheDocument();
    await waitFor(() => expect(within(screen.getByRole('table', { name: '對應規則列表' })).getByRole('row', { name: /病人-自訂/ })).toHaveTextContent('Encounter'));

    await user.click(within(screen.getByRole('table', { name: '對應規則列表' })).getByRole('button', { name: '刪除 病人-自訂' }));
    const dialog = screen.getByRole('dialog', { name: '刪除對應規則' });
    await user.click(within(dialog).getByRole('button', { name: '確認刪除' }));
    expect(await screen.findByText('已刪除對應規則「病人-自訂」')).toBeInTheDocument();
    expect(within(screen.getByRole('table', { name: '對應規則列表' })).queryByRole('row', { name: /病人-自訂/ })).toBeNull();
  });

  it('內建規則的按鈕叫「移除」：只從專案拿掉，之後可再加入', async () => {
    const { user } = await renderApp('/fhir/sources');
    await mappingTable();
    await screen.findByRole('option', { name: /csv-encounter/ });
    await user.selectOptions(screen.getByLabelText('內建規則'), 'csv-encounter');
    await user.click(screen.getByRole('button', { name: '加入' }));
    await screen.findByText('已加入對應規則「csv-encounter」');
    const row = within(await mappingTable()).getByRole('row', { name: /csv-encounter/ });
    expect(within(row).queryByRole('button', { name: '刪除 csv-encounter' })).toBeNull();
    await user.click(within(row).getByRole('button', { name: '移除 csv-encounter' }));
    const dialog = screen.getByRole('dialog', { name: '從專案移除內建規則' });
    expect(dialog).toHaveTextContent('內建規則本身不會被刪掉');
    await user.click(within(dialog).getByRole('button', { name: '確認移除' }));
    expect(await screen.findByText('已從專案移除內建規則「csv-encounter」')).toBeInTheDocument();
  });

  it('格式錯誤：JSON 不合法、或規則結構不對，都列出原因且不儲存', async () => {
    const { user } = await renderApp('/fhir/sources');
    await mappingTable();
    await user.click(screen.getByRole('button', { name: '新增自訂規則' }));
    const form = screen.getByRole('form', { name: '新增自訂規則' });
    await user.type(within(form).getByLabelText('規則名稱（必填）'), 'bad');
    setRules('{"resources": [');
    await user.click(within(form).getByRole('button', { name: '檢查格式' }));
    expect(await within(form).findByRole('list', { name: '檢查結果' })).toHaveTextContent('規則內容不是合法的 JSON');
    setRules('{"resources": [{"resourceType": "Medication", "fields": []}]}');
    await user.click(within(form).getByRole('button', { name: '儲存規則' }));
    const result = await within(form).findByRole('list', { name: '檢查結果' });
    expect(result).toHaveTextContent('resources[0].resourceType 必須是 Patient、Encounter、Observation 之一');
    expect(result).toHaveTextContent('resources[0].key 需要 system');
    expect(within(await mappingTable()).queryByRole('row', { name: /^bad/ })).toBeNull();
  });

  it('內建規則唯讀：只能檢視、複製成自訂規則後修改', async () => {
    const { user } = await renderApp('/fhir/sources');
    await mappingTable();
    await within(screen.getByLabelText('內建規則')).findByRole('option', { name: /^hl7v2-adt/ });
    await user.selectOptions(screen.getByLabelText('內建規則'), 'hl7v2-adt');
    await user.click(screen.getByRole('button', { name: '加入' }));
    await screen.findByText('已加入對應規則「hl7v2-adt」');
    const row = within(await mappingTable()).getByRole('row', { name: /hl7v2-adt/ });
    expect(row).toHaveTextContent('內建');
    expect(within(row).queryByRole('button', { name: /^編輯/ })).toBeNull();
    await user.click(within(row).getByRole('button', { name: '檢視 hl7v2-adt' }));
    const view = screen.getByRole('form', { name: '檢視內建規則「hl7v2-adt」' });
    expect(within(view).getByLabelText('規則內容（JSON）')).toHaveAttribute('readonly');
    expect(within(view).queryByRole('button', { name: '儲存規則' })).toBeNull();
    await user.click(within(view).getByRole('button', { name: '複製為自訂規則' }));
    const copy = screen.getByRole('form', { name: '新增自訂規則' });
    expect(within(copy).getByLabelText('規則名稱（必填）')).toHaveValue('hl7v2-adt-自訂');
    expect(within(copy).getByLabelText('適用來源類型')).toHaveValue('hl7v2');
    expect((within(copy).getByLabelText('規則內容（JSON）') as HTMLTextAreaElement).value).toContain('urn:ai-platform:visit');
    await user.click(within(copy).getByRole('button', { name: '儲存規則' }));
    expect(await screen.findByText('已新增對應規則「hl7v2-adt-自訂」')).toBeInTheDocument();
    expect(within(await mappingTable()).getByRole('row', { name: /hl7v2-adt-自訂/ })).toHaveTextContent('自訂');

    // 從「內建規則」選單直接複製
    await user.selectOptions(screen.getByLabelText('內建規則'), 'sql-patient');
    await user.click(screen.getByRole('button', { name: '複製為自訂規則' }));
    expect(within(screen.getByRole('form', { name: '新增自訂規則' })).getByLabelText('規則名稱（必填）')).toHaveValue('sql-patient-自訂');
  });
});

describe('資料交換通道：處理筆數、耗時、吞吐量', () => {
  it('執行後「轉換結果」與「執行紀錄」顯示耗時與吞吐量', async () => {
    const { user } = await renderApp('/fhir/sources');
    await user.click(await screen.findByRole('button', { name: '＋ 新增來源' }));
    await user.type(await screen.findByLabelText('來源名稱（必填）'), 'enc');
    await user.type(screen.getByLabelText('內容'), 'encounter_id');
    await user.click(screen.getByRole('button', { name: '新增來源' }));
    await screen.findByText('已新增來源「enc」');
    await user.selectOptions(screen.getByLabelText('內建規則'), 'csv-encounter');
    await user.click(screen.getByRole('button', { name: '加入' }));
    await screen.findByText('已加入對應規則「csv-encounter」');
    const form = screen.getByRole('form', { name: '執行轉換' });
    await user.selectOptions(within(form).getByLabelText('來源'), 'enc');
    await user.selectOptions(within(form).getByLabelText('對應規則'), 'csv-encounter');
    await user.click(within(form).getByRole('button', { name: '執行轉換' }));
    const box = await screen.findByLabelText('處理筆數與吞吐量');
    expect(box).toHaveTextContent('處理筆數20 筆');
    expect(box).toHaveTextContent('耗時250 毫秒');
    expect(box).toHaveTextContent('吞吐量80 筆／秒');
    expect(screen.getByText('讀取來源 10 毫秒、對應與驗證 40 毫秒、整批寫入 FHIR 200 毫秒')).toBeInTheDocument();
    expect(screen.getByText(/一個 FHIR Transaction Bundle 整批寫入/)).toBeInTheDocument();
    const runs = screen.getByRole('table', { name: '執行紀錄' });
    await waitFor(() => expect(within(runs).getAllByRole('row')[1]).toHaveTextContent('250 毫秒80 筆／秒'));
    expect(screen.getByLabelText('資料交換通道效能')).toHaveTextContent('最近 1 次成功執行：共處理 20 筆、寫入 20 個資源');
  });

  it('格式與合計', () => {
    expect(durationText(null)).toBe('—');
    expect(durationText(12.4)).toBe('12 毫秒');
    expect(durationText(2345)).toBe('2.35 秒');
    expect(rateText(12345.6)).toBe('12,346 筆／秒');
    expect(rateText(null)).toBe('—');
    const run = (status: FhirRun['status'], records: number, ms: number | null, rps: number | null) =>
      ({ status, records_read: records, duration_ms: ms, records_per_second: rps, resources_total: records }) as FhirRun;
    expect(throughputSummary([run('succeeded', 1000, 500, 2000), run('succeeded', 3000, 500, 6000), run('rejected', 50, 10, 5000), run('succeeded', 0, null, null)])).toEqual({
      runs: 2,
      records: 4000,
      resources: 4000,
      ms: 1000,
      average: 4000,
      peak: 6000,
    });
  });
});
