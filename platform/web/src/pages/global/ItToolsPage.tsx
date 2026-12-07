import { Link } from 'react-router-dom';
import { useResource } from '../../api/useResource';
import { useMe, useSession } from '../../auth/SessionContext';
import { Alert } from '../../components/Alert';
import { CaCertDownload } from '../../components/CaCertDownload';
import { Card, PageHeader } from '../../components/ui';
import { ImporterDownload, type ImporterInfo } from '../imaging/ImporterDownload';
import { renderMarkdown } from '../llm/markdown';
import './global.css';

/** 可以看到「資訊人員工具」：Admin，或在任一專案擔任資訊助理（後端 /api/me 的 it_tools；API 下載也會再檢查一次） */
export function canUseItTools(me: { account_type: string; it_tools?: boolean }): boolean {
  return me.it_tools ?? me.account_type === 'admin';
}

/**
 * 資訊人員工具（四-1「另提供程式」）：批次匯入程式、使用說明（README）、院內 CA 憑證、API 存取權杖。
 * 一般使用者在「數據管理 → 匯入資料」用網頁上傳；批次匯入程式給資訊人員自動化或排程匯入，不放在一般頁面。
 */
export function ItToolsPage() {
  const me = useMe();
  if (!canUseItTools(me)) {
    return (
      <>
        <PageHeader title="資訊人員工具" />
        <Alert tone="warning">這一頁只開放給資訊人員（Admin 或專案的資訊助理）。一般匯入請用「數據管理 → 匯入資料」。</Alert>
      </>
    );
  }
  return <ItTools />;
}

function ItTools() {
  const { api } = useSession();
  const info = useResource(() => api.get<ImporterInfo>('/api/tools/importer'), []);
  const readme = info.data?.available ? info.data.readme : '';
  return (
    <>
      <PageHeader
        title="資訊人員工具"
        subtitle="給資訊人員自動化或排程匯入用的程式與說明。一般使用者請在「數據管理 → 匯入資料」用網頁上傳（可整個資料夾、自動分批）。"
      />
      <ImporterDownload showReadme={false} />
      <CaCertDownload variant="card" />
      <Card title="API 存取權杖">
        <p className="text-muted">
          批次匯入程式可用 API 存取權杖登入（importer login --api-token）。權杖在右上角帳號選單「API 存取權杖」申請，權限不會超過你在專案的角色。
        </p>
        <Link to="/api-tokens" className="btn btn--secondary">
          前往 API 存取權杖
        </Link>
      </Card>
      {readme && (
        <Card title="批次匯入程式使用說明（README）">
          <div className="it-tools__readme" aria-label="批次匯入程式使用說明">
            {renderMarkdown(readme)}
          </div>
        </Card>
      )}
    </>
  );
}
