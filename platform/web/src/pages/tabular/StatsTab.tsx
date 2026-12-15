import { useEffect, useMemo, useState, type FormEvent } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { useSession } from '../../auth/SessionContext';
import { Alert, ApiErrorAlert } from '../../components/Alert';
import { ForestPlot } from '../../components/charts/ForestPlot';
import { LineChart } from '../../components/charts/LineChart';
import { ScatterChart } from '../../components/charts/ScatterChart';
import { formatNumber } from '../../components/format';
import { useDataset } from './DatasetLayout';
import { stepSummary } from './StepsEditor';
import type { Coefficient, CoxResult, KmResult, LinearResult, LogisticResult } from './types';

type Model = 'logistic' | 'linear' | 'kaplan-meier' | 'cox';
type Result = LogisticResult | LinearResult | KmResult | CoxResult;

const MODELS: [Model, string, string][] = [
  ['logistic', 'Logistic Regression', '二元結果（0／1）'],
  ['linear', 'Linear Regression', '連續數值結果'],
  ['kaplan-meier', 'Survival Analysis（Kaplan-Meier）', '存活曲線與 log-rank 檢定'],
  ['cox', 'Cox Proportional Hazard Model', '存活時間與多個共變項'],
];

const f = (v: number | null | undefined) => formatNumber(v ?? null, 4);

function Tiles({ items }: { items: [string, string][] }) {
  return (
    <ul className="stat-grid" aria-label="統計量">
      {items.map(([label, value]) => (
        <li key={label} className="card stat-tile">
          <span className="stat-tile__label">{label}</span>
          <span className="stat-tile__value">{value}</span>
        </li>
      ))}
    </ul>
  );
}

