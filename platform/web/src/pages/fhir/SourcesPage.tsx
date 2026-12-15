import { useEffect, useRef, useState, type FormEvent } from 'react';
import { ApiError, isInterrupted } from '../../api/client';
import { recheck, type RecheckOptions } from '../../api/recheck';
import { useResource } from '../../api/useResource';
import { useSession } from '../../auth/SessionContext';
import { FileInput } from '../../components/FileInput';
import { Alert, ApiErrorAlert, Badge, Card, InfoList, SlideOver, Stepper, Toast } from '../../components/ui';
import { MappingsCard } from './MappingsCard';
import {
  RUN_STATUS_LABELS,
  SOURCE_KIND_LABELS,
  SOURCE_KINDS,
  TRIGGER_LABELS,
  formatTime,
  writtenText,
  type BuiltinMapping,
  type FhirMapping,
  type FhirRun,
  type FhirSource,
  type SourceKind,
} from './types';

const RUN_TONE = { succeeded: 'success', rejected: 'error', failed: 'error', running: 'info' } as const;

/** 耗時：1 秒以下用毫秒，其餘用秒 */
export function durationText(ms: number | null | undefined): string {
  if (ms === null || ms === undefined) return '—';
  return ms < 1000 ? `${Math.round(ms)} 毫秒` : `${(ms / 1000).toFixed(2)} 秒`;
}

export function rateText(perSecond: number | null | undefined, unit = '筆'): string {
  return perSecond ? `${Math.round(perSecond).toLocaleString()} ${unit}／秒` : '—';
}

const STAGES = [
  ['read', '讀取來源'],
  ['map', '對應與驗證'],
  ['write', '整批寫入 FHIR'],
] as const;

export const INTERRUPTED_RUN_TEXT = '連線中斷，轉換可能仍在伺服器執行，請看下方執行紀錄再決定是否重跑。';

/**
 * 十一-3：執行轉換的請求中斷（瀏覽器沒收到回應）時，伺服器可能已完成或仍在執行。
 * 依間隔重新讀取這個來源的執行紀錄，找到「這次送出之後、同一來源與規則、自己手動執行」的新紀錄就回傳；
 * 超過次數或被取消回傳 null。執行紀錄在轉換完成時才寫入，所以找到的一定是最後結果。
 */
export function recoverRun(
  read: () => Promise<FhirRun[]>,
  want: { afterId: number; sourceId: number; mappingId: number; actor: string | undefined },
  options?: RecheckOptions,
): Promise<FhirRun | null> {
  return recheck(read, (runs) => runs
    .filter((r) => r.id > want.afterId && r.source_id === want.sourceId && r.mapping_id === want.mappingId
      && r.trigger === 'manual' && (!want.actor || r.actor === want.actor))
    .sort((a, b) => a.id - b.id)[0], options);
}

/** 最近幾筆成功執行的合計：處理筆數、總耗時、平均與最高吞吐量（高效能資料交換通道的展示） */
export function throughputSummary(runs: FhirRun[]) {
  const done = runs.filter((r) => r.status === 'succeeded' && r.duration_ms && r.records_read > 0);
  const records = done.reduce((a, r) => a + r.records_read, 0);
  const resources = done.reduce((a, r) => a + (r.resources_total ?? 0), 0);
  const ms = done.reduce((a, r) => a + (r.duration_ms ?? 0), 0);
  const peak = Math.max(0, ...done.map((r) => r.records_per_second ?? 0));
  return { runs: done.length, records, resources, ms, average: ms ? records / (ms / 1000) : null, peak: peak || null };
}

