import { useEffect, useState, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { useResource } from '../../api/useResource';
import { useSession } from '../../auth/SessionContext';
import { ApiErrorAlert, Badge, Toast } from '../../components/ui';
import { formatTime } from '../../components/format';
import { SchedulingPage } from './SchedulingRoutes';
import {
  JOB_STATUS_LABELS,
  blocksText,
  formatCores,
  formatGb,
  isSharedCapacity,
  JOB_STATUS_TONE,
  mibToGb,
  QUEUE_KIND_LABELS,
  vramSourceLabel,
  type QueueJob,
  type QueueOverview,
} from './types';
import './gpu.css';

// 佇列標題沿用（驗收腳本以標題找佇列卡）
const QUEUE_NAMES: Record<string, string> = {
  'gpu-exclusive': 'GPU 獨占池（gpu-exclusive）',
  'gpu-shared': 'GPU 共享池（gpu-shared）',
  'cpu-data': 'CPU 資料處理（cpu-data）',
};

/** 欄頭底色：獨占＝青綠、共享＝藍、CPU＝橘（設計稿 B22） */
const QUEUE_TONE: Record<string, string> = {
  'gpu-exclusive': 'exclusive',
  'gpu-shared': 'shared',
  'cpu-data': 'cpu',
};

function linkText(j: QueueJob): string {
  if (j.training_run) return `訓練 #${j.training_run.id}：${j.training_run.name}`;
  if (j.inference_id !== null) return `批次推論 #${j.inference_id}`;
  return '—';
}

const same = (a: number[], b: number[]) => a.length === b.length && a.every((x, i) => x === b[i]);

/** 每個佇列先顯示的等待中／暫存工作件數；超過時按「顯示全部」展開 */
const FIRST_N = 10;

/** 自動更新間隔 */
export const POLL_MS = 5000;

/** 後台佇列順序（設計稿 B22）：每個佇列一欄；執行中的工作固定在前；等待中的可調整先後（套用後依新順序開始）、暫存或恢復排隊。 */
export function QueueOrderPage() {
  const { api } = useSession();
  const queues = useResource(() => api.get<QueueOverview[]>('/api/admin/queues'));
  // 尚未套用的順序（依佇列）；重新整理或套用後清掉
  const [drafts, setDrafts] = useState<Record<string, number[]>>({});
  const [error, setError] = useState<unknown>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // 等待中／暫存超過 FIRST_N 件時，已展開全部的佇列
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});

  // 有工作在排隊或執行時每 5 秒自動更新（smoke G5-08：套用順序後要看到工作開始執行）。
  // 只重新讀取、不清掉尚未套用的順序（drafts）；畫面上已有資料時不顯示「載入中」。
  const { reload } = queues;
  const active = (queues.data ?? []).some((q) => q.running.length + q.waiting.length > 0);
  useEffect(() => {
    if (!active) return;
    const timer = window.setInterval(reload, POLL_MS);
    return () => window.clearInterval(timer);
  }, [active, reload]);

  function refresh() {
    setDrafts({});
    queues.reload();
  }

  async function run(call: () => Promise<string>) {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      setNotice(await call());
      refresh();
    } catch (err) {
      setError(err);
      refresh();
    } finally {
      setBusy(false);
    }
  }

  function move(q: QueueOverview, order: number[], index: number, delta: number) {
    const next = [...order];
    const [item] = next.splice(index, 1);
    next.splice(index + delta, 0, item);
    setDrafts((d) => ({ ...d, [q.queue]: next }));
  }

  return (
    <SchedulingPage
      title="佇列排程"
      subtitle="依號碼牌放行工作；可調整排隊順序（號碼牌不變）"
      actions={
        <>
          <Link className="btn btn--secondary" to="/admin/compute/capacity">
            GPU 容量與區塊
          </Link>
          <button type="button" className="btn btn--secondary" onClick={refresh} disabled={(queues.loading && !queues.data) || busy}>
            重新整理
          </button>
        </>
      }
    >
      <p className="text-muted" role="status">
        {active ? '有工作在排隊或執行中，每 5 秒自動更新（尚未套用的順序會保留）。' : '目前沒有排隊或執行中的工作。'}
      </p>
      <p className="text-muted">
        每個 GPU 池各自發號碼牌（#N），嚴格照順序放行：排第一的工作資源不夠時，後面的也要等，不會插隊。
        執行中的工作不能移動；等待中的工作可用 ↑／↓ 調整後按「套用順序」（號碼牌不變，只改目前順位），
        或「暫存」移出佇列，之後「恢復排隊」會排到最後。研究者取消自己的工作仍在訓練紀錄操作。
      </p>
      <Toast message={notice} onClose={() => setNotice(null)} />
      <ApiErrorAlert error={error} />
      <ApiErrorAlert error={queues.error} />
      {queues.loading && !queues.data && <p role="status">載入中…</p>}
      <div className="sch-board">
        {(queues.data ?? []).map((q) => {
          const byId = new Map(q.waiting.map((j) => [j.id, j]));
          const current = q.waiting.map((j) => j.id);
          const draft = drafts[q.queue];
          const order = draft && draft.length === current.length && draft.every((id) => byId.has(id)) ? draft : current;
          const changed = !same(order, current);
          const empty = q.running.length + q.waiting.length + q.held.length === 0;
          // ↑／↓ 要能跨過任何一件，所以不分頁：先顯示前 FIRST_N 件，其餘按「顯示全部」展開
          const all = expanded[q.queue] ?? false;
          const hidden = all ? 0 : Math.max(0, order.length - FIRST_N) + Math.max(0, q.held.length - FIRST_N);
          return (
            <section key={q.queue} className={`ui-card sch-queue sch-queue--${QUEUE_TONE[q.queue] ?? 'other'}`} aria-labelledby={`queue-${q.queue}`}>
              <div className="sch-queue__head">
                <h2 id={`queue-${q.queue}`} className="sch-queue__title">
                  {QUEUE_NAMES[q.queue] ?? q.queue}
                </h2>
                <span className="sch-queue__counts">
                  執行中 {q.running.length}・等待中 {q.waiting.length}
                  {q.held.length > 0 && `・已暫存 ${q.held.length}`}
                </span>
              </div>
              <PoolCapacity q={q} />
              {q.usage && (q.usage.cpu || q.usage.memory || (q.usage.gpu && !q.capacity)) && (
                <p className="sch-queue__quota text-muted" aria-label={`佇列 ${q.queue} 的配額用量`}>
                  配額用量：
                  {[
                    q.usage.gpu && !q.capacity && `GPU ${q.usage.gpu.used}／${q.usage.gpu.quota} 份`,
                    q.usage.cpu && `CPU ${formatCores(q.usage.cpu.used)}／${formatCores(q.usage.cpu.quota)} 核`,
                    q.usage.memory && `記憶體 ${formatGb(q.usage.memory.used)}／${formatGb(q.usage.memory.quota)} GB`,
                  ]
                    .filter(Boolean)
                    .join('・')}
                </p>
              )}
              {empty ? (
                <p className="text-muted sch-queue__empty">這個佇列沒有進行中的工作。</p>
              ) : (
                <table aria-label={`佇列 ${q.queue}`} className="sch-queue__table">
                  <thead className="visually-hidden">
                    <tr>
                      <th scope="col">順序</th>
                      <th scope="col">工作 ID</th>
                      <th scope="col">內容</th>
                      <th scope="col">操作</th>
                    </tr>
                  </thead>
                  <tbody>
                    {q.running.map((j) => (
                      <Row key={j.id} job={j} order={j.admitted ? '即將開始' : '執行中'} tone="running">
                        <span className="text-muted">不可移動</span>
                      </Row>
                    ))}
                    {(all ? order : order.slice(0, FIRST_N)).map((id, i) => {
                      const j = byId.get(id)!;
                      return (
                        <Row key={id} job={j} order={`第 ${i + 1} 位`} tone="waiting">
                          <div className="sch-queue__moves">
                            <button
                              type="button"
                              className="ui-icon-btn sch-move"
                              aria-label={`上移工作 ${id}`}
                              disabled={i === 0 || busy}
                              onClick={() => move(q, order, i, -1)}
                            >
                              ↑
                            </button>
                            <button
                              type="button"
                              className="ui-icon-btn sch-move"
                              aria-label={`下移工作 ${id}`}
                              disabled={i === order.length - 1 || busy}
                              onClick={() => move(q, order, i, 1)}
                            >
                              ↓
                            </button>
                            <button
                              type="button"
                              className="btn btn--secondary btn--small"
                              aria-label={`暫存工作 ${id}`}
                              disabled={busy}
                              onClick={() =>
                                void run(async () => {
                                  await api.post(`/api/admin/jobs/${id}/hold`);
                                  return `已暫存工作 ${id}`;
                                })
                              }
                            >
                              暫存
                            </button>
                          </div>
                        </Row>
                      );
                    })}
                    {(all ? q.held : q.held.slice(0, FIRST_N)).map((j) => (
                      <Row key={j.id} job={j} order={`暫存（${j.held_by ?? ''}，${formatTime(j.held_at)}）`} tone="held">
                        <button
                          type="button"
                          className="btn btn--secondary btn--small"
                          aria-label={`恢復排隊工作 ${j.id}`}
                          disabled={busy}
                          onClick={() =>
                            void run(async () => {
                              await api.post(`/api/admin/jobs/${j.id}/resume`);
                              return `工作 ${j.id} 已恢復排隊（排在佇列最後）`;
                            })
                          }
                        >
                          恢復排隊
                        </button>
                      </Row>
                    ))}
                  </tbody>
                </table>
              )}
              {(order.length > FIRST_N || q.held.length > FIRST_N) && (
                <button
                  type="button"
                  className="btn btn--secondary btn--small sch-queue__more"
                  aria-expanded={all}
                  onClick={() => setExpanded((x) => ({ ...x, [q.queue]: !all }))}
                >
                  {all ? `只顯示前 ${FIRST_N} 件` : `顯示全部（另有 ${hidden} 件）`}
                </button>
              )}
              {changed && (
                <p className="text-muted sch-queue__pending" role="status">
                  順序已調整，尚未套用。
                </p>
              )}
              <div className="sch-queue__foot">
                <button
                  type="button"
                  className="btn btn--secondary btn--small"
                  disabled={!changed || busy}
                  onClick={() => setDrafts((d) => ({ ...d, [q.queue]: current }))}
                >
                  還原
                </button>
                <button
                  type="button"
                  className="btn btn--primary btn--small"
                  aria-label={`套用 ${q.queue} 的順序`}
                  disabled={!changed || busy}
                  onClick={() =>
                    void run(async () => {
                      await api.put(`/api/admin/queues/${q.queue}/order`, { job_ids: order });
                      return `已套用 ${q.queue} 的順序：${order.join('、')}`;
                    })
                  }
                >
                  套用順序
                </button>
              </div>
            </section>
          );
        })}
      </div>
    </SchedulingPage>
  );
}

