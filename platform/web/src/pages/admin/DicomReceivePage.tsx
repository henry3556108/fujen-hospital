import { useState, type FormEvent } from 'react';
import type { Project } from '../../api/types';
import { useResource } from '../../api/useResource';
import { useSession } from '../../auth/SessionContext';
import { Alert, ApiErrorAlert } from '../../components/Alert';
import { ConfirmDialog } from '../../components/ConfirmDialog';
import { formatDicomDate, formatTime } from '../../components/format';
import { Icon } from '../../components/Icon';
import { Badge, Card, InfoList, PageHeader, SlideOver, Toast, usePaged, type BadgeTone } from '../../components/ui';
import './admin.css';

// 與 platform/api/app/imaging/receive.py、receive_router.py 的回應形狀一致。

export interface ReceiveRoute {
  id: number;
  calling_aet: string;
  /** 設備 IP 或網段；空白＝升級前建立的對應（收到的影像放待指派） */
  source_host: string;
  project_id: number;
  project_name: string;
  note: string;
  created_by: string;
  created_at: string | null;
}

export interface ReceiveOverview {
  counts: Record<'assigned' | 'pending' | 'discarded' | 'failed', number> & { existing?: number };
  last_change: number;
  checked_at: string | null;
  poll_seconds: number;
  node_configured: boolean;
  routes: ReceiveRoute[];
}

export interface PendingStudy {
  study_instance_uid: string;
  accession_number: string;
  patient_id: string;
  study_date: string;
  study_description: string;
  modalities: string[];
  remote_aets: string[];
  instances: number;
  received_at: string | null;
}

export interface ReceivedInstance {
  id: number;
  sop_instance_uid: string;
  study_instance_uid: string;
  accession_number: string;
  patient_id: string;
  modality: string;
  remote_aet: string;
  remote_ip: string;
  /** existing：設備重送平台已收過的影像，專案已有或已在待指派，不再重複處理 */
  status: 'assigned' | 'pending' | 'discarded' | 'failed' | 'existing';
  status_label: string;
  project_id: number | null;
  project_name: string;
  reason: string;
  handled_by: string;
  received_at: string | null;
}

interface SyncResult {
  skipped?: boolean;
  assigned?: number;
  pending?: number;
  failed?: number;
  existing?: number;
}

const STATUS_TONE: Record<ReceivedInstance['status'], BadgeTone> = {
  assigned: 'success',
  pending: 'warning',
  discarded: 'neutral',
  failed: 'error',
  existing: 'neutral',
};

const BASE = '/api/admin/dicom-receive';