/** 右欄「轉換結果」：讀取、寫入、不合格筆數與失敗明細 */
function RunResult({ run }: { run: FhirRun }) {
  const ok = run.status === 'succeeded';
  return (
    <div className="stack">
      {ok ? (
        <Alert tone="success">
          執行 #{run.id} 成功：讀取 {run.records_read} 筆，寫入 {writtenText(run.resources_written)}。
        </Alert>
      ) : (
        <Alert tone="error">
          執行 #{run.id}：{RUN_STATUS_LABELS[run.status]}。
        </Alert>
      )}
      <dl className="fhir-throughput" aria-label="處理筆數與吞吐量">
        <div>
          <dt>處理筆數</dt>
          <dd>{run.records_read.toLocaleString()} 筆</dd>
        </div>
        <div>
          <dt>耗時</dt>
          <dd>{durationText(run.duration_ms)}</dd>
        </div>
        <div>
          <dt>吞吐量</dt>
          <dd>{rateText(run.records_per_second)}</dd>
        </div>
        <div>
          <dt>寫入資源</dt>
          <dd>{rateText(run.resources_per_second, '個')}</dd>
        </div>
      </dl>
      <InfoList
        items={[
          { label: '讀取', value: `${run.records_read} 筆` },
          { label: '寫入', value: writtenText(run.resources_written) },
          { label: '不合格', value: `${run.errors.length} 筆` },
          {
            label: '各階段耗時',
            value:
              STAGES.filter(([k]) => run.timings?.[k] !== undefined)
                .map(([k, label]) => `${label} ${durationText(run.timings?.[k])}`)
                .join('、') || '—',
          },
          { label: '寫入方式', value: '一個 FHIR Transaction Bundle 整批寫入（全部成功或全部不寫）' },
          { label: '完成時間', value: formatTime(run.finished_at ?? run.started_at) },
        ]}
      />
      {run.errors.length > 0 && (
        <div className="table-wrap">
          <table aria-label={`失敗資料（${run.errors.length} 筆）`}>
            <caption className="fhir-caption">失敗資料（{run.errors.length} 筆，最多列出 10 筆）</caption>
            <thead>
              <tr>
                <th scope="col">列號／訊息</th>
                <th scope="col">原因</th>
              </tr>
            </thead>
            <tbody>
              {run.errors.slice(0, 10).map((e, i) => (
                <tr key={i}>
                  <th scope="row">{e.control_id ? `訊息 ${e.control_id}` : e.index !== undefined ? `第 ${e.index + 1} 筆` : '—'}</th>
                  <td>{e.reasons.join('；')}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

/** SQL 來源可連的資料庫種類（後端 app/fhir/sources.py 的 DB_TYPES；連線字串只寫種類時自動用平台內建驅動） */
type DbType = 'postgresql' | 'mysql' | 'mssql' | 'oracle';
const DB_TYPES: { value: DbType; label: string; example: string }[] = [
  { value: 'postgresql', label: 'PostgreSQL', example: 'postgresql://帳號@主機:5432/his' },
  { value: 'mysql', label: 'MySQL／MariaDB', example: 'mysql://帳號@主機:3306/his（MariaDB 可寫 mariadb://）' },
  { value: 'mssql', label: 'SQL Server', example: 'mssql://帳號@主機:1433/HISDB' },
  { value: 'oracle', label: 'Oracle', example: 'oracle://帳號@主機:1521/?service_name=ORCLPDB1' },
];

/** 連線字串若含密碼（帳號:密碼@），把密碼拿出來放到密碼欄（type=password），連線字串只留帳號；畫面不再明碼顯示密碼。 */
export function splitDsnPassword(dsn: string): { dsn: string; password: string | null } {
  const m = /^([A-Za-z][A-Za-z0-9+.-]*:\/\/[^:@/]*):([^@/]*)@/.exec(dsn);
  if (!m) return { dsn, password: null };
  let password = m[2];
  try {
    password = decodeURIComponent(password);
  } catch {
    // 不是合法的 URL 編碼：照原樣當密碼
  }
  return { dsn: `${m[1]}@${dsn.slice(m[0].length)}`, password };
}

/** 列表顯示：連線字串（密碼已由 API 換成 ****）＋密碼是否已設定 */
export function sqlSourceText(config: Record<string, unknown>): string {
  const dsn = String(config.dsn ?? '');
  const pw = config.password;
  if (pw === undefined) return dsn;
  return `${dsn}（密碼：${pw ? '****' : '未設定'}）`;
}

/** 新增來源：從右側滑出的面板；有輸入內容時關閉會先確認，新增成功就關閉 */
function SourceForm({ onCreated, onClose }: { onCreated: (s: FhirSource) => void; onClose: () => void }) {
  const { api, project } = useSession();
  const [name, setName] = useState('');
  const [kind, setKind] = useState<SourceKind>('csv');
  const [content, setContent] = useState('');
  const [dbType, setDbType] = useState<DbType>('postgresql');
  const [dsn, setDsn] = useState('');
  const [password, setPassword] = useState('');
  const [query, setQuery] = useState('SELECT * FROM patients');
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const body = kind === 'sql' ? { name, kind, config: { db_type: dbType, dsn, query, ...(password ? { password } : {}) } } : { name, kind, content };
      const s = await api.post<FhirSource>(`/api/projects/${project!.id}/fhir/sources`, body);
      onCreated(s);
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  }

  async function loadFile(file: File | undefined) {
    if (file) setContent(await file.text());
  }

  const dirty = name !== '' || content !== '' || dsn !== '' || password !== '' || kind !== 'csv' || query !== 'SELECT * FROM patients';
  return (
    <SlideOver open title="新增來源" onClose={onClose} width="36rem" dirty={dirty} dirtyMessage="新來源還沒建立。">
      <form aria-label="新增來源" className="stack" onSubmit={submit} noValidate>
        <div className="form-grid">
          <div className="field">
            <label htmlFor="src-name">來源名稱（必填）</label>
            <input id="src-name" className="input" value={name} onChange={(e) => setName(e.target.value)} />
          </div>
          <div className="field">
            <label htmlFor="src-kind">來源類型</label>
            <select id="src-kind" className="select" value={kind} onChange={(e) => setKind(e.target.value as SourceKind)}>
              {SOURCE_KINDS.map((k) => (
                <option key={k} value={k}>
                  {SOURCE_KIND_LABELS[k]}
                </option>
              ))}
            </select>
          </div>
        </div>
        {kind === 'sql' ? (
          <div className="form-grid">
            <div className="field">
              <label htmlFor="src-db-type">資料庫種類</label>
              <select id="src-db-type" className="select" value={dbType} onChange={(e) => setDbType(e.target.value as DbType)}>
                {DB_TYPES.map((t) => (
                  <option key={t.value} value={t.value}>
                    {t.label}
                  </option>
                ))}
              </select>
            </div>
            <div className="field">
              <label htmlFor="src-dsn">連線字串</label>
              <input
                id="src-dsn"
                className="input"
                value={dsn}
                autoComplete="off"
                onChange={(e) => {
                  const split = splitDsnPassword(e.target.value);
                  setDsn(split.dsn);
                  if (split.password !== null) setPassword(split.password);
                }}
                aria-describedby="src-dsn-hint"
              />
              <span id="src-dsn-hint" className="field__hint">
                例如 {DB_TYPES.find((t) => t.value === dbType)?.example}。帳號請用只有 SELECT 權限的唯讀帳號；密碼請填在下方「密碼」欄（連線字串若貼上含密碼的格式，密碼會自動移到密碼欄並遮蔽）。
              </span>
            </div>
            <div className="field">
              <label htmlFor="src-password">密碼</label>
              <input
                id="src-password"
                className="input"
                type="password"
                autoComplete="new-password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                aria-describedby="src-password-hint"
              />
              <span id="src-password-hint" className="field__hint">
                存入後不會再顯示，列表與稽核都只顯示 ****。
              </span>
            </div>
            <div className="field">
              <label htmlFor="src-query">查詢（只能是 SELECT）</label>
              <input id="src-query" className="input" value={query} onChange={(e) => setQuery(e.target.value)} />
            </div>
          </div>
        ) : (
          <div className="field">
            <label htmlFor="src-content">內容</label>
            <textarea id="src-content" className="input fhir-textarea" value={content} onChange={(e) => setContent(e.target.value)} />
            <label htmlFor="src-file" className="field__hint">
              或選擇檔案
            </label>
            <FileInput id="src-file" onFiles={(files) => void loadFile(files[0])} />
          </div>
        )}
        <ApiErrorAlert error={error} />
        <div className="row-actions">
          <button type="submit" className="btn btn--primary" disabled={busy}>
            新增來源
          </button>
        </div>
      </form>
    </SlideOver>
  );
}

/** 資料接入與對應（設計稿 B25）：左側選來源與規則並執行，右側轉換結果與執行紀錄；來源、規則清單在下方。 */
export function SourcesPage() {
  const { api, project, me } = useSession();
  const base = `/api/projects/${project!.id}/fhir`;
  const sources = useResource(() => api.get<FhirSource[]>(`${base}/sources`), [base]);
  const mappings = useResource(() => api.get<FhirMapping[]>(`${base}/mappings`), [base]);
  const builtin = useResource(() => api.get<BuiltinMapping[]>(`${base}/mappings/builtin`), [base]);
  const runs = useResource(() => api.get<FhirRun[]>(`${base}/runs?limit=20`), [base]);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [addingSource, setAddingSource] = useState(false);
  const [kindFilter, setKindFilter] = useState<SourceKind | ''>('');
  const [sourceId, setSourceId] = useState('');
  const [mappingId, setMappingId] = useState('');
  const [lastRun, setLastRun] = useState<FhirRun | null>(null);
  const [busy, setBusy] = useState(false);
  /** 連線中斷後的狀態：checking 重新讀取中、found 已找到伺服器上的結果、missing 讀了約 2 分鐘還沒有紀錄 */
  const [interrupted, setInterrupted] = useState<{ state: 'checking' | 'found' | 'missing'; runId?: number } | null>(null);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  async function run(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    setNotice(null);
    setLastRun(null);
    setInterrupted(null);
    const source = Number(sourceId);
    const mapping = Number(mappingId);
    // 送出前最新的執行紀錄編號：中斷後只認比它新的紀錄
    const known = runs.data ?? (await api.get<FhirRun[]>(`${base}/runs?limit=1`).catch(() => [] as FhirRun[]));
    const afterId = known.reduce((m, r) => Math.max(m, r.id), 0);
    try {
      setLastRun(await api.post<FhirRun>(`${base}/runs`, { source_id: source, mapping_id: mapping }));
    } catch (err) {
      if (isInterrupted(err)) {
        // 瀏覽器沒收到回應（例如連線被重設）：伺服器可能已完成或仍在執行，不能直接說失敗
        setInterrupted({ state: 'checking' });
        const found = await recoverRun(
          async () => {
            const list = await api.get<FhirRun[]>(`${base}/runs?limit=20&source_id=${source}`);
            if (alive.current) runs.reload();
            return list;
          },
          { afterId, sourceId: source, mappingId: mapping, actor: me?.username },
          { cancelled: () => !alive.current },
        );
        if (!alive.current) return;
        if (found) {
          setLastRun(found);
          setInterrupted({ state: 'found', runId: found.id });
        } else {
          setInterrupted({ state: 'missing' });
        }
      // 資料不合格 422、FHIR 拒絕 502、連不上 503：整批未寫入，但仍有一筆執行紀錄，顯示它的原因
      } else if (err instanceof ApiError && [422, 502, 503].includes(err.status) && err.fieldErrors.length === 0) {
        const [latest] = await api.get<FhirRun[]>(`${base}/runs?limit=1`).catch(() => [] as FhirRun[]);
        if (latest && latest.status !== 'succeeded') setLastRun(latest);
        else setError(err);
      } else {
        setError(err);
      }
    } finally {
      if (alive.current) {
        setBusy(false);
        runs.reload();
      }
    }
  }

  const sourceName = (id: number | null) => sources.data?.find((s) => s.id === id)?.name ?? (id ? `#${id}` : '—');
  const mappingName = (id: number | null) => mappings.data?.find((m) => m.id === id)?.name ?? (id ? `#${id}` : '—');
  const shownSources = (sources.data ?? []).filter((s) => !kindFilter || s.kind === kindFilter);
  const selected = sources.data?.find((s) => String(s.id) === sourceId);
  const selectedMapping = mappings.data?.find((m) => String(m.id) === mappingId);
  const step = sourceId && mappingId ? 1 : 0;
  const summary = throughputSummary(runs.data ?? []);

  return (
    <div className="stack">
      <Toast message={notice} onClose={() => setNotice(null)} />
      <ApiErrorAlert error={sources.error ?? mappings.error ?? runs.error} />

      <div className="fhir-split">
        <Card>
          <Stepper label="轉換步驟" steps={[{ label: '選擇來源與規則' }, { label: '預覽與執行' }]} current={lastRun ? 2 : step} />
          <form aria-label="執行轉換" className="stack fhir-run-form" onSubmit={run}>
            <fieldset className="field">
              <legend>資料來源類型</legend>
              <div className="fhir-radios">
                <label className="checkbox-row">
                  <input type="radio" name="kind-filter" checked={kindFilter === ''} onChange={() => setKindFilter('')} />
                  全部
                </label>
                {SOURCE_KINDS.map((k) => (
                  <label key={k} className="checkbox-row">
                    <input
                      type="radio"
                      name="kind-filter"
                      checked={kindFilter === k}
                      onChange={() => {
                        setKindFilter(k);
                        setSourceId('');
                      }}
                    />
                    {SOURCE_KIND_LABELS[k]}
                  </label>
                ))}
              </div>
            </fieldset>
            <div className="field">
              <label htmlFor="run-source">來源</label>
              <select id="run-source" className="select" value={sourceId} onChange={(e) => setSourceId(e.target.value)}>
                <option value="">請選擇</option>
                {shownSources.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.name}
                  </option>
                ))}
              </select>
              {selected && (
                <span className="field__hint">
                  {SOURCE_KIND_LABELS[selected.kind]}・
                  {selected.kind === 'sql' ? '從資料庫查詢' : `${selected.content_bytes.toLocaleString()} bytes`}
                </span>
              )}
            </div>
            <div className="field">
              <label htmlFor="run-mapping">對應規則</label>
              <select id="run-mapping" className="select" value={mappingId} onChange={(e) => setMappingId(e.target.value)}>
                <option value="">請選擇</option>
                {mappings.data?.map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.name}
                  </option>
                ))}
              </select>
              {selectedMapping && (
                <span className="field__hint">
                  將{SOURCE_KIND_LABELS[selectedMapping.source_kind]}對應至 FHIR {selectedMapping.resource_types.join('、')} 資源
                  {selected && selected.kind !== selectedMapping.source_kind && '（與所選來源類型不同，執行時會被擋下）'}
                </span>
              )}
            </div>
            <p className="text-muted fhir-card-note">整批寫入：任何一筆不合格或寫入中斷，整批都不會寫進 FHIR。</p>
            <ApiErrorAlert error={error} />
            <div className="fhir-run-form__actions">
              <button type="submit" className="btn btn--primary" disabled={busy || !sourceId || !mappingId}>
                執行轉換
              </button>
            </div>
          </form>
        </Card>

        <div className="stack">
          <Card title="轉換結果" extra={lastRun ? <span className="text-muted">{formatTime(lastRun.started_at)}</span> : undefined}>
            {interrupted?.state === 'found' ? (
              <Alert tone="info" title="連線中斷">
                瀏覽器沒有收到回應，但伺服器已完成這次轉換（執行紀錄 #{interrupted.runId}），結果如下，不需要重跑。
              </Alert>
            ) : interrupted ? (
              <Alert tone="warning" title="連線中斷">
                {INTERRUPTED_RUN_TEXT}
                {interrupted.state === 'checking' ? '（正在重新讀取這個來源的執行紀錄…）' : '（已重新讀取約 2 分鐘，還沒有出現這次的紀錄；可稍後重新整理頁面，再看下方執行紀錄。）'}
              </Alert>
            ) : null}
            {lastRun ? <RunResult run={lastRun} /> : interrupted ? null : <p className="text-muted">選擇來源與規則後按「執行轉換」，結果與失敗原因會顯示在這裡。</p>}
          </Card>
          <Card title="執行紀錄" flush extra={<span className="text-muted">最近 20 筆</span>}>
            {summary.runs > 0 && (
              <p className="text-muted fhir-card-note" aria-label="資料交換通道效能">
                最近 {summary.runs} 次成功執行：共處理 {summary.records.toLocaleString()} 筆、寫入 {summary.resources.toLocaleString()} 個資源，
                總耗時 {durationText(summary.ms)}，平均 {rateText(summary.average)}、最高 {rateText(summary.peak)}。
              </p>
            )}
            <div className="table-wrap">
              <table aria-label="執行紀錄">
                <thead>
                  <tr>
                    <th scope="col">編號</th>
                    <th scope="col">開始時間</th>
                    <th scope="col">來源／規則</th>
                    <th scope="col">觸發</th>
                    <th scope="col">讀取</th>
                    <th scope="col">寫入</th>
                    <th scope="col">耗時</th>
                    <th scope="col">吞吐量</th>
                    <th scope="col">結果</th>
                  </tr>
                </thead>
                <tbody>
                  {runs.data?.map((r) => (
                    <tr key={r.id}>
                      <th scope="row">#{r.id}</th>
                      <td>{formatTime(r.started_at)}</td>
                      <td>{r.source_id || r.mapping_id ? `${sourceName(r.source_id)}／${mappingName(r.mapping_id)}` : '—'}</td>
                      <td>{TRIGGER_LABELS[r.trigger]}</td>
                      <td>{r.records_read}</td>
                      <td>{writtenText(r.resources_written)}</td>
                      <td>{durationText(r.duration_ms)}</td>
                      <td>{rateText(r.records_per_second)}</td>
                      <td>
                        <Badge tone={RUN_TONE[r.status]}>{RUN_STATUS_LABELS[r.status]}</Badge>
                      </td>
                    </tr>
                  ))}
                  {runs.data?.length === 0 && (
                    <tr>
                      <td colSpan={9}>還沒有執行紀錄</td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
          </Card>
        </div>
      </div>

      <div className="fhir-split">
        <Card
          title="資料來源"
          extra={
            <button type="button" className="btn btn--secondary btn--small" onClick={() => setAddingSource(true)}>
              ＋ 新增來源
            </button>
          }
        >
          <div className="table-wrap">
            <table aria-label="來源列表">
              <thead>
                <tr>
                  <th scope="col">名稱</th>
                  <th scope="col">類型</th>
                  <th scope="col">設定</th>
                  <th scope="col">建立者</th>
                </tr>
              </thead>
              <tbody>
                {sources.data?.map((s) => (
                  <tr key={s.id}>
                    <th scope="row">{s.name}</th>
                    <td>{SOURCE_KIND_LABELS[s.kind]}</td>
                    <td className="fhir-code">{s.kind === 'sql' ? sqlSourceText(s.config) : `${s.content_bytes.toLocaleString()} bytes`}</td>
                    <td>{s.created_by}</td>
                  </tr>
                ))}
                {sources.data?.length === 0 && (
                  <tr>
                    <td colSpan={4}>還沒有來源</td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </Card>
        {addingSource && (
          <SourceForm
            onClose={() => setAddingSource(false)}
            onCreated={(s) => {
              setAddingSource(false);
              setNotice(`已新增來源「${s.name}」`);
              sources.reload();
            }}
          />
        )}

        <MappingsCard
          base={base}
          mappings={mappings.data}
          builtin={builtin.data}
          onChanged={(message) => {
            setError(null);
            setNotice(message);
            mappings.reload();
          }}
        />
      </div>
    </div>
  );
}
