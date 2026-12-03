import { useState, type FormEvent } from 'react';
import { useSession } from '../../auth/SessionContext';
import { ApiErrorAlert } from '../../components/Alert';
import { RESOURCE_TYPES, type FhirGraph, type GraphNode, type ResourceType } from './types';

const SIZE = 560;
const CENTER = SIZE / 2;
const RADIUS = 190;

/** 病人在中心，其他資源平均排在外圈；邊畫成直線。 */
export function layout(graph: FhirGraph | { nodes: GraphNode[] }): Map<string, { x: number; y: number }> {
  const positions = new Map<string, { x: number; y: number }>();
  const center = graph.nodes.find((n) => n.type === 'Patient');
  const others = graph.nodes.filter((n) => n !== center);
  if (center) positions.set(center.id, { x: CENTER, y: CENTER });
  others.forEach((n, i) => {
    const angle = (2 * Math.PI * i) / Math.max(others.length, 1) - Math.PI / 2;
    positions.set(n.id, { x: CENTER + RADIUS * Math.cos(angle), y: CENTER + RADIUS * Math.sin(angle) });
  });
  return positions;
}

/** 同一類型超過這個筆數時，預設在圖上收合成一個「類型＋筆數」的群組節點（表格仍逐筆列出）。 */
export const COLLAPSE_AT = 12;

export interface ViewNode extends GraphNode {
  /** 群組節點代表的筆數；一般節點沒有 */
  count?: number;
}

export interface GraphView {
  nodes: ViewNode[];
  edges: FhirGraph['edges'];
}

/** 依類型篩選與收合：hidden 的類型不畫；collapsed 的類型合成一個群組節點，參照改連到群組並去掉重複。 */
export function graphView(graph: FhirGraph, hidden: Set<string>, collapsed: Set<string>): GraphView {
  const groupOf = (id: string) => {
    const type = id.split('/')[0];
    return collapsed.has(type) ? `group:${type}` : id;
  };
  const visible = graph.nodes.filter((n) => n.type === 'Patient' || !hidden.has(n.type));
  const nodes: ViewNode[] = [];
  const counts = new Map<string, number>();
  for (const n of visible) {
    if (n.type !== 'Patient' && collapsed.has(n.type)) counts.set(n.type, (counts.get(n.type) ?? 0) + 1);
    else nodes.push(n);
  }
  for (const [type, count] of counts) {
    nodes.push({ id: `group:${type}`, type: type as ResourceType, label: `共 ${count} 筆（已收合）`, identifier: '', count });
  }
  const known = new Set(visible.map((n) => n.id));
  const seen = new Set<string>();
  const edges: FhirGraph['edges'] = [];
  for (const e of graph.edges) {
    if (!known.has(e.from) || !known.has(e.to)) continue;
    const from = groupOf(e.from);
    const to = groupOf(e.to);
    const key = `${from}->${to}:${e.relation}`;
    if (from === to || seen.has(key)) continue;
    seen.add(key);
    edges.push({ ...e, from, to });
  }
  return { nodes, edges };
}

