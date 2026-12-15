import { useState, type FormEvent } from 'react';
import { useResource } from '../../api/useResource';
import { useSession } from '../../auth/SessionContext';
import { formatTime } from '../../components/format';
import { ApiErrorAlert, Card, Icon, SlideOver, StatusDot, Toast, useSlideOverClose, type IconName } from '../../components/ui';
import { SchedulingPage } from './SchedulingRoutes';
import { blockCountText, blockFreeText, cardBlocksText, gpuBlockSummary, layoutOnNode, poolsOnNode, useGpuBlocks } from './gpuBlocks';
import {
  NODE_POOLS,
  NODE_PURPOSES,
  formatCores,
  formatGb,
  gpuShareSummary,
  mibToGb,
  usageText,
  type ClusterNode,
  type GpuAllocation,
  type NodeSetting,
  type RoutingReport,
} from './types';

/** 區塊模式的節點列：這個節點上的區塊、常駐保留、使用中的排程工作、可用（獨佔塊數・共享 VRAM） */
function NodeBlockCells({ s }: { s: ReturnType<typeof gpuBlockSummary> }) {
  if (!s.blocks) {
    return (
      <>
        <td className="num">0</td>
        <td className="num">—</td>
        <td className="num">—</td>
        <td className="num">—</td>
      </>
    );
  }
  return (
    <>
      <td className="num">{blockCountText(s)}</td>
      <td className="num">{s.shared.resident_mib ? mibToGb(s.shared.resident_mib) : '—'}</td>
      <td className="num">{s.jobs}</td>
      <td className="num">{blockFreeText(s)}</td>
    </>
  );
}

/** 面板內的「取消」：走 SlideOver 的關閉流程（有沒存的修改會先問）；不在面板裡時用 fallback */
function PanelCancelButton({ fallback, className = 'btn btn--secondary', disabled }: { fallback?: () => void; className?: string; disabled?: boolean }) {
  const close = useSlideOverClose() ?? fallback;
  if (!close) return null;
  return (
    <button type="button" className={className} disabled={disabled} onClick={close}>
      取消
    </button>
  );
}

const SETTINGS = '/api/admin/cluster/node-settings';

/** 節點上的池：有每張卡的配置時（共享卡固定）列出實際的池，否則用節點標籤 */
const pools = (n: ClusterNode): string[] =>
  n.gpus?.length ? [...new Set(n.gpus.map((g) => g.pool))] : n.pool ? [n.pool] : [];

const POOL_USE: Record<string, string> = {
  'cpu-web': '網頁服務',
  'cpu-data': '資料清洗',
  'gpu-exclusive': 'GPU 獨占',
  'gpu-shared': 'GPU 共享',
};

/** 統計方塊（外觀同 ui StatTile；保留 stat-tile__label／__value 類名給驗收腳本讀數字） */
function Tile({ label, value, icon }: { label: string; value: number | string; icon: IconName }) {
  return (
    <li className="ui-stat sch-tile">
      <span className="ui-stat__icon ui-stat__icon--primary" aria-hidden="true">
        <Icon name={icon} />
      </span>
      <span className="ui-stat__text">
        <span className="ui-stat__label stat-tile__label">{label}</span>
        <span className="ui-stat__value ui-stat__value--primary stat-tile__value">{value}</span>
      </span>
    </li>
  );
}

