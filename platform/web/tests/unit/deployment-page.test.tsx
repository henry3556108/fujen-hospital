// 模型部署與推論服務 › 模型部署、下載（原 AI 模型部署，MSW 模擬）。TC-B06-05、TC-B06-06；權限。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import { trainingMock } from '../../src/mocks/training';
import { renderApp } from '../render';

const saved: string[] = [];
beforeEach(() => {
  saved.length = 0;
  // jsdom 沒有 Blob URL；下載只檢查存檔的檔名
  URL.createObjectURL = () => 'blob:mock';
  URL.revokeObjectURL = () => undefined;
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
    saved.push(this.download);
  });
});
afterEach(() => vi.restoreAllMocks());

describe('模型部署與推論服務：模型部署、下載（原 AI 模型部署）', () => {
  it('TC-B06-05 downloads a model three times without failure', async () => {
    const { user } = await renderApp('/models/101/download', 'pi01');
    const table = await screen.findByRole('region', { name: '下載模型檔' });
    for (let i = 0; i < 3; i += 1) {
      await user.click(within(table).getByRole('button', { name: '下載模型「diagnosis-rf-run1」' }));
      await waitFor(() => expect(saved).toHaveLength(i + 1));
    }
    expect(saved).toEqual(Array(3).fill('diagnosis-rf-run1.pkl'));
    expect(screen.getByText(/^已下載 diagnosis-rf-run1\.pkl（SHA-256：f{64}）$/)).toBeInTheDocument();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('TC-B06-06 shares with colleagues using a Chinese display name; the technical details are collapsed for IT staff', async () => {
    const { user } = await renderApp('/models/101/share', 'pi01');
    const form = await screen.findByRole('form', { name: '部署並設定權限' });
    const title = within(form).getByLabelText('顯示名稱（同事看到的名稱，可用中文）');
    await waitFor(() => expect(title).toHaveValue('diagnosis-rf'));
    expect(within(form).getByTestId('share-explain')).toHaveTextContent('點左側「模型部署與推論服務」，在模型清單找到「diagnosis-rf」');
    await user.clear(title);
    await user.type(title, '心臟科確診預測');
    await user.type(within(form).getByLabelText('授權帳號（以逗號分隔）'), 'md01, pi01');
    await user.click(within(form).getByRole('button', { name: '部署並設定權限' }));
    expect(await screen.findByText('已把「心臟科確診預測」授權給 md01、pi01。他們登入後點左側「模型部署與推論服務」，打開模型「心臟科確診預測」就能預測。')).toBeInTheDocument();
    expect(trainingMock().deployments[0]).toMatchObject({ name: 'model-101', title: '心臟科確診預測' });
    // 部署後說明文字與顯示名稱提示用實際部署的名稱，不是由模型名稱推得的預設值（walk B #14）
    await waitFor(() => expect(within(form).getByTestId('share-explain')).toHaveTextContent('在模型清單找到「心臟科確診預測」'));
    expect(within(form).getByLabelText('顯示名稱（同事看到的名稱，可用中文）')).toHaveAttribute('placeholder', '心臟科確診預測');

    const table = await screen.findByRole('table', { name: '已部署的模型' });
    const row = within(table).getByRole('row', { name: /心臟科確診預測/ });
    expect(row).toHaveTextContent('diagnosis-rf-run1');
    expect(row).toHaveTextContent('md01、pi01');
    expect(row).not.toHaveTextContent('/api/inference');
    const details = screen.getByTestId('it-details') as HTMLDetailsElement;
    expect(details.open).toBe(false);
    expect(within(details).getByText('給資訊人員：程式呼叫方式')).toBeInTheDocument();
    expect(within(details).getByRole('table', { name: '程式呼叫端點' })).toHaveTextContent('POST /api/inference/model-101/predict');
    expect(within(details).getByLabelText('「model-101」的呼叫範例')).toHaveTextContent('"rows"');
    expect(details).toHaveTextContent('403');

    // 不存在的帳號：顯示伺服器訊息，授權帳號不變
    await user.click(within(row).getByRole('button', { name: '修改授權帳號「心臟科確診預測」' }));
    // 修改授權帳號在滑出面板裡；錯誤顯示在儲存鈕旁
    const sheet = screen.getByRole('dialog', { name: '修改授權帳號「心臟科確診預測」' });
    const access = within(sheet).getByRole('form', { name: '修改授權帳號' });
    const input = within(access).getByLabelText(/授權帳號/);
    await user.clear(input);
    await user.type(input, 'md01, ghost');
    await user.click(within(access).getByRole('button', { name: '儲存授權帳號' }));
    expect(await within(access).findByRole('alert')).toHaveTextContent('帳號不存在：ghost');
    expect(trainingMock().deployments[0].allowed_users).toEqual(['md01', 'pi01']);

    await user.clear(input);
    await user.type(input, 'user01');
    await user.click(within(access).getByRole('button', { name: '儲存授權帳號' }));
    // 成功：關閉滑出面板，右上 Toast 顯示結果
    expect(await screen.findByRole('status')).toHaveTextContent(/^已更新「心臟科確診預測」的授權帳號：user01。注意：user01 不是本專案有推論權限的成員/);
    await waitFor(() => expect(screen.queryByRole('form', { name: '修改授權帳號' })).toBeNull());

    await user.click(within(table).getByRole('button', { name: '停止部署「心臟科確診預測」' }));
    await user.click(within(screen.getByRole('dialog', { name: '停止部署' })).getByRole('button', { name: '停止部署' }));
    expect(await screen.findByText(/^已停止部署「心臟科確診預測」/)).toBeInTheDocument();
    expect(await screen.findByText('還沒有部署任何模型。')).toBeInTheDocument();
    expect(trainingMock().deployments).toHaveLength(0);
  });

  it('sharing needs at least one colleague', async () => {
    const { user } = await renderApp('/models/101/share', 'pi01');
    const form = await screen.findByRole('form', { name: '部署並設定權限' });
    await user.click(within(form).getByRole('button', { name: '部署並設定權限' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('請填要授權的帳號');
  });

  it('a model trained can be shared and md01 finds it on 模型部署與推論服務 and predicts', async () => {
    const s = trainingMock();
    s.models.push({ id: 1001, run_id: 1, project_id: 1, name: '心臟科訓練-run1', kind: 'tabular_classification', format: 'pkl', sha256: 'a'.repeat(64),
      filename: 'run1.pkl', created_by: 'pi01', created_at: '2026-09-30T00:00:00Z',
      card: { target: 'diagnosis', features: ['age'], classes: ['0', '1'], inputs: [{ name: 'age', type: 'number', min: 20, max: 90 }] } });
    const first = await renderApp('/models/1/share', 'pi01');
    const form = await screen.findByRole('form', { name: '部署並設定權限' });
    await waitFor(() => expect(within(form).getByLabelText('顯示名稱（同事看到的名稱，可用中文）')).toHaveValue('心臟科訓練'));
    await first.user.type(within(form).getByLabelText('授權帳號（以逗號分隔）'), 'md01');
    await first.user.click(within(form).getByRole('button', { name: '部署並設定權限' }));
    await screen.findByText(/^已把「心臟科訓練」授權給 md01/);
    first.unmount();

    const second = await renderApp('/models', 'md01');
    const models = await screen.findByRole('table', { name: '模型清單' });
    const row = within(models).getByRole('row', { name: /心臟科訓練（模型名稱：心臟科訓練-run1）/ });
    expect(row).toHaveTextContent('pi01 已授權給你');
    await second.user.click(within(row).getByRole('link'));
    await second.user.click(await screen.findByRole('link', { name: '推論' }));
    await second.user.click(await screen.findByRole('button', { name: '多位病人一起預測' }));
    expect(await screen.findByTestId('table-summary', {}, { timeout: 10_000 })).toHaveTextContent(/^共 20 位/);
  });

  it('users with Prediction but no Training see the model but no share or download actions', async () => {
    const first = await renderApp('/models/101/share', 'vw01');
    expect(await screen.findByText(/部署模型、下載模型需要 Training 權限/)).toBeInTheDocument();
    expect(screen.queryByRole('form', { name: '部署並設定權限' })).toBeNull();
    expect(screen.queryByRole('table', { name: '已部署的模型' })).toBeNull();
    first.unmount();
    await renderApp('/models/101/download', 'vw01');
    expect(await screen.findByText(/下載模型檔需要 Training 權限/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^下載模型/ })).toBeNull();
  });
});

describe('修改授權帳號：滑出面板', () => {
  it('有修改時關閉面板要先確認；按「繼續編輯」留在面板', async () => {
    const { user } = await renderApp('/models/101/share', 'pi01');
    const form = await screen.findByRole('form', { name: '部署並設定權限' });
    await user.type(within(form).getByLabelText('授權帳號（以逗號分隔）'), 'md01');
    await user.click(within(form).getByRole('button', { name: '部署並設定權限' }));
    const table = await screen.findByRole('table', { name: '已部署的模型' });
    await user.click(within(table).getByRole('button', { name: '修改授權帳號「diagnosis-rf」' }));
    const sheet = screen.getByRole('dialog', { name: '修改授權帳號「diagnosis-rf」' });
    await user.type(within(sheet).getByLabelText(/」授權帳號（以逗號分隔）/), ', pi01');
    await user.click(within(sheet).getByRole('button', { name: '關閉' }));
    const ask = await screen.findByRole('dialog', { name: '還沒儲存，確定要關閉嗎？' });
    await user.click(within(ask).getByRole('button', { name: '繼續編輯' }));
    expect(screen.getByRole('form', { name: '修改授權帳號' })).toBeInTheDocument();
    await user.click(within(sheet).getByRole('button', { name: '儲存授權帳號' }));
    expect(await screen.findByText(/^已更新「diagnosis-rf」的授權帳號：md01、pi01。/)).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByRole('dialog', { name: '修改授權帳號「diagnosis-rf」' })).toBeNull());
  });
});

describe('招標七-8、七-9：開放給所有帳號、部署的推論紀錄', () => {
  it('開放給所有帳號：不填授權帳號也能部署，清單顯示「所有帳號（含之後新增的帳號）」，可改回授權清單', async () => {
    const { user } = await renderApp('/models/101/share', 'pi01');
    const form = await screen.findByRole('form', { name: '部署並設定權限' });
    await user.click(within(form).getByLabelText('開放給所有帳號'));
    expect(within(form).getByText(/包含之後才新增的帳號/)).toBeInTheDocument();
    await user.click(within(form).getByRole('button', { name: '部署並設定權限' }));
    expect(await screen.findByText(/^已把「diagnosis-rf」開放給所有帳號（含之後新增的帳號）/)).toBeInTheDocument();
    expect(trainingMock().deployments[0]).toMatchObject({ open_to_all: true, allowed_users: [] });
    const table = await screen.findByRole('table', { name: '已部署的模型' });
    const row = within(table).getByRole('row', { name: /diagnosis-rf/ });
    expect(row).toHaveTextContent('所有帳號（含之後新增的帳號）');
    // 上方「部署並設定權限」是下一個新部署的設定：部署完清空（未勾選），並說明已部署的設定看哪裡，避免誤會成已部署的狀態
    expect(within(form).getByLabelText('開放給所有帳號')).not.toBeChecked();
    expect(within(form).getByText(/這裡只設定這次要新增的部署/)).toBeInTheDocument();
    expect(within(form).getByText(/不必是本專案成員/)).toBeInTheDocument();

    await user.click(within(row).getByRole('button', { name: '修改授權帳號「diagnosis-rf」' }));
    const access = screen.getByRole('form', { name: '修改授權帳號' });
    const all = within(access).getByLabelText('開放給所有帳號');
    expect(all).toBeChecked();   // 修改表單帶入目前的設定
    expect(within(access).queryByText(/這裡只設定這次要新增的部署/)).toBeNull();
    await user.click(all);
    await user.type(within(access).getByLabelText(/授權帳號/), 'md01');
    await user.click(within(access).getByRole('button', { name: '儲存授權帳號' }));
    expect(await screen.findByText(/^已更新「diagnosis-rf」的授權帳號：md01。/)).toBeInTheDocument();
    expect(trainingMock().deployments[0]).toMatchObject({ open_to_all: false, allowed_users: ['md01'] });
  });

  it('呼叫範例同時列 curl（RESTful）與 grpcurl（gRPC），可下載 inference.proto', async () => {
    const { user } = await renderApp('/models/101/share', 'pi01');
    const form = await screen.findByRole('form', { name: '部署並設定權限' });
    await user.type(within(form).getByLabelText('授權帳號（以逗號分隔）'), 'md01');
    await user.click(within(form).getByRole('button', { name: '部署並設定權限' }));
    await screen.findByRole('table', { name: '已部署的模型' });
    const details = screen.getByTestId('it-details');
    expect(details).toHaveTextContent('aiplatform.inference.v1.Inference/Predict');
    expect(within(details).getByLabelText('「model-101」的呼叫範例')).toHaveTextContent('curl -X POST');
    const grpc = within(details).getByLabelText('「model-101」的 gRPC 呼叫範例');
    expect(grpc).toHaveTextContent('grpcurl -proto inference.proto');
    expect(grpc).toHaveTextContent('authorization: Bearer $TOKEN');
    expect(grpc).toHaveTextContent('"deployment":"model-101"');
    expect(grpc).toHaveTextContent('"rows"');
    await user.click(within(details).getByRole('button', { name: '下載 inference.proto' }));
    await waitFor(() => expect(saved).toEqual(['inference.proto']));
  });

  it('部署列的「推論紀錄」列出經這個部署端點的呼叫', async () => {
    const { user } = await renderApp('/models/101/share', 'pi01');
    const form = await screen.findByRole('form', { name: '部署並設定權限' });
    await user.type(within(form).getByLabelText('授權帳號（以逗號分隔）'), 'pi01');
    await user.click(within(form).getByRole('button', { name: '部署並設定權限' }));
    const table = await screen.findByRole('table', { name: '已部署的模型' });
    const row = within(table).getByRole('row', { name: /diagnosis-rf/ });

    await user.click(within(row).getByRole('button', { name: '推論紀錄「diagnosis-rf」' }));
    const panel = await screen.findByRole('region', { name: '「diagnosis-rf」的推論紀錄' });
    expect(await within(panel).findByText('這個部署還沒有被呼叫過。')).toBeInTheDocument();

    const call = screen.getByRole('form', { name: '線上推論測試' });
    await user.click(within(call).getByRole('button', { name: /^送出線上推論測試/ }));
    const success = await within(call).findByText(/^呼叫成功（推論紀錄 #\d+）。$/);
    const id = /#(\d+)/.exec(success.textContent ?? '')![1];

    // 線上推論測試成功後，推論紀錄自動重新載入（不用按「重新整理」）；紀錄在測試表單下面
    expect(call.compareDocumentPosition(panel) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    const records = await within(panel).findByRole('table', { name: '「diagnosis-rf」的推論紀錄清單' });
    const line = within(records).getByRole('row', { name: new RegExp(`#${id}`) });
    expect(line).toHaveTextContent('pi01');
    expect(line).toHaveTextContent('成功');
    await user.click(within(line).getByRole('button', { name: `下載 #${id}` }));
    await waitFor(() => expect(saved).toEqual([`inference-${id}.json`]));
  });
});
