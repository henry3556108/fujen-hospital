import { ChartFrame, M, W, markProps } from './Frame';
import { formatTick, niceScale } from './scale';

/** 盒鬚圖的資料（GET .../boxplot，platform/libs/tabular 的 explore.boxplot）。 */
export interface BoxStats {
  column: string;
  count: number;
  missing: number;
  min: number;
  q1: number;
  median: number;
  q3: number;
  max: number;
  iqr: number;
  whisker_low: number;
  whisker_high: number;
  lower_fence: number;
  upper_fence: number;
  outlier_count: number;
  outliers_low: number;
  outliers_high: number;
  outliers: number[];
  outliers_sampled: boolean;
}

const HEIGHT = 150;
const MID = 62;
const BOX = 36;

/** 橫式盒鬚圖：盒子是 Q1～Q3（中間一半的人），中線是中位數，鬚線到 1.5×IQR 內最遠的值，外面的點是離群值。 */
export function BoxPlot({ title, stats, xLabel }: { title: string; stats: BoxStats; xLabel: string }) {
  const lo = Math.min(stats.min, stats.whisker_low);
  const hi = Math.max(stats.max, stats.whisker_high);
  const x = niceScale(lo, hi);
  const left = M.left;
  const plot = W - M.left - M.right;
  const at = (v: number) => left + x.at(v) * plot;
  const exact = (v: number) => String(v);
  const rows: (string | number)[][] = [
    ['最小值', stats.min],
    ['下鬚（1.5×IQR 內最小）', stats.whisker_low],
    ['Q1（第 25 百分位）', stats.q1],
    ['中位數', stats.median],
    ['Q3（第 75 百分位）', stats.q3],
    ['上鬚（1.5×IQR 內最大）', stats.whisker_high],
    ['最大值', stats.max],
    ['離群值筆數', stats.outlier_count],
  ];
  return (
    <ChartFrame
      title={title}
      description={`${title}：中位數 ${exact(stats.median)}，Q1 ${exact(stats.q1)}，Q3 ${exact(stats.q3)}，離群值 ${stats.outlier_count} 筆`}
      note={`${stats.count} 筆（缺值 ${stats.missing} 筆不計）`}
      table={{ caption: `${title}（表格）`, head: ['項目', xLabel], rows }}
      height={HEIGHT}
    >
      {(setActive) => (
        <>
          <g aria-hidden="true">
            {x.ticks.map((t) => (
              <g key={t}>
                <line className="chart-grid" x1={at(t)} x2={at(t)} y1={16} y2={MID + BOX} />
                <text className="chart-text" x={at(t)} y={MID + BOX + 18} textAnchor="middle">
                  {formatTick(t)}
                </text>
              </g>
            ))}
            <text className="chart-text" x={left + plot / 2} y={HEIGHT - 8} textAnchor="middle">
              {xLabel}
            </text>
          </g>
          <line className="chart-axis" x1={at(stats.whisker_low)} x2={at(stats.q1)} y1={MID} y2={MID} />
          <line className="chart-axis" x1={at(stats.q3)} x2={at(stats.whisker_high)} y1={MID} y2={MID} />
          {[stats.whisker_low, stats.whisker_high].map((v, i) => (
            <line key={i} x1={at(v)} x2={at(v)} y1={MID - BOX / 4} y2={MID + BOX / 4} stroke="var(--chart-axis)" strokeWidth={2}
              {...markProps(`${i ? '上鬚' : '下鬚'}：${exact(v)}`, setActive)} />
          ))}
          <rect x={at(stats.q1)} y={MID - BOX / 2} width={Math.max(1, at(stats.q3) - at(stats.q1))} height={BOX}
            fill="color-mix(in srgb, var(--chart-series-1) 25%, transparent)" stroke="var(--chart-series-1)" strokeWidth={1.5}
            {...markProps(`Q1 ${exact(stats.q1)} ～ Q3 ${exact(stats.q3)}（中間一半的人）`, setActive)} />
          <line x1={at(stats.median)} x2={at(stats.median)} y1={MID - BOX / 2} y2={MID + BOX / 2} stroke="var(--chart-series-1)" strokeWidth={3}
            {...markProps(`中位數：${exact(stats.median)}`, setActive)} />
          {stats.outliers.map((v, i) => (
            <circle key={i} cx={at(v)} cy={MID + ((i % 5) - 2) * 3} r={3} fill="var(--chart-series-2)" fillOpacity={0.8}
              {...markProps(`離群值：${exact(v)}`, setActive)} />
          ))}
        </>
      )}
    </ChartFrame>
  );
}
