// 呼叫 Gateway /api/* 的 fetch 包裝。錯誤形狀依 platform/api：
//   401 {"detail": str}；403 {"detail": str} 或 {"detail": {"code","permission","message"}}；
//   404/409/503 {"detail": str}；422 FastAPI 驗證 {"detail": [{loc, msg, type}, ...]}，或自訂
//   {"detail": {"message", "errors": [{field, message}]}}。

export interface FieldError {
  field: string;
  message: string;
}

export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly fieldErrors: FieldError[] = [],
    readonly code?: string,
    readonly permission?: string,
    /** 回應本文的 detail 原樣（物件時才有）：GPU 容量拒絕 {code,title,reason,action,technical}、設定衝突 {affected} 等 */
    readonly detail?: unknown,
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

const FIELD_LABELS: Record<string, string> = {
  name: '專案名稱',
  description: '說明',
  gpu_group: 'GPU 群組',
  username: '帳號',
  password: '密碼',
  new_password: '新密碼',
  account_type: '帳號類型',
  role: '角色',
  permissions: '權限',
  time_slice_replicas: '時間片份數',
  job_timeout_minutes: '工作時限（分鐘）',
  duration_seconds: '執行秒數',
  memory_mb: '記憶體（MB）',
  gpu_count: 'GPU 數量',
  vram_mib: 'VRAM 需求（MiB）',
  driver_reserve_mib: '驅動保留（MiB）',
  safety_margin_pct: '安全緩衝比例（%）',
  max_concurrent_shared: '共享池同時執行數',
  blocks: '區塊',
  pool: 'GPU 池',
  mode: '模式',
  accession_numbers: 'Accession Number 清單',
  study_instance_uid: 'Study Instance UID',
};

function validationMessage(type: string | undefined, msg: string | undefined): string {
  if (type === 'string_too_short' || type === 'missing') return '不可空白';
  if (type === 'enum' || type === 'literal_error') return '值不在允許清單中';
  if (type === 'greater_than_equal' || type === 'less_than_equal') return '數值超出允許範圍';
  if (type === 'int_parsing' || type === 'int_type') return '必須是整數';
  // 後端自訂的說明（pydantic field_validator 的 ValueError）：去掉英文前綴
  if (type === 'value_error' && msg) return msg.replace(/^Value error, /, '');
  return msg ?? '格式不正確';
}

interface ValidationItem {
  loc?: (string | number)[];
  msg?: string;
  type?: string;
}

/** 錯誤清單的一項：字串、{field, message}、FastAPI 的 {loc, msg, type} 都轉成 FieldError（不會變成 [object Object]）。 */
function toFieldError(item: unknown): FieldError {
  if (typeof item === 'string') return { field: '', message: item };
  if (item && typeof item === 'object') {
    const o = item as ValidationItem & { field?: unknown; message?: unknown };
    if (typeof o.message === 'string') return { field: typeof o.field === 'string' ? o.field : '', message: o.message };
    if (Array.isArray(o.loc) || typeof o.msg === 'string' || typeof o.type === 'string') {
      const loc = (o.loc ?? []).filter((x) => x !== 'body');
      const field = String(loc[0] ?? '');
      const label = FIELD_LABELS[field] ?? field;
      const text = validationMessage(o.type, o.msg);
      return { field, message: label ? `${label}：${text}` : text };
    }
    return { field: '', message: JSON.stringify(item) };
  }
  return { field: '', message: String(item) };
}

const FALLBACK_MESSAGES: Record<number, string> = {
  401: '登入已失效，請重新登入',
  403: '你沒有執行此操作的權限',
  404: '找不到資料',
  409: '資料衝突',
  422: '資料驗證失敗',
  502: '伺服器暫時無法回應（HTTP 502），請稍後再試',
  503: '服務暫時無法使用（HTTP 503），請稍後再試',
  504: '伺服器處理逾時（HTTP 504），請稍後再試',
};