function short(text: string, max = 22) {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function GraphSvg({ graph, patient }: { graph: GraphView; patient: string }) {
  const pos = layout(graph);
  const byId = new Map<string, ViewNode>(graph.nodes.map((n) => [n.id, n]));
  return (
    <svg
      className="fhir-graph"
      viewBox={`0 0 ${SIZE} ${SIZE}`}
      role="img"
      aria-labelledby="graph-title graph-desc"
      data-testid="fhir-graph"
    >
      <title id="graph-title">病人 {patient} 的 FHIR Resource 關聯圖</title>
      <desc id="graph-desc">
        {graph.nodes.length} 個資源、{graph.edges.length} 條參照
      </desc>
      {graph.edges.map((e) => {
        const a = pos.get(e.from);
        const b = pos.get(e.to);
        if (!a || !b) return null;
        return (
          <line
            key={`${e.from}->${e.to}:${e.relation}`}
            className="fhir-graph__edge"
            x1={a.x}
            y1={a.y}
            x2={b.x}
            y2={b.y}
            data-edge={`${e.from}->${e.to}`}
          />
        );
      })}
      {graph.nodes.map((n) => {
        const p = pos.get(n.id)!;
        const r = n.type === 'Patient' ? 46 : n.count ? 50 : 42;   // 放得下「Observation」字樣
        return (
          <g
            key={n.id}
            className={`fhir-graph__node fhir-graph__node--${n.type}${n.count ? ' fhir-graph__node--group' : ''}`}
            data-node-id={n.id}
          >
            <circle cx={p.x} cy={p.y} r={r} />
            <text x={p.x} y={p.y - 2} textAnchor="middle" className="fhir-graph__type">
              {n.type}
            </text>
            <text x={p.x} y={p.y + 13} textAnchor="middle">
              {n.count ? `${n.count} 筆` : n.id.split('/')[1]}
            </text>
            <text x={p.x} y={p.y + r + 16} textAnchor="middle">
              {short(byId.get(n.id)!.label)}
            </text>
          </g>
        );
      })}
    </svg>
  );
}

/** 病人以外各類型的筆數（依 RESOURCE_TYPES 的順序） */
function typeCounts(graph: FhirGraph): [string, number][] {
  return RESOURCE_TYPES.filter((t) => t !== 'Patient')
    .map((t) => [t, graph.nodes.filter((n) => n.type === t).length] as [string, number])
    .filter(([, n]) => n > 0);
}

export function GraphPage() {
  const { api, project } = useSession();
  const [patient, setPatient] = useState('');
  const [graph, setGraph] = useState<FhirGraph | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  const [hidden, setHidden] = useState<Set<string>>(new Set());
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());

  const toggle = (set: Set<string>, type: string) => {
    const next = new Set(set);
    if (next.has(type)) next.delete(type);
    else next.add(type);
    return next;
  };

  async function load(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const g = await api.get<FhirGraph>(
        `/api/projects/${project!.id}/fhir/graph?patient=${encodeURIComponent(patient.trim())}`,
      );
      setGraph(g);
      setHidden(new Set());
      setCollapsed(new Set(typeCounts(g).filter(([, n]) => n > COLLAPSE_AT).map(([t]) => t)));
    } catch (err) {
      setGraph(null);
      setError(err);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="stack">
      <form aria-label="查詢關聯圖" className="fhir-search" onSubmit={load}>
        <label htmlFor="graph-patient">病歷號</label>
        <input
          id="graph-patient"
          className="input"
          value={patient}
          onChange={(e) => setPatient(e.target.value)}
          placeholder="例如 SYN-42-0001"
        />
        <button type="submit" className="btn btn--primary" disabled={busy || !patient.trim()}>
          顯示關聯圖
        </button>
      </form>
      <ApiErrorAlert error={error} />
      {graph && (
        <>
          <fieldset className="fhir-graph-filter">
            <legend>顯示的資源類型</legend>
            {typeCounts(graph).map(([type, count]) => (
              <span key={type} className="fhir-graph-filter__item">
                <label>
                  <input
                    type="checkbox"
                    checked={!hidden.has(type)}
                    onChange={() => setHidden((h) => toggle(h, type))}
                  />{' '}
                  {type}（{count} 筆）
                </label>
                {count > 1 && !hidden.has(type) && (
                  <button
                    type="button"
                    className="btn btn--secondary btn--small"
                    onClick={() => setCollapsed((c) => toggle(c, type))}
                  >
                    {collapsed.has(type) ? `展開 ${type}` : `收合 ${type}`}
                  </button>
                )}
              </span>
            ))}
          </fieldset>
          {[...collapsed].some((t) => !hidden.has(t)) && (
            <p className="text-muted">
              同一類型超過 {COLLAPSE_AT} 筆時，圖上先收合成一個節點並標示筆數；按「展開」可逐筆顯示，下方清單仍逐筆列出。
            </p>
          )}
          <ul className="fhir-legend" aria-label="圖例">
            {RESOURCE_TYPES.map((t) => (
              <li key={t}>
                <span className={`fhir-legend__swatch fhir-legend__swatch--${t}`} aria-hidden="true" />
                {t}
              </li>
            ))}
          </ul>
          <div className="ui-card fhir-graph-card">
            <GraphSvg graph={graphView(graph, hidden, collapsed)} patient={graph.patient} />
          </div>
          {graph.truncated && <p className="text-muted">資源太多，只顯示每種型別的前 200 筆。</p>}
          <div className="table-wrap">
            <table aria-label="關聯清單">
              <caption className="fhir-caption">關聯清單（{graph.nodes.filter((n) => n.type === 'Patient' || !hidden.has(n.type)).length} 筆）</caption>
              <thead>
                <tr>
                  <th scope="col">資源</th>
                  <th scope="col">識別碼</th>
                  <th scope="col">摘要</th>
                  <th scope="col">參照</th>
                </tr>
              </thead>
              <tbody>
                {graph.nodes.filter((n) => n.type === 'Patient' || !hidden.has(n.type)).map((n) => (
                  <tr key={n.id}>
                    <th scope="row">{n.id}</th>
                    <td className="fhir-code">{n.identifier || '—'}</td>
                    <td>{n.label}</td>
                    <td>
                      {graph.edges
                        .filter((e) => e.from === n.id)
                        .map((e) => `${e.relation} → ${e.to}`)
                        .join('、') || '—'}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}
    </div>
  );
}
