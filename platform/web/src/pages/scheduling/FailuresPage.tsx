import { useMemo, useState } from 'react';
import { useResource } from '../../api/useResource';
import { useSession } from '../../auth/SessionContext';
import { ApiErrorAlert } from '../../components/Alert';
import { formatTime } from '../../components/format';
import { StatusBadge } from '../../components/StatusBadge';
import { Toast, usePaged } from '../../components/ui';
import { SchedulingPage } from './SchedulingRoutes';
import { FailureNote, attemptText } from './failure';
import type { FailureSummary, Job } from './types';
import { QUEUE_KIND_LABELS } from './types';

type View = 'open' | 'demo' | 'all';
const VIEWS: { key: View; label: string }[] = [
  { key: 'open', label: '要處理的失敗' },
  { key: 'demo', label: '示範用的失敗' },
  { key: 'all', label: '全部（含已處理）' },
];

/**
 * 全平台的失敗工作（2026-12-18）：依原因分組、白話原因與下一步；看過的可以「標為已處理」，
 * 示範用（測試工作、手冊錄製）的失敗另外列出，Dashboard 的數字才不會一直卡著。失敗紀錄本身不刪、不改。
 */
export function FailuresPage() {
  const { api } = useSession();
  const data = useResource(() => api.get<{ summary: FailureSummary; items: Job[] }>('/api/admin/jobs/failures'));
  const [view, setView] = useState<View>('open');
  const [code, setCode] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [toast, setToast] = useState<string | null>(null);
  const items = useMemo(() => data.data?.items ?? [], [data.data]);
  const shown = items.filter((j) => {
    const f = j.failure;
    if (!f) return false;
    if (view === 'open' && (f.demo || f.acknowledged_at)) return false;
    if (view === 'demo' && !f.demo) return false;
    return code === null || f.code === code;
  });
  const { rows, pager } = usePaged(shown, { label: '失敗工作分頁' });
  const summary = data.data?.summary;
  const openIds = shown.filter((j) => !j.failure?.acknowledged_at).map((j) => j.id);

  async function acknowledge(ids: number[], what: string) {
    if (!ids.length) return;
    setBusy(true);
    setError(null);
    try {
      const out = await api.post<{ acknowledged: number }>('/api/admin/jobs/failures/acknowledge', { job_ids: ids });
      setToast(`已把${what}標為已處理（${out.acknowledged} 件）`);
      data.reload();
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  }

  return (
    <SchedulingPage
      title="失敗工作"
      subtitle="依原因分組；看過、已處理的失敗可以標為已處理。平台不會自動重試，要再試請到原來的頁面手動重新送出。"
      actions={
        <button type="button" className="btn btn--secondary" onClick={data.reload} disabled={data.loading}>
          重新整理
        </button>
      }
    >
      <ApiErrorAlert error={data.error} />
      <ApiErrorAlert error={error} />
      {summary ? (
        <section className="card section" aria-label="失敗原因摘要">
          <p role="status">
            要處理的失敗 <strong>{summary.unacknowledged}</strong> 件；示範用的失敗 {summary.demo_unacknowledged} 件（不算進 Dashboard 的待處理）；已處理{' '}
            {summary.acknowledged} 件；共 {summary.total} 件。
          </p>
          {summary.by_reason.length ? (
            <ul className="sch-failure-groups">
              {summary.by_reason.map((g) => (
                <li key={g.code}>
                  <button
                    type="button"
                    className={`btn btn--small ${code === g.code ? 'btn--primary' : 'btn--secondary'}`}
                    aria-pressed={code === g.code}
                    onClick={() => {
                      setView('open');
                      setCode(code === g.code ? null : g.code);
                    }}
                  >
                    {g.title}：{g.count} 件
                  </button>
                </li>
              ))}
            </ul>
          ) : (
            <p className="text-muted">目前沒有要處理的失敗。</p>
          )}
        </section>
      ) : data.loading ? (
        <p role="status">載入中…</p>
      ) : null}

      <div className="row-actions" role="group" aria-label="顯示哪些失敗">
        {VIEWS.map((v) => (
          <button
            key={v.key}
            type="button"
            className={`btn btn--small ${view === v.key ? 'btn--primary' : 'btn--secondary'}`}
            aria-pressed={view === v.key}
            onClick={() => {
              setView(v.key);
              setCode(null);
            }}
          >
            {v.label}
          </button>
        ))}
        <button
          type="button"
          className="btn btn--secondary btn--small"
          disabled={busy || openIds.length === 0}
          onClick={() => void acknowledge(openIds, '這些失敗')}
        >
          把下列 {openIds.length} 件標為已處理
        </button>
      </div>

      <div className="table-wrap sch-jobs">
        <table aria-label="失敗工作列表">
          <thead>
            <tr>
              <th scope="col" className="num">
                工作 ID
              </th>
              <th scope="col">專案</th>
              <th scope="col">種類</th>
              <th scope="col">使用者</th>
              <th scope="col">結束時間</th>
              <th scope="col" className="sch-jobs__msg">
                原因與下一步
              </th>
              <th scope="col">處理</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((j) => (
              <tr key={j.id} data-status={j.status}>
                <th scope="row" className="num">
                  {j.id}
                </th>
                <td>{j.project_name ?? `#${j.project_id}`}</td>
                <td>{QUEUE_KIND_LABELS[j.kind] ?? j.kind}</td>
                <td>{j.user}</td>
                <td>{formatTime(j.finished_at)}</td>
                <td className="sch-jobs__msg">
                  <FailureNote job={j} />
                  <details>
                    <summary>原始訊息</summary>
                    {j.message || '—'}
                  </details>
                  {attemptText(j) ? <span className="text-muted">（{attemptText(j)}）</span> : null}
                </td>
                <td>
                  {j.failure?.acknowledged_at ? (
                    <StatusBadge tone="success">已處理</StatusBadge>
                  ) : (
                    <button
                      type="button"
                      className="btn btn--secondary btn--small"
                      aria-label={`把工作 ${j.id} 標為已處理`}
                      disabled={busy}
                      onClick={() => void acknowledge([j.id], `工作 ${j.id}`)}
                    >
                      標為已處理
                    </button>
                  )}
                </td>
              </tr>
            ))}
            {data.data && shown.length === 0 && (
              <tr>
                <td colSpan={7}>沒有符合的失敗工作</td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
      {pager}
      <Toast message={toast} onClose={() => setToast(null)} />
    </SchedulingPage>
  );
}
