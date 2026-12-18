import { useEffect, useState, type FormEvent } from 'react';
import { ProjectPicker } from '../../components/ProjectPicker';
import { SchedulingPage } from './SchedulingRoutes';
import { ApiError } from '../../api/client';
import { useResource } from '../../api/useResource';
import { useSession } from '../../auth/SessionContext';
import { Alert, ApiErrorAlert } from '../../components/Alert';
import { ConfirmDialog } from '../../components/ConfirmDialog';
import { formatTime } from '../../components/format';
import { StatusBadge } from '../../components/StatusBadge';
import { InfoList, SlideOver, Toast, usePaged } from '../../components/ui';
import { EMPTY_GPU_REQUEST, GpuRequestFields, gpuRequestBody, SubmitErrorAlert, VramSuggestion, type GpuRequest } from './gpu';
import { FailureNote, attemptText } from './failure';
import {
  blocksText,
  isActive,
  isOpen,
  JOB_KIND_LABELS,
  JOB_STATUS_LABELS,
  JOB_STATUS_TONE as STATUS_TONE,
  mibToGb,
  QUEUE_KIND_LABELS,
  vramSourceLabel,
  type Job,
  type JobKind,
} from './types';

const POLL_MS = 2000;

/** 「2 張 × 12.0 GB（依歷史紀錄）」；CPU 工作或舊版 API 回「—」 */
export function jobGpuText(j: Pick<Job, 'gpu_count' | 'vram_mib' | 'vram_source'>): string {
  if (!j.gpu_count || !j.vram_mib) return '—';
  const src = vramSourceLabel(j.vram_source);
  return `${j.gpu_count} 張 × ${mibToGb(j.vram_mib)}${src ? `（${src}）` : ''}`;
}

function invalid(error: unknown, field: string): boolean {
  return error instanceof ApiError && error.fieldErrors.some((f) => f.field === field);
}

