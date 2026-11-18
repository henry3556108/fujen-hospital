import { ChartFrame, W, markProps } from './Frame';
import { labelWidth } from './BarChart';
import { formatTick, niceScale } from './scale';

export interface SwarmRow {
  label: string;
  /** [SHAP 值, 特徵值高低 0～1；文字或缺值為 null] */
  points: [number | null, number | null][];
}

const ROW = 28;
const TABLE_LIMIT = 15;

/** 0（低）→ 1（高）：藍到橘；null（文字、缺值）用中性灰。 */
export function swarmColor(value: number | null): string {
  if (value === null) return 'var(--chart-series-other)';
  return `color-mix(in srgb, var(--chart-series-2) ${Math.round(value * 100)}%, var(--chart-series-1))`;
}

/**
 * SHAP 蜂群圖：每個特徵一列，每位病人一點。橫軸是 SHAP 值（中線右邊＝把預測推高），顏色是這個特徵的值高或低。
 * 同一列的點依 SHAP 值排好後上下錯開，點多時看得出密度。
 */
export function Beeswarm({ title, rows, xLabel }: { title: string; rows: SwarmRow[]; xLabel: string }) {
  const values = rows.flatMap((r) => r.points.map((p) => p[0]).filter((v): v is number => v !== null));
  const span = Math.max(1e-9, ...values.map(Math.abs));
  const x = niceScale(-span, span);
  const left = Math.min(200, Math.max(56, Math.max(0, ...rows.map((r) => labelWidth(r.label))) + 16));
  const plot = W - left - 24;
  const top = 8;
  const height = top + rows.length * ROW + 44;
  const at = (v: number) => left + x.at(v) * plot;
  return (
    <ChartFrame
      title={title}
      description={`${title}：${rows.length} 個特徵，橫軸 ${xLabel}，中線右邊代表把預測推高`}
      legend={[{ label: '特徵值低', color: swarmColor(0) }, { label: '特徵值高', color: swarmColor(1) }, { label: '文字或缺值', color: swarmColor(null) }]}
      table={{
        caption: `${title}（表格，每個特徵的 SHAP 值範圍）`,
        head: ['特徵', '最小 SHAP', '最大 SHAP', '人數'],
        rows: rows.slice(0, TABLE_LIMIT).map((r) => {
          const v = r.points.map((p) => p[0]).filter((n): n is number => n !== null);
          return [r.label, Number(Math.min(...v).toPrecision(4)), Number(Math.max(...v).toPrecision(4)), v.length];
        }),
      }}
      height={height}
    >
      {(setActive) => (
        <>
          <g aria-hidden="true">
            {x.ticks.map((t) => (
              <g key={t}>
                <line className={t === 0 ? 'chart-axis' : 'chart-grid'} x1={at(t)} x2={at(t)} y1={top} y2={top + rows.length * ROW} />
                <text className="chart-text" x={at(t)} y={top + rows.length * ROW + 16} textAnchor="middle">
                  {formatTick(t)}
                </text>
              </g>
            ))}
            {rows.map((r, i) => (
              <text key={r.label} className="chart-text" x={left - 8} y={top + ROW * (i + 0.5)} textAnchor="end" dominantBaseline="middle">
                {r.label}
              </text>
            ))}
            <text className="chart-text" x={left + plot / 2} y={height - 6} textAnchor="middle">
              {xLabel}
            </text>
          </g>
          {rows.map((r, i) => {
            const sorted = r.points.filter((p): p is [number, number | null] => p[0] !== null).sort((a, b) => a[0] - b[0]);
            const mid = top + ROW * (i + 0.5);
            return (
              <g key={r.label} {...markProps(`${r.label}：SHAP 值 ${formatTick(sorted[0]?.[0] ?? 0)}～${formatTick(sorted[sorted.length - 1]?.[0] ?? 0)}，共 ${sorted.length} 人`, setActive)}>
                {sorted.map(([v, c], k) => (
                  <circle key={k} cx={at(v)} cy={mid + (((k * 7) % 9) - 4) * 2} r={2.5} fill={swarmColor(c)} fillOpacity={0.8} />
                ))}
              </g>
            );
          })}
        </>
      )}
    </ChartFrame>
  );
}