function Coefficients({ rows, ratio }: { rows: Coefficient[]; ratio?: 'odds_ratio' | 'hr' }) {
  const stat = rows[0] && 't' in rows[0] ? 't' : 'z';
  const label = ratio === 'hr' ? 'Hazard Ratio' : 'Odds Ratio';
  const low = ratio === 'hr' ? 'hr_ci_low' : 'or_ci_low';
  const high = ratio === 'hr' ? 'hr_ci_high' : 'or_ci_high';
  return (
    <div className="table-wrap">
      <table aria-label="係數">
        <thead>
          <tr>
            <th scope="col">變項</th>
            <th scope="col" className="num">
              係數
            </th>
            <th scope="col" className="num">
              標準誤
            </th>
            <th scope="col" className="num">
              {stat}
            </th>
            <th scope="col" className="num">
              p 值
            </th>
            <th scope="col" className="num">
              95% CI
            </th>
            {ratio && (
              <>
                <th scope="col" className="num">
                  {label}
                </th>
                <th scope="col" className="num">
                  {label} 95% CI
                </th>
              </>
            )}
          </tr>
        </thead>
        <tbody>
          {rows.map((c) => (
            <tr key={c.name}>
              <th scope="row">{c.name === 'const' ? '截距（const）' : c.name}</th>
              <td className="num">{f(c.coef)}</td>
              <td className="num">{f(c.std_err)}</td>
              <td className="num">{f(c[stat])}</td>
              <td className="num">{f(c.p)}</td>
              <td className="num">
                {f(c.ci_low)} – {f(c.ci_high)}
              </td>
              {ratio && (
                <>
                  <td className="num">{f(c[ratio])}</td>
                  <td className="num">
                    {f(c[low])} – {f(c[high])}
                  </td>
                </>
              )}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** 存活時間的單位（只影響顯示）：資料裡的數字是天、週、月或年，由使用者指定；未指定時說「單位同欄位」 */
const TIME_UNITS = ['天', '週', '月', '年'] as const;

function ResultView({ r, unit = '' }: { r: Result; unit?: string }) {
  const dropped = r.n_dropped ? `（因缺值排除 ${r.n_dropped} 筆）` : '';
  if (r.model === 'logistic') {
    return (
      <>
        <p role="status">
          Logistic Regression：結果 {r.target}，樣本 {r.n} 筆{dropped}，事件 {r.events} 筆{r.converged ? '' : '。模型未收斂，結果僅供參考'}
        </p>
        <Tiles items={[['AUC', f(r.roc.auc)], ['Pseudo R²', f(r.pseudo_r2)], ['AIC', f(r.aic)], ['BIC', f(r.bic)], ['LLR p 值', f(r.llr_p_value)]]} />
        <Coefficients rows={r.coefficients} ratio="odds_ratio" />
        <LineChart
          title={`ROC 曲線（AUC ${f(r.roc.auc)}）`}
          xLabel="偽陽性率"
          yLabel="真陽性率"
          yRange={[0, 1]}
          diagonal
          series={[{ name: 'ROC', points: r.roc.fpr.map((x, i): [number, number] => [x, r.roc.tpr[i]]) }]}
        />
      </>
    );
  }
  if (r.model === 'linear') {
    return (
      <>
        <p role="status">
          Linear Regression：結果 {r.target}，樣本 {r.n} 筆{dropped}
        </p>
        <Tiles items={[['R²', f(r.r2)], ['調整後 R²', f(r.adj_r2)], ['F 統計量', f(r.f_statistic)], ['F 檢定 p 值', f(r.f_p_value)], ['AIC', f(r.aic)]]} />
        <Coefficients rows={r.coefficients} />
        <ScatterChart title="殘差圖" xLabel="預測值" yLabel="殘差" reference={0} points={r.residuals.points} />
      </>
    );
  }
  if (r.model === 'kaplan_meier') {
    return (
      <>
        <p role="status">
          Kaplan-Meier：時間 {r.duration}（{unit ? `單位：${unit}` : '單位同欄位，未指定'}），事件 {r.event}
          {r.group_by ? `，依 ${r.group_by} 分組` : ''}，樣本 {r.n} 筆{dropped}
        </p>
        {r.logrank && (
          <Tiles
            items={[
              ['Log-rank 統計量', f(r.logrank.test_statistic)],
              ['Log-rank p 值', f(r.logrank.p_value)],
              ['自由度', String(r.logrank.degrees_of_freedom)],
            ]}
          />
        )}
        <div className="table-wrap">
          <table aria-label="各組存活摘要">
            <thead>
              <tr>
                <th scope="col">組別</th>
                <th scope="col" className="num">
                  人數
                </th>
                <th scope="col" className="num">
                  事件數
                </th>
                <th scope="col" className="num">
                  中位存活時間（{unit || `單位同 ${r.duration}`}）
                </th>
              </tr>
            </thead>
            <tbody>
              {r.groups.map((g) => (
                <tr key={g.group}>
                  <th scope="row">{g.group}</th>
                  <td className="num">{g.n}</td>
                  <td className="num">{g.events}</td>
                  <td className="num">{g.median_survival === null ? '未達' : `${f(g.median_survival)}${unit ? ` ${unit}` : ''}`}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <LineChart
          title="存活曲線"
          xLabel={unit ? `${r.duration}（${unit}）` : r.duration}
          yLabel="存活機率"
          step
          yRange={[0, 1]}
          series={r.groups.map((g) => ({ name: g.group, points: g.timeline.map((t, i): [number, number] => [t, g.survival[i]]) }))}
        />
        {r.groups.length > 3 && <p className="text-muted">超過 3 組時，第 4 組以後以中性色顯示，請搭配圖例與表格檢視。</p>}
      </>
    );
  }
  return (
    <>
      <p role="status">
        Cox Proportional Hazard Model：時間 {r.duration}，事件 {r.event}，樣本 {r.n} 筆{dropped}，事件 {r.events} 筆
      </p>
      <Tiles items={[['Concordance', f(r.concordance)], ['Partial AIC', f(r.aic_partial)], ['Log-likelihood', f(r.log_likelihood)]]} />
      <Coefficients rows={r.coefficients} ratio="hr" />
      <ForestPlot title="Hazard Ratio 森林圖" measure="HR" rows={r.forest.map((x) => ({ name: x.name, value: x.hr, low: x.low, high: x.high }))} />
    </>
  );
}

export type FieldKind = 'numeric' | 'binary' | 'category' | 'text' | 'date' | 'empty';
export interface StatsField {
  name: string;
  kind: FieldKind;
  levels: number;
  nonnegative: boolean | null;
}
type Role = 'target' | 'feature' | 'duration' | 'event' | 'group';

const KIND_LABEL: Record<FieldKind, string> = {
  numeric: '數值',
  binary: '0／1',
  category: '類別',
  text: '文字',
  date: '日期',
  empty: '全部空值',
};

export function kindLabel(f: StatsField): string {
  return f.kind === 'category' ? `類別，${f.levels} 種` : KIND_LABEL[f.kind];
}

/** 欄位能不能擔任這個角色；不行時回傳給使用者看的原因（null 代表可以）。規則與 API（libs/tabular stats）一致。 */
export function fieldProblem(f: StatsField, role: Role, model: Model, maxGroups = 20): string | null {
  if (f.kind === 'empty') return '這欄全部是空值';
  switch (role) {
    case 'target':
      if (model === 'logistic') {
        if (f.kind === 'binary') return f.levels < 2 ? '只有一種值，0 和 1 都要有' : null;
        if (f.kind === 'category' && f.levels === 2) return '文字的兩類，請先到「資料清洗」轉成 0／1';
        return 'Logistic 的結果要只有 0／1';
      }
      return f.kind === 'numeric' || f.kind === 'binary' ? null : 'Linear 的結果要是數值';
    case 'feature':
      if (f.kind === 'numeric' || f.kind === 'binary') return null;
      if (f.kind === 'category' || f.kind === 'text') return '要先做 One-Hot';
      return '日期不能直接當變項';
    case 'duration':
      if (f.kind === 'binary') return '只有 0／1，不像時間';
      if (f.kind !== 'numeric') return '存活時間要是數值';
      return f.nonnegative === false ? '有負值，時間不能是負的' : null;
    case 'event':
      return f.kind === 'binary' ? null : '事件要只有 0／1（1 = 發生）';
    case 'group':
      if (f.kind === 'text' || f.kind === 'date') return '不適合分組';
      return f.levels > maxGroups ? `有 ${f.levels} 種值，分組上限 ${maxGroups}` : null;
  }
}

/** TC-B04-07、08 四種統計：Logistic、Linear、Kaplan-Meier、Cox。
 * 欄位選單依模型只讓使用者選得到合法的欄位（POST stats/fields 取得套用前處理後的欄位種類），
 * 不合法的放在最後、不能選並註明原因；送出前先在畫面檢查，API 的 422 仍會顯示。 */
export function StatsTab() {
  const { api } = useSession();
  const { dataset, base, catalogue, steps } = useDataset();
  const [params] = useSearchParams();
  // 從「Correlation Matrix 與 Scatter Chart」的「進一步分析」進來時預選模型（?model=）
  const [model, setModel] = useState<Model>(() => MODELS.find(([v]) => v === params.get('model'))?.[0] ?? 'logistic');
  const [useSteps, setUseSteps] = useState(false);
  const applied = useMemo(() => (useSteps ? steps : []), [useSteps, steps]);
  const [fields, setFields] = useState<StatsField[] | null>(null);
  const [maxGroups, setMaxGroups] = useState(20);
  const stepsKey = JSON.stringify(applied);
  useEffect(() => {
    let alive = true;
    api
      .post<{ fields: StatsField[]; max_groups: number }>(`${base}/stats/fields`, { steps: applied })
      .then((r) => {
        if (!alive) return;
        setFields(r.fields);
        setMaxGroups(r.max_groups);
      })
      .catch(() => alive && setFields(null)); // 取不到就不擋，交給 API 檢查
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [api, base, stepsKey]);

  const names = fields ? fields.map((x) => x.name) : dataset.columns.map((c) => c.name);
  const byName = useMemo(() => new Map((fields ?? []).map((x) => [x.name, x])), [fields]);
  const problem = (c: string, role: Role) => {
    const fd = byName.get(c);
    return fd ? fieldProblem(fd, role, model, maxGroups) : null;
  };
  const kindOf = (c: string) => {
    const fd = byName.get(c);
    return fd ? kindLabel(fd) : '';
  };
  const has = (c: string, fallback: string) => (dataset.columns.some((x) => x.name === c) ? c : fallback);
  const [target, setTarget] = useState('');
  const [features, setFeatures] = useState<string[]>([]);
  const [extra, setExtra] = useState('');
  // 存活時間與事件欄位的預設：常見欄名（time_to_event、os…；event、death…），選錯型別的會在欄位資訊載入後自動清掉
  const guess = (patterns: RegExp[]) => dataset.columns.map((c) => c.name).find((n) => patterns.some((p) => p.test(n))) ?? '';
  const [duration, setDuration] = useState(has('time_to_event', guess([/^os$/i, /^overall_?survival/i, /^survival_?time/i])));
  const [event, setEvent] = useState(has('event', guess([/^death/i, /^dead/i, /^died/i, /死亡/])));
  const [timeUnit, setTimeUnit] = useState('');
  const [group, setGroup] = useState('');
  const [result, setResult] = useState<Result | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [checks, setChecks] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const survival = model === 'kaplan-meier' || model === 'cox';
  const picksVariables = model !== 'kaplan-meier';
  // 只排除「目前模型」用到的欄位：迴歸排除結果欄位，Survival Analysis 排除時間與事件欄位。
  // 其他模型選過的欄位（例如 Linear 的結果 sbp）切到 Cox 後要能當共變項。
  const excluded = survival ? [duration, event] : [target];
  const candidates = names.filter((c) => !excluded.includes(c));
  const ordered = [...candidates.filter((c) => !problem(c, 'feature')), ...candidates.filter((c) => problem(c, 'feature'))];
  const needsOneHot = candidates.some((c) => problem(c, 'feature') === '要先做 One-Hot');

  // 換模型或欄位種類更新後，已選但不再合法的欄位自動清掉（不會帶著錯的選擇送出）
  useEffect(() => {
    if (!fields) return;
    const bad = (c: string, role: Role) => c !== '' && byName.has(c) && fieldProblem(byName.get(c)!, role, model, maxGroups) !== null;
    if (!survival && bad(target, 'target')) setTarget('');
    if (survival && bad(duration, 'duration')) setDuration('');
    if (survival && bad(event, 'event')) setEvent('');
    if (model === 'kaplan-meier' && bad(group, 'group')) setGroup('');
    setFeatures((fs) => (fs.some((c) => bad(c, 'feature')) ? fs.filter((c) => !bad(c, 'feature')) : fs));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [model, fields]);

  function validate(vars: string[]): string[] {
    const out: string[] = [];
    if (survival) {
      if (!duration) out.push('請選擇存活時間欄位');
      if (!event) out.push('請選擇事件欄位（0／1）');
    } else if (!target) out.push('請選擇結果欄位');
    if (picksVariables && vars.length === 0) out.push(model === 'cox' ? '請至少勾選一個共變項' : '請至少勾選一個 Feature 欄位');
    for (const v of vars) {
      const p = problem(v, 'feature');
      if (p) out.push(`「${v}」${p}`);
    }
    return out;
  }

  async function run(e: FormEvent) {
    e.preventDefault();
    setError(null);
    setResult(null);
    // 勾選過、但在目前模型被排除的欄位（例如切回 Linear 後成為結果欄位）不送出
    const chosen = features.filter((c) => !excluded.includes(c));
    const vars = [...new Set([...chosen, ...extra.split(/[,，\s]+/).filter(Boolean)])];
    const found = validate(vars);
    setChecks(found);
    if (found.length) return;
    setBusy(true);
    const body =
      model === 'kaplan-meier'
        ? { duration, event, group: group || null, steps: applied }
        : model === 'cox'
          ? { duration, event, covariates: vars, steps: applied }
          : { target, features: vars, steps: applied };
    try {
      setResult(await api.post<Result>(`${base}/stats/${model}`, body));
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  }

  const select = (id: string, label: string, role: Role, value: string, set: (v: string) => void, empty?: string) => {
    const ok = names.filter((c) => !problem(c, role));
    const no = names.filter((c) => problem(c, role));
    return (
      <div className="field">
        <label htmlFor={id}>{label}</label>
        <select id={id} className="select" value={value} onChange={(e) => set(e.target.value)}>
          <option value="">{empty ?? '請選擇'}</option>
          {ok.map((c) => (
            <option key={c} value={c}>
              {kindOf(c) ? `${c}（${kindOf(c)}）` : c}
            </option>
          ))}
          {no.length > 0 && (
            <optgroup label="不能選的欄位">
              {no.map((c) => (
                <option key={c} value={c} disabled>
                  {`${c}（${kindOf(c)}）— ${problem(c, role)}`}
                </option>
              ))}
            </optgroup>
          )}
        </select>
      </div>
    );
  };

  const targetField = byName.get(target);
  const suggestLogistic = model === 'linear' && targetField?.kind === 'binary';
  const noBinary = fields !== null && model === 'logistic' && !fields.some((x) => !fieldProblem(x, 'target', 'logistic', maxGroups));

  return (
    <>
      <form aria-label="醫學統計分析" className="card" onSubmit={run} noValidate>
        <h3>醫學統計分析</h3>
        <div className="form-grid">
          <div className="field">
            <label htmlFor="stats-model">模型</label>
            <select
              id="stats-model"
              className="select"
              value={model}
              onChange={(e) => {
                setModel(e.target.value as Model);
                setResult(null);
                setError(null);
                setChecks([]);
              }}
              aria-describedby="stats-model-hint"
            >
              {MODELS.map(([v, label]) => (
                <option key={v} value={v}>
                  {label}
                </option>
              ))}
            </select>
            <span id="stats-model-hint" className="field__hint">
              {MODELS.find(([v]) => v === model)![2]}
            </span>
          </div>
          {survival ? (
            <>
              {select('stats-duration', '存活時間欄位', 'duration', duration, setDuration)}
              {select('stats-event', '事件欄位（0／1）', 'event', event, setEvent)}
              <div className="field">
                <label htmlFor="stats-time-unit">存活時間的單位</label>
                <select id="stats-time-unit" className="select" value={timeUnit} aria-describedby="stats-time-unit-hint" onChange={(e) => setTimeUnit(e.target.value)}>
                  <option value="">未指定</option>
                  {TIME_UNITS.map((u) => (
                    <option key={u} value={u}>
                      {u}
                    </option>
                  ))}
                </select>
                <span id="stats-time-unit-hint" className="field__hint">只影響結果的標示（中位存活時間、曲線的橫軸），不換算數值。</span>
              </div>
              {model === 'kaplan-meier' && select('stats-group', '分組欄位', 'group', group, setGroup, '不分組')}
            </>
          ) : (
            select('stats-target', '結果欄位', 'target', target, setTarget)
          )}
        </div>
        {suggestLogistic && (
          <Alert tone="info" title="建議">
            「{target}」只有 0 和 1 兩種值，比較適合用 Logistic Regression。{' '}
            <button type="button" className="btn btn--ghost btn--small" onClick={() => setModel('logistic')}>
              改用 Logistic Regression
            </button>
          </Alert>
        )}
        {noBinary && (
          <Alert tone="info" title="說明">
            這份資料沒有只含 0／1 的欄位，Logistic Regression 找不到可用的結果欄位。可以先到「資料清洗」把兩類的文字欄位轉成 0／1，或改用 Linear Regression。
          </Alert>
        )}
        {picksVariables && (
          <fieldset className="section">
            <legend>{model === 'cox' ? '共變項' : 'Feature 欄位'}</legend>
            <div className="col-picker">
              {ordered.map((c) => {
                const p = problem(c, 'feature');
                const hint = `stats-kind-${c}`;
                return (
                  <span key={c} className="stats-field">
                    <label className="checkbox">
                      <input
                        type="checkbox"
                        checked={features.includes(c)}
                        disabled={p !== null}
                        aria-describedby={kindOf(c) ? hint : undefined}
                        onChange={(e) => setFeatures(e.target.checked ? [...features, c] : features.filter((x) => x !== c))}
                      />
                      {c}
                    </label>
                    {kindOf(c) && (
                      <span id={hint} className="field__hint">
                        {p ? `${kindOf(c)}，${p}` : kindOf(c)}
                      </span>
                    )}
                  </span>
                );
              })}
            </div>
            {needsOneHot && (
              <p className="field__hint">
                文字或類別欄位不能直接當變項：請先到 <Link to="../prepare">資料清洗</Link> 加入 One-Hot Encoding 步驟，回到這裡勾選「先套用前處理步驟」，就會出現產生的 0／1 新欄位可以勾選。
              </p>
            )}
            <div className="field">
              <label htmlFor="stats-extra">其他欄位（前處理產生的新欄位，以逗號分隔）</label>
              <input id="stats-extra" className="input" value={extra} onChange={(e) => setExtra(e.target.value)} />
            </div>
          </fieldset>
        )}
        <label className="checkbox">
          <input type="checkbox" checked={useSteps} disabled={steps.length === 0} onChange={(e) => setUseSteps(e.target.checked)} />
          先套用前處理步驟（{steps.length ? steps.map((s) => stepSummary(s, catalogue)).join(' → ') : '目前沒有步驟'}）
        </label>
        {checks.length > 0 && (
          <Alert tone="error" title="還不能執行">
            {checks.join('；')}
          </Alert>
        )}
        <div className="row-actions section">
          <button type="submit" className="btn btn--primary" disabled={busy}>
            {busy ? '計算中…' : '執行分析'}
          </button>
        </div>
      </form>
      <ApiErrorAlert error={error} />
      {result && (
        <section className="card section" aria-label="分析結果">
          <h3>分析結果</h3>
          <ResultView r={result} unit={survival ? timeUnit : ''} />
        </section>
      )}
    </>
  );
}
