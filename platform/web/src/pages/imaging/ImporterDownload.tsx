import { useState } from 'react';
import { ApiError } from '../../api/client';
import { useResource } from '../../api/useResource';
import { useSession } from '../../auth/SessionContext';
import { ApiErrorAlert } from '../../components/Alert';
import { CaCertDownload } from '../../components/CaCertDownload';
import { Icon } from '../../components/Icon';
import { platformEnv } from '../../runtimeConfig';

/** GET /api/tools/importer（platform/api/app/routers/tools.py）：API 映像建置時打包的批次匯入程式 */
export interface ImporterInfo {
  available: boolean;
  version?: string;
  filename?: string;
  size?: number;
  sha256?: string;
  readme?: string;
}

const API_BASE: string = platformEnv().VITE_API_BASE ?? '';

function sizeText(bytes?: number): string {
  if (!bytes) return '';
  return bytes >= 1024 * 1024 ? `${(bytes / 1024 / 1024).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

/**
 * 四-1「另提供程式」：「資訊人員工具」頁的「下載批次匯入程式」。只給資訊人員（Admin 或專案的資訊助理；API 也檢查），
 * 用程式匯入時另外檢查該專案的 Labeling 權限。檔案經 API 帶登入權杖下載，存成 zip。
 * README 由「資訊人員工具」頁直接顯示，這裡不重複。
 */
export function ImporterDownload({ showReadme = true }: { showReadme?: boolean } = {}) {
  const { api, auth } = useSession();
  const info = useResource(() => api.get<ImporterInfo>('/api/tools/importer'), []);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const data = info.data;

  async function download() {
    setBusy(true);
    setError(null);
    try {
      const token = (await auth.getUser())?.accessToken;
      let res: Response;
      try {
        res = await fetch(new URL('/api/tools/importer/download', API_BASE || window.location.origin), {
          headers: token ? { Authorization: `Bearer ${token}` } : {},
        });
      } catch {
        throw new ApiError(0, '無法連線到伺服器，請確認網路或稍後再試');
      }
      if (!res.ok) {
        const body = (await res.json().catch(() => null)) as { detail?: unknown } | null;
        throw new ApiError(res.status, typeof body?.detail === 'string' ? body.detail : `下載失敗（HTTP ${res.status}）`);
      }
      const blob = await res.blob();
      if (typeof URL.createObjectURL === 'function') {
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = data?.filename ?? 'ai-platform-importer.zip';
        a.click();
        URL.revokeObjectURL(url);
      }
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="card section importer-download" aria-label="批次匯入程式">
      <h3>批次匯入程式</h3>
      <p className="text-muted">
        檔案很多或要匯入整批資料夾時，請下載批次匯入程式，在自己的電腦（Windows 或 Linux，需要 Python 3.12 以上）安裝後執行。
        用程式匯入的工作，在「匯入紀錄」的來源顯示「批次匯入程式」。
      </p>
      <div className="importer-download__prereq" role="note" aria-label="安裝前置需求">
        <strong>安裝前請先準備：</strong>
        <ul>
          <li>Windows：到 python.org 安裝 Python 3.12 以上，安裝時勾選「Add python.exe to PATH」。</li>
          <li>
            Linux（Ubuntu／Debian）：Python 3.12 以上，另需 venv 模組：<code>sudo apt install python3-venv</code>
            （已安裝 uv 的電腦可省略，安裝程式會自動改用 uv）。
          </li>
          <li>平台使用院內憑證：先下載院內 CA 憑證（ca.crt），安裝後設定 SSL_CERT_FILE 指到這個檔案。</li>
        </ul>
      </div>
      <ApiErrorAlert error={info.error ?? error} />
      {info.loading && !data && <p role="status">載入中…</p>}
      {data && !data.available && <p className="text-muted">這個環境沒有附批次匯入程式，請洽系統管理者。</p>}
      {data?.available && (
        <>
          <p>
            版本 <strong>{data.version}</strong>
            {data.size ? `（${data.filename}，${sizeText(data.size)}）` : ''}
          </p>
          <div className="row-actions">
            <button type="button" className="btn btn--secondary" onClick={() => void download()} disabled={busy}>
              <Icon name="download" /> {busy ? '下載中…' : '下載批次匯入程式'}
            </button>
          </div>
          {data.sha256 && <p className="field__hint">SHA-256：{data.sha256}</p>}
          {showReadme && <CaCertDownload />}
          <details className="importer-download__help">
            <summary>使用說明</summary>
            <ol>
              <li>
                解壓縮下載的 zip，Windows 按兩下 install.bat；Linux 執行 sh install.sh（出現「沒有 venv 模組」時先執行
                sudo apt install python3-venv 再裝一次）。
              </li>
              <li>
                設定平台網址：GATEWAY_URL（平台網址）、KEYCLOAK_URL（登入服務網址）；院內憑證另設 SSL_CERT_FILE（上面下載的
                ca.crt 的路徑）。
              </li>
              <li>
                登入：importer login（瀏覽器輸入代碼）；或用右上角帳號選單「API 存取權杖」建立的權杖：importer login --api-token。
              </li>
              <li>匯入：importer upload --project 專案名稱 資料夾。</li>
            </ol>
            {showReadme && data.readme && (
              <>
                <p className="field__hint">完整說明（與 zip 裡的 README.md 相同）：</p>
                <pre className="importer-download__readme">{data.readme}</pre>
              </>
            )}
          </details>
        </>
      )}
    </section>
  );
}
