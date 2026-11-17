import { useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { useSession } from '../../auth/SessionContext';
import { Alert, ApiErrorAlert } from '../../components/Alert';
import { DataTable } from './DataTable';
import type { ColumnInfo, Dataset, Preview, ValueCounts } from './types';

/** 與 platform/libs/tabular/tabular/window.py 一致 */
const AGGREGATIONS: [string, string][] = [
  ['max', '最大'],
  ['min', '最小'],
  ['mean', '平均'],
  ['median', '中位數'],
  ['first', '第一筆'],
  ['last', '最後一筆'],
  ['count', '筆數'],
  ['std', '標準差'],
  ['sum', '總和'],
];

interface WindowRow {
  start: string;
  end: string;
}

interface Feature {
  name: string;
  item: string;
  aggregation: string;
  window: { start: number; end: number };
  missing: number;
}

export interface WindowReport {
  anchors: number;
  anchors_missing_key: number;
  anchors_bad_time: number;
  events: number;
  events_selected: number;
  events_used: number;
  events_non_numeric: number;
  events_bad_time: number;
  events_unmatched_key: number;
  events_outside_windows: number;
  items_without_events: string[];
  features: Feature[];
}

interface PreviewResult {
  row_count: number;
  columns: ColumnInfo[];
  preview: Preview;
  report: WindowReport;
}

const DEFAULT_WINDOWS: WindowRow[] = [
  { start: '0', end: '3' },
  { start: '0', end: '12' },
  { start: '0', end: '24' },
];

/** 依常見欄名猜預設值；猜不到就留空讓使用者選 */
function guess(columns: string[], patterns: RegExp[]): string {
  for (const p of patterns) {
    const hit = columns.find((c) => p.test(c));
    if (hit) return hit;
  }
  return '';
}

const KEY = [/^encounter_?id$/i, /就診/, /^patient_?id$/i, /病歷/];
const ANCHOR_TIME = [/admit/i, /入院/, /start/i, /起點/];
const EVENT_TIME = [/measured_?at/i, /timestamp/i, /time/i, /時間/];

function windowText(w: { start: number; end: number }) {
  return `${w.start}～${w.end} 小時`;
}

/** 時間區間彙總：長格式量測（例如護理生命徵象）→ 一列一次就診／一位病人的特徵資料集。 */
export function WindowAggregatePanel({
  datasets,
  writable,
  onCreated,
}: {
  datasets: Dataset[];
  writable: boolean;
  onCreated: (dataset: Dataset) => void;
}) {
  const { api, project } = useSession();
  const base = `/api/projects/${project!.id}/tabular`;
  const [anchorId, setAnchorId] = useState('');
  const [eventId, setEventId] = useState('');
  const anchor = datasets.find((d) => String(d.id) === anchorId);
  const event = datasets.find((d) => String(d.id) === eventId);
  const anchorCols = useMemo(() => anchor?.schema.columns.map((c) => c.name) ?? [], [anchor]);
  const eventCols = useMemo(() => event?.schema.columns.map((c) => c.name) ?? [], [event]);

  const [anchorKey, setAnchorKey] = useState('');
  const [anchorTime, setAnchorTime] = useState('');
  const [keep, setKeep] = useState<string[]>([]);
  const [eventKey, setEventKey] = useState('');
  const [eventTime, setEventTime] = useState('');
  const [layout, setLayout] = useState<'long' | 'wide'>('long');
  const [itemColumn, setItemColumn] = useState('');
  const [valueColumn, setValueColumn] = useState('');
  const [itemChoices, setItemChoices] = useState<string[]>([]);
  const [items, setItems] = useState<string[]>([]);
  const [valueColumns, setValueColumns] = useState<string[]>([]);
  const [windows, setWindows] = useState<WindowRow[]>(DEFAULT_WINDOWS);
  const [aggs, setAggs] = useState<string[]>(['max', 'mean', 'last']);
  const [name, setName] = useState('');
  const [result, setResult] = useState<PreviewResult | null>(null);
  const [created, setCreated] = useState<Dataset | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    setAnchorKey(guess(anchorCols, KEY));
    setAnchorTime(guess(anchorCols, ANCHOR_TIME));
    setKeep([]);
  }, [anchorCols]);

  useEffect(() => {
    setEventKey(guess(eventCols, KEY));
    setEventTime(guess(eventCols, EVENT_TIME));
    const item = guess(eventCols, [/^item_?code$/i, /^item$/i, /項目/]);
    setItemColumn(item);
    setValueColumn(guess(eventCols, [/^value$/i, /數值/]));
    setLayout(item ? 'long' : 'wide');
    setValueColumns([]);
  }, [eventCols]);

  // 長格式：讀項目欄的值，讓使用者勾選項目
  useEffect(() => {
    setItems([]);
    setItemChoices([]);
    if (!event || !itemColumn || layout !== 'long') return;
    let alive = true;
    api
      .get<ValueCounts>(`${base}/datasets/${event.id}/value-counts?column=${encodeURIComponent(itemColumn)}&limit=200`)
      .then((vc) => {
        if (alive) setItemChoices(vc.items.map((i) => String(i.value)));
      })
      .catch((e) => alive && setError(e));
    return () => {
      alive = false;
    };
  }, [api, base, event, itemColumn, layout]);

  useEffect(() => {
    setResult(null);
    setCreated(null);
  }, [anchorId, eventId]);

  function body() {
    const spec: Record<string, unknown> = {
      anchor_key: anchorKey,
      anchor_time: anchorTime,
      event_key: eventKey,
      event_time: eventTime,
      windows: windows.map((w) => ({ start: Number(w.start), end: Number(w.end) })),
      aggregations: aggs,
      keep_columns: keep,
    };
    if (layout === 'long') Object.assign(spec, { item_column: itemColumn, value_column: valueColumn, items });
    else spec.value_columns = valueColumns;
    return { anchor_dataset_id: Number(anchorId), event_dataset_id: Number(eventId), spec };
  }

  const featureCount = (layout === 'long' ? items.length : valueColumns.length) * windows.length * aggs.length;
  const ready = Boolean(anchor && event && anchorKey && anchorTime && eventKey && eventTime && featureCount > 0);

  async function preview() {
    setBusy(true);
    setError(null);
    setCreated(null);
    try {
      setResult(await api.post<PreviewResult>(`${base}/window-aggregate/preview`, { ...body(), limit: 20 }));
    } catch (e) {
      setError(e);
      setResult(null);
    } finally {
      setBusy(false);
    }
  }

  async function create() {
    setBusy(true);
    setError(null);
    try {
      const r = await api.post<{ dataset: Dataset }>(`${base}/window-aggregate`, { ...body(), name: name.trim() });
      setCreated(r.dataset);
      onCreated(r.dataset);
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
    }
  }

  const toggle = (list: string[], set: (v: string[]) => void, v: string, on: boolean) =>
    set(on ? [...list, v] : list.filter((x) => x !== v));

  const columnSelect = (id: string, label: string, columns: string[], value: string, set: (v: string) => void, hint?: string) => (
    <div className="field">
      <label htmlFor={id}>{label}</label>
      <select id={id} className="select" value={value} onChange={(e) => set(e.target.value)} aria-describedby={hint ? `${id}-hint` : undefined}>
        <option value="">請選擇</option>
        {columns.map((c) => (
          <option key={c} value={c}>
            {c}
          </option>
        ))}
      </select>
      {hint && (
        <span id={`${id}-hint`} className="field__hint">
          {hint}
        </span>
      )}
    </div>
  );

  const datasetSelect = (id: string, label: string, value: string, set: (v: string) => void, hint: string) => (
    <div className="field">
      <label htmlFor={id}>{label}</label>
      <select id={id} className="select" value={value} onChange={(e) => set(e.target.value)} aria-describedby={`${id}-hint`}>
        <option value="">請選擇資料集</option>
        {datasets.map((d) => (
          <option key={d.id} value={d.id}>
            {d.name}
          </option>
        ))}
      </select>
      <span id={`${id}-hint`} className="field__hint">
        {hint}
      </span>
    </div>
  );

  const r = result?.report;
  return (
    <section className="card" aria-labelledby="window-aggregate-title">
      <h3 id="window-aggregate-title">時間區間彙總（長格式轉一列一位病人）</h3>
      <p className="text-muted">
        把「一次量測一列」的資料（例如護理生命徵象、監視器讀數），以起點時間（例如入院時間）為基準，算出各時間區間的統計量，
        產生「一次就診一列」的新資料集，例如「入院後 0～3、0～12、0～24 小時的最高心跳」。新資料集可直接用於統計與建模。
      </p>

      <div className="form-grid">
        {datasetSelect('wa-anchor', '起點資料集', anchorId, setAnchorId, '一列一次就診或一位病人，含起點時間')}
        {datasetSelect('wa-event', '量測資料集', eventId, setEventId, '一次量測一列，含量測時間')}
      </div>

      {anchor && event && (
        <>
          <fieldset className="section">
            <legend>對應與時間</legend>
            <div className="form-grid">
              {columnSelect('wa-anchor-key', '起點的對應欄位', anchorCols, anchorKey, setAnchorKey, '例如就診號；每個值只能出現一次')}
              {columnSelect('wa-anchor-time', '起點時間欄位', anchorCols, anchorTime, setAnchorTime, '例如入院時間')}
              {columnSelect('wa-event-key', '量測的對應欄位', eventCols, eventKey, setEventKey)}
              {columnSelect('wa-event-time', '量測時間欄位', eventCols, eventTime, setEventTime, '沒有時區的時間視為台灣時間')}
            </div>
          </fieldset>

          <fieldset className="section">
            <legend>要彙總的項目</legend>
            <div className="rd-actions" role="radiogroup" aria-label="資料格式">
              <label className="checkbox">
                <input type="radio" name="wa-layout" checked={layout === 'long'} onChange={() => setLayout('long')} />
                長格式（一欄是項目代碼、一欄是數值）
              </label>
              <label className="checkbox">
                <input type="radio" name="wa-layout" checked={layout === 'wide'} onChange={() => setLayout('wide')} />
                寬格式（每個項目一欄，例如監視器匯出）
              </label>
            </div>
            {layout === 'long' ? (
              <>
                <div className="form-grid">
                  {columnSelect('wa-item', '項目代碼欄位', eventCols, itemColumn, setItemColumn)}
                  {columnSelect('wa-value', '數值欄位', eventCols, valueColumn, setValueColumn)}
                </div>
                {itemChoices.length > 0 && (
                  <div className="col-picker" aria-label="項目">
                    {itemChoices.map((v) => (
                      <label key={v} className="checkbox">
                        <input type="checkbox" checked={items.includes(v)} onChange={(e) => toggle(items, setItems, v, e.target.checked)} />
                        {v}
                      </label>
                    ))}
                  </div>
                )}
              </>
            ) : (
              <div className="col-picker" aria-label="數值欄位">
                {eventCols
                  .filter((c) => c !== eventKey && c !== eventTime)
                  .map((c) => (
                    <label key={c} className="checkbox">
                      <input
                        type="checkbox"
                        checked={valueColumns.includes(c)}
                        onChange={(e) => toggle(valueColumns, setValueColumns, c, e.target.checked)}
                      />
                      {c}
                    </label>
                  ))}
              </div>
            )}
          </fieldset>

          <fieldset className="section">
            <legend>時間區間（小時，相對起點時間）</legend>
            <p className="field__hint">含開始、不含結束：0～3 小時是起點起算滿 3 小時之前。負數代表起點之前，例如 -24～0 是入院前一天。</p>
            {windows.map((w, i) => (
              <div key={i} className="rd-actions" role="group" aria-label={`時間區間 ${i + 1}`}>
                <label>
                  開始
                  <input
                    className="input"
                    type="number"
                    step="any"
                    value={w.start}
                    aria-label={`時間區間 ${i + 1} 開始`}
                    onChange={(e) => setWindows(windows.map((x, j) => (j === i ? { ...x, start: e.target.value } : x)))}
                  />
                </label>
                <label>
                  結束
                  <input
                    className="input"
                    type="number"
                    step="any"
                    value={w.end}
                    aria-label={`時間區間 ${i + 1} 結束`}
                    onChange={(e) => setWindows(windows.map((x, j) => (j === i ? { ...x, end: e.target.value } : x)))}
                  />
                </label>
                <button
                  type="button"
                  className="btn btn--ghost btn--small"
                  disabled={windows.length === 1}
                  onClick={() => setWindows(windows.filter((_, j) => j !== i))}
                  aria-label={`刪除時間區間 ${i + 1}`}
                >
                  刪除
                </button>
              </div>
            ))}
            <button type="button" className="btn btn--secondary btn--small" onClick={() => setWindows([...windows, { start: '0', end: '48' }])}>
              新增時間區間
            </button>
          </fieldset>

          <fieldset className="section">
            <legend>統計量</legend>
            <div className="col-picker">
              {AGGREGATIONS.map(([id, label]) => (
                <label key={id} className="checkbox">
                  <input type="checkbox" checked={aggs.includes(id)} onChange={(e) => toggle(aggs, setAggs, id, e.target.checked)} />
                  {label}
                </label>
              ))}
            </div>
          </fieldset>

          <fieldset className="section">
            <legend>一併保留的起點欄位（例如結局）</legend>
            <div className="col-picker">
              {anchorCols
                .filter((c) => c !== anchorKey && c !== anchorTime)
                .map((c) => (
                  <label key={c} className="checkbox">
                    <input type="checkbox" checked={keep.includes(c)} onChange={(e) => toggle(keep, setKeep, c, e.target.checked)} />
                    {c}
                  </label>
                ))}
            </div>
          </fieldset>

          <p className="text-muted" role="status">
            將產生 {featureCount} 個特徵欄位
          </p>
          <div className="rd-actions">
            <button type="button" className="btn btn--secondary" disabled={!ready || busy} onClick={() => void preview()}>
              試算
            </button>
          </div>
        </>
      )}

      <ApiErrorAlert error={error} />

      {result && r && (
        <>
          <ul className="stat-grid" aria-label="彙總結果">
            <li className="card stat-tile">
              <span className="stat-tile__label">產生列數</span>
              <span className="stat-tile__value">{result.row_count}</span>
            </li>
            <li className="card stat-tile">
              <span className="stat-tile__label">特徵欄位</span>
              <span className="stat-tile__value">{r.features.length}</span>
            </li>
            <li className="card stat-tile">
              <span className="stat-tile__label">使用的量測筆數</span>
              <span className="stat-tile__value">
                {r.events_used} / {r.events_selected}
              </span>
            </li>
          </ul>
          {(r.events_non_numeric > 0 || r.events_bad_time > 0 || r.events_unmatched_key > 0 || r.anchors_bad_time > 0 || r.items_without_events.length > 0) && (
            <Alert tone="warning">
              <ul>
                {r.events_non_numeric > 0 && <li>{r.events_non_numeric} 筆量測的數值不是數字，已略過</li>}
                {r.events_bad_time > 0 && <li>{r.events_bad_time} 筆量測的時間無法解讀，已略過</li>}
                {r.events_unmatched_key > 0 && <li>{r.events_unmatched_key} 筆量測在起點資料集找不到對應，已略過</li>}
                {r.anchors_bad_time > 0 && <li>{r.anchors_bad_time} 列起點時間無法解讀，該列特徵為空白</li>}
                {r.items_without_events.length > 0 && <li>以下項目沒有任何量測：{r.items_without_events.join('、')}</li>}
              </ul>
            </Alert>
          )}
          <details>
            <summary>各特徵欄位的空白數（該區間沒有量測）</summary>
            <div className="table-wrap">
              <table aria-label="特徵欄位">
                <thead>
                  <tr>
                    <th scope="col">欄位</th>
                    <th scope="col">項目</th>
                    <th scope="col">時間區間</th>
                    <th scope="col">統計量</th>
                    <th scope="col" className="num">
                      空白列數
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {r.features.map((f) => (
                    <tr key={f.name}>
                      <th scope="row" className="mono">
                        {f.name}
                      </th>
                      <td>{f.item}</td>
                      <td>{windowText(f.window)}</td>
                      <td>{AGGREGATIONS.find(([id]) => id === f.aggregation)?.[1] ?? f.aggregation}</td>
                      <td className="num">{f.missing}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </details>
          <DataTable label="彙總結果預覽（前 20 列）" preview={result.preview} />

          {writable && (
            <div className="form-grid">
              <div className="field">
                <label htmlFor="wa-name">新資料集名稱</label>
                <input id="wa-name" className="input" value={name} onChange={(e) => setName(e.target.value)} placeholder="例如 就診_入院24小時特徵" />
              </div>
              <div className="rd-actions">
                <button type="button" className="btn btn--primary" disabled={busy || !name.trim()} onClick={() => void create()}>
                  建立資料集
                </button>
              </div>
            </div>
          )}
        </>
      )}

      {created && (
        <Alert tone="success">
          已建立資料集「{created.name}」（{created.valid_rows} 列）。<Link to={`/data/tabular/${created.id}/view`}>開啟資料集</Link>
        </Alert>
      )}
    </section>
  );
}