/**
 * 把有回應的錯誤（任何狀態碼）轉成 ApiError，一律優先顯示後端的 detail：
 * 字串、{message, errors|problems}、422 的欄位清單（陣列）都支援；沒有 detail（例如 Gateway 回的 HTML）才用預設訊息。
 */
export function toApiError(status: number, body: unknown): ApiError {
  const detail = (body as { detail?: unknown } | null)?.detail;
  if (Array.isArray(detail)) {
    const fieldErrors = detail.map(toFieldError);
    const prefix = status === 422 ? '資料驗證失敗：' : '';
    return new ApiError(status, `${prefix}${fieldErrors.map((f) => f.message).join('；')}`, fieldErrors);
  }
  // GPU 容量拒絕（送出工作時 VRAM 或張數超過上限）：{"code","title","reason","action","technical"}
  if (detail && typeof detail === 'object' && !Array.isArray(detail) && 'title' in detail && 'code' in detail && !('message' in detail)) {
    const d = detail as { code: unknown; title: unknown; reason?: unknown };
    const text = [d.title, d.reason].filter((x) => typeof x === 'string' && x).join('：');
    return new ApiError(status, text || FALLBACK_MESSAGES[status] || `伺服器錯誤（HTTP ${status}）`, [], String(d.code), undefined, detail);
  }
  // 設定衝突（GPU 容量設定會讓排隊中的工作超過上限）：{"affected": [...]}，可能放在 detail 裡或直接在本文
  const affectedHolder = detail && typeof detail === 'object' && !Array.isArray(detail) && 'affected' in detail ? detail
    : body && typeof body === 'object' && 'affected' in body ? body : null;
  if (affectedHolder && !(typeof detail === 'object' && detail && 'message' in detail)) {
    const msg = typeof detail === 'string' && detail ? detail : FALLBACK_MESSAGES[status] ?? `伺服器錯誤（HTTP ${status}）`;
    return new ApiError(status, msg, [], 'affected', undefined, affectedHolder);
  }
  if (detail && typeof detail === 'object' && 'message' in detail) {
    const d = detail as { code?: string; permission?: string; message: unknown; errors?: unknown; problems?: unknown };
    // 一次列出全部錯誤的回應（例如各階段處理程式碼不符合框架）：{"message", "errors": [str | {field, message}, ...]}；
    // FHIR 對應規則格式錯誤：{"message", "problems": [str, ...]}
    const items = Array.isArray(d.errors) ? d.errors : Array.isArray(d.problems) ? d.problems : [];
    return new ApiError(status, String(d.message), items.map(toFieldError), d.code, d.permission, detail);
  }
  if (typeof detail === 'string' && detail) return new ApiError(status, detail);
  return new ApiError(status, FALLBACK_MESSAGES[status] ?? `伺服器錯誤（HTTP ${status}）`);
}

/** 讀取 fetch 回應的錯誤本文（非 JSON 時視為沒有 detail）。 */
export async function apiErrorFromResponse(res: Response): Promise<ApiError> {
  const text = await res.text().catch(() => '');
  let data: unknown = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = null;
  }
  return toApiError(res.status, data);
}

export interface ApiClientOptions {
  /** Gateway 位址，例如 http://localhost:9080；空字串表示同源 */
  base: string;
  getToken: () => Promise<string | null>;
  /** 收到 401 時呼叫（清除登入狀態並回登入頁） */
  onUnauthorized: () => void;
}

export interface ApiClient {
  get<T>(path: string): Promise<T>;
  post<T>(path: string, body?: unknown): Promise<T>;
  patch<T>(path: string, body?: unknown): Promise<T>;
  put<T>(path: string, body?: unknown): Promise<T>;
  delete<T = void>(path: string): Promise<T>;
  /** multipart/form-data 上傳（檔案）；Content-Type 由瀏覽器帶 boundary。 */
  postForm<T>(path: string, form: FormData): Promise<T>;
}