/** 節點納管設定的編輯表單（招標九-5／C-01-6）：存在平台資料庫，不改節點標籤。從右滑出，有修改時關閉會先確認。 */
function NodeSettingForm({ node, initial, onSave, onCancel }: {
  node: ClusterNode;
  initial: NodeSetting | undefined;
  onSave: (v: { purpose: string; pool: string; note: string }) => Promise<void>;
  onCancel: () => void;
}) {
  const [start] = useState({ purpose: initial?.purpose ?? '', pool: initial?.pool ?? '', note: initial?.note ?? '' });
  const [values, setValues] = useState(start);
  const dirty = values.purpose !== start.purpose || values.pool !== start.pool || values.note !== start.note;
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  const labelPools = pools(node);
  const differs = values.pool !== '' && !labelPools.includes(values.pool);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await onSave(values);
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  }

  return (
    <SlideOver open title="編輯節點納管設定" onClose={onCancel} dirty={dirty} dirtyMessage="節點納管設定還沒儲存。">
      <form aria-label={`節點納管設定「${node.name}」`} className="sch-form" onSubmit={submit} noValidate>
        <div className="stack">
          <div className="field">
            <label htmlFor="ns-purpose">用途</label>
            <select id="ns-purpose" className="select" value={values.purpose} onChange={(e) => setValues((v) => ({ ...v, purpose: e.target.value }))}>
              <option value="">未設定</option>
              {Object.entries(NODE_PURPOSES).map(([k, label]) => (
                <option key={k} value={k}>
                  {label}
                </option>
              ))}
            </select>
          </div>
          <div className="field">
            <label htmlFor="ns-pool">所屬池</label>
            <select id="ns-pool" className="select" value={values.pool} aria-describedby="ns-pool-hint"
              onChange={(e) => setValues((v) => ({ ...v, pool: e.target.value }))}>
              <option value="">未設定</option>
              {NODE_POOLS.map((p) => (
                <option key={p} value={p}>
                  {p}（{POOL_USE[p]}）
                </option>
              ))}
            </select>
            <span id="ns-pool-hint" className="field__hint">
              節點標籤目前的池：{labelPools.join('、') || '無'}。實際排程依節點標籤；這裡是平台的納管紀錄。
            </span>
            {differs && <span className="field__hint">與節點標籤不同：要真的改排程，請由系統管理者調整節點標籤（add-node-k3s.sh）。</span>}
          </div>
          <div className="field">
            <label htmlFor="ns-note">備註</label>
            <textarea id="ns-note" className="input" rows={3} maxLength={500} value={values.note}
              onChange={(e) => setValues((v) => ({ ...v, note: e.target.value }))} />
          </div>
        </div>
        <ApiErrorAlert error={error} />
        <div className="sch-form__actions">
          <button type="submit" className="btn btn--primary btn--block" disabled={busy}>
            儲存
          </button>
          <PanelCancelButton className="btn btn--secondary btn--block" />
        </div>
      </form>
    </SlideOver>
  );
}

const RESULT: Record<string, string> = { true: '符合', false: '不符合', null: '尚未排到節點' };

/** 招標九-4 路由檢查（只讀）：網頁功能、平台基礎服務、資料清洗、GPU 工作各自應去的池與實際所在節點。 */
function RoutingCheck() {
  const { api } = useSession();
  const report = useResource(() => api.get<RoutingReport>('/api/admin/cluster/routing'));
  const [checks, setChecks] = useState(1);
  return (
    <Card
      title="工作負載路由檢查"
      flush
      extra={
        <button type="button" className="btn btn--secondary btn--small" disabled={report.loading}
          onClick={() => { setChecks((n) => n + 1); report.reload(); }}>
          重新檢查
        </button>
      }
    >
      <p className="text-muted sch-card-note">
        列出各類工作負載應去的池（定義上的 platform/pool）與實際所在節點；只讀，不改任何設定。單節點時，非本機池的工作負載會由導向政策改到主機的池，結果顯示「單節點導向」。
        「網頁功能」是使用者直接操作的網頁、API 與 Gateway；「平台基礎服務」是背後的資料庫、物件儲存、身分驗證、影像庫、FHIR、LLM 等服務。
        第 {checks} 次檢查{report.data ? `：${report.data.categories.map((c) => `${c.label} ${c.ok}／${c.total} 符合`).join('，')}` : ''}。
      </p>
      <div className="sch-card-note"><ApiErrorAlert error={report.error} /></div>
      {report.data && (
        <div className="table-wrap">
          <table aria-label="工作負載路由檢查">
            <thead>
              <tr>
                <th scope="col">類別</th>
                <th scope="col">工作負載</th>
                <th scope="col">應去的池</th>
                <th scope="col">Pod 要求的池</th>
                <th scope="col">所在節點</th>
                <th scope="col">節點的池</th>
                <th scope="col">結果</th>
                <th scope="col">說明</th>
              </tr>
            </thead>
            <tbody>
              {report.data.categories.flatMap((c) =>
                c.items.length
                  ? c.items.map((i) => (
                      <tr key={`${c.category}-${i.pod}`}>
                        <td>{c.label}</td>
                        <th scope="row" className="mono">{i.workload}</th>
                        <td>{i.expected_pool ?? '—'}</td>
                        <td>{i.pod_pool ?? '—'}</td>
                        <td className="mono">{i.node ?? '—'}</td>
                        <td>{i.node_pool ?? '—'}</td>
                        <td>
                          <StatusDot tone={i.ok ? 'success' : i.ok === false ? 'error' : 'neutral'}>{RESULT[String(i.ok)]}</StatusDot>
                        </td>
                        <td>{i.note}</td>
                      </tr>
                    ))
                  : [
                      <tr key={`${c.category}-empty`}>
                        <td>{c.label}</td>
                        <td colSpan={7}>目前沒有這類工作負載（可在「測試工作」送出一件）</td>
                      </tr>,
                    ],
              )}
            </tbody>
          </table>
        </div>
      )}
    </Card>
  );
}

