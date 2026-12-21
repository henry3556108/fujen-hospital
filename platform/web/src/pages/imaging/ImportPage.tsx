import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { Link } from 'react-router-dom';
import { ApiError, isInterrupted } from '../../api/client';
import { useSession } from '../../auth/SessionContext';
import { Alert, ApiErrorAlert } from '../../components/Alert';
import { FileInput } from '../../components/FileInput';
import { formatDicomDate } from '../../components/format';
import { Icon, type IconName } from '../../components/Icon';
import { ProgressBar, usePaged } from '../../components/ui';
import { useProjectAccess } from '../data/access';
import {
  buildPlan,
  endpointOfName,
  formatBytes,
  HEAD_BYTES,
  MAX_HEAD_BYTES,
  RETRY_CHUNK,
  itemKey,
  LEAVE_MESSAGE,
  makeBatches,
  PREFLIGHT_CHUNK,
  setUploading,
  skipReason,
  sourcePath,
  withExisting,
  type Item,
  type Plan,
  type PreflightFile,
  type PreflightResponse,
  type UploadBatch,
} from './importPlan';
import { ImportResult } from './ImportResult';
import { PacsPage } from './PacsPage';
import type { ImportJob } from './types';
import './imaging.css';
export { endpointOf, sourcePath } from './importPlan';

const RESULT_TITLE: Record<'dicom' | 'files', string> = { dicom: 'DICOM 匯入結果', files: '影像與標註檔匯入結果' };
const ACCEPT = '.dcm,.dicom,.ima,.nii,.gz,.mha,.nrrd,.json';

type Phase = 'select' | 'uploading' | 'done';
interface Progress {
  sent: number;
  total: number;
  batch: number;
  batches: number;
}

/** 匯入工作目前已處理（新增、重複、失敗、待審核）的檔案數 */
export function jobTotal(job: ImportJob): number {
  return Object.values(job.counts).reduce<number>((n, v) => n + (typeof v === 'number' ? v : 0), 0);
}
/** 重試撞到 409 後，等原請求寫完的次數與間隔（測試可調小） */
export const SETTLE = { tries: 30, intervalMs: 2000 };

/** 送出失敗時是否值得自動重試一次：連線中斷、閘道逾時、伺服器錯誤 */
function retryable(err: unknown): boolean {
  return isInterrupted(err) || (err instanceof ApiError && err.status >= 500);
}

/**
 * 從電腦上傳（TC-B01-02～07）：可重複加入檔案或資料夾 → 自動預檢（只讀檔頭）→ 確認畫面 → 分批上傳（進度、停止、
 * 單批失敗自動重試一次）→ 每種檔案一筆匯入紀錄的結果。雜檔略過、已在專案的影像預設不再上傳。
 */