/** 招標四-4：管理後台「DICOM 接收」：呼叫端 AE Title 對應專案、待指派、接收紀錄。 */
export function DicomReceivePage() {
  const { api } = useSession();
  const overview = useResource(() => api.get<ReceiveOverview>(BASE));
  const pending = useResource(() => api.get<PendingStudy[]>(`${BASE}/pending`));
  const received = useResource(() => api.get<ReceivedInstance[]>(`${BASE}/received`));
  const projects = useResource(() => api.get<Project[]>('/api/admin/projects'));
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);

  function reloadAll() {
    overview.reload();
    pending.reload();
    received.reload();
  }

  async function run(action: () => Promise<string>) {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      setNotice(await action());
      reloadAll();
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  }

  const syncNow = () =>
    run(async () => {
      const r = await api.post<SyncResult>(`${BASE}/sync`, {});
      if (r.skipped) return '另一個檢查正在進行，請稍後再看。';
      const existing = r.existing ? `，已存在（專案已有或已在待指派）${r.existing} 張` : '';
      return `已檢查：新登記到專案 ${r.assigned ?? 0} 張，待指派 ${r.pending ?? 0} 張，失敗 ${r.failed ?? 0} 張${existing}。`;
    });

  const o = overview.data;
  const { rows: receivedRows, pager: receivedPager } = usePaged(received.data, { label: '接收紀錄分頁' });
  return (
    <div className="adm-page">
      <PageHeader
        title="DICOM 接收"
        subtitle="院內設備以 DICOM（C-STORE）送到平台（AE Title PLATFORM）的影像，依呼叫端 AE Title 與設備 IP 自動登記到專案；沒有對應或 IP 不符的放在「待指派」，由管理者指派。"
      />
      <ApiErrorAlert error={overview.error ?? error} />
      <Toast message={notice} onClose={() => setNotice(null)} />

      <Card
        title="接收狀態"
        extra={
          <button type="button" className="btn btn--secondary" disabled={busy} onClick={() => void syncNow()}>
            <Icon name="refresh" /> 立即檢查
          </button>
        }
      >
        <InfoList
          items={[
            { label: '平台 DICOM 節點', value: 'AE Title PLATFORM；院內設備連主機 IP 的 DICOM 連接埠（依部署設定，預設 30424）' },
            { label: '可用的 DICOM 指令', value: '只收不查：C-ECHO（測試連線）、C-STORE（送影像）。不接受 C-FIND、C-MOVE、C-GET' },
            { label: '查詢影像', value: '請用 DICOMweb（QIDO-RS），需帶平台權杖；只回你有權限的專案與檢查編號（Accession）清單範圍內的研究' },
            { label: '自動檢查', value: o ? (o.poll_seconds > 0 ? `每 ${o.poll_seconds} 秒` : '未開啟（請按「立即檢查」）') : '—' },
            { label: '最後檢查', value: o?.checked_at ? formatTime(o.checked_at) : '尚未檢查' },
            {
              label: '累計',
              value: o
                ? `已登記到專案 ${o.counts.assigned} 張、待指派 ${o.counts.pending} 張、已捨棄 ${o.counts.discarded} 張、失敗 ${o.counts.failed} 張` +
                  (o.counts.existing ? `、重送已存在 ${o.counts.existing} 張` : '')
                : '—',
            },
          ]}
        />
        {o && !o.node_configured && <Alert tone="warning">平台 API 未設定影像節點（ORTHANC_URL），無法接收。</Alert>}
      </Card>

      <RoutesCard
        routes={o?.routes ?? []}
        projects={projects.data ?? []}
        onChanged={(message) => {
          setNotice(message);
          reloadAll();
        }}
      />

      <PendingCard
        studies={pending.data ?? []}
        error={pending.error}
        projects={projects.data ?? []}
        onChanged={(message) => {
          setNotice(message);
          reloadAll();
        }}
      />

      <Card title="接收紀錄（最近 100 張）">
        <ApiErrorAlert error={received.error} />
        <div className="table-wrap">
          <table aria-label="接收紀錄">
            <thead>
              <tr>
                <th scope="col">收到時間</th>
                <th scope="col">呼叫端 AE Title</th>
                <th scope="col">來源 IP</th>
                <th scope="col">檢查編號（Accession）</th>
                <th scope="col">病歷號</th>
                <th scope="col">Modality</th>
                <th scope="col">狀態</th>
                <th scope="col">專案</th>
                <th scope="col">處理者</th>
                <th scope="col">原因</th>
              </tr>
            </thead>
            <tbody>
              {receivedRows.map((r) => (
                <tr key={r.id}>
                  <td>{formatTime(r.received_at)}</td>
                  <td>{r.remote_aet || '—'}</td>
                  <td>{r.remote_ip || '—'}</td>
                  <td>{r.accession_number || '—'}</td>
                  <td>{r.patient_id || '—'}</td>
                  <td>{r.modality || '—'}</td>
                  <td>
                    <Badge tone={STATUS_TONE[r.status] ?? 'neutral'}>{r.status_label}</Badge>
                  </td>
                  <td>{r.project_name || '—'}</td>
                  <td>{r.handled_by || '—'}</td>
                  <td>{r.reason || '—'}</td>
                </tr>
              ))}
              {received.data && received.data.length === 0 && (
                <tr>
                  <td colSpan={10}>還沒有收到任何影像</td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
        {receivedPager}
      </Card>
    </div>
  );
}

function ProjectSelect({ id, projects, value, onChange }: { id: string; projects: Project[]; value: string; onChange: (v: string) => void }) {
  return (
    <select id={id} className="select" value={value} onChange={(e) => onChange(e.target.value)}>
      <option value="">請選擇專案</option>
      {projects.map((p) => (
        <option key={p.id} value={String(p.id)}>
          {p.name}
        </option>
      ))}
    </select>
  );
}

function RoutesCard({ routes, projects, onChanged }: { routes: ReceiveRoute[]; projects: Project[]; onChanged: (message: string) => void }) {
  const { api } = useSession();
  const [aet, setAet] = useState('');
  const [host, setHost] = useState('');
  const [projectId, setProjectId] = useState('');
  const [note, setNote] = useState('');
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  const [deleting, setDeleting] = useState<ReceiveRoute | null>(null);
  const [adding, setAdding] = useState(false);
  const dirty = aet !== '' || host !== '' || projectId !== '' || note !== '';

  function openAdd() {
    setAet('');
    setHost('');
    setProjectId('');
    setNote('');
    setError(null);
    setAdding(true);
  }

  async function add(e: FormEvent) {
    e.preventDefault();
    if (!aet.trim() || !host.trim() || !projectId) {
      setError(new Error('請輸入呼叫端 AE Title、設備 IP，並選擇專案'));
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const r = await api.post<ReceiveRoute>(`${BASE}/routes`, {
        calling_aet: aet.trim(),
        source_host: host.trim(),
        project_id: Number(projectId),
        note: note.trim(),
      });
      setAdding(false);
      onChanged(`已新增對應：${r.calling_aet}（${r.source_host}）→ ${r.project_name}。之後這台設備送來的影像會自動登記到這個專案。`);
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  }

  async function remove() {
    if (!deleting) return;
    setBusy(true);
    setError(null);
    setAdding(false);
    try {
      await api.delete(`${BASE}/routes/${deleting.id}`);
      onChanged(`已刪除對應：${deleting.calling_aet}。之後這個 AE Title 送來的影像會放在待指派。`);
      setDeleting(null);
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card
      title="呼叫端 AE Title 對應專案"
      extra={
        <button type="button" className="btn btn--primary" onClick={openAdd}>
          新增對應 ＋
        </button>
      }
    >
      <p className="text-muted">
        設備送影像時的 AE Title（呼叫端）加上設備 IP（或網段）對應到哪個專案；兩者都相符才自動登記，AE Title 相同但 IP 不符的放在待指派。平台 DICOM
        節點只收不查：設備只能 C-ECHO 測試連線、C-STORE 送影像，不能用 C-FIND／C-MOVE／C-GET 查詢或取回。查詢影像請用 DICOMweb（QIDO-RS，需帶平台權杖）。
      </p>
      {!adding && <ApiErrorAlert error={error} />}
      <div className="table-wrap">
        <table aria-label="AE Title 對應">
          <thead>
            <tr>
              <th scope="col">呼叫端 AE Title</th>
              <th scope="col">設備 IP／網段</th>
              <th scope="col">專案</th>
              <th scope="col">備註</th>
              <th scope="col">建立者</th>
              <th scope="col">操作</th>
            </tr>
          </thead>
          <tbody>
            {routes.map((r) => (
              <tr key={r.id}>
                <th scope="row">{r.calling_aet}</th>
                <td>{r.source_host || '未設定（影像放待指派，請刪除後重新新增並填設備 IP）'}</td>
                <td>{r.project_name}</td>
                <td>{r.note || '—'}</td>
                <td>{r.created_by}</td>
                <td>
                  <button type="button" className="btn btn--ghost btn--small" aria-label={`刪除 ${r.calling_aet} 的對應`} onClick={() => setDeleting(r)}>
                    刪除
                  </button>
                </td>
              </tr>
            ))}
            {routes.length === 0 && (
              <tr>
                <td colSpan={6}>尚未設定對應，收到的影像都會放在待指派</td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
      <SlideOver open={adding} title="新增對應" onClose={() => setAdding(false)} dirty={dirty} dirtyMessage="新的對應還沒新增。">
        <form aria-label="新增對應" className="adm-form" onSubmit={add} noValidate>
          <div className="field">
            <label htmlFor="recv-aet">呼叫端 AE Title</label>
            <input id="recv-aet" className="input" maxLength={16} value={aet} onChange={(e) => setAet(e.target.value)} placeholder="例如 CT01" />
          </div>
          <div className="field">
            <label htmlFor="recv-host">設備 IP 或網段</label>
            <input
              id="recv-host"
              className="input"
              maxLength={64}
              value={host}
              onChange={(e) => setHost(e.target.value)}
              placeholder="例如 192.168.10.21"
              aria-describedby="recv-host-hint"
            />
            <span id="recv-host-hint" className="field__hint">
              設備送影像時的來源 IP；同一個 AE Title 有多台時可填網段（例如 192.168.10.0/24，最大 /16）。不接受主機名稱。
            </span>
          </div>
          <div className="field">
            <label htmlFor="recv-project">專案</label>
            <ProjectSelect id="recv-project" projects={projects} value={projectId} onChange={setProjectId} />
          </div>
          <div className="field">
            <label htmlFor="recv-note">備註</label>
            <input id="recv-note" className="input" value={note} onChange={(e) => setNote(e.target.value)} placeholder="例如 放射科 CT 室" />
          </div>
          <ApiErrorAlert error={error} />
          <div className="row-actions">
            <button type="submit" className="btn btn--primary" disabled={busy}>
              新增對應
            </button>
          </div>
        </form>
      </SlideOver>
      {deleting && (
        <ConfirmDialog title="刪除對應" confirmLabel="確認刪除" busy={busy} onConfirm={() => void remove()} onCancel={() => setDeleting(null)}>
          <p>
            確定要刪除「<strong>{deleting.calling_aet}</strong> → {deleting.project_name}」嗎？已登記的影像不受影響。
          </p>
        </ConfirmDialog>
      )}
    </Card>
  );
}

function PendingCard({
  studies,
  error: loadError,
  projects,
  onChanged,
}: {
  studies: PendingStudy[];
  error: unknown;
  projects: Project[];
  onChanged: (message: string) => void;
}) {
  const { api } = useSession();
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [projectId, setProjectId] = useState('');
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  const [discarding, setDiscarding] = useState(false);
  const [assigning, setAssigning] = useState(false);
  const { rows, pager } = usePaged(studies, { label: '待指派分頁' });
  const chosen = studies.filter((s) => selected.has(s.study_instance_uid)).map((s) => s.study_instance_uid);

  function toggle(uid: string) {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(uid)) next.delete(uid);
      else next.add(uid);
      return next;
    });
  }

  async function act(kind: 'assign' | 'discard') {
    if (chosen.length === 0) {
      setError(new Error('請先勾選研究'));
      return;
    }
    if (kind === 'assign' && !projectId) {
      setError(new Error('請選擇要指派到的專案'));
      return;
    }
    setBusy(true);
    setError(null);
    try {
      if (kind === 'assign') {
        const r = await api.post<{ jobs: { counts: Record<string, number> }[] }>(`${BASE}/pending/assign`, {
          study_instance_uids: chosen,
          project_id: Number(projectId),
        });
        const imported = r.jobs.reduce((n, j) => n + (j.counts.imported ?? 0) + (j.counts.duplicate ?? 0), 0);
        const name = projects.find((p) => String(p.id) === projectId)?.name ?? '';
        const pending = r.jobs.reduce((n, j) => n + (j.counts.pending ?? 0), 0);
        onChanged(
          pending
            ? `已指派 ${chosen.length} 個研究到專案「${name}」：${imported} 張可在該專案的「數據管理 → 影像清單」看到；${pending} 張的檢查編號（Accession）不在該專案清單內，已送計畫主持人或系統管理者審核，見「數據管理 → 待審核」。`
            : `已指派 ${chosen.length} 個研究（${imported} 張影像）到專案「${name}」，可在該專案的「數據管理 → 影像清單」看到。`,
        );
        setAssigning(false);
        setProjectId('');
      } else {
        const r = await api.post<{ discarded: number }>(`${BASE}/pending/discard`, { study_instance_uids: chosen });
        onChanged(`已捨棄 ${r.discarded} 張影像（不登記到任何專案）。`);
        setDiscarding(false);
      }
      setSelected(new Set());
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card title={`待指派（${studies.length} 個研究）`}>
      <ApiErrorAlert error={loadError ?? (assigning ? null : error)} />
      {studies.length > 0 && (
        <div className="row-actions">
          <span className="text-muted">已勾選 {chosen.length} 個研究</span>
          <button
            type="button"
            className="btn btn--primary"
            disabled={busy || chosen.length === 0}
            onClick={() => {
              setError(null);
              setAssigning(true);
            }}
          >
            指派到專案…
          </button>
          <button type="button" className="btn btn--secondary" disabled={busy || chosen.length === 0} onClick={() => setDiscarding(true)}>
            捨棄
          </button>
        </div>
      )}
      <div className="table-wrap">
        <table aria-label="待指派">
          <thead>
            <tr>
              <th scope="col">
                <span className="visually-hidden">選取</span>
              </th>
              <th scope="col">檢查編號（Accession）</th>
              <th scope="col">病歷號</th>
              <th scope="col">Study Date</th>
              <th scope="col">Study Description</th>
              <th scope="col">Modality</th>
              <th scope="col">呼叫端 AE Title</th>
              <th scope="col" className="num">
                影像數
              </th>
              <th scope="col">收到時間</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((s) => (
              <tr key={s.study_instance_uid}>
                <td>
                  <input
                    type="checkbox"
                    aria-label={`選取 ${s.accession_number || s.study_instance_uid}`}
                    checked={selected.has(s.study_instance_uid)}
                    onChange={() => toggle(s.study_instance_uid)}
                  />
                </td>
                <th scope="row">{s.accession_number || '—'}</th>
                <td>{s.patient_id || '—'}</td>
                <td>{formatDicomDate(s.study_date)}</td>
                <td>{s.study_description || '—'}</td>
                <td>{s.modalities.join('、') || '—'}</td>
                <td>{s.remote_aets.join('、') || '—'}</td>
                <td className="num">{s.instances}</td>
                <td>{formatTime(s.received_at)}</td>
              </tr>
            ))}
            {studies.length === 0 && (
              <tr>
                <td colSpan={9}>沒有待指派的影像</td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
      {pager}
      <SlideOver
        open={assigning}
        title="指派到專案"
        onClose={() => setAssigning(false)}
        dirty={projectId !== ''}
        dirtyMessage="還沒指派。"
      >
        <div className="adm-form">
          <p>
            將勾選的 {chosen.length} 個研究（
            {studies
              .filter((s) => selected.has(s.study_instance_uid))
              .map((s) => s.accession_number || s.study_instance_uid)
              .join('、')}
            ）指派到專案。
          </p>
          <div className="field">
            <label htmlFor="assign-project">指派到專案</label>
            <ProjectSelect id="assign-project" projects={projects} value={projectId} onChange={setProjectId} />
          </div>
          <ApiErrorAlert error={error} />
          <div className="row-actions">
            <button type="button" className="btn btn--primary" disabled={busy} onClick={() => void act('assign')}>
              指派
            </button>
          </div>
        </div>
      </SlideOver>
      {discarding && (
        <ConfirmDialog title="捨棄待指派影像" confirmLabel="確認捨棄" busy={busy} onConfirm={() => void act('discard')} onCancel={() => setDiscarding(false)}>
          <p>確定要捨棄勾選的 {chosen.length} 個研究嗎？影像不會登記到任何專案，也不會再出現在待指派。</p>
        </ConfirmDialog>
      )}
    </Card>
  );
}
