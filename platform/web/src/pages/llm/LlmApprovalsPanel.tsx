import { useState } from 'react';
import { useResource } from '../../api/useResource';
import { useSession } from '../../auth/SessionContext';
import { ApiErrorAlert, Badge, Card, EmptyState } from '../../components/ui';
import type { Download, ModelProposal } from './api';
import { fmtDateTime } from './parts';

function megabytes(bytes: number) {
  return bytes >= 1024 ** 3 ? `${(bytes / 1024 ** 3).toFixed(1)} GB` : `${(bytes / 1024 / 1024).toFixed(0)} MB`;
}

/** 使用者自行輸入 Hugging Face 模型名稱的新增申請（招標八-1）：核准＝加入白名單並替申請人建立已核准的下載申請。 */
function ProposalsCard() {
  const { api } = useSession();
  const list = useResource(() => api.get<ModelProposal[]>('/api/admin/llm/proposals'), [api]);
  const [error, setError] = useState<unknown>(null);
  async function review(id: number, approve: boolean) {
    setError(null);
    try {
      await api.post(`/api/admin/llm/proposals/${id}/${approve ? 'approve' : 'reject'}`, {});
      list.reload();
    } catch (e) {
      setError(e);
    }
  }
  const pending = (list.data ?? []).filter((p) => p.status === 'pending');
  return (
    <Card title="新增模型申請" extra={list.data && <Badge tone={pending.length ? 'warning' : 'neutral'}>待審核 {pending.length}</Badge>} flush>
      <ApiErrorAlert error={list.error ?? error} />
      {list.data && pending.length === 0 && (
        <EmptyState icon="check" title="目前沒有待審核的新增模型申請。" description="使用者在「LLM 模型管理」按「新增模型」輸入 Hugging Face 模型名稱送出後，會出現在這裡。" />
      )}
      {pending.length > 0 && (
        <div className="table-wrap">
          <table aria-label="待審核的新增模型申請">
            <thead>
              <tr>
                <th>模型</th>
                <th>Hugging Face 模型名稱與版本</th>
                <th>內容</th>
                <th>申請人</th>
                <th>時間</th>
                <th>操作</th>
              </tr>
            </thead>
            <tbody>
              {pending.map((p) => (
                <tr key={p.id}>
                  <th scope="row">{p.name}</th>
                  <td>
                    {p.repo}@{p.revision.slice(0, 8)}
                  </td>
                  <td>
                    {megabytes(p.total_bytes)}
                    {p.files.length > 0 && `，只下載 ${p.files.join('、')}`}
                    {p.gated && '，下載需要 Token'}
                    {p.has_remote_code && '，夾帶程式碼（載入前需另外核准）'}
                    {p.note && <div className="text-muted">用途：{p.note}</div>}
                  </td>
                  <td>{p.user}</td>
                  <td>{p.requested_at ? fmtDateTime(p.requested_at) : '—'}</td>
                  <td>
                    <div className="row-actions">
                      <button type="button" className="btn btn--small btn--primary" onClick={() => void review(p.id, true)} aria-label={`核准新增 ${p.name}`}>
                        核准
                      </button>
                      <button type="button" className="btn btn--small btn--secondary" onClick={() => void review(p.id, false)} aria-label={`駁回新增 ${p.name}`}>
                        駁回
                      </button>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </Card>
  );
}

/** 模型下載審核分頁：新增模型申請＋下載申請 */
export function LlmApprovalsPanel() {
  return (
    <div className="stack">
      <ProposalsCard />
      <DownloadsCard />
    </div>
  );
}

/** Admin 審核 LLM 模型下載申請（放在管理區）；這組 API 不分專案。 */
function DownloadsCard() {
  const { api } = useSession();
  const list = useResource(() => api.get<Download[]>('/api/admin/llm/downloads'), [api]);
  const [error, setError] = useState<unknown>(null);
  async function review(id: number, approve: boolean) {
    setError(null);
    try {
      await api.post(`/api/admin/llm/downloads/${id}/${approve ? 'approve' : 'reject'}`, {});
      list.reload();
    } catch (e) {
      setError(e);
    }
  }
  const pending = (list.data ?? []).filter((d) => d.status === 'pending');
  return (
    <Card title="LLM 模型下載申請" extra={list.data && <Badge tone={pending.length ? 'warning' : 'neutral'}>待審核 {pending.length}</Badge>} flush>
      <ApiErrorAlert error={list.error ?? error} />
      {list.data && pending.length === 0 && <EmptyState icon="check" title="目前沒有待審核的申請。" description="使用者在大型語言模型「LLM 模型管理」分頁申請下載後，會出現在這裡。" />}
      {pending.length > 0 && (
        <div className="table-wrap">
          <table aria-label="待審核的下載申請">
            <thead>
              <tr>
                <th>模型</th>
                <th>申請人</th>
                <th>時間</th>
                <th>狀態</th>
                <th>操作</th>
              </tr>
            </thead>
            <tbody>
              {pending.map((d) => (
                <tr key={d.id}>
                  <th scope="row">{d.name}</th>
                  <td>{d.user}</td>
                  <td>{d.time ? fmtDateTime(d.time) : '—'}</td>
                  <td>
                    <Badge tone="warning">待審核</Badge>
                  </td>
                  <td>
                    <div className="row-actions">
                      <button type="button" className="btn btn--small btn--primary" onClick={() => void review(d.id, true)}>
                        核准
                      </button>
                      <button type="button" className="btn btn--small btn--secondary" onClick={() => void review(d.id, false)}>
                        駁回
                      </button>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </Card>
  );
}