/** 池標題的容量：獨佔＝區塊數；共享＝VRAM（上限、使用中、常駐保留、剩餘、同時執行數） */
function PoolCapacity({ q }: { q: QueueOverview }) {
  const c = q.capacity;
  if (!c) return null;
  if (isSharedCapacity(c)) {
    return (
      <p className="gpu-pool-cap" aria-label={`佇列 ${q.queue} 的容量`} data-testid={`capacity-${q.queue}`}>
        上限 {mibToGb(c.total_mib)}・使用中 {mibToGb(c.used_mib)}・常駐保留 {mibToGb(c.resident_mib)}・剩餘 {mibToGb(c.free_mib)}
        <br />
        一件最多 {mibToGb(c.max_vram_mib)}・同時執行 {c.running}／{c.max_concurrent} 件
      </p>
    );
  }
  return (
    <p className="gpu-pool-cap" aria-label={`佇列 ${q.queue} 的容量`} data-testid={`capacity-${q.queue}`}>
      上限 {c.blocks} 塊・使用中 {c.used_blocks} 塊・剩餘 {Math.max(0, c.blocks - c.used_blocks)} 塊
      <br />
      每塊最多 {mibToGb(c.max_vram_mib)}
    </p>
  );
}

/** 「2 張 × 12.0 GB（依歷史紀錄）」；不是 GPU 工作回空字串 */
function gpuText(job: QueueJob): string {
  if (!job.gpu_count || !job.vram_mib) return '';
  const src = vramSourceLabel(job.vram_source);
  return `${job.gpu_count} 張 × ${mibToGb(job.vram_mib)}${src ? `（${src}）` : ''}`;
}