/** 專案工作：送出、查看狀態（排隊→執行→完成）、取消。需要目前專案的 Training 權限。 */
export function JobsPage() {
  const { api, project } = useSession();
  const pid = project?.id;
  const jobs = useResource(() => (pid ? api.get<Job[]>(`/api/projects/${pid}/jobs`) : Promise.resolve([])), [pid]);
  const { reload } = jobs;
  const [kind, setKind] = useState<JobKind>('training');
  const [duration, setDuration] = useState('30');
  const [memory, setMemory] = useState('16');
  const [fail, setFail] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [cancelling, setCancelling] = useState<Job | null>(null);
  const [cancelError, setCancelError] = useState<unknown>(null);
  const [gpuReq, setGpuReq] = useState<GpuRequest>(EMPTY_GPU_REQUEST);
  const [detailId, setDetailId] = useState<number | null>(null);
  const [resubmitError, setResubmitError] = useState<unknown>(null);

  const hasActive = (jobs.data ?? []).some((j) => isActive(j.status));
  const list = [...(jobs.data ?? [])].sort((a, b) => b.id - a.id);
  const { rows, pager } = usePaged(list, { label: '工作列表分頁' });
  useEffect(() => {
    if (!hasActive) return;
    const timer = window.setInterval(reload, POLL_MS);
    return () => window.clearInterval(timer);
  }, [hasActive, reload]);

  if (!project) return <Alert tone="info">請先選擇專案。</Alert>;

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const job = await api.post<Job>(`/api/projects/${pid}/jobs`, {
        kind,
        duration_seconds: Number(duration),
        memory_mb: Number(memory),
        fail,
        ...(kind === 'training' ? gpuRequestBody(gpuReq) : {}),
      });
      setNotice(submittedText(job));
      reload();
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  }

  /** 記憶體不足失敗後，用建議的 VRAM 重新送出同一種工作（張數不變；執行秒數與記憶體用表單目前的值） */
  async function resubmit(job: Job, vramMib: number) {
    setBusy(true);
    setResubmitError(null);
    setNotice(null);
    try {
      const out = await api.post<Job>(`/api/projects/${pid}/jobs`, {
        kind: job.kind,
        duration_seconds: Number(duration),
        memory_mb: Number(memory),
        fail: false,
        gpu_count: job.gpu_count || 1,
        vram_mib: vramMib,
        resubmit_of: job.id,
      });
      setDetailId(null);
      setNotice(`已用建議值 ${mibToGb(vramMib)} 重新送出：${submittedText(out)}`);
      reload();
    } catch (err) {
      setResubmitError(err);
    } finally {
      setBusy(false);
    }
  }

  /** 失敗的工作手動重新送出（平台不會自動重試）：同種類、同 GPU 區塊與 VRAM；執行秒數與記憶體用表單目前的值。 */
  async function resubmitSame(job: Job) {
    setBusy(true);
    setResubmitError(null);
    setNotice(null);
    try {
      const out = await api.post<Job>(`/api/projects/${pid}/jobs`, {
        kind: job.kind,
        duration_seconds: Number(duration),
        memory_mb: Number(memory),
        fail: false,
        ...(job.kind === 'training' && job.gpu_count ? { gpu_count: job.gpu_count, vram_mib: job.vram_mib || undefined } : {}),
        resubmit_of: job.id,
      });
      setNotice(`已重新送出工作 ${job.id}（第 ${out.attempt ?? 2} 次送出）：${submittedText(out)}`);
      reload();
    } catch (err) {
      setResubmitError(err);
    } finally {
      setBusy(false);
    }
  }

  async function queueAction(job: Job, action: 'hold' | 'resume') {
    setBusy(true);
    setNotice(null);
    setCancelError(null);
    try {
      const out = await api.post<Job>(`/api/projects/${pid}/jobs/${job.id}/${action}`);
      setNotice(action === 'hold' ? `已暫存工作 ${out.id}，之後按「恢復排隊」會排到佇列最後` : `工作 ${out.id} 已恢復排隊（排在佇列最後）`);
      reload();
    } catch (err) {
      setCancelError(err);
    } finally {
      setBusy(false);
    }
  }

  /** 測試用「立即失敗」（smoke G5-14）：不必等執行秒數跑完，示範失敗後區塊釋放、下一件接著執行 */
  async function failNow(job: Job) {
    setBusy(true);
    setNotice(null);
    setCancelError(null);
    try {
      const out = await api.post<Job>(`/api/projects/${pid}/jobs/${job.id}/fail-now`);
      setNotice(`工作 ${out.id} 已立即以失敗結束，區塊已釋放`);
      reload();
    } catch (err) {
      setCancelError(err);
    } finally {
      setBusy(false);
    }
  }

  async function confirmCancel() {
    if (!cancelling) return;
    setBusy(true);
    setCancelError(null);
    try {
      const job = await api.post<Job>(`/api/projects/${pid}/jobs/${cancelling.id}/cancel`);
      setNotice(`已取消工作 ${job.id}`);
      reload();
    } catch (err) {
      setCancelError(err);
    } finally {
      setCancelling(null);
      setBusy(false);
    }
  }

  return (
    <SchedulingPage title="GPU／CPU 伺服器管理" subtitle="測試工作：送出示範工作，查看排隊與執行情形">
      <ProjectPicker id="jobs-project" label="送出到專案" />
      <p className="text-muted">
        專案「{project.name}」的排程工作。訓練工作進入專案綁定 GPU 群組的佇列，資料清洗工作進入 CPU 佇列。
        研究者的訓練紀錄不會列出這裡送出的示範工作。
      </p>
      <Toast message={notice} onClose={() => setNotice(null)} />
      <ApiErrorAlert error={cancelError} />
      <SubmitErrorAlert error={resubmitError} />
      <ApiErrorAlert error={jobs.error} />

      <form aria-label="送出工作" className="card section" onSubmit={submit} noValidate>
        <h2>送出工作</h2>
        <div className="form-grid">
          <div className="field">
            <label htmlFor="job-kind">工作種類</label>
            <select id="job-kind" className="select" value={kind} onChange={(e) => setKind(e.target.value as JobKind)}>
              {(Object.keys(JOB_KIND_LABELS) as JobKind[]).map((k) => (
                <option key={k} value={k}>
                  {JOB_KIND_LABELS[k]}
                </option>
              ))}
            </select>
          </div>
          <div className="field">
            <label htmlFor="job-duration">執行秒數（1–3600）</label>
            <input
              id="job-duration"
              className="input"
              type="number"
              inputMode="numeric"
              min={1}
              max={3600}
              value={duration}
              onChange={(e) => setDuration(e.target.value)}
              aria-invalid={invalid(error, 'duration_seconds') || undefined}
            />
          </div>
          <div className="field">
            <label htmlFor="job-memory">記憶體（MB，1–256）</label>
            <input
              id="job-memory"
              className="input"
              type="number"
              inputMode="numeric"
              min={1}
              max={256}
              value={memory}
              onChange={(e) => setMemory(e.target.value)}
              aria-invalid={invalid(error, 'memory_mb') || undefined}
            />
          </div>
        </div>
        <label className="checkbox">
          <input type="checkbox" checked={fail} onChange={(e) => setFail(e.target.checked)} />
          讓這件工作以失敗結束（測試佇列不會卡住）
        </label>
        {kind === 'training' ? (
          <details className="training-details">
            <summary>進階設定：GPU 張數與 VRAM 需求</summary>
            <GpuRequestFields projectId={pid} params={{ kind: 'training' }} value={gpuReq} onChange={setGpuReq} idPrefix="job-gpu" />
          </details>
        ) : null}
        <SubmitErrorAlert error={error} />
        <div className="row-actions">
          <button type="submit" className="btn btn--primary" disabled={busy}>
            送出工作
          </button>
        </div>
      </form>

      <section className="section" aria-labelledby="jobs-title">
        <div className="page-head">
          <h2 id="jobs-title">工作列表</h2>
          <button type="button" className="btn btn--secondary" onClick={reload} disabled={jobs.loading}>
            重新整理
          </button>
        </div>
        <p className="text-muted" role="status">
          {hasActive ? '有工作在排隊或執行中，每 2 秒自動更新。' : '沒有進行中的工作。'}
        </p>
        <p className="field__hint">開始與結束時間是叢集實際啟動與結束工作的時間（不是畫面更新的時間），可與叢集紀錄比對。</p>
        <p className="field__hint">等待中的工作可以「暫存」移出佇列、保留工作內容，之後按「恢復排隊」會重新排到佇列最後。執行中的工作可以按「立即失敗」，示範失敗後區塊釋放、下一件接著執行。</p>
        <div className="table-wrap sch-jobs">
          <table aria-label="工作列表">
            <thead>
              <tr>
                <th scope="col" className="num">
                  工作 ID
                </th>
                <th scope="col" className="num">
                  號碼牌
                </th>
                <th scope="col">種類</th>
                <th scope="col">狀態</th>
                <th scope="col">GPU／VRAM</th>
                <th scope="col">使用者</th>
                <th scope="col">GPU 群組</th>
                <th scope="col">佇列</th>
                <th scope="col">建立時間</th>
                <th scope="col">開始時間</th>
                <th scope="col">結束時間</th>
                <th scope="col" className="sch-jobs__msg">訊息</th>
                <th scope="col" className="sch-jobs__ops">操作</th>
              </tr>
            </thead>
            <tbody>
              {jobs.loading && !jobs.data && (
                <tr>
                  <td colSpan={13} role="status">
                    載入中…
                  </td>
                </tr>
              )}
              {rows.map((j) => (
                <tr key={j.id} data-status={j.status}>
                  <th scope="row" className="num">
                    {j.id}
                  </th>
                  <td className="num">{j.ticket_no != null ? `#${j.ticket_no}` : '—'}</td>
                  <td>{QUEUE_KIND_LABELS[j.kind] ?? j.kind}</td>
                  <td>
                    <StatusBadge tone={STATUS_TONE[j.status] ?? 'neutral'}>{JOB_STATUS_LABELS[j.status] ?? j.status}</StatusBadge>
                    {j.status === 'queued' && j.position ? <span className="text-muted">（第 {j.position} 位）</span> : null}
                  </td>
                  <td>{jobGpuText(j)}</td>
                  <td>{j.user}</td>
                  <td>{j.gpu_group ?? '—'}</td>
                  <td>{j.queue}</td>
                  <td>{formatTime(j.created_at)}</td>
                  <td>{formatTime(j.started_at)}</td>
                  <td>{formatTime(j.finished_at)}</td>
                  <td className="sch-jobs__msg">
                    <FailureNote job={j} />
                    {j.message || (j.status === 'queued' && j.wait_reason ? '' : '—')}
                    {attemptText(j) ? <span className="text-muted">（{attemptText(j)}）</span> : null}
                    {j.status === 'queued' && j.wait_reason ? <span className="gpu-wait">等待原因：{j.wait_reason}</span> : null}
                    <VramSuggestion job={j} busy={busy} onResubmit={(mib) => void resubmit(j, mib)} />
                  </td>
                  <td className="sch-jobs__ops">
                    <div className="row-actions">
                      <button
                        type="button"
                        className="btn btn--secondary btn--small"
                        aria-label={`工作 ${j.id} 詳情`}
                        onClick={() => {
                          setResubmitError(null);
                          setDetailId(j.id);
                        }}
                      >
                        詳情
                      </button>
                    {isOpen(j.status) ? (
                      <>
                        {j.status === 'queued' && (
                          <button
                            type="button"
                            className="btn btn--secondary btn--small"
                            aria-label={`暫存工作 ${j.id}`}
                            title="移出佇列並保存，稍後再恢復排隊（已開始執行的工作不能暫存）"
                            disabled={busy}
                            onClick={() => void queueAction(j, 'hold')}
                          >
                            暫存
                          </button>
                        )}
                        {j.status === 'held' && (
                          <button
                            type="button"
                            className="btn btn--primary btn--small"
                            aria-label={`恢復排隊工作 ${j.id}`}
                            disabled={busy}
                            onClick={() => void queueAction(j, 'resume')}
                          >
                            恢復排隊
                          </button>
                        )}
                        {j.status === 'running' && (
                          <button
                            type="button"
                            className="btn btn--secondary btn--small"
                            aria-label={`讓工作 ${j.id} 立即失敗`}
                            title="測試用：讓這件工作現在就以失敗結束並釋放區塊，示範下一件接著執行"
                            disabled={busy}
                            onClick={() => void failNow(j)}
                          >
                            立即失敗
                          </button>
                        )}
                        <button
                          type="button"
                          className="btn btn--secondary btn--small"
                          aria-label={`取消工作 ${j.id}`}
                          onClick={() => {
                            setNotice(null);
                            setCancelError(null);
                            setCancelling(j);
                          }}
                        >
                          取消
                        </button>
                      </>
                    ) : null}
                    {j.status === 'failed' && !j.suggested_vram_mib ? (
                      <button
                        type="button"
                        className="btn btn--secondary btn--small"
                        aria-label={`重新送出工作 ${j.id}`}
                        title="平台不會自動重試；確認原因後再手動重新送出"
                        disabled={busy}
                        onClick={() => void resubmitSame(j)}
                      >
                        重新送出
                      </button>
                    ) : null}
                    </div>
                  </td>
                </tr>
              ))}
              {jobs.data?.length === 0 && (
                <tr>
                  <td colSpan={13}>這個專案還沒有工作</td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
        {pager}
      </section>

      <JobDetail
        job={(jobs.data ?? []).find((j) => j.id === detailId) ?? null}
        onClose={() => setDetailId(null)}
        busy={busy}
        error={resubmitError}
        onResubmit={(j, mib) => void resubmit(j, mib)}
      />

      {cancelling && (
        <ConfirmDialog
          title="取消工作"
          confirmLabel="確定取消工作"
          cancelLabel="不要取消"
          busy={busy}
          onConfirm={() => void confirmCancel()}
          onCancel={() => setCancelling(null)}
        >
          <p>
            確定要取消工作 <strong>{cancelling.id}</strong>（{JOB_STATUS_LABELS[cancelling.status]}）嗎？取消後無法恢復。
          </p>
        </ConfirmDialog>
      )}
    </SchedulingPage>
  );
}

function submittedText(job: Job): string {
  const ticket = job.ticket_no != null ? `，號碼牌 #${job.ticket_no}` : '';
  const pos = job.status === 'queued' && job.position ? `，目前第 ${job.position} 位` : '';
  return `已送出工作 ${job.id}，進入佇列 ${job.queue}${ticket}${pos}`;
}

/** 工作詳情（右側滑出）：號碼牌、順位、GPU 需求與來源、使用的區塊、最高用量、等待原因、失敗建議。 */
function JobDetail({ job, onClose, busy, error, onResubmit }: {
  job: Job | null;
  onClose: () => void;
  busy: boolean;
  error: unknown;
  onResubmit: (job: Job, vramMib: number) => void;
}) {
  return (
    <SlideOver open={job !== null} title={job ? `工作 ${job.id} 詳情` : ''} onClose={onClose}>
      {job ? (
        <div className="stack">
          <InfoList
            items={[
              { label: '狀態', value: <StatusBadge tone={STATUS_TONE[job.status] ?? 'neutral'}>{JOB_STATUS_LABELS[job.status] ?? job.status}</StatusBadge> },
              { label: '種類', value: QUEUE_KIND_LABELS[job.kind] ?? job.kind },
              { label: '佇列', value: job.queue },
              { label: '號碼牌', value: job.ticket_no != null ? `#${job.ticket_no}` : '—' },
              ...(job.status === 'queued' ? [{ label: '目前順位', value: job.position ? `第 ${job.position} 位` : '—' }] : []),
              ...(job.status === 'queued' && job.wait_reason ? [{ label: '等待原因', value: job.wait_reason }] : []),
              { label: 'GPU 張數', value: job.gpu_count ? `${job.gpu_count} 張` : '—' },
              { label: 'VRAM 需求（每張）', value: job.vram_mib ? mibToGb(job.vram_mib) : '—' },
              { label: 'VRAM 來源', value: vramSourceLabel(job.vram_source) || '—' },
              { label: '使用的區塊', value: blocksText(job.gpu_blocks) || '—' },
              { label: '實際最高用量', value: job.peak_vram_mib ? mibToGb(job.peak_vram_mib) : '—' },
              { label: '建立時間', value: formatTime(job.created_at) },
              { label: '開始時間', value: formatTime(job.started_at) },
              { label: '結束時間', value: formatTime(job.finished_at) },
              { label: '訊息', value: job.message || '—' },
              { label: 'Kubernetes Job', value: <span className="mono">{job.k8s_name}</span> },
            ]}
          />
          <VramSuggestion job={job} busy={busy} onResubmit={(mib) => onResubmit(job, mib)} />
          <SubmitErrorAlert error={error} />
        </div>
      ) : null}
    </SlideOver>
  );
}