function UploadForm({ onDirty }: { onDirty?: (dirty: boolean) => void }) {
  const { api } = useSession();
  const { project } = useProjectAccess();
  const base = `/api/projects/${project!.id}/imaging`;
  const fileInput = useRef<HTMLInputElement>(null);
  const folderInput = useRef<HTMLInputElement>(null);
  const [items, setItems] = useState<Item[]>([]);
  const [checked, setChecked] = useState<Map<string, PreflightFile>>(new Map());
  const [checking, setChecking] = useState<{ done: number; total: number } | null>(null);
  const [checkError, setCheckError] = useState<unknown>(null);
  const [includeDuplicates, setIncludeDuplicates] = useState(false);
  // 同一檢查欄位不一致：使用者確認後才能上傳；換了檔案要重新確認
  const [ackConflicts, setAckConflicts] = useState(false);
  useEffect(() => setAckConflicts(false), [items]);
  const [phase, setPhase] = useState<Phase>('select');
  const [progress, setProgress] = useState<Progress | null>(null);
  const [jobs, setJobs] = useState<Partial<Record<'dicom' | 'files', ImportJob>>>({});
  const [lost, setLost] = useState<{ item: Item; reason: string }[]>([]);
  const [sentPlan, setSentPlan] = useState<Plan | null>(null);
  const [stopped, setStopped] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [retrying, setRetrying] = useState<'dicom' | 'files' | null>(null);
  const stopRef = useRef(false);
  const run = useRef(0);
  const onDirtyRef = useRef(onDirty);
  onDirtyRef.current = onDirty;
  const { rows: listedItems, pager: itemsPager } = usePaged(items, { label: '已加入的檔案分頁', pageSize: 50, pageSizeOptions: [50, 100, 200] });

  // 已選檔、還沒開始上傳：告訴外層（滑出面板關閉前要確認）；上傳中另有離開確認
  const selecting = phase === 'select' && items.length > 0;
  useEffect(() => {
    onDirtyRef.current?.(selecting);
  }, [selecting]);
  useEffect(() => () => onDirtyRef.current?.(false), []);

  // ---- 加入、移除 ----
  function add(files: File[]) {
    if (phase !== 'select') return;
    setItems((cur) => {
      const seen = new Set(cur.map((i) => i.key));
      const next = [...cur];
      for (const f of files) {
        const key = itemKey(f);
        if (seen.has(key)) continue;
        seen.add(key);
        next.push({ key, path: sourcePath(f), file: f });
      }
      return next;
    });
    if (fileInput.current) fileInput.current.value = '';
    if (folderInput.current) folderInput.current.value = '';
  }
  const remove = (key: string) => setItems((cur) => cur.filter((i) => i.key !== key));
  function clear() {
    setItems([]);
    setChecked(new Map());
    setCheckError(null);
  }

  // ---- 預檢：只送還沒預檢過的檔案的開頭，分段送 ----
  useEffect(() => {
    const todo = items.filter((i) => !checked.has(i.key));
    if (phase !== 'select' || todo.length === 0) return;
    const id = ++run.current;
    void (async () => {
      setCheckError(null);
      setChecking({ done: 0, total: todo.length });
      const found = new Map<string, PreflightFile>();
      const remote = todo.filter((i) => {
        const reason = skipReason(i.path);
        if (reason) found.set(i.key, { name: i.path, kind: 'skip', status: 'skip', reason });
        return !reason;
      });
      try {
        for (let at = 0; at < remote.length; at += PREFLIGHT_CHUNK) {
          const part = remote.slice(at, at + PREFLIGHT_CHUNK);
          const form = new FormData();
          for (const it of part) form.append('files', it.file.slice(0, HEAD_BYTES), it.path);
          form.append('sizes', JSON.stringify(part.map((it) => it.file.size)));
          const res = await api.postForm<PreflightResponse>(`${base}/import/preflight`, form);
          if (run.current !== id) return;
          part.forEach((it, i) => found.set(it.key, withExisting(res, res.files[i])));
          setChecking({ done: Math.min(at + part.length, remote.length) + (todo.length - remote.length), total: todo.length });
        }
        // 檔頭超過 64 KB 的檔案：多送一些重讀（最多 4 MB）
        const more = remote.filter((it) => found.get(it.key)?.status === 'need_more');
        for (let at = 0; at < more.length; at += RETRY_CHUNK) {
          const part = more.slice(at, at + RETRY_CHUNK);
          const form = new FormData();
          for (const it of part) form.append('files', it.file.slice(0, MAX_HEAD_BYTES), it.path);
          form.append('sizes', JSON.stringify(part.map((it) => it.file.size)));
          const res = await api.postForm<PreflightResponse>(`${base}/import/preflight`, form);
          if (run.current !== id) return;
          part.forEach((it, i) => {
            const f = withExisting(res, res.files[i]);
            found.set(it.key, f.status === 'need_more' ? { ...f, status: 'unreadable', reason: '預檢讀不完檔頭；仍會上傳，結果以匯入紀錄為準' } : f);
          });
        }
        if (run.current !== id) return;
        setChecked((cur) => new Map([...cur, ...found]));
      } catch (err) {
        if (run.current === id) setCheckError(err);
      } finally {
        if (run.current === id) setChecking(null);
      }
    })();
  }, [items, checked, phase, api, base]);

  const ready = items.length > 0 && items.every((i) => checked.has(i.key));
  const plan = useMemo(() => (ready ? buildPlan(items, checked, includeDuplicates) : null), [ready, items, checked, includeDuplicates]);
  const batches = useMemo(() => (plan ? makeBatches(plan.send) : []), [plan]);

  // ---- 上傳中：關分頁、點連結離開都先確認 ----
  useEffect(() => {
    if (phase !== 'uploading') return;
    setUploading(true);
    const beforeUnload = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = LEAVE_MESSAGE;
    };
    const onClick = (e: MouseEvent) => {
      const a = (e.target as Element | null)?.closest?.('a[href]');
      if (!a || a.getAttribute('target') === '_blank' || a.hasAttribute('download')) return;
      if (!window.confirm(LEAVE_MESSAGE)) {
        e.preventDefault();
        e.stopPropagation();
      }
    };
    // 瀏覽器「上一頁」：先多推一筆同網址的紀錄當緩衝；按上一頁只會退到同一頁，這時再問要不要離開。
    // 要離開就再退一次（真的回上一頁），不離開就把緩衝補回去。
    const guard = () => window.history.pushState({ ...(window.history.state ?? {}), uploadGuard: true }, '', window.location.href);
    const onPopState = () => {
      if (window.confirm(LEAVE_MESSAGE)) {
        window.removeEventListener('popstate', onPopState);
        window.history.back();
      } else {
        guard();
      }
    };
    guard();
    window.addEventListener('beforeunload', beforeUnload);
    window.addEventListener('popstate', onPopState);
    document.addEventListener('click', onClick, true);
    return () => {
      setUploading(false);
      window.removeEventListener('beforeunload', beforeUnload);
      window.removeEventListener('popstate', onPopState);
      document.removeEventListener('click', onClick, true);
      // 正常結束：還停在緩衝那一筆就退回去，不在瀏覽紀錄留下多的一筆（已經點連結離開的不動）
      if ((window.history.state as { uploadGuard?: boolean } | null)?.uploadGuard) window.history.back();
    };
  }, [phase]);

  async function sendBatch(endpoint: 'dicom' | 'files', list: Item[], job: ImportJob | undefined): Promise<ImportJob> {
    const form = new FormData();
    for (const it of list) form.append('files', it.file, it.path);
    const url = `${base}/${endpoint}${job ? `?job_id=${job.id}` : ''}`;
    let first: unknown;
    try {
      return await api.postForm<ImportJob>(url, form);
    } catch (err) {
      if (!retryable(err)) throw err;
      first = err;
    }
    try {
      return await api.postForm<ImportJob>(url, form);      // 自動重試一次（重複的影像伺服器會判為重複，不會存兩份）
    } catch (err) {
      // G3-03：第一次是連線中斷（閘道記 499／504、瀏覽器沒收到回應），伺服器其實已收下這一批、還在寫入；
      // 重試和原請求撞到唯一鍵回 409「資料重複」。這不是失敗：改讀這筆匯入工作，等原請求寫完再算數。
      if (job && isInterrupted(first) && err instanceof ApiError && err.status === 409) {
        const settled = await settleJob(job, list.length);
        if (settled) return settled;
        // 等不到這一批寫完：結果未確認，列為送不出去（可重傳；已寫進去的會判為重複）
        throw new Error('伺服器還沒處理完這一批，結果未確認；請稍後到匯入紀錄確認，或按「重傳失敗的檔案」');
      }
      throw err;
    }
  }

  /** 重讀匯入工作，等「已處理的檔案數」至少多出這一批（原請求可能還在寫），最多等約 1 分鐘；等不到回 null */
  async function settleJob(before: ImportJob, added: number): Promise<ImportJob | null> {
    const want = jobTotal(before) + added;
    let job = await api.get<ImportJob>(`${base}/jobs/${before.id}`);
    for (let i = 0; i < SETTLE.tries && jobTotal(job) < want; i++) {
      await new Promise((r) => setTimeout(r, SETTLE.intervalMs));
      job = await api.get<ImportJob>(`${base}/jobs/${before.id}`);
    }
    return jobTotal(job) >= want ? job : null;
  }

  /** 依序送出各批；回傳每種檔案最後的匯入工作與送不出去的檔案 */
  async function upload(list: UploadBatch[], start: Partial<Record<'dicom' | 'files', ImportJob>>) {
    const current = { ...start };
    const failed: { item: Item; reason: string }[] = [];
    const total = list.reduce((n, b) => n + b.items.length, 0);
    let sent = 0;
    setProgress({ sent: 0, total, batch: 0, batches: list.length });
    for (const [i, b] of list.entries()) {
      if (stopRef.current) break;
      setProgress({ sent, total, batch: i + 1, batches: list.length });
      try {
        current[b.endpoint] = await sendBatch(b.endpoint, b.items, current[b.endpoint]);
        setJobs((prev) => ({ ...prev, ...current }));
      } catch (err) {
        const reason = err instanceof Error ? `這一批送不出去：${err.message}` : '這一批送不出去';
        failed.push(...b.items.map((item) => ({ item, reason })));
      }
      sent += b.items.length;
      setProgress({ sent, total, batch: i + 1, batches: list.length });
    }
    return { current, failed };
  }

  async function start() {
    if (!plan) return;
    if (plan.send.length === 0) {
      setError(new Error('沒有需要上傳的檔案'));
      return;
    }
    setError(null);
    stopRef.current = false;
    setStopped(false);
    setSentPlan(plan);
    setPhase('uploading');
    const { failed } = await upload(batches, {});
    setLost(failed);
    setStopped(stopRef.current);
    setPhase('done');
  }

  /** 重傳：伺服器判為失敗的檔案（依檔名找回瀏覽器裡的檔案）＋整批送不出去的檔案 */
  async function retry(endpoint: 'dicom' | 'files') {
    const job = jobs[endpoint];
    const failedNames = new Set((job?.files ?? []).filter((f) => f.status === 'failed').map((f) => f.filename));
    const fromServer = (sentPlan?.send ?? []).filter((it) => endpointOfName(it.path) === endpoint && failedNames.has(it.path));
    const fromLost = lost.filter((l) => endpointOfName(l.item.path) === endpoint).map((l) => l.item);
    const list = [...fromServer, ...fromLost];
    if (list.length === 0) return;
    setRetrying(endpoint);
    setError(null);
    stopRef.current = false;
    setPhase('uploading');
    // 重傳另開一筆匯入工作（與原本相同）：同一個檔案不會在同一筆紀錄裡出現兩次失敗
    const { failed } = await upload(makeBatches(list), {});
    setLost((prev) => [...prev.filter((l) => endpointOfName(l.item.path) !== endpoint), ...failed]);
    setPhase('done');
    setRetrying(null);
  }

  function again() {
    setItems([]);
    setChecked(new Map());
    setJobs({});
    setLost([]);
    setSentPlan(null);
    setProgress(null);
    setStopped(false);
    setPhase('select');
  }

  const totalBytes = items.reduce((n, i) => n + i.file.size, 0);
  const added = (jobs.dicom?.counts.imported ?? 0) + (jobs.files?.counts.imported ?? 0);
  const notSent = phase === 'done' && sentPlan && progress ? sentPlan.send.length - progress.sent : 0;
  return (
    <form aria-label="從電腦上傳" className="card section" onSubmit={(e: FormEvent) => e.preventDefault()} noValidate>
      <h3>從電腦上傳</h3>
      <ApiErrorAlert error={error} />
      {phase === 'select' && (
        <>
          <p className="field__hint" id="upload-hint">
            可以重複按「加入檔案」「加入資料夾」把多個資料夾放進同一次上傳（含子資料夾）。支援 DICOM（.dcm、.dicom、.ima 或沒有副檔名）、
            NIfTI（.nii、.nii.gz）、ITK（.mha、.nrrd）、makesense 匯出（.json）；NIfTI／ITK 檔名以 _image、_label 結尾會自動配對。
            其他檔案（例如 .txt、Thumbs.db）會略過。
          </p>
          <div className="row-actions rd-upload-pickers">
            <span className="field">
              <label htmlFor="upload-files">加入檔案（可多選）</label>
              <FileInput ref={fileInput} id="upload-files" multiple accept={ACCEPT} onFiles={add} hideNames buttonText="加入檔案" aria-describedby="upload-hint" />
            </span>
            <span className="field">
              <label htmlFor="upload-folder">加入資料夾（含子資料夾）</label>
              <FileInput ref={folderInput} id="upload-folder" multiple onFiles={add} hideNames buttonText="加入資料夾" {...{ webkitdirectory: '' }} />
            </span>
          </div>
          <p role="status" className="text-muted">
            {items.length
              ? `已加入 ${items.length} 個檔案（${formatBytes(totalBytes)}），將加入專案「${project!.name}」`
              : '尚未加入檔案'}
          </p>
          {items.length > 0 && (
            <details className="rd-upload-list">
              <summary>已加入的檔案（{items.length}）</summary>
              <ul aria-label="已加入的檔案">
                {listedItems.map((it) => (
                  <li key={it.key}>
                    <span>{it.path}</span> <span className="text-muted">{formatBytes(it.file.size)}</span>{' '}
                    <button type="button" className="btn btn--link btn--small" aria-label={`移除 ${it.path}`} onClick={() => remove(it.key)}>
                      移除
                    </button>
                  </li>
                ))}
              </ul>
              {itemsPager}
              <button type="button" className="btn btn--secondary btn--small" onClick={clear}>
                清空
              </button>
            </details>
          )}
          {checking && <ProgressBar value={checking.done} max={checking.total} label="預檢中（讀取檔頭）" />}
          {checkError != null && (
            <Alert tone="error" title="預檢失敗">
              {checkError instanceof Error ? checkError.message : String(checkError)}
              <div className="row-actions">
                <button type="button" className="btn btn--secondary btn--small" onClick={() => setChecked(new Map(checked))}>
                  重新預檢
                </button>
              </div>
            </Alert>
          )}
          {plan && (
            <PlanSummary
              plan={plan}
              includeDuplicates={includeDuplicates}
              onIncludeDuplicates={setIncludeDuplicates}
              ackConflicts={ackConflicts}
              onAckConflicts={setAckConflicts}
            />
          )}
          <div className="row-actions">
            <button
              type="button"
              className="btn btn--primary"
              disabled={!plan || plan.send.length === 0 || (plan.conflicts.length > 0 && !ackConflicts)}
              onClick={() => void start()}
            >
              <Icon name="upload" />{' '}
              {plan ? `開始上傳（${plan.send.length} 個檔案，分 ${batches.length} 批）` : items.length ? '預檢中…' : '開始上傳'}
            </button>
          </div>
          {/* 預檢就能點開看每個略過檔案的原因，不必等上傳完 */}
          {plan && plan.skipped.length > 0 && <Skipped skipped={plan.skipped} />}
        </>
      )}
      {phase === 'uploading' && progress && (
        <section aria-label="上傳進度" className="rd-upload-progress">
          <ProgressBar value={progress.sent} max={progress.total} label={`上傳中：第 ${progress.batch}／${progress.batches} 批`} />
          <p className="text-muted">上傳完成前請不要關閉這個頁面；已送出的檔案會保留。</p>
          <button
            type="button"
            className="btn btn--secondary"
            onClick={() => {
              stopRef.current = true;
            }}
          >
            停止
          </button>
        </section>
      )}
      {phase === 'done' && (
        <>
          {stopped && (
            <Alert tone="warning" title="已停止">
              已送出 {progress?.sent ?? 0} 個檔案；其餘 {notSent} 個沒有上傳。
            </Alert>
          )}
          {lost.length > 0 && (
            <Alert tone="error" title={`${lost.length} 個檔案送不出去`}>
              {lost[0].reason}。
              <div className="row-actions">
                <button
                  type="button"
                  className="btn btn--secondary btn--small"
                  disabled={retrying !== null}
                  onClick={async () => {
                    for (const ep of ['dicom', 'files'] as const) if (lost.some((l) => endpointOfName(l.item.path) === ep)) await retry(ep);
                  }}
                >
                  重傳失敗的檔案
                </button>
              </div>
            </Alert>
          )}
          {sentPlan && sentPlan.skipped.length > 0 && <Skipped skipped={sentPlan.skipped} />}
        </>
      )}
      {(['dicom', 'files'] as const).map((endpoint) => {
        const job = jobs[endpoint];
        if (!job || phase !== 'done') return null;
        const lostHere = lost.some((l) => endpointOfName(l.item.path) === endpoint);
        return (
          <ImportResult
            key={endpoint}
            job={job}
            title={RESULT_TITLE[endpoint]}
            onRetryFailed={job.counts.failed > 0 || lostHere ? () => void retry(endpoint) : undefined}
            retrying={retrying === endpoint}
          />
        );
      })}
      {phase === 'done' && (
        <div className="rd-footer-actions">
          <button type="button" className="btn btn--secondary" onClick={again}>
            再上傳一批
          </button>
          <Link to="/data/imaging/jobs">看匯入紀錄</Link>
          {jobs.files && <Link to="/data/imaging/files">看檔案與配對</Link>}
          {(jobs.dicom?.counts.pending ?? 0) > 0 && <Link to="/data/imaging/reviews">看待審核</Link>}
          {added > 0 && (
            <Link to="/labeling" className="btn btn--secondary">
              開始標註
            </Link>
          )}
          {/* 舊名稱「到影像清單查看」保留為無障礙名稱（驗收腳本沿用） */}
          <Link to="/data/imaging" className="btn btn--primary" aria-label="到影像清單查看">
            查看匯入的影像 <Icon name="arrow" />
          </Link>
        </div>
      )}
    </form>
  );
}

