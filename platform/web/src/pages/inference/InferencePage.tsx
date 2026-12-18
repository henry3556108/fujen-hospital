// 推論服務管理（B-06）：選模型、預測一位病人（結構式）、多位病人一起預測（資料集中的一群病人＝批次，或上傳 CSV／影像）、
// 檢視結果（結構式畫面上用中文欄名，有實際值時加「預測對／錯」）、推論服務歷史紀錄與下載（下載的 CSV 欄名不變）。
// 從建模管理「用這個模型預測病人」進來（/inference?model=ID）時模型已選好。
// 批次推論在背景執行：送出後輪詢狀態，完成後顯示結果；排隊或執行中可以取消。上傳預測當場回結果。
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { useSearchParams } from 'react-router-dom';
import { TryPredict } from '../deployment/TryPredict';
import { useResource } from '../../api/useResource';
import { Alert, ApiErrorAlert } from '../../components/Alert';
import { FailureExplain } from '../../components/FailureExplain';
import { ModelName } from './ModelName';
import { chancePhrase, classText, percent, positiveChance, positiveLabel, positiveNote, sameLabel } from './positive';
import {
  KIND_NAMES,
  displayName,
  STATUS_NAMES,
  isFinished,
  isImageModel,
  useInferenceApi,
  waitForRecord,
  type ImageResult,
  type InferenceApi,
  type InferenceRecord,
  type Model,
} from './api';
import './inference.css';
import { FileInput } from '../../components/FileInput';
import { formatTime } from '../../components/format';
import { formatProb } from './probability';
import { SlideOver, usePaged } from '../../components/ui';

const MODES = { batch: '資料集中的多位（批次）', upload: '上傳檔案', online: '程式呼叫', grpc: '程式呼叫（gRPC）' } as const;

/** 推論服務歷史紀錄的「方式」：網頁的即時推論（input.source = try）另外標示。 */
export function modeName(record: Pick<InferenceRecord, 'mode' | 'input'>): string {
  if (record.mode === 'upload' && record.input?.source === 'try') return '即時推論';
  return MODES[record.mode] ?? record.mode;
}
const SUBSETS = [
  ['test', '測試集'],
  ['validation', '驗證集'],
  ['train', '訓練集'],
  ['all', '全部資料'],
] as const;

export function InferencePage() {
  const inference = useInferenceApi();
  return (
    <>
      <h1>推論服務管理</h1>
      <p className="page-subtitle">執行推論</p>
      {inference ? (
        <Inference key={inference.projectId} inference={inference} />
      ) : (
        <Alert tone="info">你尚未加入任何專案，請聯絡管理者將你加入專案。</Alert>
      )}
    </>
  );
}

