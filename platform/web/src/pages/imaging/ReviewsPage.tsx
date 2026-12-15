import { useId, useState, type FormEvent } from 'react';
import { useResource } from '../../api/useResource';
import { useSession } from '../../auth/SessionContext';
import { ApiErrorAlert } from '../../components/Alert';
import { ConfirmDialog } from '../../components/ConfirmDialog';
import { formatDicomDate, formatTime } from '../../components/format';
import { StatusBadge, type BadgeTone } from '../../components/StatusBadge';
import { Toast, usePaged } from '../../components/ui';
import { ImagingNav } from './ImagingNav';
import { REVIEW_STATUS_LABELS, type AccessionReview, type AccessionReviewList, type ReviewStatus } from './types';

const TONE: Record<ReviewStatus, BadgeTone> = { pending: 'warning', approved: 'success', rejected: 'error' };
type Filter = ReviewStatus | 'all';
const FILTERS: [Filter, string][] = [
  ['pending', '審核中'],
  ['approved', '審核通過'],
  ['rejected', '已駁回'],
  ['all', '全部'],
];

/**
 * Accession 待審核區：專案設有 Accession Number 清單時，清單外的影像存進來後列在這裡。
 * 計畫主持人或系統管理者（任一人）通過＝單號加入清單、影像出現在影像清單；駁回＝刪除這批影像，紀錄保留。
 * 其他成員只看得到自己送審的紀錄（狀態與原因），看不到影像。
 * 通過／駁回成功用浮動提示（Toast）告知；失敗的原因顯示在按下的確認鈕旁。紀錄分頁。
 */
export function ReviewsPage() {
  const { api, project } = useSession();
  const base = `/api/projects/${project!.id}/imaging/accession-reviews`;
  const [filter, setFilter] = useState<Filter>('pending');
  const list = useResource(
    () => api.get<AccessionReviewList>(filter === 'all' ? base : `${base}?status=${filter}`),
    [project!.id, filter],
  );
  const [approving, setApproving] = useState<AccessionReview | null>(null);
  const [rejecting, setRejecting] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [notice, setNotice] = useState<string | null>(null);

  async function run(action: () => Promise<string>) {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      setNotice(await action());
      list.reload();
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  }

  const approve = (r: AccessionReview) =>
    run(async () => {
      await api.post(`${base}/${r.id}/approve`, {});
      setApproving(null);
      return `已通過 ${r.accession_number}：單號已加入本專案的 Accession Number 清單，影像已出現在影像清單。`;
    });

  const reject = (r: AccessionReview, note: string) =>
    run(async () => {
      await api.post(`${base}/${r.id}/reject`, { note });
      setRejecting(null);
      return `已駁回 ${r.accession_number}：這批影像已從本專案刪除，紀錄保留在「已駁回」。`;
    });

  const data = list.data;
  const canReview = data?.can_review ?? false;
  const { rows, pager, setPage } = usePaged(data?.items, { label: 'Accession 審核紀錄分頁' });
  return (
    <>
      <ImagingNav />
      <h2>待審核</h2>
      <p className="text-muted">
        本專案設有 Accession Number 清單時，單號不在清單內的影像會先存進平台並列在這裡，審核通過前不會出現在影像清單。
        {canReview
          ? '你是本專案的計畫主持人或系統管理者，可以通過或駁回；通過會把單號加入清單，駁回會刪除這批影像。每次審核都有稽核紀錄。'
          : '由本專案的計畫主持人或系統管理者審核；這裡只列出你送審的紀錄。'}
      </p>
      <ApiErrorAlert error={list.error} />
      <Toast message={notice} onClose={() => setNotice(null)} />

      <div className="tabs rd-tabs" role="group" aria-label="審核狀態">
        {FILTERS.map(([key, label]) => (
          <button
            key={key}
            type="button"
            className="tabs__item"
            aria-pressed={filter === key}
            onClick={() => {
              setFilter(key);
              setPage(1);
            }}
          >
            {label}
          </button>
        ))}
      </div>

      {list.loading && !data && <p role="status">載入中…</p>}
      {data && (
        <div className="table-wrap">
          <table aria-label="Accession 審核紀錄">
            <thead>
              <tr>
                <th scope="col">Accession Number</th>
                <th scope="col">狀態</th>
                <th scope="col">影像</th>
                <th scope="col">送審</th>
                <th scope="col">審核</th>
                {canReview && <th scope="col">動作</th>}
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <ReviewRow
                  key={r.id}
                  review={r}
                  canReview={canReview}
                  busy={busy}
                  rejecting={rejecting === r.id}
                  error={rejecting === r.id ? error : null}
                  onApprove={() => {
                    setError(null);
                    setApproving(r);
                  }}
                  onReject={() => {
                    setError(null);
                    setRejecting(r.id);
                  }}
                  onCancelReject={() => setRejecting(null)}
                  onConfirmReject={(note) => void reject(r, note)}
                />
              ))}
              {data.items.length === 0 && (
                <tr>
                  <td colSpan={canReview ? 6 : 5}>{filter === 'all' ? '沒有紀錄' : `沒有${REVIEW_STATUS_LABELS[filter]}的紀錄`}</td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      )}
      {data && pager}

      {approving && (
        <ConfirmDialog
          title={`通過 ${approving.accession_number}？`}
          confirmLabel="通過"
          tone="primary"
          busy={busy}
          busyLabel="處理中…"
          onConfirm={() => void approve(approving)}
          onCancel={() => setApproving(null)}
        >
          <ApiErrorAlert error={error} />
          <p>
            通過後，{approving.accession_number} 會加入本專案的 Accession Number 清單，這 {approving.instances}{' '}
            張影像會出現在影像清單，專案成員都看得到。請確認這個檢查在研究的核准範圍內。
          </p>
        </ConfirmDialog>
      )}
    </>
  );
}