/** 預檢結果（確認畫面）：總覽＋可展開的病人→檢查→序列明細 */
function PlanSummary({
  plan,
  includeDuplicates,
  onIncludeDuplicates,
  ackConflicts,
  onAckConflicts,
}: {
  plan: Plan;
  includeDuplicates: boolean;
  onIncludeDuplicates: (v: boolean) => void;
  ackConflicts: boolean;
  onAckConflicts: (v: boolean) => void;
}) {
  const { dicom, counts, labels } = plan;
  const labelTotal = labels.nifti + labels.itk + labels.makesense;
  const { rows: patients, pager: treePager } = usePaged(plan.tree, { label: '預檢明細分頁' });
  return (
    <section aria-label="預檢結果" className="rd-preflight">
      <h4>預檢結果（尚未上傳）</h4>
      <ul className="rd-preflight__list">
        {dicom.images > 0 && (
          <li>
            DICOM：{dicom.patients} 位病人、{dicom.studies} 個檢查、{dicom.series} 個序列、{dicom.images} 張
          </li>
        )}
        <li>新增 {counts.new} 個檔案</li>
        {counts.duplicate > 0 && (
          <li>
            已在專案或本批重複 {counts.duplicate} 個：{includeDuplicates ? '仍會送出（伺服器會判為重複，不會再存一份）' : '不再上傳'}
            {plan.duplicatesSent > 0 && !includeDuplicates && `（其中 ${plan.duplicatesSent} 張被 makesense 標註用到，會送出以補記路徑）`}
          </li>
        )}
        {counts.pending > 0 && (
          <li className="rd-preflight__warn">
            待審核 {counts.pending} 張：{plan.pendingAccessions.join('、')} 不在本專案檢查編號（Accession）清單內，上傳後要等計畫主持人或系統管理者審核，通過前不會出現在影像清單
          </li>
        )}
        {counts.invalid > 0 && <li className="rd-preflight__warn">{counts.invalid} 張沒有檢查編號（Accession），本專案設有清單，上傳會列為失敗</li>}
        {counts.unreadable > 0 && <li className="rd-preflight__warn">{counts.unreadable} 個檔案讀不到內容（可能損壞），上傳會列為失敗並寫出原因</li>}
        {labelTotal > 0 && (
          <li>
            影像與標註檔：NIfTI {labels.nifti}、ITK {labels.itk}、makesense {labels.makesense}
          </li>
        )}
        {counts.skip > 0 && <li>略過 {counts.skip} 個不是影像的檔案（不上傳、不算失敗）</li>}
        {counts.notDicom > 0 && (
          <li className="rd-preflight__warn">{counts.notDicom} 個檔案的內容與副檔名不符（例如 .dcm 其實是 JPEG），不會上傳，其他檔案照常上傳</li>
        )}
        {counts.conflict > 0 && (
          <li className="rd-preflight__warn">{counts.conflict} 張的病歷號或檢查編號與平台上同一檢查的既有影像不同，上傳會被拒收，不會上傳</li>
        )}
      </ul>
      {plan.rejected.length > 0 && <RejectedFiles rejected={plan.rejected} />}
      {plan.conflicts.length > 0 && <ConflictList conflicts={plan.conflicts} ack={ackConflicts} onAck={onAckConflicts} />}
      {plan.warnings.length > 0 && (
        <Alert tone="warning" title="配對提醒">
          <ul>
            {plan.warnings.slice(0, 10).map((w) => (
              <li key={w}>{w}</li>
            ))}
            {plan.warnings.length > 10 && <li>…另有 {plan.warnings.length - 10} 則</li>}
          </ul>
        </Alert>
      )}
      {counts.duplicate > 0 && (
        <label className="checkbox">
          <input type="checkbox" checked={includeDuplicates} onChange={(e) => onIncludeDuplicates(e.target.checked)} />
          已在專案的檔案也送出
        </label>
      )}
      {plan.tree.length > 0 && (
        <details>
          <summary>展開明細（依病人 → 檢查 → 序列）</summary>
          <ul className="rd-preflight__tree" aria-label="預檢明細">
            {patients.map((p) => (
              <li key={p.id}>
                病人 {p.id}
                <ul>
                  {p.studies.map((st) => (
                    <li key={st.uid}>
                      {st.accession || '（無檢查編號）'}　{[formatDicomDate(st.date), st.description].filter(Boolean).join('　')}
                      {st.status === 'pending_review' && <strong>（待審核）</strong>}
                      {st.status === 'duplicate' && <span className="text-muted">（已在專案）</span>}
                      <ul>
                        {st.series.map((se) => (
                          <li key={se.uid}>
                            {[se.modality, se.description].filter(Boolean).join(' ') || '序列'}：{se.images} 張
                          </li>
                        ))}
                      </ul>
                    </li>
                  ))}
                </ul>
              </li>
            ))}
          </ul>
          {treePager}
        </details>
      )}
    </section>
  );
}

