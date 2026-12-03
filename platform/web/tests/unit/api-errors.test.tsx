// 有回應的錯誤一律顯示後端 detail（walk B #6：503「無法連到模型來源」；walk C M2：422 的 errors 物件變成 [object Object]）。
import { describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { ApiError, apiErrorFromResponse, createApiClient, toApiError } from '../../src/api/client';
import { ApiErrorAlert } from '../../src/components/Alert';
import { server } from '../../src/mocks/server';

const BASE = 'http://api.test';
const api = createApiClient({ base: BASE, getToken: async () => 'test-token:admin01', onUnauthorized: () => {} });

async function caught(p: Promise<unknown>): Promise<ApiError> {
  try {
    await p;
  } catch (e) {
    if (e instanceof ApiError) return e;
    throw e;
  }
  throw new Error('expected ApiError');
}

describe('API 錯誤顯示後端訊息', () => {
  it('503 字串 detail：顯示後端訊息，不是「無法連線到伺服器」', async () => {
    server.use(http.post(`${BASE}/api/p`, () => HttpResponse.json({ detail: '無法連到模型來源' }, { status: 503 })));
    const err = await caught(api.post('/api/p', {}));
    expect(err.status).toBe(503);
    expect(err.message).toBe('無法連到模型來源');
    render(<ApiErrorAlert error={err} />);
    expect(screen.getByRole('alert')).toHaveTextContent('服務暫時無法使用：無法連到模型來源');
    expect(screen.getByRole('alert')).not.toHaveTextContent('無法連線到伺服器');
  });

  it('422 {message, errors:[{field, message}]}：顯示文字，不是 [object Object]', async () => {
    server.use(
      http.post(`${BASE}/api/routes`, () =>
        HttpResponse.json(
          { detail: { code: 'invalid', message: '相同來源與傳送端的對應已存在',
                      errors: [{ field: 'source_host', message: '相同來源與傳送端的對應已存在' }] } },
          { status: 422 },
        ),
      ),
    );
    const err = await caught(api.post('/api/routes', {}));
    expect(err.message).toBe('相同來源與傳送端的對應已存在');
    expect(err.fieldErrors).toEqual([{ field: 'source_host', message: '相同來源與傳送端的對應已存在' }]);
    render(<ApiErrorAlert error={err} />);
    const alert = screen.getByRole('alert');
    expect(alert).toHaveTextContent('資料驗證失敗：相同來源與傳送端的對應已存在');
    expect(alert).not.toHaveTextContent('[object Object]');
  });

  it('422 字串 detail 與字串陣列都能顯示', () => {
    expect(toApiError(422, { detail: '名稱重複' }).message).toBe('名稱重複');
    const list = toApiError(422, { detail: ['第一列格式錯誤', '第二列缺欄位'] });
    expect(list.message).toBe('資料驗證失敗：第一列格式錯誤；第二列缺欄位');
    expect(list.fieldErrors.map((f) => f.message)).toEqual(['第一列格式錯誤', '第二列缺欄位']);
  });

  it('422 FastAPI 欄位清單照舊加上欄位名稱', () => {
    const e = toApiError(422, { detail: [{ loc: ['body', 'name'], msg: 'x', type: 'missing' }] });
    expect(e.message).toBe('資料驗證失敗：專案名稱：不可空白');
  });

  it('沒有 detail（Gateway 回 HTML）時用狀態碼的說明', async () => {
    const res = new Response('<html>504 Gateway Time-out</html>', { status: 504 });
    const err = await apiErrorFromResponse(res);
    expect(err.status).toBe(504);
    expect(err.message).toBe('伺服器處理逾時（HTTP 504），請稍後再試');
  });

  it('fetch 自訂路徑（上傳、下載）也用同一套', async () => {
    const res = new Response(JSON.stringify({ detail: { message: '檔案太大', errors: [{ field: 'file', message: '超過 50 MB' }] } }), { status: 413 });
    const err = await apiErrorFromResponse(res);
    expect(err.message).toBe('檔案太大');
    expect(err.fieldErrors[0].message).toBe('超過 50 MB');
  });
});
