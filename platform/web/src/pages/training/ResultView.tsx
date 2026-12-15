// 訓練結果（B4）：重點指標（數值＋白話＋怎麼看）、比較基準與提醒、K 折平均±標準差、所有指標、
// 混淆矩陣、ROC、特徵重要性、迴歸的預測值對實際值與殘差，以及可列印的報表。
import { useState, type ReactNode } from 'react';
import { useResource } from '../../api/useResource';
import { Alert, ApiErrorAlert } from '../../components/Alert';
import { BarChart } from '../../components/charts/BarChart';
import { Beeswarm } from '../../components/charts/Beeswarm';
import { LineChart } from '../../components/charts/LineChart';
import { ScatterChart } from '../../components/charts/ScatterChart';
import { formatNumber } from '../../components/format';
import { isImageKind, type Charts, type PredictionRows, type RunCharts as RunChartsData, type SegmentationExample, type SplitGroups, type TrainingApi, type TrainingRun } from './api';
import { Icon } from '../../components/Icon';
import { MetricTiles } from './MetricTiles';
import {
  METRICS,
  SPLIT_NAMES,
  cvOf,
  formatMetric,
  metricLabel,
  plainSentence,
  dataSentence,
  rowsOf,
  sortMetrics,
  splitCountText,
  splitSentence,
  splitScores,
  warnings,
  verdict,
  baselineSentence,
  positiveSentence,
  headlineNumber,
  confusionCounts,
  countText,
  countUnit,
  curveSentence,
  shapSentence,
  featureText,
  type Source,
} from './metrics';
import { chancePhrase, classText, percent } from '../inference/positive';
import { usePaged } from '../../components/ui';
import { downloadAndSave } from './ModelExport';

const KEY_METRICS = ['accuracy', 'auc', 'sensitivity', 'specificity', 'r2', 'rmse', 'mae', 'dice', 'pixel_accuracy', 'mean_iou'];
const BASELINES = ['baseline_accuracy', 'baseline_rmse'];

/** 這次訓練的圖表資料（charts.json）。影像訓練讀不到時當作沒有圖表，不顯示錯誤。 */
export function useRunCharts(api: TrainingApi, run: Pick<TrainingRun, 'id' | 'kind' | 'status'>) {
  return useResource<RunChartsData | null>(
    () => (run.status !== 'succeeded' ? Promise.resolve(null) : api.charts(run.id).catch((err: unknown) => {
      if (isImageKind(run.kind)) return null;
      throw err;
    })),
    [api, run.id, run.status],
  );
}

/** 混淆矩陣的計數（F3），陽性類別依圖表或指標的 labels.positive。 */
export function countsOf(run: Pick<TrainingRun, 'metrics'>, charts: Charts | null | undefined) {
  const labels = run.metrics?.labels as { positive?: unknown } | undefined;
  const positive = charts?.roc?.positive ?? (labels?.positive != null ? String(labels.positive) : null);
  return confusionCounts(charts?.confusion_matrix, positive);
}