/** 不會上傳的問題檔（內容與副檔名不符、會被拒收）：上傳前就列出原因 */
function RejectedFiles({ rejected }: { rejected: Plan['rejected'] }) {
  const { rows, pager } = usePaged(rejected, { label: '不會上傳的檔案分頁', pageSize: 20, pageSizeOptions: [20, 50, 100] });
  return (
    <Alert tone="warning" title={`${rejected.length} 個檔案不會上傳`}>
      <ul aria-label="不會上傳的檔案">
        {rows.map(({ item, reason }) => (
          <li key={item.key}>
            <span className="mono">{item.path}</span>：{reason}
          </li>
        ))}
      </ul>
      {pager}
    </Alert>
  );
}

/** 同一檢查裡欄位不一致：列出檢查、欄位、各值與檔案；要勾選確認才能上傳 */
function ConflictList({ conflicts, ack, onAck }: { conflicts: Plan['conflicts']; ack: boolean; onAck: (v: boolean) => void }) {
  const { rows, pager } = usePaged(conflicts, { label: '欄位不一致分頁', pageSize: 10, pageSizeOptions: [10, 20, 50] });
  return (
    <Alert tone="warning" title={`同一個檢查裡有 ${conflicts.length} 項欄位不一致，請確認`}>
      <p>
        同一個檢查（Study Instance UID）的影像，病歷號、性別、檢查編號、檢查日期應該相同。
        病歷號或檢查編號不同的影像，只有與先匯入的值相同的會匯入、其他會被拒收；性別或檢查日期不同時，檢查資料沿用先匯入那張的值。
        請先確認是否選錯檔案或資料來源有誤。
      </p>
      <ul aria-label="欄位不一致明細">
        {rows.map((c) => (
          <li key={`${c.studyUid}-${c.field}`}>
            檢查 <span className="mono">{c.studyUid}</span> 的{c.label}
            {c.rejects ? '（不同的會被拒收）' : '（以先匯入的值為準）'}：
            <ul>
              {c.values.map((v) => (
                <li key={v.value}>
                  「{v.value || '（空白）'}」：
                  {v.existing ? '專案內既有的檢查' : ''}
                  {v.existing && v.files.length ? '；' : ''}
                  {v.files.length ? `${v.files.length} 個檔案（${v.files.slice(0, 3).join('、')}${v.files.length > 3 ? ' 等' : ''}）` : ''}
                </li>
              ))}
            </ul>
          </li>
        ))}
      </ul>
      {pager}
      <label className="checkbox">
        <input type="checkbox" checked={ack} onChange={(e) => onAck(e.target.checked)} />
        我已確認上述不一致，仍要上傳
      </label>
    </Alert>
  );
}

