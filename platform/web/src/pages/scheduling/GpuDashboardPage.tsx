import { useEffect } from 'react';
import { useResource } from '../../api/useResource';
import { useMe, useSession } from '../../auth/SessionContext';
import { ApiErrorAlert, Card, StatusDot } from '../../components/ui';
import { SchedulingPage } from './SchedulingRoutes';
import {
  gpuShareSummary,
  gpuShareText,
  residentLabel,
  tierModelText,
  type ClusterNode,
  type GpuAllocation,
  type GpuCard,
  type GpuGroup,
} from './types';

const REFRESH_MS = 5000;

interface Board {
  nodes: ClusterNode[];
  rows: GpuAllocation[];
  groups: GpuGroup[];
}

/** 這個池的 GPU 群組與「等級・型號」，例如「rtx-high（高階・NVIDIA RTX PRO 6000）」 */
export function poolGroupsText(groups: GpuGroup[], pool: string): string {
  return groups
    .filter((g) => g.pool === pool)
    .map((g) => `${g.name}（${tierModelText(g) || '等級未設定'}）`)
    .join('、');
}

/** 卡片標題：實際卡號與型號，例如「GPU 0（NVIDIA RTX PRO 6000 Blackwell）」。
 *  型號取節點標籤 nvidia.com/gpu.product（連字號改空白），沒有時用該池 GPU 群組設定的型號，都沒有就只顯示卡號。 */
export function gpuCardTitle(index: number, product: string | null | undefined, groups: GpuGroup[], pool: string): string {
  const raw = product || groups.find((g) => g.pool === pool && g.model_label)?.model_label || '';
  const model = raw.replace(/-/g, ' ');
  return model ? `GPU ${index}（${model}）` : `GPU ${index}`;
}

/** 已分配份數的細橫條（數字另外顯示在下方，條本身不帶文字） */
export function SlotBar({ used, total, label }: { used: number; total: number; label: string }) {
  const pct = total > 0 ? Math.min(100, (used / total) * 100) : 0;
  return (
    <div className="sch-bar" role="progressbar" aria-label={label} aria-valuemin={0} aria-valuemax={total} aria-valuenow={used}>
      <span className="sch-bar__fill" style={{ width: `${pct}%` }} />
    </div>
  );
}