/** actions：結論與重點指標下方的按鈕（例如「用這個模型預測病人」），不必捲到圖表下面才看到。hideReport：外層已有「下載報表（可列印）」。 */
export function ResultView({ api, run, actions, hideReport }: { api: TrainingApi; run: TrainingRun; actions?: ReactNode; hideReport?: boolean }) {
  const [done, setDone] = useState('');
  const [error, setError] = useState<unknown>(null);
  const charts = useRunCharts(api, run);
  const counts = countsOf(run, charts.data?.charts);
  const splits = splitScores(run);
  const cv = cvOf(run);
  const conclusion = verdict(run);
  // 重點指標卡與結論用同一個來源（K 折時是 K 折平均）
  const source = conclusion?.source ?? null;
  const main = source?.scores ?? {};
  const keys = sortMetrics(Object.keys(main).filter((k) => KEY_METRICS.includes(k)));
  const baseline = source ? baselineSentence(run, source) : '';
  const notes = warnings(run);
  const fake = run.executor === 'fake';
  const [testSplit, testScores] = splits[0] ?? ['test', {}];
  const testBaselines = BASELINES.filter((k) => typeof testScores[k] === 'number');

  async function report() {
    setError(null);
    setDone('');
    try {
      setDone(await downloadAndSave(() => api.report(run.id)));
    } catch (err) {
      setError(err);
    }
  }

  return (
    <section className="stack" aria-labelledby={`result-${run.id}`}>
      <div className="training-head">
        <h3 id={`result-${run.id}`}>模型好不好？</h3>
        {hideReport ? null : (
          <button type="button" className="btn btn--secondary btn--small" onClick={() => void report()}>
            <Icon name="download" />
            下載報表（可列印）
          </button>
        )}
      </div>
      {done ? <Alert tone="success">{done}</Alert> : null}
      <ApiErrorAlert error={error} />
      {fake ? <Alert tone="info">這是「快速測試」，沒有真正訓練，以下數字沒有意義。</Alert> : null}
      {conclusion ? (
        <p className="result-verdict" data-testid="verdict">
          <strong>整體表現：{conclusion.text}</strong>
          {notes.length ? <span className="text-muted">（下方「詳細」有 {notes.length} 則提醒）</span> : null}
        </p>
      ) : null}
      {dataSentence(run) ? (
        <p className="data-usage" data-testid="data-usage">
          <strong>用了哪些病人：</strong>
          {dataSentence(run)}
        </p>
      ) : null}
      {splitSentence(run, charts.data?.split_groups) ? (
        <p className="data-usage" data-testid="split-usage">
          <strong>怎麼切分：</strong>
          {splitSentence(run, charts.data?.split_groups)}
        </p>
      ) : null}
      {keys.length && source ? (
        <>
          <p className="text-muted">
            {source.key === 'cv' && cv
              ? `以下數字是 ${cv.folds} 折平均（${cv.rows} ${countUnit(run).unit}輪流當檢查資料）。`
              : source.key === 'train'
                ? `沒有驗證集與測試集，以下是訓練集${rowsOf(run, 'train') ? `（${rowsOf(run, 'train')} ${countUnit(run).unit}）` : ''}本身的結果，不能代表模型對新資料的表現。`
                : `以下是${SPLIT_NAMES[source.key] ?? source.label}${rowsOf(run, source.key) ? `（${rowsOf(run, source.key)} ${countUnit(run).unit}，訓練時沒看過）` : ''}的結果。`}
          </p>
          <MetricTiles
            label={`訓練 #${run.id} 的重點指標`}
            tiles={keys.map((k) => ({
              name: k,
              label: metricLabel(k),
              value: main[k],
              text: k === conclusion?.name ? headlineNumber(k, main[k]) : formatMetric(k, main[k]),
              // K 折平均不是同一份資料算的，不顯示計數
              count: source.key === charts.data?.charts?.subset ? countText(k, main[k], counts) : '',
              plain: cardSentence(run, source, k, main[k]) || undefined,
              help: METRICS[k]?.help,
            }))}
          />
          {baseline ? <p className="metric-baseline" data-testid="baseline">{baseline}</p> : null}
          {positiveSentence(run) ? <p className="metric-baseline" data-testid="positive-class">{positiveSentence(run)}</p> : null}
        </>
      ) : null}
      {actions}
      <details className="training-details" data-testid="result-details">
        <summary>詳細（{[cv ? '測試集與各折的數字' : '各資料的數字', notes.length ? `${notes.length} 則提醒` : ''].filter(Boolean).join('、')}）</summary>
        <div className="stack">
          {notes.map((n) => (
            <Alert key={n} tone="warning">
              {n}
            </Alert>
          ))}
          {testBaselines.map((k) => (
            <p key={k} className="metric-baseline">
              {metricLabel(k)}（{SPLIT_NAMES[testSplit]}）：{formatMetric(k === 'baseline_rmse' ? 'rmse' : 'accuracy', testScores[k])}
              {plainSentence(run, testSplit, k, testScores[k]) ? `。${plainSentence(run, testSplit, k, testScores[k])}` : ''}。
            </p>
          ))}
          {cv ? <CvTable runId={run.id} cv={cv} /> : null}
          <AllMetrics run={run} groups={charts.data?.split_groups} />
        </div>
      </details>
      {run.status === 'succeeded' ? <RunCharts run={run} charts={charts} /> : null}
    </section>
  );
}

