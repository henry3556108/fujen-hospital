import { useEffect, useState, type FormEvent } from 'react';
import { Link } from 'react-router-dom';
import { withQuery } from '../../api/client';
import { useSession } from '../../auth/SessionContext';
import { ApiErrorAlert } from '../../components/Alert';
import { Heatmap } from '../../components/charts/Heatmap';
import { ScatterChart } from '../../components/charts/ScatterChart';
import { formatNumber } from '../../components/format';
import { useDataset } from './DatasetLayout';
import { stepSummary } from './StepsEditor';
import type { ColumnInfo, Correlation, PipelinePreview, Scatter } from './types';

const METHODS: [string, string][] = [
  ['pearson', 'Pearson'],
  ['spearman', 'Spearman'],
  ['kendall', 'Kendall'],
];

/** 「進一步分析」連到醫學統計分析段落並預選模型 */
const NEXT: [string, string][] = [
  ['logistic', 'Logistic Regression'],
  ['linear', 'Linear Regression'],
  ['kaplan-meier', 'Survival Analysis'],
  ['cox', 'Cox Proportional Hazard Model'],
];

/** Correlation Matrix 裡兩欄的係數；沒算過或不在矩陣裡回 null */
export function pairCoefficient(m: Correlation | null, x: string, y: string): number | null {
  if (!m) return null;
  const i = m.columns.indexOf(x);
  const j = m.columns.indexOf(y);
  return i < 0 || j < 0 ? null : (m.matrix[i]?.[j] ?? null);
}

