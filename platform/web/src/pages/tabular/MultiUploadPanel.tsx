import { useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { useSession } from '../../auth/SessionContext';
import { Alert, ApiErrorAlert } from '../../components/Alert';
import { defaultGroupName, groupByHeader, readHeader, type HeaderInfo } from './csvHeader';
import { ReportView } from './ReportView';
import { SchemaTable } from './SchemaTable';
import type {
  BatchCheckResult,
  BatchInferResult,
  Dataset,
  SchemaColumn,
  StagedUpload,
  UploadResult,
  ValidationReport,
} from './types';
import { nextVersionName } from './UploadForm';

/** 一個要建立的資料集：合併組＝多個檔，分別建立＝一個檔。files 是暫存後的檔案序號。 */
interface Unit {
  files: number[];
  names: string[];
  name: string;
  source: boolean;
}

interface UnitState {
  inferred: BatchInferResult | null;
  columns: SchemaColumn[];
  missingText: string;
  check: BatchCheckResult | null;
  stale: boolean;
  idColumn: string;
}

interface Created {
  name: string;
  files: string[];
  result?: UploadResult;
  error?: string;
}

type Phase = 'group' | 'confirm' | 'creating' | 'done';

const bare = (n: string) => n.replace(/\.csv$/i, '');

function message(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err);
}