/** TC-C01-01 節點清單（設計稿 B21 叢集節點）：直接讀 Kubernetes，新增節點後自動出現（TC-C01-07）。 */
export function ClusterNodesPage() {
  const { api } = useSession();
  const nodes = useResource(() => api.get<ClusterNode[]>('/api/admin/cluster/nodes'));
  const list = nodes.data ?? [];
  const ready = list.filter((n) => n.ready).length;
  const physical = list.reduce((a, n) => a + n.gpu_physical, 0);
  // 排程工作占用的份數（GPU Dashboard 同一份資料）；讀不到時只顯示總份數與常駐服務
  const allocations = useResource(() => api.get<GpuAllocation[]>('/api/admin/cluster/gpu-dashboard').catch(() => null));
  const rows = allocations.data ?? null;
  const shares = gpuShareSummary(list, rows);
  // 有 GPU 容量設定時改用「實體卡＋區塊」的說法（區塊不算成卡）；沒有時用份數
  const gpuBlocks = useGpuBlocks();
  const blocks = gpuBlocks.data ?? null;
  const nodeBlocks = (name: string) => (blocks ? gpuBlockSummary(layoutOnNode(blocks.layout, name), blocks.running) : null);
  // 節點上的池：有容量設定時看這個節點上的區塊（驗收模式一張卡同時有獨佔與共享），否則看節點回報的 gpus[].pool／標籤
  const nodePools = (n: ClusterNode): string[] => {
    if (!blocks) return pools(n);
    const fromBlocks = poolsOnNode(blocks.layout, n.name);
    return fromBlocks.length ? fromBlocks : pools(n);
  };
  const nodeCardsText = (name: string): string =>
    blocks ? layoutOnNode(blocks.layout, name).cards.map((c) => cardBlocksText(blocks.layout, c.index)).join('；') : '';
  // CPU／記憶體（招標一-2：同一頁顯示 CPU 與 GPU 資源）
  const cpuTotal = list.reduce((a, n) => a + (n.cpu_capacity ?? 0), 0);
  const memTotal = list.reduce((a, n) => a + (n.memory_capacity ?? 0), 0);
  const known = list.length > 0 && list.every((n) => n.cpu_usage != null);
  const cpuUsed = known ? list.reduce((a, n) => a + (n.cpu_usage ?? 0), 0) : null;
  const memUsed = known ? list.reduce((a, n) => a + (n.memory_usage ?? 0), 0) : null;
  const jobsOn = (name: string) => (rows ? rows.filter((r) => r.node === name).length : null);
  const settings = useResource(() => api.get<NodeSetting[]>(SETTINGS));
  const byName = new Map((settings.data ?? []).map((x) => [x.node_name, x]));
  const [editing, setEditing] = useState<ClusterNode | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  async function save(node: ClusterNode, v: { purpose: string; pool: string; note: string }) {
    await api.put<NodeSetting>(`${SETTINGS}/${encodeURIComponent(node.name)}`, v);
    setNotice(`已儲存節點「${node.name}」的納管設定`);
    setEditing(null);
    settings.reload();
  }

  return (
    <SchedulingPage
      title="GPU／CPU 伺服器管理"
      subtitle="管理 GPU 資源、群組與叢集節點"
      actions={
        <button type="button" className="btn btn--secondary" onClick={() => { nodes.reload(); settings.reload(); allocations.reload(); gpuBlocks.reload(); }} disabled={nodes.loading}>
          重新整理
        </button>
      }
    >
      {editing && (
        <NodeSettingForm key={editing.name} node={editing} initial={byName.get(editing.name)}
          onSave={(v) => save(editing, v)} onCancel={() => setEditing(null)} />
      )}
      <Toast message={notice} onClose={() => setNotice(null)} />
      <ApiErrorAlert error={nodes.error} />
      {nodes.data && !gpuBlocks.loading && blocks && (
        <ul className="sch-tiles" aria-label="叢集摘要">
          <Tile label="節點數" value={list.length} icon="server" />
          <Tile label="就緒節點" value={ready} icon="check" />
          <Tile label="實體 GPU" value={blocks.summary.cards} icon="cube" />
          <Tile label="GPU 區塊" value={blockCountText(blocks.summary)} icon="grid" />
          <Tile label="獨佔區塊使用中" value={`${blocks.summary.exclusive.used} / ${blocks.summary.exclusive.blocks}`} icon="pulse" />
          <Tile label="共享池 VRAM 使用中" value={`${mibToGb(blocks.summary.shared.used_mib)} / ${mibToGb(blocks.summary.shared.total_mib)}`} icon="pulse" />
          <Tile label="常駐服務保留" value={mibToGb(blocks.summary.shared.resident_mib)} icon="lock" />
          <Tile label="CPU 使用中／核心數" value={usageText(cpuUsed, cpuTotal, formatCores, '核')} icon="chart" />
          <Tile label="記憶體使用中／總量" value={usageText(memUsed, memTotal, formatGb, 'GB')} icon="database" />
        </ul>
      )}
      {nodes.data && !gpuBlocks.loading && !blocks && (
        <ul className="sch-tiles" aria-label="叢集摘要">
          <Tile label="節點數" value={list.length} icon="server" />
          <Tile label="就緒節點" value={ready} icon="check" />
          <Tile label="實體 GPU" value={physical} icon="cube" />
          <Tile label="GPU 總份數" value={shares.total} icon="grid" />
          <Tile label="常駐服務占用" value={shares.resident} icon="lock" />
          <Tile label="排程工作使用中" value={rows ? shares.jobs : '—'} icon="pulse" />
          <Tile label="可用份數" value={rows ? shares.free : '—'} icon="check" />
          <Tile label="CPU 使用中／核心數" value={usageText(cpuUsed, cpuTotal, formatCores, '核')} icon="chart" />
          <Tile label="記憶體使用中／總量" value={usageText(memUsed, memTotal, formatGb, 'GB')} icon="database" />
        </ul>
      )}
      <Card title="叢集節點" flush extra={<span className="text-muted">節點清單直接讀取叢集，不需另外設定</span>}>
        <div className="table-wrap">
          <table aria-label="叢集節點列表">
            <thead>
              <tr>
                <th scope="col">節點</th>
                <th scope="col">節點池</th>
                <th scope="col">用途</th>
                <th scope="col">狀態</th>
                <th scope="col" className="num">
                  實體 GPU
                </th>
                {blocks ? (
                  <>
                    <th scope="col" className="num">
                      GPU 區塊
                    </th>
                    <th scope="col" className="num">
                      常駐保留
                    </th>
                  </>
                ) : (
                  <>
                    <th scope="col" className="num">
                      總份數
                    </th>
                    <th scope="col" className="num">
                      常駐服務
                    </th>
                  </>
                )}
                <th scope="col" className="num">
                  排程工作使用中
                </th>
                <th scope="col" className="num">
                  可用
                </th>
                <th scope="col" className="num">
                  CPU（使用中／核心）
                </th>
                <th scope="col" className="num">
                  記憶體（使用中／總量）
                </th>
              </tr>
            </thead>
            <tbody>
              {nodes.loading && !nodes.data && (
                <tr>
                  <td colSpan={11} role="status">
                    載入中…
                  </td>
                </tr>
              )}
              {list.map((n) => (
                <tr key={n.name}>
                  <th scope="row" className="mono">
                    {n.name}
                  </th>
                  <td>
                    {nodePools(n).join('、') || '—'}
                    {nodeCardsText(n.name) ? <span className="field__hint" style={{ display: 'block' }}>{nodeCardsText(n.name)}</span> : null}
                  </td>
                  <td>{nodePools(n).length ? nodePools(n).map((p) => POOL_USE[p] ?? p).join('、') : '控制平面'}</td>
                  <td>{n.ready ? <StatusDot tone="success">就緒</StatusDot> : <StatusDot tone="error">未就緒</StatusDot>}</td>
                  <td className="num">{n.gpu_physical}</td>
                  {nodeBlocks(n.name) ? (
                    <NodeBlockCells s={nodeBlocks(n.name)!} />
                  ) : (
                    <>
                      <td className="num">{n.gpu_allocatable}</td>
                      <td className="num">{n.gpu_reserved ?? 0}</td>
                      <td className="num">{jobsOn(n.name) ?? '—'}</td>
                      <td className="num">
                        {jobsOn(n.name) === null
                          ? '—'
                          : Math.max(0, n.gpu_allocatable - (n.gpu_reserved ?? 0) - (jobsOn(n.name) ?? 0))}
                      </td>
                    </>
                  )}
                  <td className="num">{n.cpu_capacity ? usageText(n.cpu_usage, n.cpu_capacity, formatCores, '核') : '—'}</td>
                  <td className="num">{n.memory_capacity ? usageText(n.memory_usage, n.memory_capacity, formatGb, 'GB') : '—'}</td>
                </tr>
              ))}
              {nodes.data?.length === 0 && (
                <tr>
                  <td colSpan={11}>叢集沒有節點</td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </Card>
      <Card title="節點納管設定" flush extra={<span className="text-muted">存在平台資料庫，不改節點標籤</span>}>
        <ApiErrorAlert error={settings.error} />
        <div className="table-wrap">
          <table aria-label="節點納管設定列表">
            <thead>
              <tr>
                <th scope="col">節點</th>
                <th scope="col">用途</th>
                <th scope="col">所屬池</th>
                <th scope="col">備註</th>
                <th scope="col">最後修改</th>
                <th scope="col">操作</th>
              </tr>
            </thead>
            <tbody>
              {list.map((n) => {
                const x = byName.get(n.name);
                return (
                  <tr key={n.name}>
                    <th scope="row" className="mono">{n.name}</th>
                    <td>{x?.purpose_label || '未設定'}</td>
                    <td>{x?.pool || '未設定'}</td>
                    <td>{x?.note || '—'}</td>
                    <td>{x?.updated_at ? `${formatTime(x.updated_at)}（${x.updated_by}）` : '—'}</td>
                    <td>
                      <button type="button" className="btn btn--secondary btn--small" aria-label={`編輯節點 ${n.name} 的納管設定`}
                        onClick={() => { setNotice(null); setEditing(n); }}>
                        編輯
                      </button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </Card>
      {/* 叢集讀不到時上方已有錯誤訊息，路由檢查不重複顯示 */}
      {nodes.data && <RoutingCheck />}
    </SchedulingPage>
  );
}