/** TC-C01-04 GPU Dashboard（設計稿 B21）：每張 GPU 一張卡片，下方表格列出時間片上執行中的工作（Project ID、Training ID、使用者、群組／佇列）。 */
export function GpuDashboardPage() {
  const { api } = useSession();
  const me = useMe();
  const board = useResource<Board>(async () => {
    const [nodes, rows, groups] = await Promise.all([
      api.get<ClusterNode[]>('/api/admin/cluster/nodes'),
      api.get<GpuAllocation[]>('/api/admin/cluster/gpu-dashboard'),
      // GPU 群組（等級・型號）只是補充說明：讀不到不影響 Dashboard
      api.get<GpuGroup[]>('/api/admin/gpu-groups').catch(() => [] as GpuGroup[]),
    ]);
    return { nodes, rows, groups };
  });
  const { reload } = board;

  useEffect(() => {
    const timer = window.setInterval(reload, REFRESH_MS);
    return () => window.clearInterval(timer);
  }, [reload]);

  const projectName = (id: number | null) => (id === null ? '—' : (me.projects.find((p) => p.id === id)?.name ?? `專案 ${id}`));
  const nodes = board.data?.nodes ?? [];
  const gpuNodes = nodes.filter((n) => n.gpu_physical > 0);
  const rows = board.data?.rows ?? [];
  const ready = nodes.filter((n) => n.ready).length;

  return (
    <SchedulingPage
      title="GPU／CPU 伺服器管理"
      subtitle="管理 GPU 資源、群組與叢集節點"
      actions={
        <button type="button" className="btn btn--secondary" onClick={reload} disabled={board.loading}>
          重新整理
        </button>
      }
    >
      <p className="text-muted">
        每 5 秒自動更新。GPU 編號與時間片由工作標籤推得；沒有監測資料（DCGM）時不顯示實際使用率，已分配份數不等於使用率。
        常駐服務（LLM、自動影像標注）不經排程佇列，一直占用共享池前面的份數。
      </p>
      <ApiErrorAlert error={board.error} />
      {board.loading && !board.data && <p role="status">載入中…</p>}
      {board.data && (
        <>
          <p className="sch-gpu-summary" aria-label="GPU 份數">
            <strong>GPU 份數</strong> {gpuShareText(gpuShareSummary(nodes, rows))}
          </p>
          <ul className="sch-gpu-grid" aria-label="GPU Dashboard">
            {gpuNodes.flatMap((n) => {
              const even = Math.max(1, Math.floor(n.gpu_capacity / n.gpu_physical));
              // 沒有每張卡的配置時以份數平均推算；常駐服務（gpu_reserved）依序占前面的卡與份數
              let left = n.gpu_reserved ?? 0;
              const cards: GpuCard[] = n.gpus?.length
                ? n.gpus
                : Array.from({ length: n.gpu_physical }, (_, index) => {
                    const take = Math.min(left, even);
                    left -= take;
                    return { index, pool: n.pool ?? '', slots: even, reserved: take };
                  });
              const nodeReserved = cards.reduce((a, c) => a + c.reserved, 0);
              let residentBefore = 0;
              return cards.map(({ index: gpu, pool, slots: replicas, reserved }) => {
                const busy = rows.filter((r) => r.node === n.name && r.gpu_index === gpu);
                const used = busy.length + reserved;
                const firstResident = residentBefore;
                residentBefore += reserved;
                return (
                  <li key={`${n.name}-${gpu}`} className="ui-card sch-gpu">
                    <div className="sch-gpu__head">
                      <strong className="sch-gpu__title">{gpuCardTitle(gpu, n.gpu_product, board.data?.groups ?? [], pool)}</strong>
                      <StatusDot tone={used > 0 ? 'success' : 'neutral'}>{used > 0 ? '使用中' : '全部可用'}</StatusDot>
                    </div>
                    <div className="text-muted sch-gpu__node">
                      節點 <span className="mono">{n.name}</span>・GPU 池 <span className="mono">{pool}</span>
                    </div>
                    {poolGroupsText(board.data?.groups ?? [], pool) && (
                      <div className="text-muted sch-gpu__groups">GPU 群組：{poolGroupsText(board.data?.groups ?? [], pool)}</div>
                    )}
                    <SlotBar used={used} total={replicas} label={`${n.name} GPU ${gpu} 已分配時間片`} />
                    <div className="sch-gpu__count">
                      總份數 {replicas}：常駐服務 {reserved}・排程工作使用中 {busy.length}・可用 {Math.max(0, replicas - used)}
                    </div>
                    <ul className="sch-gpu__slots" aria-label={`${n.name} GPU ${gpu} 目前執行`}>
                      {Array.from({ length: replicas }, (_, slot) => {
                        const resident = slot < reserved;
                        const row = resident ? undefined : busy.find((r) => r.slot === slot);
                        return (
                          <li
                            key={slot}
                            className={`sch-slot ${resident ? 'sch-slot--resident' : row ? 'sch-slot--busy' : 'sch-slot--free'}`}
                          >
                            {resident
                              ? residentLabel(firstResident + slot, nodeReserved)
                              : row
                                ? `排程工作 ${row.job_id ?? '?'}（${row.user ?? '?'}）`
                                : '可用'}
                          </li>
                        );
                      })}
                    </ul>
                  </li>
                );
              });
            })}
          </ul>
          {gpuNodes.length === 0 && <p>叢集沒有 GPU 節點。</p>}
          <Card
            title="節點與 GPU 使用狀態"
            flush
            extra={
              <span className="sch-ready">
                節點狀態：<strong>就緒 {ready} / {nodes.length}</strong>
              </span>
            }
          >
            <div className="table-wrap">
              <table aria-label="執行中的 GPU 工作">
                <thead>
                  <tr>
                    <th scope="col">節點</th>
                    <th scope="col" className="num">
                      GPU 編號
                    </th>
                    <th scope="col" className="num">
                      時間片
                    </th>
                    <th scope="col">專案</th>
                    <th scope="col" className="num">
                      Project ID
                    </th>
                    <th scope="col" className="num">
                      Job ID
                    </th>
                    <th scope="col" className="num">
                      Training ID
                    </th>
                    <th scope="col">使用者</th>
                    <th scope="col">群組／佇列</th>
                    <th scope="col">Kubernetes Job</th>
                    <th scope="col">狀態</th>
                  </tr>
                </thead>
                <tbody>
                  {rows.map((r) => (
                    <tr key={`${r.node}-${r.gpu_index}-${r.slot}`}>
                      <td className="mono">{r.node}</td>
                      <td className="num">{r.gpu_index}</td>
                      <td className="num">{r.slot}</td>
                      <td>{projectName(r.project_id)}</td>
                      <td className="num">{r.project_id ?? '—'}</td>
                      <td className="num">{r.job_id ?? '—'}</td>
                      <td className="num">{r.training_id ?? '—'}</td>
                      <td>{r.user ?? '—'}</td>
                      <td className="mono">{r.gpu_group || r.queue ? `${r.gpu_group ?? '—'}／${r.queue ?? '—'}` : '—'}</td>
                      <td className="mono">{r.k8s_name}</td>
                      <td>
                        <StatusDot tone="success">執行中</StatusDot>
                      </td>
                    </tr>
                  ))}
                  {rows.length === 0 && (
                    <tr>
                      <td colSpan={11}>目前沒有執行中的 GPU 工作</td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
          </Card>
        </>
      )}
    </SchedulingPage>
  );
}