function ReviewRow({
  review: r,
  canReview,
  busy,
  rejecting,
  error,
  onApprove,
  onReject,
  onCancelReject,
  onConfirmReject,
}: {
  review: AccessionReview;
  canReview: boolean;
  busy: boolean;
  rejecting: boolean;
  error: unknown;
  onApprove: () => void;
  onReject: () => void;
  onCancelReject: () => void;
  onConfirmReject: (note: string) => void;
}) {
  const noteId = useId();
  const [note, setNote] = useState('');
  const [missing, setMissing] = useState(false);

  function submit(e: FormEvent) {
    e.preventDefault();
    if (!note.trim()) {
      setMissing(true);
      return;
    }
    onConfirmReject(note.trim());
  }

  return (
    <>
      <tr>
        <th scope="row" className="mono">
          {r.accession_number}
        </th>
        <td>
          <StatusBadge tone={TONE[r.status]}>{REVIEW_STATUS_LABELS[r.status] ?? r.status_label}</StatusBadge>
          {r.status === 'rejected' && r.note && <div className="text-muted">原因：{r.note}</div>}
        </td>
        <td>
          {r.instances} 張
          {r.studies.map((s) => (
            <div key={s.study_instance_uid} className="text-muted">
              {[formatDicomDate(s.study_date), s.modalities.join('/'), s.study_description].filter(Boolean).join('　')}
            </div>
          ))}
        </td>
        <td>
          {r.requested_by}
          <div className="text-muted">{formatTime(r.requested_at)}</div>
        </td>
        <td>
          {r.reviewed_by ?? '—'}
          {r.reviewed_at && <div className="text-muted">{formatTime(r.reviewed_at)}</div>}
        </td>
        {canReview && (
          <td>
            {r.status === 'pending' && !rejecting && (
              <span className="row-actions">
                <button type="button" className="btn btn--primary btn--small" disabled={busy} onClick={onApprove}>
                  通過
                </button>
                <button type="button" className="btn btn--secondary btn--small" disabled={busy} onClick={onReject}>
                  駁回
                </button>
              </span>
            )}
          </td>
        )}
      </tr>
      {rejecting && (
        <tr>
          <td colSpan={6}>
            <form aria-label={`駁回 ${r.accession_number}`} onSubmit={submit} noValidate>
              <div className="field">
                <label htmlFor={noteId}>駁回原因（必填，送審人看得到）</label>
                <textarea
                  id={noteId}
                  rows={2}
                  value={note}
                  aria-invalid={missing || undefined}
                  onChange={(e) => {
                    setNote(e.target.value);
                    setMissing(false);
                  }}
                />
                {missing && <span className="field__hint" role="alert">請填寫駁回原因</span>}
              </div>
              <ApiErrorAlert error={error} />
              <p className="text-muted">駁回後，這批影像會從本專案刪除（紀錄保留）；之後重新上傳會再送審一次。</p>
              <span className="row-actions">
                <button type="button" className="btn btn--secondary" onClick={onCancelReject} disabled={busy}>
                  取消
                </button>
                <button type="submit" className="btn btn--danger" disabled={busy}>
                  {busy ? '處理中…' : '確認駁回'}
                </button>
              </span>
            </form>
          </td>
        </tr>
      )}
    </>
  );
}