function Skipped({ skipped }: { skipped: Plan['skipped'] }) {
  const { rows, pager } = usePaged(skipped, { label: '沒有上傳的檔案分頁', pageSize: 50, pageSizeOptions: [50, 100, 200] });
  return (
    <details className="rd-upload-skipped">
      <summary>沒有上傳的檔案（{skipped.length}）：略過的雜檔與已在專案的影像</summary>
      <ul aria-label="沒有上傳的檔案">
        {rows.map(({ item, reason }) => (
          <li key={item.key}>
            {item.path}：{reason}
          </li>
        ))}
      </ul>
      {pager}
    </details>
  );
}

export type Source = 'upload' | 'pacs';
export const SOURCES: { key: Source; title: string; desc: string; icon: IconName }[] = [
  {
    key: 'upload',
    title: '從電腦上傳',
    desc: 'DICOM（單檔或整個資料夾，可多個資料夾）、NIfTI、ITK（MHA／NRRD）、makesense JSON；影像和標註檔可一起上傳',
    icon: 'upload',
  },
  { key: 'pacs', title: '從影像儲傳系統取得', desc: '向影像儲傳系統（PACS）查詢，挑選後匯入影像', icon: 'database' },
];

export function sourceOf(value: string | null): Source {
  // 舊網址 ?source=bundle（匯入影像與標註檔）已併入「從電腦上傳」
  return SOURCES.find((s) => s.key === value)?.key ?? 'upload';
}