/** CSV 多檔上傳：依欄名分組 → 上傳一次（暫存）→ 每組確認一次欄位、逐檔預檢 → 建立 → 總表。 */
export function MultiUploadPanel({
  files,
  datasets,
  onCreated,
  onFinished,
}: {
  files: File[];
  datasets: Dataset[];
  /** 每建立一個資料集就通知（重新載入資料集列表） */
  onCreated: (r: UploadResult) => void;
  /** 按「完成」：清空已選檔案 */
  onFinished: () => void;
}) {
  const { api, project } = useSession();
  const base = `/api/projects/${project!.id}/tabular`;
  const [read, setRead] = useState<{ key: string; headers: HeaderInfo[] } | null>(null);
  const [merge, setMerge] = useState<Record<string, boolean>>({});
  const [source, setSource] = useState<Record<string, boolean>>({});
  const [phase, setPhase] = useState<Phase>('group');
  const [uploadId, setUploadId] = useState<string | null>(null);
  const [units, setUnits] = useState<Unit[]>([]);
  const [states, setStates] = useState<UnitState[]>([]);
  const [current, setCurrent] = useState(0);
  // 換到另一組時把那一組的標題捲進畫面（欄位確認表很長，按鈕在最下面）
  const confirmHead = useRef<HTMLHeadingElement>(null);
  const jumped = useRef(false);
  useEffect(() => {
    if (!jumped.current) return;
    jumped.current = false;
    confirmHead.current?.scrollIntoView?.({ block: 'start', behavior: 'smooth' });
  }, [current]);
  const jumpTo = (k: number) => {
    if (k === current) confirmHead.current?.scrollIntoView?.({ block: 'start', behavior: 'smooth' });
    else jumped.current = true;
    setCurrent(k);
  };
  const [created, setCreated] = useState<Created[]>([]);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<unknown>(null);

  const fileKey = files.map((f) => `${f.name}:${f.size}:${f.lastModified}`).join('|');
  useEffect(() => {
    let alive = true;
    const key = fileKey;
    setPhase('group');
    setUploadId(null);
    void Promise.all(files.map(readHeader)).then((h) => alive && setRead({ key, headers: h }));
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fileKey]);

  // 檔案清單剛改變、還沒讀完新的標題列時，不用舊的結果分組
  const headers = read && read.key === fileKey ? read.headers : null;
  const groups = useMemo(() => (headers ? groupByHeader(headers) : []), [headers]);
  const keyOf = (fileIdx: number[]) => fileIdx.map((i) => files[i]?.name).join('|');
  const usable = groups.filter((g) => !g.error && g.columns.length);
  const plannedCount = usable.reduce((n, g) => n + (g.files.length > 1 && (merge[keyOf(g.files)] ?? true) ? 1 : g.files.length), 0);

  function patch(k: number, p: Partial<UnitState>) {
    setStates((all) => all.map((s, i) => (i === k ? { ...s, ...p } : s)));
  }

  function form(unit: Unit, extra: Record<string, string> = {}) {
    const body = new FormData();
    body.append('upload_id', uploadId ?? '');
    body.append('files', JSON.stringify(unit.files));
    body.append('source_column', String(unit.source));
    for (const [k, v] of Object.entries(extra)) body.append(k, v);
    return body;
  }

  async function runCheck(k: number, unit: Unit, columns: SchemaColumn[], idColumn: string, id = uploadId) {
    const body = new FormData();
    body.append('upload_id', id ?? '');
    body.append('files', JSON.stringify(unit.files));
    body.append('source_column', String(unit.source));
    body.append('schema', JSON.stringify({ columns }));
    if (idColumn) body.append('id_column', idColumn);
    const check = await api.postForm<BatchCheckResult>(`${base}/schema/check`, body);
    patch(k, { check, stale: false });
    return check;
  }

  async function infer(k: number, unit: Unit, id: string, tokens?: string[]) {
    setError(null);
    setBusy(`正在判斷第 ${k + 1} 組的欄位型態…`);
    try {
      const body = new FormData();
      body.append('upload_id', id);
      body.append('files', JSON.stringify(unit.files));
      body.append('source_column', String(unit.source));
      if (tokens) body.append('missing_values', JSON.stringify(tokens));
      const inferred = await api.postForm<BatchInferResult>(`${base}/schema/infer`, body);
      patch(k, { inferred, columns: inferred.schema.columns, missingText: inferred.missing_values.join('、'), stale: false });
      setBusy(`正在逐檔預檢第 ${k + 1} 組…`);
      await runCheck(k, unit, inferred.schema.columns, states[k]?.idColumn ?? '', id);
    } catch (err) {
      setError(err);
    } finally {
      setBusy(null);
    }
  }

  async function start() {
    setError(null);
    const valid = groups.filter((g) => !g.error && g.columns.length);
    const order = valid.flatMap((g) => g.files);
    if (!order.length) return setError(new Error('沒有可以上傳的檔案'));
    setBusy(`正在上傳 ${order.length} 個檔案…`);
    try {
      const body = new FormData();
      for (const i of order) body.append('files', files[i], files[i].name);
      const staged = await api.postForm<StagedUpload>(`${base}/uploads`, body);
      const serverIndex = new Map(order.map((clientIdx, serverIdx) => [clientIdx, serverIdx]));
      const next: Unit[] = [];
      for (const g of valid) {
        const names = g.files.map((i) => files[i].name);
        const key = keyOf(g.files);
        if (g.files.length > 1 && (merge[key] ?? true)) {
          next.push({ files: g.files.map((i) => serverIndex.get(i)!), names, name: defaultGroupName(names), source: source[key] ?? true });
        } else {
          for (const i of g.files) next.push({ files: [serverIndex.get(i)!], names: [files[i].name], name: bare(files[i].name), source: false });
        }
      }
      setUploadId(staged.upload_id);
      setUnits(next);
      setStates(next.map(() => ({ inferred: null, columns: [], missingText: '', check: null, stale: false, idColumn: '' })));
      setCurrent(0);
      setPhase('confirm');
      setBusy(null);
      await infer(0, next[0], staged.upload_id);
    } catch (err) {
      setError(err);
      setBusy(null);
    }
  }

  async function go(k: number) {
    jumpTo(k);
    if (!states[k]?.inferred && uploadId) await infer(k, units[k], uploadId);
  }

  async function createAll() {
    setError(null);
    // 每組都要有欄位設定，且預檢沒有檔案層級的錯誤
    for (let k = 0; k < units.length; k++) {
      const s = states[k];
      if (!s?.inferred) {
        jumpTo(k);
        if (uploadId) await infer(k, units[k], uploadId);
        return setError(new Error(`第 ${k + 1} 組還沒有確認欄位，請確認後再建立`));
      }
      const report = s.check?.report;
      if (report && (report.errors.length || report.valid_rows === 0)) {
        jumpTo(k);
        return setError(new Error(`第 ${k + 1} 組無法建立：${report.errors[0]?.message ?? '沒有任何一列通過驗證'}`));
      }
    }
    setPhase('creating');
    const taken = datasets.map((d) => d.name);
    const out: Created[] = [];
    for (let k = 0; k < units.length; k++) {
      const unit = units[k];
      const wanted = unit.name.trim() || bare(unit.names[0]);
      const name = taken.includes(wanted) ? nextVersionName(wanted, taken) : wanted;
      setBusy(`正在建立第 ${k + 1}／${units.length} 個資料集「${name}」…`);
      try {
        const result = await api.postForm<UploadResult>(`${base}/datasets`, form(unit, { schema: JSON.stringify({ columns: states[k].columns }), name }));
        taken.push(result.dataset.name);
        out.push({ name: result.dataset.name, files: unit.names, result });
        onCreated(result);
      } catch (err) {
        // 一組失敗不影響其他組
        out.push({ name, files: unit.names, error: message(err) });
      }
    }
    setBusy(null);
    setCreated(out);
    setPhase('done');
  }

  if (phase === 'done') {
    const ok = created.filter((c) => c.result).length;
    return (
      <section className="section" aria-labelledby="batch-done">
        <h4 id="batch-done">建立結果</h4>
        <Alert tone={ok === created.length ? 'success' : 'warning'}>
          已建立 {ok} 個資料集{created.length > ok ? `，${created.length - ok} 個失敗（原因見下表）` : ''}。
        </Alert>
        <div className="table-wrap">
          <table aria-label="建立結果">
            <thead>
              <tr>
                <th scope="col">資料集</th>
                <th scope="col">來源檔案</th>
                <th scope="col">總列數</th>
                <th scope="col">有效列</th>
                <th scope="col">拒絕列</th>
                <th scope="col">結果</th>
              </tr>
            </thead>
            <tbody>
              {created.map((c) => (
                <tr key={c.name}>
                  <td>{c.result ? <Link to={`/data/tabular/${c.result.dataset.id}`}>{c.name}</Link> : c.name}</td>
                  <td>{c.files.join('、')}</td>
                  <td>{c.result?.dataset.total_rows ?? '—'}</td>
                  <td>{c.result?.dataset.valid_rows ?? '—'}</td>
                  <td>{c.result?.dataset.rejected_rows ?? '—'}</td>
                  <td>{c.result ? '已建立' : `失敗：${c.error}`}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <div className="row-actions">
          <button type="button" className="btn btn--primary" onClick={onFinished}>
            完成
          </button>
        </div>
      </section>
    );
  }

  if (phase === 'confirm' || phase === 'creating') {
    const unit = units[current];
    const s = states[current];
    const report: ValidationReport | null = s?.check?.report ?? s?.inferred?.report ?? null;
    const last = current === units.length - 1;
    return (
      <section className="section" aria-labelledby="batch-confirm">
        <h4 id="batch-confirm" ref={confirmHead}>
          欄位確認：第 {current + 1}／{units.length} 組
        </h4>
        <ApiErrorAlert error={error} />
        <p className="text-muted">
          {unit.files.length > 1
            ? `合併 ${unit.files.length} 個檔案：${unit.names.join('、')}。型態由這幾個檔案一起判斷，只要確認一次。`
            : `檔案：${unit.names[0]}`}
          {s?.inferred?.source_column && `已加上「${s.inferred.source_column}」欄，記錄每一列來自哪個檔案。`}
        </p>
        <div className="field">
          <label htmlFor="batch-name">資料集名稱</label>
          <input
            id="batch-name"
            className="input"
            value={unit.name}
            onChange={(e) => setUnits((all) => all.map((u, i) => (i === current ? { ...u, name: e.target.value } : u)))}
            aria-describedby="batch-name-hint"
          />
          <span id="batch-name-hint" className="field__hint">
            {datasets.some((d) => d.name === unit.name.trim())
              ? `已經有同名資料集，會建立新版本「${nextVersionName(unit.name.trim(), datasets.map((d) => d.name))}」，舊的保留`
              : '可修改'}
          </span>
        </div>
        {busy && <p role="status">{busy}</p>}
        {s?.inferred && (
          <>
            <p className="text-muted">
              共 {s.inferred.row_count} 列、{s.columns.length} 欄。
            </p>
            <SchemaTable columns={s.columns} summaries={s.inferred.columns} onChange={(c) => patch(current, { columns: c, stale: true })} />
            <div className="form-grid">
              <div className="field">
                <label htmlFor="batch-missing">視為缺值的寫法</label>
                <input id="batch-missing" className="input" value={s.missingText} onChange={(e) => patch(current, { missingText: e.target.value })} />
              </div>
              {unit.files.length > 1 && (
                <div className="field">
                  <label htmlFor="batch-id">識別欄（檢查跨檔重複，選填）</label>
                  <select
                    id="batch-id"
                    className="select"
                    value={s.idColumn}
                    onChange={(e) => patch(current, { idColumn: e.target.value, stale: true })}
                  >
                    <option value="">不檢查</option>
                    {s.columns
                      .filter((c) => c.name !== s.inferred?.source_column)
                      .map((c) => (
                        <option key={c.name} value={c.name}>
                          {c.name}
                        </option>
                      ))}
                  </select>
                </div>
              )}
            </div>
            <div className="row-actions">
              <button
                type="button"
                className="btn btn--secondary"
                disabled={!!busy}
                onClick={() =>
                  uploadId &&
                  void infer(current, unit, uploadId, s.missingText.split(/[、,，]/).map((v) => v.trim()).filter(Boolean))
                }
              >
                套用缺值寫法並重新判斷
              </button>
              <button
                type="button"
                className="btn btn--secondary"
                disabled={!!busy}
                onClick={async () => {
                  setError(null);
                  setBusy('預檢中…');
                  try {
                    await runCheck(current, unit, s.columns, s.idColumn);
                  } catch (err) {
                    setError(err);
                  } finally {
                    setBusy(null);
                  }
                }}
              >
                重新預檢
              </button>
            </div>
          </>
        )}
        {s?.stale && <Alert tone="info">欄位設定已修改，按「重新預檢」看新的結果（建立時也會再檢查一次）。</Alert>}
        {report && <ReportView report={report} title="預檢結果（尚未上傳）" />}
        {s?.check && s.check.files.length > 1 && (
          <div className="table-wrap">
            <table aria-label="逐檔預檢">
              <thead>
                <tr>
                  <th scope="col">檔案</th>
                  <th scope="col">總列數</th>
                  <th scope="col">通過</th>
                  <th scope="col">拒絕</th>
                  <th scope="col">說明</th>
                </tr>
              </thead>
              <tbody>
                {s.check.files.map((f) => (
                  <tr key={f.filename}>
                    <td>{f.filename}</td>
                    <td>{f.report.total_rows}</td>
                    <td>{f.report.valid_rows}</td>
                    <td>{f.report.rejected_row_count}</td>
                    <td>
                      {f.report.errors[0]?.message ??
                        (f.report.rejected[0] ? `例：第 ${f.report.rejected[0].row + 1} 列 ${f.report.rejected[0].reason}` : '—')}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {s?.check?.duplicates && s.check.duplicates.count > 0 && (
          <Alert tone="warning" title={`識別欄「${s.check.duplicates.column}」有 ${s.check.duplicates.count} 個值在不同檔案重複出現`}>
            <p>
              例如{' '}
              {s.check.duplicates.examples.map((e) => `${e.value}（${e.files.join('、')}）`).join('；')}
              。只提醒、不會刪除：同一位病人在不同月份都有資料是正常的；如果是重複匯出，請先修正檔案。
            </p>
          </Alert>
        )}
        {s?.check?.duplicates && s.check.duplicates.count === 0 && (
          <p className="text-muted">識別欄「{s.check.duplicates.column}」沒有跨檔重複的值。</p>
        )}
        <div className="row-actions">
          <button type="button" className="btn btn--secondary" disabled={!!busy || current === 0} onClick={() => void go(current - 1)}>
            上一組
          </button>
          {last ? (
            <button type="button" className="btn btn--primary" disabled={!!busy || phase === 'creating'} onClick={() => void createAll()}>
              建立 {units.length} 個資料集
            </button>
          ) : (
            <button type="button" className="btn btn--primary" disabled={!!busy} onClick={() => void go(current + 1)}>
              下一組
            </button>
          )}
        </div>
      </section>
    );
  }

  return (
    <section className="section" aria-labelledby="batch-groups">
      <h4 id="batch-groups">檔案分組</h4>
      <ApiErrorAlert error={error} />
      {!headers && <p role="status">正在讀取每個檔案的欄名…</p>}
      {headers && (
        <>
          <p className="text-muted">
            已選 {files.length} 個檔案，依欄名分成 {groups.length} 組。欄名相同的檔案預設合併成一個資料集；欄名不同的各自建立。
          </p>
          {groups.map((g, gi) => {
            const key = keyOf(g.files);
            const merged = g.files.length > 1 && (merge[key] ?? true);
            return (
              <fieldset key={key} className="card section" aria-label={`第 ${gi + 1} 組`}>
                <legend>
                  第 {gi + 1} 組：
                  {g.error
                    ? `無法讀取（${files[g.files[0]].name}）`
                    : g.files.length > 1
                      ? `欄位相同（${g.columns.length} 欄），${g.files.length} 個檔案`
                      : `${files[g.files[0]].name}（${g.columns.length} 欄）`}
                </legend>
                {g.error ? (
                  <Alert tone="warning">{`${files[g.files[0]].name}：${g.error}，這個檔案不會上傳。`}</Alert>
                ) : (
                  <>
                    {g.files.length > 1 && <p className="text-muted">{g.files.map((i) => files[i].name).join('、')}</p>}
                    <p className="text-muted">欄名：{g.columns.join('、')}</p>
                    {g.files.length > 1 && (
                      <div role="radiogroup" aria-label={`第 ${gi + 1} 組的建立方式`}>
                        <label className="checkbox">
                          <input type="radio" name={`merge-${gi}`} checked={merged} onChange={() => setMerge((m) => ({ ...m, [key]: true }))} />
                          合併成一個資料集（預設名稱「{defaultGroupName(g.files.map((i) => files[i].name))}」，下一步可修改）
                        </label>
                        <label className="checkbox">
                          <input type="radio" name={`merge-${gi}`} checked={!merged} onChange={() => setMerge((m) => ({ ...m, [key]: false }))} />
                          分別建立 {g.files.length} 個資料集
                        </label>
                      </div>
                    )}
                    {merged && (
                      <label className="checkbox">
                        <input type="checkbox" checked={source[key] ?? true} onChange={(e) => setSource((m) => ({ ...m, [key]: e.target.checked }))} />
                        加上「來源檔名」欄（記錄每一列來自哪個檔案，建議保留）
                      </label>
                    )}
                    {g.similar.map((sim) => (
                      <Alert key={sim.group} tone="info">
                        {`與第 ${sim.group + 1} 組的欄位接近（${[
                          sim.missing.length ? `這組少了 ${sim.missing.join('、')}` : '',
                          sim.extra.length ? `這組多了 ${sim.extra.join('、')}` : '',
                        ]
                          .filter(Boolean)
                          .join('，')}），欄名不完全相同所以不會自動合併。如果應該是同一種表，請先修正 CSV 的欄名。`}
                      </Alert>
                    ))}
                  </>
                )}
              </fieldset>
            );
          })}
          {busy && <p role="status">{busy}</p>}
          <div className="row-actions">
            <button type="button" className="btn btn--primary" disabled={!!busy || !usable.length} onClick={() => void start()}>
              下一步：上傳檔案並確認欄位（將建立 {plannedCount} 個資料集）
            </button>
          </div>
        </>
      )}
    </section>
  );
}