/** 指標卡的一句白話：K 折時說幾人輪流檢查；切分時說幾人中猜對幾人。 */
function cardSentence(run: TrainingRun, source: Source, name: string, value: number): string {
  if (source.key !== 'cv') return plainSentence(run, source.key, name, value);
  const cv = cvOf(run);
  if (name === 'accuracy' && cv) return `${cv.rows} ${countUnit(run).unit}輪流當檢查資料，平均猜對 ${Math.round(value * 100)}%`;
  return plainSentence(run, 'test', name, value);
}

function CvTable({ runId, cv }: { runId: number; cv: NonNullable<ReturnType<typeof cvOf>> }) {
  const names = sortMetrics(Object.keys(cv.metrics).filter((k) => !BASELINES.includes(k)));
  return (
    <div className="stack">
      <h4>K 折交叉驗證（{cv.folds} 折）</h4>
      <p className="text-muted">
        {cv.rows} 筆資料分成 {cv.folds} 份，輪流拿一份檢查、其他份訓練。平均值看整體表現；標準差越小代表結果越穩定，不是剛好碰到容易的資料。
        {cv.stratified ? '' : '（有類別的人數少於折數，各折未依類別比例分配。）'}
      </p>
      <div className="table-wrap">
        <table className="table" aria-label={`訓練 #${runId} 的 K 折結果`}>
          <thead>
            <tr>
              <th scope="col">指標</th>
              <th scope="col">平均 ± 標準差</th>
              <th scope="col">各折</th>
              <th scope="col">怎麼看</th>
            </tr>
          </thead>
          <tbody>
            {names.map((k) => (
              <tr key={k}>
                <th scope="row">{metricLabel(k)}</th>
                <td>
                  {formatMetric(k, cv.metrics[k].mean)} ± {formatMetric(k, cv.metrics[k].std)}
                </td>
                <td>{cv.metrics[k].values.map((v) => formatMetric(k, v)).join('、')}</td>
                <td className="field__hint">{METRICS[k]?.help ?? ''}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

function AllMetrics({ run, groups }: { run: TrainingRun; groups?: SplitGroups | null }) {
  const rows = splitScores(run).flatMap(([split, scores]) => sortMetrics(Object.keys(scores)).map((k) => [split, k, scores[k]] as const));
  if (!rows.length) return null;
  return (
    <details className="training-details">
      <summary>所有指標（訓練、驗證、測試）</summary>
      <div className="table-wrap">
        <table className="table" aria-label={`訓練 #${run.id} 的指標`}>
          <thead>
            <tr>
              <th scope="col">資料</th>
              <th scope="col">指標</th>
              <th scope="col">數值</th>
              <th scope="col">怎麼看</th>
            </tr>
          </thead>
          <tbody>
            {rows.map(([split, k, v]) => (
              <tr key={`${split}.${k}`}>
                <td>
                  {SPLIT_NAMES[split]}
                  {splitCountText(run, split, groups) ? `（${splitCountText(run, split, groups)}）` : ''}
                </td>
                <th scope="row">{metricLabel(k)}</th>
                <td>{formatMetric(k, v)}</td>
                <td>{METRICS[k]?.help ?? ''}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </details>
  );
}

const SUBSET_NOTE: Record<Charts['subset'], string> = {
  test: '以下圖表以測試集（訓練時沒看過的資料）計算',
  validation: '沒有測試集，以下圖表以驗證集計算',
  train: '沒有測試集與驗證集，以下圖表以訓練集計算，結果可能過度樂觀',
};

function RunCharts({ run, charts }: { run: TrainingRun; charts: ReturnType<typeof useRunCharts> }) {
  if (charts.error) return <ApiErrorAlert error={charts.error} />;
  if (charts.loading && !charts.data) return <p role="status">圖表載入中…</p>;
  const c = charts.data?.charts;
  if (!c) {
    // 影像分割：舊版訓練沒有並排圖，說明要重新訓練才有；偵測與快速測試沒有圖表，影像的不特別說明
    if (run.kind === 'image_segmentation' && run.executor !== 'fake') return <SegmentationExamples examples={null} />;
    return isImageKind(run.kind) ? null : <p className="text-muted">這次訓練沒有圖表資料（快速測試或舊版訓練只提供指標）。</p>;
  }
  const target = run.config.tabular?.target ?? '目標';
  if (c.segmentation_examples) {
    return (
      <div className="stack" aria-label={`訓練 #${run.id} 的圖表`} role="group">
        <SegmentationExamples examples={c.segmentation_examples} labels={c.labels} colors={c.colors} note={`${SUBSET_NOTE[c.subset]}（${c.rows} 張切片）。`} />
      </div>
    );
  }
  return (
    <div className="stack" aria-label={`訓練 #${run.id} 的圖表`} role="group">
      <h4>圖表</h4>
      <p className="text-muted">
        {SUBSET_NOTE[c.subset]}（{c.rows} 筆）。
      </p>
      <div className="trn-chart-grid">
      {c.confusion_matrix ? <ConfusionMatrix runId={run.id} unit={countUnit(run).unit} {...c.confusion_matrix} /> : null}
      {c.roc ? (
        <div className="trn-chart-card">
          <LineChart
            title={`ROC 曲線（${SPLIT_NAMES[c.subset]}，陽性＝「${c.roc.positive}」）`}
            series={[{ name: '模型', points: c.roc.points }]}
            xLabel="偽陽性率（1 − 特異度）"
            yLabel="真陽性率（敏感度）"
            yRange={[0, 1]}
            diagonal
          />
          <p className="field__hint">曲線越往左上角彎越好；斜的直線代表亂猜。{cvOf(run) ? `這張圖只用${SPLIT_NAMES[c.subset]}的 ${c.rows} ${countUnit(run).unit}（AUC ${formatNumber(c.roc.auc, 2)}），和上方用 K 折平均的結論不同時，以結論為準。` : ''}</p>
        </div>
      ) : null}
      {c.regression ? (
        <>
          <div className="trn-chart-card">
            <ScatterChart title={`預測值與實際值${c.regression.sampled ? `（共 ${c.regression.total} 筆，畫出 ${c.regression.points.length} 筆）` : ''}`}
              points={c.regression.points} xLabel={`實際 ${target}`} yLabel={`預測 ${target}`} />
            <p className="field__hint">點越貼近從左下到右上的對角線（預測＝實際）越好。</p>
          </div>
          <div className="trn-chart-card">
            <BarChart
              title="殘差分布（實際值 − 預測值）"
              bars={c.regression.residuals.map((b) => ({ label: formatNumber(b.start, 3), value: b.count, detail: `${formatNumber(b.start, 3)}～${formatNumber(b.end, 3)}` }))}
              xLabel="殘差"
              yLabel="筆數"
            />
            <p className="field__hint">集中在 0 附近、左右大致對稱較好；偏向一邊代表模型習慣高估或低估。</p>
          </div>
        </>
      ) : null}
      {c.feature_importance?.items.length ? (
        <div className="trn-chart-card">
          <BarChart
            title="特徵重要性（打亂後分數下降多少）"
            horizontal
            bars={c.feature_importance.items.slice(0, 15).map((i) => ({ label: featureText(run, i.feature, c.onehot), value: Number((Math.max(i.mean, 0) * 100).toFixed(1)), detail: `${featureText(run, i.feature, c.onehot)}（±${formatNumber(i.std * 100, 2)}）` }))}
            xLabel={`${metricLabel(c.feature_importance.metric)}下降（百分點）`}
            yLabel="特徵"
          />
          <p className="field__hint">
            把一個特徵的值隨機打亂後分數掉越多，代表模型越依賴它。這只代表模型的依賴程度，不代表因果關係；接近 0 代表幾乎沒用到。
          </p>
        </div>
      ) : null}
      {c.shap?.items.length ? (
        <div className="trn-chart-card" data-testid="shap-chart">
          <BarChart
            title="SHAP：各特徵的平均影響"
            horizontal
            bars={c.shap.items.slice(0, 15).map((i) => ({ label: featureText(run, i.feature, c.onehot), value: Number(i.mean_abs.toPrecision(3)), detail: featureText(run, i.feature, c.onehot) }))}
            xLabel="平均影響（|SHAP| 的平均）"
            yLabel="特徵"
          />
          <Beeswarm
            title="SHAP：每位病人的影響"
            rows={c.shap.items.filter((i) => i.points).slice(0, 15).map((i) => ({ label: featureText(run, i.feature, c.onehot), points: i.points ?? [] }))}
            xLabel="← 拉低預測　SHAP 值　推高預測 →"
          />
          <p className="field__hint">{shapSentence(c.shap, target)}</p>
        </div>
      ) : null}
      {c.learning_curve?.points.length ? (
        <div className="trn-chart-card" data-testid="learning-curve">
          <LineChart
            title="學習曲線"
            series={[
              { name: '訓練', points: c.learning_curve.points.filter((p) => p.train !== null).map((p) => [p.size, p.train as number]) },
              { name: '驗證', points: c.learning_curve.points.filter((p) => p.validation !== null).map((p) => [p.size, p.validation as number]) },
            ]}
            xLabel="訓練資料筆數"
            yLabel={metricLabel(c.learning_curve.metric)}
          />
          <p className="field__hint" data-testid="learning-curve-reading">{curveSentence(c.learning_curve)}</p>
        </div>
      ) : null}
      </div>
      {c.predictions?.rows.length ? <PredictionTable run={run} data={c.predictions} /> : null}
    </div>
  );
}

/**
 * G4B-12：逐筆預測（訓練當下就看得到每位病人的機率）：病歷號、實際、預測、機率、對／錯。
 * 二元分類的機率是陽性類別的機率（與推論頁同一個說法，例如「兩年內死亡機率」）。
 */
export function PredictionTable({ run, data }: { run: TrainingRun; data: PredictionRows }) {
  const labels = run.config.tabular?.labels;
  const target = run.config.tabular?.target ?? '目標';
  const classify = run.kind === 'tabular_classification';
  const shown = (v: string | number | null) => (v === null ? '—' : classify ? classText(String(v), labels) : formatNumber(Number(v), 3));
  const chanceHead = data.probability === 'positive' && data.positive !== undefined ? chancePhrase(target, data.positive, labels) : '預測類別的機率';
  const { rows, pager } = usePaged(data.rows, { label: '逐筆預測分頁' });
  const right = classify ? data.rows.filter((r) => String(r.actual) === String(r.predicted)).length : null;
  return (
    <div className="stack" data-testid="prediction-rows">
      <h4>逐筆預測（{SPLIT_NAMES[data.subset]}）</h4>
      <p className="field__hint">
        {SPLIT_NAMES[data.subset]}每一位病人的實際結果、模型預測{data.probability ? '與機率' : ''}
        {right !== null ? `：${data.total} 人中預測對 ${right} 人` : ''}
        {data.sampled ? `（共 ${data.total} 人，列出 ${data.rows.length} 人）` : ''}。
        {data.rows.length <= 10 ? '人數很少，對錯只供參考。' : ''}
      </p>
      <div className="table-wrap">
        <table className="table" aria-label={`訓練 #${run.id} 的逐筆預測`}>
          <thead>
            <tr>
              <th scope="col">{data.id_column ?? '第幾筆'}</th>
              <th scope="col">實際（{labels?.target || target}）</th>
              <th scope="col">預測</th>
              {data.probability ? <th scope="col">{chanceHead}</th> : null}
              {classify ? <th scope="col">預測對／錯</th> : null}
            </tr>
          </thead>
          <tbody>
            {rows.map((r, i) => (
              <tr key={`${r.row ?? 'x'}-${i}`}>
                <td>{r.id ?? (r.row !== null ? `第 ${r.row} 筆` : '—')}</td>
                <td>{shown(r.actual)}</td>
                <td>{shown(r.predicted)}</td>
                {data.probability ? <td className="num">{typeof r.probability === 'number' ? percent(r.probability) : '—'}</td> : null}
                {classify ? <td>{String(r.actual) === String(r.predicted) ? '對' : '錯'}</td> : null}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {pager}
    </div>
  );
}

const PANES = [
  { key: 'image', title: '原圖' },
  { key: 'truth', title: '醫師標註' },
  { key: 'predicted', title: '模型預測' },
] as const;

/**
 * G3-22：影像分割的「預測與標註比較」：測試資料中幾張有標註的切片，每列 原圖／醫師標註／模型預測 並排與該切片 Dice。
 * examples 為 null＝舊版訓練沒有產生比較圖。
 */
export function SegmentationExamples({ examples, labels, colors, note }: {
  examples: SegmentationExample[] | null; labels?: string[]; colors?: string[]; note?: string;
}) {
  return (
    <section className="stack trn-seg-compare" aria-label="預測與標註比較">
      <h4>預測與標註比較</h4>
      {examples === null ? (
        <p className="text-muted">這次訓練沒有比較圖（舊版訓練不會產生）；重新訓練後，這裡會並排顯示測試資料的醫師標註與模型預測。</p>
      ) : examples.length === 0 ? (
        <p className="text-muted">測試資料中沒有含標註範圍的切片，無法並排比較。</p>
      ) : (
        <>
          <p className="text-muted">
            {note ? `${note}` : ''}從測試資料挑幾張有醫師標註的切片：左邊原圖、中間醫師標註、右邊模型預測，兩邊塗色的範圍越一致越好。
          </p>
          {labels?.length ? (
            <ul className="trn-seg-legend" aria-label="類別顏色">
              {labels.map((label, i) => (
                <li key={label}>
                  <span className="trn-seg-swatch" style={{ background: colors?.[i] ?? 'currentColor' }} aria-hidden="true" />
                  {label}
                </li>
              ))}
            </ul>
          ) : null}
          <ul className="trn-seg-rows">
            {examples.map((e) => (
              <li key={e.id} aria-label={`${e.group} 的切片比較`}>
                <p className="trn-seg-head">
                  <strong>{e.group}</strong>　Dice {e.dice === null ? '—' : formatNumber(e.dice, 2)}
                </p>
                <div className="trn-seg-panes">
                  {PANES.map((pane) => (
                    <figure key={pane.key}>
                      <img src={`data:image/png;base64,${e[pane.key]}`} alt={`${e.group} ${pane.title}`} />
                      <figcaption>{pane.title}</figcaption>
                    </figure>
                  ))}
                </div>
              </li>
            ))}
          </ul>
        </>
      )}
    </section>
  );
}

function ConfusionMatrix({ runId, unit, labels, matrix }: { runId: number; unit: string; labels: string[]; matrix: number[][] }) {
  const peak = Math.max(1, ...matrix.flat());
  return (
    <figure className="chart trn-chart-card">
      <figcaption className="chart__title">混淆矩陣</figcaption>
      <p className="field__hint">每一列是實際類別、每一欄是模型預測；對角線（左上到右下）是預測正確的{unit === '人' ? '人數' : '張數'}，越集中在對角線越好。</p>
      <div className="table-wrap">
        <table className="heatmap" aria-label={`訓練 #${runId} 的混淆矩陣`}>
          <thead>
            <tr>
              <th scope="col">實際＼預測</th>
              {labels.map((l) => (
                <th key={l} scope="col">
                  預測「{l}」
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {matrix.map((row, i) => {
              const total = row.reduce((a, b) => a + b, 0) || 1;
              return (
                <tr key={labels[i]}>
                  <th scope="row">實際「{labels[i]}」</th>
                  {row.map((v, j) => (
                    <td key={labels[j]} className="heatmap__cell"
                      style={{ background: `color-mix(in srgb, var(--chart-series-1) ${Math.round((v / peak) * 55)}%, var(--chart-neutral))` }}>
                      {v} {unit}（{Math.round((v / total) * 100)}%）{i === j ? '，正確' : ''}
                    </td>
                  ))}
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </figure>
  );
}
