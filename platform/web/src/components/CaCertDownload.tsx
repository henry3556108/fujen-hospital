import { useResource } from '../api/useResource';
import { useSession } from '../auth/SessionContext';
import { platformEnv } from '../runtimeConfig';
import { Icon } from './Icon';
import { Card } from './ui';

/** GET /api/tools/ca-cert（platform/api/app/routers/tools.py）：院內 CA 憑證，公開、不需登入 */
export interface CaCertInfo {
  available: boolean;
  filename?: string;
  sha256?: string;
  subject?: string;
  not_after?: string | null;
  count?: number;
}

export const CA_CERT_DOWNLOAD_PATH = '/api/tools/ca-cert/download';

export function caCertUrl(): string {
  const base = platformEnv().VITE_API_BASE ?? '';
  return new URL(CA_CERT_DOWNLOAD_PATH, base || window.location.origin).toString();
}

/**
 * 四-1：「下載院內 CA 憑證（ca.crt）」。平台用院內 CA 簽發的憑證，批次匯入程式（SSL_CERT_FILE）、curl（--cacert）、
 * grpcurl（-cacert）要信任這張 CA。CA 憑證是公開檔案，下載網址不需登入；附 SHA-256 指紋讓使用者核對。
 * 環境沒有設定 CA 憑證（ConfigMap ai-platform-ca）時什麼都不顯示。
 */
export function CaCertDownload({ variant = 'inline' }: { variant?: 'inline' | 'card' }) {
  const { api } = useSession();
  const info = useResource(() => api.get<CaCertInfo>('/api/tools/ca-cert'), []);
  const data = info.data;
  if (!data?.available) return null;
  const url = caCertUrl();
  const body = (
    <div className="ca-cert-download" role="group" aria-label="院內 CA 憑證">
      <p className="text-muted">
        平台使用院內 CA 簽發的憑證。用批次匯入程式（設定 SSL_CERT_FILE）、curl（--cacert ca.crt）或 grpcurl（-cacert ca.crt）
        連平台前，請先下載院內 CA 憑證，並核對 SHA-256 指紋。這個檔案是公開的，不需登入也能從下面的網址下載。
      </p>
      <div className="row-actions">
        <a className="btn btn--secondary" href={url} download="ca.crt">
          <Icon name="download" /> 下載院內 CA 憑證（ca.crt）
        </a>
      </div>
      <p className="field__hint">SHA-256 指紋：<code>{data.sha256}</code></p>
      {data.subject && <p className="field__hint">憑證主旨：{data.subject}</p>}
      <p className="field__hint">下載網址：<code>{url}</code></p>
    </div>
  );
  return variant === 'card' ? <Card title="院內 CA 憑證">{body}</Card> : body;
}