/** 組查詢字串：略過 undefined／null／空字串；陣列展開成重複參數。 */
/**
 * 下載回應 Content-Disposition 的檔名：優先用 RFC 5987 的 filename*=UTF-8''…（保留中文），
 * 沒有才用 filename="…"（只含英數字的備用名稱），兩者都沒有時用 fallback。
 */
export function filenameFromDisposition(header: string | null | undefined, fallback: string): string {
  const value = header ?? '';
  const star = /filename\*\s*=\s*([^']*)'[^']*'([^;]+)/i.exec(value);
  if (star) {
    try {
      const name = decodeURIComponent(star[2].trim().replace(/^"|"$/g, ''));
      if (name) return name;
    } catch {
      // 編碼不正確：改用備用名稱
    }
  }
  const plain = /filename\s*=\s*"([^"]+)"/i.exec(value) ?? /filename\s*=\s*([^;\s]+)/i.exec(value);
  return plain?.[1] ?? fallback;
}

export function withQuery(path: string, params: Record<string, string | number | string[] | null | undefined>): string {
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined || v === null || v === '') continue;
    if (Array.isArray(v)) v.forEach((x) => q.append(k, x));
    else q.append(k, String(v));
  }
  const text = q.toString();
  return text ? `${path}?${text}` : path;
}

/** 讀取資料（GET）時連不上伺服器 */
export const OFFLINE_MESSAGE = '無法連線到伺服器，請確認網路或稍後再試';
/** 送出操作（POST／PUT／PATCH／DELETE）時沒收到回應：請求可能已到伺服器，不能直接當成失敗 */
export const INTERRUPTED_MESSAGE =
  '連線中斷或無法連線到伺服器：如果剛才已經送出，伺服器可能仍在處理，請重新整理頁面確認結果，再決定是否重做。';

/** fetch 沒收到回應時的錯誤：讀取＝連線失敗；送出操作＝連線中斷（code 'interrupted'，結果未知）。 */
export function networkError(method = 'GET'): ApiError {
  return method.toUpperCase() === 'GET' ? new ApiError(0, OFFLINE_MESSAGE) : new ApiError(0, INTERRUPTED_MESSAGE, [], 'interrupted');
}

/**
 * 送出的請求沒有拿到伺服器的結果：瀏覽器中斷（fetch 失敗、狀態 0）、閘道記錄的用戶端關閉（499）或閘道逾時（504）。
 * 這些情況伺服器可能已經完成或仍在處理，畫面要重新讀取結果，不能直接說失敗。
 */
export function isInterrupted(err: unknown): err is ApiError {
  return err instanceof ApiError && (err.status === 0 || err.status === 499 || err.status === 504);
}

export function createApiClient(opts: ApiClientOptions): ApiClient {
  async function request<T>(method: string, path: string, body?: unknown): Promise<T> {
    const url = new URL(path, opts.base || window.location.origin);
    const headers: Record<string, string> = { Accept: 'application/json' };
    const token = await opts.getToken();
    if (token) headers.Authorization = `Bearer ${token}`;
    const isForm = typeof FormData !== 'undefined' && body instanceof FormData;
    if (body !== undefined && !isForm) headers['Content-Type'] = 'application/json';
    let res: Response;
    try {
      res = await fetch(url, {
        method,
        headers,
        body: body === undefined ? undefined : isForm ? (body as FormData) : JSON.stringify(body),
      });
    } catch {
      throw networkError(method);
    }
    if (res.status === 204) return undefined as T;
    const text = await res.text();
    let data: unknown = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = null;
    }
    if (!res.ok) {
      const err = toApiError(res.status, data);
      if (res.status === 401) opts.onUnauthorized();
      throw err;
    }
    return data as T;
  }
  return {
    get: (p) => request('GET', p),
    post: (p, b) => request('POST', p, b),
    patch: (p, b) => request('PATCH', p, b),
    put: (p, b) => request('PUT', p, b),
    delete: (p) => request('DELETE', p),
    postForm: (p, f) => request('POST', p, f),
  };
}