function Row({ job, order, tone, children }: { job: QueueJob; order: string; tone: 'running' | 'waiting' | 'held'; children: ReactNode }) {
  const gpu = gpuText(job);
  return (
    <tr data-status={job.status} className={`sch-job sch-job--${tone}`}>
      <td className="sch-job__order">
        {job.ticket_no != null ? (
          <>
            <span className="gpu-ticket" aria-label={`號碼牌 ${job.ticket_no}`}>#{job.ticket_no}</span>{' '}
          </>
        ) : null}
        {order}
      </td>
      <th scope="row" className="sch-job__id">
        {job.id}
      </th>
      <td className="sch-job__info">
        <span>
          {job.project_name || `#${job.project_id}`}｜{job.user}
        </span>
        <span className="text-muted">
          {QUEUE_KIND_LABELS[job.kind] ?? job.kind}・{linkText(job)}
        </span>
        {gpu ? <span data-testid={`gpu-request-${job.id}`}>GPU：{gpu}</span> : null}
        {tone === 'running' && job.gpu_blocks ? <span className="text-muted">使用 {blocksText(job.gpu_blocks)}</span> : null}
        {tone === 'waiting' && job.wait_reason ? (
          <span className="gpu-wait" data-testid={`wait-reason-${job.id}`}>
            等待原因：{job.wait_reason}
          </span>
        ) : null}
        <span className="sch-job__meta">
          <Badge tone={JOB_STATUS_TONE[job.status] ?? 'neutral'}>
            {job.admitted ? '即將開始' : (JOB_STATUS_LABELS[job.status] ?? job.status)}
          </Badge>
          <span className="text-muted">{formatTime(job.started_at ?? job.created_at)}</span>
        </span>
      </td>
      <td className="sch-job__actions">{children}</td>
    </tr>
  );
}
