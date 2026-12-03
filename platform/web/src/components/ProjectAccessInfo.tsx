import { useState } from 'react';
import { useResource } from '../api/useResource';
import { useSession } from '../auth/SessionContext';
import { copyText } from './ui/CodeBlock';
import { InfoList } from './ui';

/** GET /api/projects/{id}/access-info（platform/api/app/routers/overview.py）：只回給專案成員；沒有 Project 權限時網址為 null */
export interface ProjectAccess {
  project_id: number;
  project_name: string;
  dicomweb_url: string | null;
  fhir_url: string | null;
}

function CopyValue({ label, value }: { label: string; value: string }) {
  const [state, setState] = useState<'idle' | 'ok' | 'fail'>('idle');
  return (
    <span className="project-access__value">
      <code>{value}</code>{' '}
      <button
        type="button"
        className="btn btn--secondary btn--small"
        aria-label={`複製${label}`}
        onClick={() => void copyText(value).then((ok) => setState(ok ? 'ok' : 'fail'))}
      >
        {state === 'ok' ? '已複製' : state === 'fail' ? '複製失敗，請手動選取' : '複製'}
      </button>
    </span>
  );
}

/**
 * 四-4：專案 ID 與這個專案經 Gateway 的 DICOMweb／FHIR 網址（附「複製」）。
 * 放在「專案設定 → 專案資訊」與「API 存取權杖」；資料由後端驗過成員身分才回傳，非成員什麼都不顯示。
 */
export function ProjectAccessInfo({ projectId }: { projectId: number }) {
  const { api } = useSession();
  const info = useResource(() => api.get<ProjectAccess>(`/api/projects/${projectId}/access-info`), [projectId]);
  const d = info.data;
  if (!d || d.project_id !== projectId) return null;
  const items = [
    { label: '專案 ID', value: <CopyValue label="專案 ID" value={String(d.project_id)} /> },
    ...(d.dicomweb_url ? [{ label: 'DICOMweb 網址', value: <CopyValue label="DICOMweb 網址" value={d.dicomweb_url} /> }] : []),
    ...(d.fhir_url ? [{ label: 'FHIR 網址', value: <CopyValue label="FHIR 網址" value={d.fhir_url} /> }] : []),
  ];
  return (
    <div className="project-access" data-testid="project-access">
      <InfoList items={items} />
      {d.dicomweb_url || d.fhir_url ? (
        <p className="field__hint">外部程式經這些網址存取時，帶「API 存取權杖」（Authorization: Bearer …）；只能存取這個專案的資料。</p>
      ) : null}
    </div>
  );
}
