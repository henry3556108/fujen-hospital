import { useState, type FormEvent } from 'react';
import { useResource } from '../../api/useResource';
import { useSession } from '../../auth/SessionContext';
import { ApiErrorAlert, Card } from '../../components/ui';
import { formatTime } from '../../components/format';
import { SchedulingPage } from './SchedulingRoutes';
import type { JobResourceProfile } from './types';

export const JOB_RESOURCES_PATH = '/api/admin/cluster/job-resources';

const cores = (v: number | null) => (v == null ? '不設上限' : `${v} 核`);
const mem = (mb: number) => (mb >= 1024 && mb % 1024 === 0 ? `${mb / 1024} GB` : `${mb} MB`);

/** 這種工作最小的佇列配額（多個 GPU 佇列取小的）；讀不到時為 null */
export function quotaOf(p: JobResourceProfile): { cpu: number | null; memoryMb: number | null } {
  const cpus = p.queues.map((q) => q.cpu_quota).filter((v): v is number => v != null);
  const mems = p.queues.map((q) => q.memory_quota_mb).filter((v): v is number => v != null);
  return { cpu: cpus.length ? Math.min(...cpus) : null, memoryMb: mems.length ? Math.min(...mems) : null };
}

/** 送出前在畫面上先檢查（伺服器也會再檢查一次）；回傳錯誤訊息或 null */
export function checkProfile(p: JobResourceProfile, req: number, lim: number | null, memMb: number): string | null {
  if (!(req >= 0.1)) return 'CPU 需求最少 0.1 核';
  if (lim != null && !(lim >= req)) return 'CPU 上限不能小於 CPU 需求';
  if (!(memMb >= 256)) return '記憶體上限最少 256 MB';
  const q = quotaOf(p);
  if (q.cpu != null && req > q.cpu) return `CPU 需求 ${req} 核超過佇列配額 ${q.cpu} 核，這種工作會永遠排不進去`;
  if (q.memoryMb != null && memMb > q.memoryMb) return `記憶體上限超過佇列配額 ${mem(q.memoryMb)}，這種工作會永遠排不進去`;
  return null;
}