/**
 * TC-B01-02～07 匯入資料（A02 滑出面板內容）：目標專案、三種來源卡片、選中來源的上傳或查詢表單；需要 Labeling 權限。
 * source／onSource：目前選的來源（由呼叫端放在網址）。onDirty：已選檔還沒上傳時為 true（外層面板關閉前要確認）。
 * 面板本身會捲動，裡面的清單（已加入的檔案、預檢明細、沒有上傳的檔案、逐檔結果）一律收合＋分頁，不再另開捲動框。
 */
export function AddDataPanel({ source, onSource, onDirty }: { source: Source; onSource: (s: Source) => void; onDirty?: (dirty: boolean) => void }) {
  const { project, can, missing } = useProjectAccess();
  if (!can('labeling')) {
    return (
      <Alert tone="warning" title="沒有權限">
        {missing('labeling', '匯入影像')}
      </Alert>
    );
  }
  return (
    <>
      <span className="rd-target-label">目標專案</span>
      <p className="rd-target">{project!.name}</p>
      <p className="field__hint">
        加入的影像只會進到專案「<strong>{project!.name}</strong>」。要加到別的專案，請先在頂端切換專案。
      </p>
      <ul className="rd-sources" aria-label="資料來源">
        {SOURCES.map((s) => (
          <li key={s.key}>
            <button type="button" className="rd-source" aria-pressed={source === s.key} onClick={() => onSource(s.key)}>
              <span className="rd-source__icon" aria-hidden="true">
                <Icon name={s.icon} />
              </span>
              <span>
                <span className="entry-card__title">{s.title}</span>
                <span className="entry-card__desc">{s.desc}</span>
              </span>
            </button>
          </li>
        ))}
      </ul>
      <p className="text-muted">
        網頁可以直接上傳大量檔案（含整個資料夾），會自動分批並顯示進度。單一檔案失敗不影響其他檔案；同一專案內以 SOP Instance UID
        判斷重複，重複的影像不會再存一份。
      </p>
      {source === 'upload' && <UploadForm key="upload" onDirty={onDirty} />}
      {source === 'pacs' && (
        <section className="card section" aria-label="從影像儲傳系統取得">
          <h3>從影像儲傳系統取得</h3>
          <PacsPage embedded />
        </section>
      )}
    </>
  );
}