function Inference({ inference }: { inference: InferenceApi }) {
  const models = useResource(() => inference.models(), [inference]);
  const [params] = useSearchParams();
  const [chosen, setChosen] = useState<number | null>(Number(params.get('model')) || null);
  // 預設選同事授權給我的模型（最新的一個），沒有時選第一個
  const sharedFirst = [...(models.data ?? [])].reverse().find((m) => m.shared_with_me);
  const model = models.data?.find((m) => m.id === chosen) ?? sharedFirst ?? models.data?.[0] ?? null;

  if (models.error) return <ApiErrorAlert error={models.error} />;
  if (!models.data) return <p role="status">載入中…</p>;
  if (models.data.length === 0) return <Alert tone="info">這個專案還沒有訓練完成的模型。請先到「建模管理」訓練。</Alert>;
  return (
    <div className="stack">
      <section className="card section" aria-labelledby="models-title">
        <h2 id="models-title">模型</h2>
        <div className="table-wrap">
          <table className="table" aria-label="模型清單">
            <thead>
              <tr>
                <th scope="col">名稱</th>
                <th scope="col">種類</th>
                <th scope="col">建立者</th>
                <th scope="col">選擇</th>
              </tr>
            </thead>
            <tbody>
              {models.data.map((m) => (
                <tr key={m.id} aria-current={m.id === model?.id ? 'true' : undefined}>
                  <td>
                    <ModelName model={m} />
                    {m.shared_with_me ? <span className="badge status-badge status-badge--success inference-shared">{m.shared_by} 已授權給你</span> : null}
                  </td>
                  <td>{KIND_NAMES[m.kind]}</td>
                  <td>{m.created_by}</td>
                  <td>
                    <button type="button" className="btn btn--small" onClick={() => setChosen(m.id)} disabled={m.id === model?.id}>
                      {m.id === model?.id ? '已選擇' : `選擇 ${displayName(m)}`}
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>
      {model ? <ModelPanel key={model.id} inference={inference} model={model} /> : null}
    </div>
  );
}

/** part：模型部署與推論服務頁的分頁只顯示「推論」或「推論服務歷史紀錄」；不給時全部顯示。 */
export function ModelPanel({ inference, model, part }: { inference: InferenceApi; model: Model; part?: 'predict' | 'history' }) {
  const predict = part !== 'history';
  const past = part !== 'predict';
  const history = useResource(() => inference.history(model.id), [inference, model.id]);
  const [result, setResult] = useState<InferenceRecord | null>(null);
  // 從歷史紀錄「檢視」打開的結果放在右側滑出面板；剛送出的推論結果顯示在送出按鈕的卡片下方
  const [inPanel, setInPanel] = useState(false);
  // 送出推論的錯誤顯示在送出按鈕旁；歷史紀錄的檢視／取消／下載錯誤顯示在紀錄表旁
  const [error, setError] = useState<unknown>(null);
  const [historyError, setHistoryError] = useState<unknown>(null);
  const { rows: historyRows, pager: historyPager } = usePaged(history.data, { label: '推論服務歷史紀錄分頁' });
  const [busy, setBusy] = useState(false);
  const [files, setFiles] = useState<File[]>([]);
  const watch = useRef<AbortController | null>(null);
  const image = isImageModel(model.kind);

  useEffect(() => () => watch.current?.abort(), []);

  /** 顯示一筆推論；還沒結束的批次推論持續輪詢到結束。 */
  function follow(record: InferenceRecord, panel = false) {
    watch.current?.abort();
    setResult(record);
    setInPanel(panel);
    if (isFinished(record.status)) return;
    const ctrl = new AbortController();
    watch.current = ctrl;
    waitForRecord(inference, record.id, { signal: ctrl.signal, onUpdate: setResult })
      .then((done) => {
        if (done) history.reload();
      })
      .catch((err: unknown) => {
        if (!ctrl.signal.aborted) (panel ? setHistoryError : setError)(err);
      });
  }

  async function run(call: () => Promise<InferenceRecord>) {
    setBusy(true);
    setError(null);
    try {
      follow(await call());
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
      history.reload();
    }
  }

  async function cancel(id: number, fromHistory = false) {
    const fail = fromHistory ? setHistoryError : setError;
    fail(null);
    try {
      const record = await inference.cancel(id);
      if (result?.id === id) {
        watch.current?.abort();
        setResult(record);
      }
    } catch (err) {
      fail(err);
    } finally {
      history.reload();
    }
  }

  function batch(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const subset = String(new FormData(e.currentTarget).get('subset') ?? 'test');
    void run(() => inference.batch(model.id, subset));
  }

  function upload(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (files.length === 0) return setError(new Error('請先選擇檔案'));
    void run(() => inference.upload(model.id, files));
  }

  async function open(id: number) {
    setHistoryError(null);
    try {
      follow(await inference.record(id), true);
    } catch (err) {
      setHistoryError(err);
    }
  }

  function closePanel() {
    watch.current?.abort();
    setResult(null);
    setInPanel(false);
  }

  async function download(id: number, fromHistory = false) {
    const fail = fromHistory ? setHistoryError : setError;
    fail(null);
    try {
      const { blob, filename } = await inference.download(id);
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = filename;
      a.click();
      URL.revokeObjectURL(url);
    } catch (err) {
      fail(err);
    }
  }

  const tabular = !image;
  return (
    <>
      {predict ? (<>
      <section className="card section stack" aria-labelledby="run-title">
        <h2 id="run-title">預測：{displayName(model)}</h2>
        <p className="text-muted">
          {KIND_NAMES[model.kind]}模型。
          {image ? '上傳 DICOM、NIfTI、ITK（.mha）或 PNG 影像，或選資料集中的一群影像一起預測。' : '可以預測一位病人，或多位病人一起預測。'}
        </p>
      </section>
      {predict && tabular ? <TryPredict models={[model]} initial={model.id} fixed onDone={history.reload} /> : null}
      <section className="card section stack" aria-labelledby="many-title">
        <h2 id="many-title">{image ? '多張影像一起預測' : '多位病人一起預測'}</h2>
        <p className="field__hint">
          也叫「批次推論」：從訓練用的資料集選一群{image ? '影像' : '病人'}（例如測試集，模型訓練時沒看過），或上傳自己的{image ? '影像檔' : ' CSV 檔（一列一位病人）'}。
          {tabular ? '資料裡有實際結果時，結果表會多一欄「預測對／錯」。' : ''}
        </p>
        <div className="inference-forms">
          <form aria-label={image ? '多張影像一起預測' : '多位病人一起預測'} onSubmit={batch} className="inference-form">
            <div className="field">
              <label htmlFor="batch-subset">資料範圍</label>
              <select id="batch-subset" name="subset" className="select" defaultValue="test">
                {SUBSETS.map(([value, label]) => (
                  <option key={value} value={value}>
                    {label}
                  </option>
                ))}
              </select>
            </div>
            {/* 每頁只有一個實心主要按鈕（03 規格 4.1）：主要動作是「上傳並推論」 */}
            <button type="submit" className="btn btn--secondary" disabled={busy}>
              {image ? '多張影像一起預測' : '多位病人一起預測'}
            </button>
          </form>
          <form aria-label={image ? '上傳影像推論' : '上傳 CSV 推論'} onSubmit={upload} className="inference-form">
            <div className="field">
              <label htmlFor="upload-files">{image ? '影像檔' : 'CSV 檔'}</label>
              <FileInput
                id="upload-files"
                multiple={image}
                accept={image ? '.dcm,.nii,.gz,.mha,.png,.npy' : '.csv,text/csv'}
                onFiles={setFiles}
                fileNames={files.map((f) => f.name)}
              />
            </div>
            <button type="submit" className="btn btn--primary" disabled={busy}>
              上傳並推論
            </button>
          </form>
        </div>
        {busy ? <p role="status">推論中…</p> : null}
        <ApiErrorAlert error={error} />
      </section>
      {result && !inPanel ? <ResultView record={result} model={model} onDownload={download} onCancel={cancel} /> : null}
      </>) : null}
      {past ? (
      <section className="card section" aria-labelledby="history-title">
        <h2 id="history-title">推論服務歷史紀錄：{displayName(model)}</h2>
        <ApiErrorAlert error={history.error} />
        {!inPanel ? <ApiErrorAlert error={historyError} /> : null}
        {history.data && history.data.length === 0 ? <p className="text-muted">還沒有推論服務歷史紀錄。</p> : null}
        {history.data && history.data.length > 0 ? (
          <div className="table-wrap">
            <table className="table" aria-label="推論服務歷史紀錄">
              <thead>
                <tr>
                  <th scope="col">編號</th>
                  <th scope="col">方式</th>
                  <th scope="col">筆數</th>
                  <th scope="col">結果</th>
                  <th scope="col">使用者</th>
                  <th scope="col">時間</th>
                  <th scope="col">操作</th>
                </tr>
              </thead>
              <tbody>
                {historyRows.map((h) => (
                  <tr key={h.id}>
                    <td>#{h.id}</td>
                    <td>{modeName(h)}</td>
                    <td>{h.count}</td>
                    <td>{h.status === 'failed' ? `失敗：${h.failure && h.failure.code !== 'other' && h.failure.code !== 'program' ? `${h.failure.title}（${h.message}）` : h.message}` : STATUS_NAMES[h.status]}</td>
                    <td>{h.user}</td>
                    <td>{formatTime(h.created_at)}</td>
                    <td className="inference-actions">
                      {!isFinished(h.status) ? (
                        <>
                          <button type="button" className="btn btn--small" onClick={() => void open(h.id)}>
                            檢視 #{h.id}
                          </button>
                          <button type="button" className="btn btn--small" onClick={() => void cancel(h.id, true)}>
                            取消 #{h.id}
                          </button>
                        </>
                      ) : null}
                      {h.has_result ? (
                        <>
                          <button type="button" className="btn btn--small" onClick={() => void open(h.id)}>
                            檢視 #{h.id}
                          </button>
                          <button type="button" className="btn btn--small" onClick={() => void download(h.id, true)}>
                            下載 #{h.id}
                          </button>
                        </>
                      ) : null}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : null}
        {historyPager}
      </section>
      ) : null}
      <SlideOver open={!!result && inPanel} title={result ? `推論結果 #${result.id}` : ''} width="56rem" onClose={closePanel}>
        {result ? (
          <ResultView record={result} model={model} onDownload={(id) => void download(id, true)} onCancel={(id) => void cancel(id, true)} bare />
        ) : null}
        <ApiErrorAlert error={historyError} />
      </SlideOver>
    </>
  );
}

function ResultView({
  record,
  model,
  onDownload,
  onCancel,
  bare = false,
}: {
  record: InferenceRecord;
  model: Model;
  onDownload: (id: number) => void;
  onCancel: (id: number) => void;
  /** 放在滑出面板內：不包卡片外框 */
  bare?: boolean;
}) {
  const result = record.result;
  const size = model.card.input?.resize;
  const pending = !isFinished(record.status);
  return (
    <section className={bare ? 'stack' : 'card section'} aria-labelledby="result-title">
      <div className="inference-result-head">
        <h2 id="result-title">
          預測結果 #{record.id}（{record.count} 筆）：{displayName(model)}
        </h2>
        {pending ? (
          <button type="button" className="btn" onClick={() => onCancel(record.id)}>
            取消推論
          </button>
        ) : null}
        {record.has_result ? (
          <button type="button" className="btn" onClick={() => onDownload(record.id)}>
            下載推論結果
          </button>
        ) : null}
      </div>
      {pending ? (
        <p role="status" data-testid="batch-status">
          批次推論{STATUS_NAMES[record.status]}…在背景執行，完成後自動顯示結果；離開此頁也不影響，可稍後在推論服務歷史紀錄查看。
        </p>
      ) : null}
      {record.status === 'cancelled' ? <Alert tone="info">{record.message || '這次推論已取消'}</Alert> : null}
      {!pending && record.status !== 'cancelled' && !result ? (
        <Alert tone="error" title={record.failure ? `推論失敗：${record.failure.title}` : undefined}>
          <span className="stack">
            {record.failure ? <FailureExplain failure={{ ...record.failure, title: '' }} testId="inference-failure" /> : null}
            <span>{record.failure ? `錯誤訊息：${record.message}` : record.message || '這次推論沒有結果'}</span>
          </span>
        </Alert>
      ) : null}
      {result && 'columns' in result ? <TableResult result={result} model={model} /> : null}
      {result && 'results' in result && result.blocked?.length ? (
        <Alert tone="warning">
          {result.blocked.length} 個檔案未預測：{result.blocked.map((b) => `${b.name}（${b.reason}）`).join('、')}
        </Alert>
      ) : null}
      {result && 'results' in result ? <ImageResults results={result.results} size={size ?? [32, 32]} /> : null}
    </section>
  );
}

/** 結構式推論的一句話摘要：幾位有預測、幾位補過缺值、幾位無法推論與原因。 */
export function tableSummary(result: { columns: string[]; rows: string[][]; prediction_column: string }): string {
  const at = result.columns.indexOf(result.prediction_column);
  const noteAt = result.columns.indexOf(`${result.prediction_column}_note`);
  const missing = result.rows.filter((r) => (r[at] ?? '') === '');
  const filled = result.rows.filter((r) => (r[at] ?? '') !== '' && noteAt >= 0 && (r[noteAt] ?? '').includes('缺值，已用訓練集'));
  let text = `共 ${result.rows.length} 位，${result.rows.length - missing.length} 位有預測結果。`;
  if (filled.length) text += `其中 ${filled.length} 位有缺值，已用訓練集的中位數或最常見的值補上後預測。`;
  if (missing.length) {
    const reasons = [...new Set(missing.map((r) => (noteAt >= 0 ? r[noteAt] : '') || '無法推論'))];
    text += `${missing.length} 位無法推論（${reasons.join('、')}）。`;
  }
  return text;
}

type Table = { columns: string[]; rows: string[][]; prediction_column: string; positive_label?: string | null };


/** 結構式資料分類而且資料裡有實際結果欄（例如測試集的 diagnosis）時，每一列預測對不對；不能對照時為 null。 */
export function correctness(result: Table, model: Pick<Model, 'kind' | 'card'>): { column: string; marks: ('對' | '錯' | '')[]; right: number; total: number } | null {
  const target = model.card.target;
  if (model.kind !== 'tabular_classification' || !target) return null;
  const actual = result.columns.indexOf(target);
  const at = result.columns.indexOf(result.prediction_column);
  if (actual < 0 || at < 0 || actual >= at) return null;
  const marks = result.rows.map((r) => ((r[at] ?? '') === '' || (r[actual] ?? '') === '' ? '' : sameLabel(r[actual], r[at]) ? '對' : '錯'));
  const total = marks.filter((m) => m !== '').length;
  return { column: target, marks, right: marks.filter((m) => m === '對').length, total };
}

/**
 * 結果表的欄位順序：病歷號（第一欄）、實際值、預測結果、機率、預測對／錯、主要影響因素、說明，其餘輸入欄位放後面。
 * 二元分類的機率欄是陽性類別的機率（表頭「diagnosis＝1 的機率」）；多類別是「預測類別的機率」。
 * 下載的 CSV 仍用英文欄名（prediction、prediction_positive_probability、prediction_probability、prediction_note），
 * 外部程式與驗收測試依賴這些名稱。
 */
type Shown = { key: string; head: string; important: boolean; value: (row: string[], r: number) => string };

export function tableColumns(result: Table, model: Model): Shown[] {
  const p = result.prediction_column;
  const at = result.columns.indexOf(p);
  const target = model.card.target;
  const check = correctness(result, model);
  const positive = positiveLabel(model, result);
  const raw = (i: number) => (row: string[]) => row[i] ?? '';
  const prob = result.columns.indexOf(`${p}_probability`);
  const noteAt = result.columns.indexOf(`${p}_note`);
  const factorsAt = result.columns.indexOf(`${p}_factors`);
  const added = new Set([p, `${p}_probability`, `${p}_positive_probability`, `${p}_factors`, `${p}_note`]);
  const chance = (row: string[]) => (positive !== null ? positiveChance(row, result.columns, p, positive) : null);
  const actual = check ? result.columns.indexOf(check.column) : -1;
  const lead = [0, ...(actual > 0 ? [actual] : [])].filter((i) => i < at && !added.has(result.columns[i]));
  const labels = model.card.labels;
  const classify = model.kind === 'tabular_classification';
  // 分類的實際值與預測值：「1.0」寫成「1」，有類別顯示名稱時附上（例如「1（兩年內死亡）」）
  const label = (i: number) => (row: string[]) => (classify && row[i] ? classText(row[i], labels) : row[i] ?? '');
  const out: Shown[] = lead.map((i) => ({ key: `lead${i}`, head: result.columns[i] === target ? `${labels?.target || result.columns[i]}（實際）` : result.columns[i], important: false,
    value: result.columns[i] === target ? label(i) : raw(i) }));
  out.push({ key: 'prediction', head: '預測結果', important: true, value: label(at) });
  if (prob >= 0) {
    out.push(positive !== null && target
      ? { key: 'positive', head: chancePhrase(target, positive, labels), important: true, value: (row) => { const c = chance(row); return c === null ? '' : percent(c); } }
      : { key: 'probability', head: '預測類別的機率', important: true, value: (row) => (row[prob] && !Number.isNaN(Number(row[prob])) ? percent(Number(row[prob])) : row[prob] ?? '') });
  }
  if (check) out.push({ key: 'check', head: '預測對／錯', important: true, value: (_, r) => check.marks[r] || '—' });
  // 每位病人把預測推高／拉低最多的 3 個特徵（SHAP，推論服務算出、平台寫成白話）；舊模型沒有這一欄
  if (factorsAt >= 0) out.push({ key: 'factors', head: '主要影響因素', important: true, value: (row) => row[factorsAt] ?? '' });
  if (noteAt >= 0) {
    out.push({ key: 'note', head: '說明', important: true,
      value: (row) => (positive !== null && target ? positiveNote(row[noteAt] ?? '', target, positive, chance(row), labels) : row[noteAt] ?? '') });
  }
  result.columns.forEach((c, i) => {
    if (!lead.includes(i) && !added.has(c)) out.push({ key: `c${i}`, head: c, important: false, value: raw(i) });
  });
  return out;
}

function TableResult({ result, model }: { result: Table; model: Model }) {
  const check = correctness(result, model);
  const shown = tableColumns(result, model);
  const positive = positiveLabel(model, result);
  const p = result.prediction_column;
  // 輸入的欄位放在重要欄位後面；表格比畫面寬時說出右側還有哪些欄位（使用性測試：右側被切掉卻不知道）
  const inputs = shown.filter((c) => c.key.startsWith('c') && c.key !== 'check').map((c) => c.head);
  const wrap = useRef<HTMLDivElement>(null);
  const [overflow, setOverflow] = useState(false);
  // 逐位結果分頁，不再把表格關在固定高度的捲動框裡；r 是在全部結果中的位置（對照「預測對／錯」）
  const { rows: pageRows, pager } = usePaged(
    result.rows.map((row, r) => ({ row, r })),
    { label: '預測結果分頁' },
  );
  useEffect(() => {
    const el = wrap.current;
    if (!el) return;
    const measure = () => setOverflow(el.scrollWidth > el.clientWidth + 1);
    measure();
    window.addEventListener('resize', measure);
    return () => window.removeEventListener('resize', measure);
  }, [result]);
  const names = [`${p}（預測結果）`, ...(positive !== null && model.card.target ? [`${p}_positive_probability（${chancePhrase(model.card.target, positive, model.card.labels)}）`] : []),
    ...(result.columns.includes(`${p}_probability`) ? [`${p}_probability（預測類別的機率）`] : []),
    ...(result.columns.includes(`${p}_factors`) ? [`${p}_factors（主要影響因素）`] : []), `${p}_note（說明）`];
  return (
    <>
      <p data-testid="table-summary">{tableSummary(result)}</p>
      {check && check.total ? (
        <p data-testid="table-correct">
          <strong>
            有實際的 {check.column} 可以對照：{check.total} 位中預測對 {check.right} 位（{Math.round((check.right / check.total) * 100)}%）。
          </strong>
        </p>
      ) : null}
      <p className="field__hint">畫面上的欄名是中文；下載的 CSV 保留英文欄名：{names.join('、')}，方便其他程式讀取。</p>
      {overflow && inputs.length ? (
        <p className="field__hint" data-testid="table-more-columns">
          右側還有 {inputs.length} 欄輸入的資料（{inputs.slice(0, 5).join('、')}{inputs.length > 5 ? ' 等' : ''}），可在表格內左右捲動查看；「下載推論結果」有完整內容。
        </p>
      ) : null}
      <div className="table-wrap inference-table" ref={wrap}>
        <table className="table" aria-label="預測結果">
          <thead>
            <tr>
              {shown.map((c) => (
                <th key={c.key} scope="col" className={c.important ? 'inference-prediction' : undefined}>
                  {c.head}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {pageRows.map(({ row, r }) => (
              <tr key={r}>
                {shown.map((c) => (
                  <td key={c.key} className={[c.important ? 'inference-prediction' : '', c.key === 'note' ? 'inference-note' : ''].filter(Boolean).join(' ') || undefined}>
                    {c.value(row, r)}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {pager}
    </>
  );
}

/** 結果卡標題：序號＋Accession／病歷號（DICOM 有才顯示），沒有就用檔名。 */
function cardTitle(r: ImageResult, i: number): string {
  const ids = [
    r.dicom?.accession_number ? `檢查編號 ${r.dicom.accession_number}` : '',
    r.dicom?.patient_id ? `病歷號 ${r.dicom.patient_id}` : '',
  ].filter(Boolean);
  return `#${i + 1} ${ids.length ? ids.join('・') : r.name}`;
}

/** DICOM 都有 Instance Number 時依「檢查編號、切面順序」排列；上傳的檔名常是亂碼，照檔名排切面會前後跳。 */
export function orderResults(results: ImageResult[]): ImageResult[] {
  const n = (r: ImageResult) => Number(r.dicom?.instance_number);
  if (!results.length || !results.every((r) => Number.isFinite(n(r)))) return results;
  return [...results].sort(
    (a, b) => (a.dicom?.accession_number ?? '').localeCompare(b.dicom?.accession_number ?? '') || n(a) - n(b),
  );
}

/** 方框座標是模型輸入（Resize 後）的像素，換算成百分比疊在預覽圖上；分割結果的遮罩疊圖與預覽圖同大小，直接疊上。 */
export function ImageResults({ results, size }: { results: ImageResult[]; size: number[] }) {
  const [h, w] = size;
  // 逐張結果分頁；i 是在全部結果中的序號
  const { rows, pager } = usePaged(
    orderResults(results).map((r, i) => ({ r, i })),
    { label: '影像推論結果分頁', pageSize: 24, pageSizeOptions: [12, 24, 48] },
  );
  return (
    <>
    <ul className="inference-grid" aria-label="影像推論結果">
      {rows.map(({ r, i }) => (
        // key 用位置：多張同檔名（例如都叫 IM0001.dcm）也各自顯示
        <li key={i} className="inference-card" data-testid="image-result">
          <figure>
            <div className="inference-preview">
              <img src={r.preview} alt={`${r.name} 切片 ${r.slice + 1}`} />
              {r.overlay ? <img className="inference-overlay" src={r.overlay} alt="" data-testid="result-overlay" /> : null}
              {r.boxes?.map((b, i) => (
                <span
                  key={i}
                  className="inference-box"
                  title={`${b.label} ${b.score}`}
                  data-testid="result-box"
                  style={{
                    left: `${(b.bbox[0] / w) * 100}%`,
                    top: `${(b.bbox[1] / h) * 100}%`,
                    width: `${(b.bbox[2] / w) * 100}%`,
                    height: `${(b.bbox[3] / h) * 100}%`,
                  }}
                />
              ))}
            </div>
            <figcaption>
              <strong className="inference-name" data-testid="result-title">
                {cardTitle(r, i)}
              </strong>
              {r.dicom?.accession_number || r.dicom?.patient_id ? (
                <span className="text-muted inference-file" data-testid="result-file">
                  {r.dicom?.sop_instance_uid === r.name ? `影像 UID ${r.name}` : `檔名 ${r.name}`}
                </span>
              ) : null}
              {r.slice > 0 ? <span className="text-muted">切片 {r.slice + 1}</span> : null}
              {r.label ? (
                <span data-testid="result-label">
                  分類：{r.label}（{formatProb(r.scores?.[r.label])}）
                </span>
              ) : null}
              {r.scores && Object.keys(r.scores).length > 1 ? (
                <span className="text-muted" data-testid="result-scores">
                  {Object.entries(r.scores)
                    .map(([k, v]) => `${k} ${formatProb(v)}`)
                    .join('・')}
                </span>
              ) : null}
              {r.boxes ? (
                <span data-testid="result-label">
                  偵測：{r.boxes.length === 0 ? '沒有找到物件' : r.boxes.map((b) => `${b.label} ${formatProb(b.score)}`).join('、')}
                </span>
              ) : null}
              {r.mask ? (
                <span data-testid="result-label">
                  分割：
                  {Object.entries(r.mask)
                    .map(([k, v]) => `${k} ${formatProb(v)}`)
                    .join('、')}
                </span>
              ) : null}
              {r.note ? <span className="text-muted">{r.note}</span> : null}
            </figcaption>
          </figure>
        </li>
      ))}
    </ul>
    {pager}
    </>
  );
}