function EditForm({ profile, onDone }: { profile: JobResourceProfile; onDone: (p: JobResourceProfile | null) => void }) {
  const { api } = useSession();
  const [req, setReq] = useState(String(profile.cpu_request));
  const [lim, setLim] = useState(profile.cpu_limit == null ? '' : String(profile.cpu_limit));
  const [memMb, setMemMb] = useState(String(profile.memory_mb));
  const [error, setError] = useState<unknown>(null);
  const [local, setLocal] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const id = (s: string) => `jr-${profile.key}-${s}`;
  const q = quotaOf(profile);

  async function submit(e: FormEvent) {
    e.preventDefault();
    const limit = lim.trim() === '' ? null : Number(lim);
    const problem = checkProfile(profile, Number(req), limit, Number(memMb));
    setLocal(problem);
    setError(null);
    if (problem) return;
    setBusy(true);
    try {
      onDone(await api.put<JobResourceProfile>(`${JOB_RESOURCES_PATH}/${profile.key}`, {
        cpu_request: Number(req), cpu_limit: limit, memory_mb: Number(memMb),
      }));
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  }

  async function reset() {
    setBusy(true);
    setError(null);
    try {
      onDone(await api.delete<JobResourceProfile>(`${JOB_RESOURCES_PATH}/${profile.key}`));
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  }

  return (
    <form aria-label={`修改「${profile.label}」的資源`} className="sch-form" onSubmit={submit} noValidate>
      {local && <p className="field__error" role="alert">{local}</p>}
      <ApiErrorAlert error={error} />
      <div className="field">
        <label htmlFor={id('req')}>CPU 需求（核）</label>
        <input id={id('req')} className="input" type="number" step="0.1" min={0.1} value={req}
          onChange={(e) => setReq(e.target.value)} aria-describedby={id('req-hint')} aria-invalid={!!local || undefined} />
        <span id={id('req-hint')} className="field__hint">
          排程保證給的核數，計入佇列配額{q.cpu != null ? `（佇列配額 ${q.cpu} 核）` : ''}
        </span>
      </div>
      <div className="field">
        <label htmlFor={id('lim')}>CPU 上限（核，空白＝不設上限）</label>
        <input id={id('lim')} className="input" type="number" step="0.1" min={0.1} value={lim}
          onChange={(e) => setLim(e.target.value)} aria-describedby={id('lim-hint')} />
        <span id={id('lim-hint')} className="field__hint">最多可用到的核數；也決定訓練程式的執行緒數</span>
      </div>
      <div className="field">
        <label htmlFor={id('mem')}>記憶體上限（MB）</label>
        <input id={id('mem')} className="input" type="number" step="256" min={256} value={memMb}
          onChange={(e) => setMemMb(e.target.value)} aria-describedby={id('mem-hint')} />
        <span id={id('mem-hint')} className="field__hint">
          超過會被系統中止（OOMKilled）{q.memoryMb != null ? `；佇列配額 ${mem(q.memoryMb)}` : ''}
        </span>
      </div>
      <div className="row-actions">
        <button type="submit" className="btn btn--primary" disabled={busy}>{busy ? '儲存中…' : '儲存'}</button>
        <button type="button" className="btn btn--secondary" onClick={() => onDone(null)} disabled={busy}>取消</button>
        {profile.customized && (
          <button type="button" className="btn btn--secondary" onClick={() => void reset()} disabled={busy}>恢復預設值</button>
        )}
      </div>
    </form>
  );
}

/**
 * 工作資源設定：平台送進排程的每種工作（訓練、批次推論、資料清洗）要多少 CPU、記憶體。
 * 儲存後只影響之後新送出的工作；已在排隊或執行的不變。
 */
export function JobResourcesPage() {
  const { api } = useSession();
  const list = useResource(() => api.get<JobResourceProfile[]>(JOB_RESOURCES_PATH), []);
  const [editing, setEditing] = useState<string | null>(null);
  const [saved, setSaved] = useState<string | null>(null);
  const rows = list.data ?? [];

  function done(p: JobResourceProfile | null) {
    if (p) {
      list.setData(rows.map((r) => (r.key === p.key ? p : r)));
      setSaved(`已儲存「${p.label}」：之後新送出的工作套用新設定，已在排隊或執行的不變。`);
    }
    setEditing(null);
  }

  return (
    <SchedulingPage
      title="GPU／CPU 伺服器管理"
      subtitle="設定每種工作的 CPU 需求、CPU 上限與記憶體上限。排程依「CPU 需求」計入佇列配額，超過配額的設定會排不進去。"
    >
      <ApiErrorAlert error={list.error} />
      {saved && <p role="status" className="field__hint">{saved}</p>}
      <Card title="工作資源設定" flush>
        <div className="table-wrap">
          <table className="table" aria-label="工作資源設定">
            <thead>
              <tr>
                <th scope="col">工作種類</th>
                <th scope="col">所屬佇列（配額）</th>
                <th scope="col">CPU 需求</th>
                <th scope="col">CPU 上限</th>
                <th scope="col">記憶體上限</th>
                <th scope="col">最後修改</th>
                <th scope="col"><span className="visually-hidden">操作</span></th>
              </tr>
            </thead>
            <tbody>
              {rows.map((p) => (
                <tr key={p.key} data-testid={`job-resource-${p.key}`}>
                  <td>
                    <strong>{p.label}</strong>
                    <div className="text-muted">{p.description}</div>
                  </td>
                  <td>
                    {p.queues.length === 0 ? '—' : p.queues.map((q) => (
                      <div key={q.queue}>
                        {q.queue}
                        {q.cpu_quota != null && (
                          <span className="text-muted">（{q.cpu_quota} 核{q.memory_quota_mb != null ? `・${mem(q.memory_quota_mb)}` : ''}）</span>
                        )}
                      </div>
                    ))}
                  </td>
                  <td>{cores(p.cpu_request)}</td>
                  <td>{cores(p.cpu_limit)}</td>
                  <td>{mem(p.memory_mb)}</td>
                  <td>{p.customized ? `${p.updated_by}・${p.updated_at ? formatTime(p.updated_at) : ''}` : <span className="text-muted">預設值</span>}</td>
                  <td>
                    <button type="button" className="btn btn--secondary btn--sm" onClick={() => { setSaved(null); setEditing(p.key); }}
                      aria-label={`編輯「${p.label}」`}>
                      編輯
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Card>
      {editing && rows.find((r) => r.key === editing) && (
        <Card title={`編輯「${rows.find((r) => r.key === editing)!.label}」`}>
          <EditForm profile={rows.find((r) => r.key === editing)!} onDone={done} />
        </Card>
      )}
    </SchedulingPage>
  );
}