/** TC-B04-05 Correlation Matrix 與 Scatter Chart（B10）：左邊 Correlation Matrix（三種方法），右邊 Scatter Chart，下方接醫學統計分析。 */
export function CorrelationTab() {
  const { api } = useSession();
  const { dataset, base, steps, catalogue } = useDataset();
  // 「先套用前處理步驟」：例如「轉為數值」後的欄位才是數值、One-Hot 產生的 0／1 欄位也可以選
  const [useSteps, setUseSteps] = useState(false);
  const [processed, setProcessed] = useState<ColumnInfo[] | null>(null);
  const [processedError, setProcessedError] = useState<unknown>(null);
  const applied = useSteps ? steps : [];
  useEffect(() => {
    if (!useSteps || steps.length === 0) {
      setProcessed(null);
      return;
    }
    let cancelled = false;
    setProcessedError(null);
    api.post<PipelinePreview>(`${base}/preprocess/preview`, { steps, limit: 1 }).then(
      (r) => !cancelled && setProcessed(r.columns),
      (err) => !cancelled && (setProcessedError(err), setProcessed(null)),
    );
    return () => {
      cancelled = true;
    };
  }, [api, base, useSteps, JSON.stringify(steps)]); // eslint-disable-line react-hooks/exhaustive-deps
  const columns = processed ?? dataset.columns;
  const numeric = columns.filter((c) => c.kind === 'numeric' || c.kind === 'boolean').map((c) => c.name);
  const [picked, setPicked] = useState<string[]>(numeric);
  const [method, setMethod] = useState('pearson');
  const [matrix, setMatrix] = useState<Correlation | null>(null);
  const [matrixError, setMatrixError] = useState<unknown>(null);
  const [x, setX] = useState(numeric[0] ?? '');
  const [y, setY] = useState(numeric[1] ?? numeric[0] ?? '');
  const [points, setPoints] = useState<Scatter | null>(null);
  const [scatterError, setScatterError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    // 換了欄位來源（勾選／取消先套用步驟）：預設全選目前的數值欄
    setPicked(numeric);
    setMatrix(null);
    setPoints(null);
    setX(numeric[0] ?? '');
    setY(numeric[1] ?? numeric[0] ?? '');
  }, [processed]); // eslint-disable-line react-hooks/exhaustive-deps

  async function runMatrix(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setMatrixError(null);
    try {
      setMatrix(
        applied.length
          ? await api.post<Correlation>(`${base}/correlation`, { columns: picked, method, steps: applied })
          : await api.get<Correlation>(withQuery(`${base}/correlation`, { columns: picked, method })),
      );
    } catch (err) {
      setMatrixError(err);
      setMatrix(null);
    } finally {
      setBusy(false);
    }
  }

  async function runScatter(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setScatterError(null);
    try {
      setPoints(
        applied.length
          ? await api.post<Scatter>(`${base}/scatter`, { x, y, limit: 2000, steps: applied })
          : await api.get<Scatter>(withQuery(`${base}/scatter`, { x, y, limit: 2000 })),
      );
    } catch (err) {
      setScatterError(err);
      setPoints(null);
    } finally {
      setBusy(false);
    }
  }

  const all = columns.map((c) => c.name);
  const r = points ? pairCoefficient(matrix, points.x, points.y) : null;
  const methodLabel = METHODS.find(([v]) => v === matrix?.method)?.[1] ?? matrix?.method;

  return (
    <>
      <div className="card section">
        <label className="checkbox">
          <input type="checkbox" checked={useSteps} disabled={steps.length === 0} onChange={(e) => setUseSteps(e.target.checked)} />
          先套用前處理步驟（{steps.length ? steps.map((st) => stepSummary(st, catalogue)).join(' → ') : '目前沒有步驟'}）
        </label>
        <p className="field__hint">
          {steps.length
            ? '勾選後以處理後的資料計算：例如「轉為數值」過的欄位、One-Hot 產生的 0／1 欄位都可以選；不改動資料集。'
            : <>內容是數字的文字欄位，請先到 <Link to="../prepare">資料清洗</Link> 加「轉為數值」步驟並儲存，回到這裡勾選「先套用前處理步驟」。</>}
        </p>
        <ApiErrorAlert error={processedError} />
      </div>
      <div className="rd-two-col">
        <form aria-label="Correlation Matrix" className="card" onSubmit={runMatrix} noValidate>
          <h3>Correlation Matrix</h3>
          <ApiErrorAlert error={matrixError} />
          <fieldset className="rd-radios">
            <legend>相關係數方法</legend>
            {METHODS.map(([v, label]) => (
              <label key={v} className="checkbox">
                <input type="radio" name="corr-method" value={v} checked={method === v} onChange={() => setMethod(v)} />
                {label}
              </label>
            ))}
          </fieldset>
          <fieldset className="section">
            <legend>選擇數值欄位（至少 2 個）</legend>
            <div className="col-picker rd-chips">
              {numeric.map((c) => (
                <label key={c} className="checkbox">
                  <input
                    type="checkbox"
                    checked={picked.includes(c)}
                    onChange={(e) => setPicked(e.target.checked ? numeric.filter((n) => n === c || picked.includes(n)) : picked.filter((p) => p !== c))}
                  />
                  {c}
                </label>
              ))}
            </div>
          </fieldset>
          <div className="row-actions section">
            <button type="submit" className="btn btn--primary" disabled={busy}>
              產生 Correlation Matrix
            </button>
          </div>
          {matrix && <Heatmap title={`Correlation Matrix（${matrix.method}）`} columns={matrix.columns} matrix={matrix.matrix} />}
        </form>

        <form aria-label="Scatter Chart" className="card" onSubmit={runScatter} noValidate>
          <h3>Scatter Chart</h3>
          <ApiErrorAlert error={scatterError} />
          <div className="toolbar">
            <div className="field">
              <label htmlFor="scatter-x">橫軸</label>
              <select id="scatter-x" className="select" value={x} onChange={(e) => setX(e.target.value)}>
                {all.map((c) => (
                  <option key={c} value={c}>
                    {c}
                  </option>
                ))}
              </select>
            </div>
            <div className="field">
              <label htmlFor="scatter-y">縱軸</label>
              <select id="scatter-y" className="select" value={y} onChange={(e) => setY(e.target.value)}>
                {all.map((c) => (
                  <option key={c} value={c}>
                    {c}
                  </option>
                ))}
              </select>
            </div>
            <button type="submit" className="btn btn--primary" disabled={busy}>
              產生 Scatter Chart
            </button>
          </div>
          {points && (
            <>
              {r !== null && (
                <p className="text-muted section" data-testid="scatter-r">
                  相關係數 r = {formatNumber(r, 2)}（{methodLabel}）
                </p>
              )}
              <ScatterChart title={`${points.x} 與 ${points.y}`} xLabel={points.x} yLabel={points.y} points={points.points} />
              <p role="status" className="text-muted">
                {points.total} 筆兩欄都有值的資料{points.sampled ? `，抽樣顯示 ${points.returned} 筆` : ''}。
              </p>
            </>
          )}
        </form>
      </div>

      <section className="card section" aria-labelledby="corr-next">
        <h3 id="corr-next">進一步分析</h3>
        <p className="text-muted">看到有關的欄位後，可以用統計模型確認影響大小與顯著性（附 p 值與 95% 信賴區間）。</p>
        <div className="rd-next">
          {NEXT.map(([model, label]) => (
            <Link key={model} to={`?show=stats&model=${model}`} className="btn btn--secondary btn--small">
              {label}
            </Link>
          ))}
        </div>
      </section>
    </>
  );
}
