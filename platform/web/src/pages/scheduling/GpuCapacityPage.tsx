// GPU 容量與區塊（取代「共享排程設定」；docs/specs/gpu-ticket-vram.md 第 2、3 節、9.7）。
// 實體卡是部署事實（GPU_CARDS），這裡只看；區塊清單決定每張卡切成哪些區塊、各自指派到獨佔池或共享池（招標 A-02-4）。
// 顯示一律 GB（1 GB＝1024 MiB，一位小數），送出一律 MiB。
import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { ApiError } from '../../api/client';
import { useResource } from '../../api/useResource';
import { useSession } from '../../auth/SessionContext';
import { formatTime } from '../../components/format';
import { Alert, ApiErrorAlert, Badge, Card, ConfirmDialog, InfoList, SlideOver, Toast, useSlideOverClose } from '../../components/ui';
import { SchedulingPage } from './SchedulingRoutes';
import {
  BLOCK_POOL_SHORT,
  blockName,
  gbToMib,
  mibToGb,
  mibToGbValue,
  type AffectedJob,
  type BlockDef,
  type CapacityLayout,
  type CapacityPreview,
  type GpuCapacity,
  type GpuPool,
  type PhysicalCard,
} from './types';
import './gpu.css';

export const CAPACITY_PATH = '/api/admin/cluster/gpu-capacity';

/** 常駐服務的顯示名稱（resident_reserve 的鍵） */
const RESIDENT_NAMES: Record<string, string> = {
  ollama: 'Ollama（LLM）',
  'monai-label': 'MONAI Label（自動影像標注）',
};
const residentName = (key: string) => RESIDENT_NAMES[key] ?? key;

/** 池的白話說明：區塊的池選擇就是「將 GPU 指派至獨佔池或共享池」 */
const POOL_CHOICES: { value: GpuPool; label: string }[] = [
  { value: 'gpu-exclusive', label: '獨佔池（一件工作獨用這個區塊）' },
  { value: 'gpu-shared', label: '共享池（多件工作共用，依 VRAM 放行）' },
];

/** 同一張卡上有 2 個以上區塊（驗收模式）：記憶體只是記帳＋框架層上限，不是硬體隔離 */
export function sharedCardIndexes(layout: CapacityLayout | null | undefined): number[] {
  if (!layout) return [];
  const count = new Map<number, number>();
  for (const b of layout.blocks) count.set(b.card, (count.get(b.card) ?? 0) + 1);
  return [...count].filter(([, n]) => n > 1).map(([i]) => i);
}

export function AcceptanceModeNote({ layout }: { layout: CapacityLayout | null | undefined }) {
  const multi = sharedCardIndexes(layout);
  if (!multi.length) return null;
  return (
    <Alert tone="warning" title="驗收模式">
      多個區塊在同一張卡時（GPU {multi.join('、')}），記憶體是記帳＋框架層上限，不是硬體隔離，運算會互相影響。
      各區塊的工作只會用到自己的 VRAM 上限，但同時執行時速度會變慢。
    </Alert>
  );
}

/** 跟後端 default_blocks 相同：1 張卡＝驗收模式（獨佔 24 GB × 2＋共享其餘）；多張卡＝GPU 0 共享、其餘每張獨佔整張。 */
export function defaultBlocks(cards: PhysicalCard[]): BlockDef[] {
  const ordered = [...cards].sort((a, b) => a.index - b.index);
  if (!ordered.length) return [];
  if (ordered.length === 1) {
    const i = ordered[0].index;
    return [
      { id: 'b1', card: i, pool: 'gpu-exclusive', size_mib: 24576 },
      { id: 'b2', card: i, pool: 'gpu-exclusive', size_mib: 24576 },
      { id: 'b3', card: i, pool: 'gpu-shared', size_mib: null },
    ];
  }
  return [
    { id: 'b1', card: ordered[0].index, pool: 'gpu-shared', size_mib: null },
    ...ordered.slice(1).map((c, n) => ({ id: `b${n + 2}`, card: c.index, pool: 'gpu-exclusive' as GpuPool, size_mib: null })),
  ];
}

const blocksOf = (cap: GpuCapacity) => (cap.settings.blocks?.length ? cap.settings.blocks : defaultBlocks(cap.cards));

export function GpuCapacityPage() {
  const { api } = useSession();
  const cap = useResource(() => api.get<GpuCapacity>(CAPACITY_PATH));
  const [editing, setEditing] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const data = cap.data;

  return (
    <SchedulingPage
      title="GPU 容量與區塊"
      subtitle="將 GPU 指派至獨佔池或共享池：設定每張卡切成的區塊、常駐服務保留與共享規則"
      actions={
        <>
          <button type="button" className="btn btn--primary" onClick={() => setEditing(true)} disabled={!data}>
            編輯設定
          </button>
          <button type="button" className="btn btn--secondary" onClick={cap.reload} disabled={cap.loading}>
            重新整理
          </button>
        </>
      }
    >
      <p className="text-muted">
        平台以「區塊」分配 GPU：每個區塊＝所在實體卡＋大小＋池。指派到獨佔池的區塊一次只給一件工作；指派到共享池的區塊由多件工作共用，依 VRAM 需求放行。
        常駐服務（LLM、自動影像標注）不排隊，固定從第一個共享區塊扣除。
      </p>
      <Toast message={notice} onClose={() => setNotice(null)} />
      <ApiErrorAlert error={cap.error} />
      {cap.loading && !data && <p role="status">載入中…</p>}
      {data && (
        <div className="stack">
          <AcceptanceModeNote layout={data.layout} />
          {data.error?.length ? (
            <Alert tone="error" title="目前的設定不合法">
              <ul className="alert__list">
                {data.error.map((e) => (
                  <li key={e}>{e}</li>
                ))}
              </ul>
            </Alert>
          ) : null}
          <CardsTable cards={data.cards} layout={data.layout} />
          <BlocksTable defs={blocksOf(data)} layout={data.layout} cards={data.cards} />
          <PoolSummary layout={data.layout} />
          <Card title="其他設定">
            <InfoList
              items={[
                { label: '驅動保留（每張卡）', value: <span data-testid="current-driver-reserve">{mibToGb(data.settings.driver_reserve_mib)}</span> },
                { label: '安全緩衝比例', value: <span data-testid="current-margin">{data.settings.safety_margin_pct}%</span> },
                ...Object.entries(data.settings.resident_reserve).map(([k, v]) => ({
                  label: `常駐服務保留：${residentName(k)}`,
                  value: <span data-testid={`current-resident-${k}`}>{mibToGb(v)}</span>,
                })),
                { label: '共享池同時執行數上限', value: <span data-testid="current-concurrent">{data.settings.max_concurrent_shared} 件</span> },
                { label: '工作執行時限', value: <span data-testid="current-timeout">{data.settings.job_timeout_minutes} 分鐘</span> },
                ...(data.settings.updated_at
                  ? [{ label: '最後修改', value: `${data.settings.updated_by || '—'}，${formatTime(data.settings.updated_at)}` }]
                  : []),
              ]}
            />
          </Card>
        </div>
      )}
      {editing && data && (
        <EditPanel
          cap={data}
          onClose={() => setEditing(false)}
          onSaved={(message) => {
            setEditing(false);
            setNotice(message);
            cap.reload();
          }}
        />
      )}
    </SchedulingPage>
  );
}

function CardsTable({ cards, layout }: { cards: PhysicalCard[]; layout: CapacityLayout | null }) {
  const space = new Map((layout?.cards ?? []).map((c) => [c.index, c]));
  return (
    <Card title={`實體卡（${cards.length} 張）`} flush>
      <p className="text-muted" style={{ padding: '0 var(--space-4)' }}>
        實體卡由部署設定提供（換卡、加卡要改部署設定），這裡不能修改。任務空間＝總量 − 驅動保留 − 安全緩衝。
      </p>
      <div className="table-wrap">
        <table aria-label="實體卡">
          <thead>
            <tr>
              <th scope="col" className="num">編號</th>
              <th scope="col">UUID</th>
              <th scope="col">節點</th>
              <th scope="col" className="num">總量</th>
              <th scope="col" className="num">可分配</th>
              <th scope="col" className="num">安全緩衝</th>
              <th scope="col" className="num">任務空間</th>
              <th scope="col" className="num">已切給區塊</th>
            </tr>
          </thead>
          <tbody>
            {cards.map((c) => {
              const s = space.get(c.index);
              return (
                <tr key={c.index}>
                  <th scope="row" className="num">GPU {c.index}</th>
                  <td className="mono">{c.uuid}</td>
                  <td className="mono">{c.node || '—'}</td>
                  <td className="num">{mibToGb(c.total_mib)}</td>
                  <td className="num">{s ? mibToGb(s.allocatable_mib) : '—'}</td>
                  <td className="num">{s ? mibToGb(s.margin_mib) : '—'}</td>
                  <td className="num">{s ? mibToGb(s.task_space_mib) : '—'}</td>
                  <td className="num">{s ? mibToGb(s.assigned_mib) : '—'}</td>
                </tr>
              );
            })}
            {cards.length === 0 && (
              <tr>
                <td colSpan={8}>沒有偵測到實體 GPU（部署設定 GPU_CARDS 未設定）</td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
    </Card>
  );
}

function BlocksTable({ defs, layout, cards }: { defs: BlockDef[]; layout: CapacityLayout | null; cards: PhysicalCard[] }) {
  const computed = new Map((layout?.blocks ?? []).map((b) => [b.id, b]));
  const rows = [...defs].sort((a, b) => (computed.get(a.id)?.number ?? 99) - (computed.get(b.id)?.number ?? 99));
  return (
    <Card title="區塊：GPU 指派至獨佔池或共享池" flush>
      <div className="table-wrap">
        <table aria-label="區塊">
          <thead>
            <tr>
              <th scope="col">區塊</th>
              <th scope="col">所在卡</th>
              <th scope="col">指派到</th>
              <th scope="col" className="num">大小</th>
              <th scope="col" className="num">常駐保留</th>
              <th scope="col" className="num">任務上限</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((d) => {
              const b = computed.get(d.id);
              return (
                <tr key={d.id} data-block={d.id}>
                  <th scope="row">{b ? `區塊 ${b.number}` : blockName(d.id)}</th>
                  <td>GPU {d.card}{cards.some((c) => c.index === d.card) ? '' : '（不存在）'}</td>
                  <td>
                    <Badge tone={d.pool === 'gpu-exclusive' ? 'success' : 'info'}>{BLOCK_POOL_SHORT[d.pool] ?? d.pool}池</Badge>
                  </td>
                  <td className="num">
                    {d.size_mib == null ? `其餘全部${b ? `（${mibToGb(b.size_mib)}）` : ''}` : mibToGb(d.size_mib)}
                  </td>
                  <td className="num">{b?.resident_mib ? mibToGb(b.resident_mib) : '—'}</td>
                  <td className="num">{b ? mibToGb(b.task_limit_mib) : '—'}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </Card>
  );
}

function PoolSummary({ layout }: { layout: CapacityLayout | null }) {
  if (!layout) return null;
  return (
    <Card title="兩個池的上限">
      <InfoList
        items={[
          {
            label: '獨佔池',
            value: (
              <span data-testid="exclusive-limit">
                {layout.exclusive.blocks} 個區塊；一件工作最多 {layout.exclusive.blocks} 張，每張最多 {mibToGb(layout.exclusive.max_vram_mib)}
              </span>
            ),
          },
          {
            label: '共享池',
            value: (
              <span data-testid="shared-limit">
                任務上限合計 {mibToGb(layout.shared.total_mib)}（已扣常駐保留 {mibToGb(layout.shared.resident_mib)}）；一件工作最多{' '}
                {mibToGb(layout.shared.max_vram_mib)}；同時最多 {layout.shared.max_concurrent} 件
              </span>
            ),
          },
        ]}
      />
    </Card>
  );
}

// ---------------- 編輯 ----------------

interface BlockRow {
  id: string;
  card: string;
  pool: GpuPool;
  /** GB；空白＝其餘全部 */
  sizeGb: string;
}

interface Draft {
  driverGb: string;
  margin: string;
  resident: Record<string, string>;
  blocks: BlockRow[];
  concurrent: string;
  timeout: string;
}

function draftOf(cap: GpuCapacity): Draft {
  const s = cap.settings;
  return {
    driverGb: mibToGbValue(s.driver_reserve_mib),
    margin: String(s.safety_margin_pct),
    resident: Object.fromEntries(Object.entries(s.resident_reserve).map(([k, v]) => [k, mibToGbValue(v)])),
    blocks: blocksOf(cap).map((b) => ({ id: b.id, card: String(b.card), pool: b.pool, sizeGb: b.size_mib == null ? '' : mibToGbValue(b.size_mib) })),
    concurrent: String(s.max_concurrent_shared),
    timeout: String(s.job_timeout_minutes),
  };
}

/** 送出的本文（MiB）。數字欄位填錯時照送，由 API 回 422 說明。 */
function bodyOf(d: Draft) {
  return {
    driver_reserve_mib: gbToMib(d.driverGb) ?? 0,
    safety_margin_pct: Number(d.margin),
    resident_reserve: Object.fromEntries(Object.entries(d.resident).map(([k, v]) => [k, gbToMib(v) ?? 0])),
    blocks: d.blocks.map((b) => ({ id: b.id, card: Number(b.card), pool: b.pool, size_mib: b.sizeGb.trim() ? gbToMib(b.sizeGb) : null })),
    max_concurrent_shared: Number(d.concurrent),
    job_timeout_minutes: Number(d.timeout),
  };
}

function affectedOf(err: unknown): AffectedJob[] | null {
  if (!(err instanceof ApiError) || err.status !== 409) return null;
  const d = err.detail as { affected?: unknown } | undefined;
  return d && Array.isArray(d.affected) ? (d.affected as AffectedJob[]) : null;
}

function nextBlockId(rows: BlockRow[]): string {
  const n = rows.reduce((m, r) => Math.max(m, Number(/^b(\d+)$/.exec(r.id)?.[1] ?? 0)), 0);
  return `b${n + 1}`;
}

function EditPanel({ cap, onClose, onSaved }: { cap: GpuCapacity; onClose: () => void; onSaved: (message: string) => void }) {
  const { api } = useSession();
  const initial = useMemo(() => draftOf(cap), [cap]);
  const [draft, setDraft] = useState<Draft>(initial);
  const [preview, setPreview] = useState<CapacityPreview | null>(null);
  const [previewError, setPreviewError] = useState<unknown>(null);
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  const [confirmAffected, setConfirmAffected] = useState<AffectedJob[] | null>(null);
  const dirty = JSON.stringify(draft) !== JSON.stringify(initial);
  const body = useMemo(() => bodyOf(draft), [draft]);
  const bodyKey = JSON.stringify(body);
  const seq = useRef(0);

  // 輸入時即時試算（preview）：顯示算出的上限、錯誤與受影響的排隊工作
  useEffect(() => {
    const my = ++seq.current;
    const t = window.setTimeout(() => {
      api.post<CapacityPreview>(`${CAPACITY_PATH}/preview`, JSON.parse(bodyKey)).then(
        (p) => {
          if (my !== seq.current) return;
          setPreview(p);
          setPreviewError(null);
        },
        (err: unknown) => {
          if (my !== seq.current) return;
          setPreview(null);
          setPreviewError(err);
        },
      );
    }, 300);
    return () => window.clearTimeout(t);
  }, [api, bodyKey]);

  const set = <K extends keyof Draft>(k: K, v: Draft[K]) => setDraft((d) => ({ ...d, [k]: v }));
  /** 儲存回 422 時，被點名的欄位標成不合法 */
  const bad = (field: string) => (error instanceof ApiError && error.fieldErrors.some((f) => f.field === field)) || undefined;
  const setBlock = (i: number, patch: Partial<BlockRow>) =>
    setDraft((d) => ({ ...d, blocks: d.blocks.map((b, j) => (j === i ? { ...b, ...patch } : b)) }));

  const save = useCallback(
    async (confirm: boolean) => {
      setBusy(true);
      setError(null);
      try {
        await api.put<GpuCapacity>(CAPACITY_PATH, { ...body, confirm });
        setConfirmAffected(null);
        onSaved(confirm ? 'GPU 容量設定已儲存；受影響的排隊工作已標為失敗並通知送出者' : 'GPU 容量設定已儲存');
      } catch (err) {
        const affected = affectedOf(err);
        if (affected && !confirm) setConfirmAffected(affected);
        else setError(err);
      } finally {
        setBusy(false);
      }
    },
    [api, body, onSaved],
  );

  function submit(e: FormEvent) {
    e.preventDefault();
    void save(false);
  }

  const layout = preview?.layout ?? null;
  const computed = new Map((layout?.blocks ?? []).map((b) => [b.id, b]));
  const cardSpace = new Map((layout?.cards ?? []).map((c) => [c.index, c]));
  const footer = <PanelFooter busy={busy} />;

  return (
    <SlideOver open title="編輯 GPU 容量設定" width="52rem" onClose={onClose} dirty={dirty} dirtyMessage="GPU 容量設定還沒儲存。" footer={footer}>
      <form id="gpu-capacity-form" aria-label="修改 GPU 容量設定" className="stack" onSubmit={submit} noValidate>
        <p className="text-muted">輸入時會即時試算每個區塊的任務上限；按「儲存設定」才會生效。顯示與輸入單位都是 GB（1 GB＝1024 MiB）。</p>
        <AcceptanceModeNote layout={layout} />

        <fieldset>
          <legend>區塊：將 GPU 指派至獨佔池或共享池</legend>
          <p className="field__hint">
            每張卡可切成數個區塊；「大小」留空＝這張卡剩下的全部（每張卡最多一個）。同一張卡上的區塊合計不能超過任務空間。
          </p>
          <div className="table-wrap">
            <table aria-label="編輯區塊" className="gpu-cap-edit-blocks">
              <thead>
                <tr>
                  <th scope="col">區塊</th>
                  <th scope="col">所在卡</th>
                  <th scope="col">指派到</th>
                  <th scope="col">大小（GB）</th>
                  <th scope="col" className="num">常駐保留</th>
                  <th scope="col" className="num">任務上限</th>
                  <th scope="col">操作</th>
                </tr>
              </thead>
              <tbody>
                {draft.blocks.map((b, i) => {
                  const c = computed.get(b.id);
                  const label = c ? `區塊 ${c.number}` : blockName(b.id);
                  return (
                    <tr key={b.id}>
                      <th scope="row">{label}</th>
                      <td>
                        <select className="select" aria-label={`${label} 所在卡`} value={b.card} onChange={(e) => setBlock(i, { card: e.target.value })}>
                          {cap.cards.map((card) => (
                            <option key={card.index} value={String(card.index)}>
                              GPU {card.index}
                            </option>
                          ))}
                          {!cap.cards.some((card) => String(card.index) === b.card) && <option value={b.card}>GPU {b.card}（不存在）</option>}
                        </select>
                      </td>
                      <td>
                        <select
                          className="select"
                          aria-label={`${label} 指派到哪個池`}
                          value={b.pool}
                          onChange={(e) => setBlock(i, { pool: e.target.value as GpuPool })}
                        >
                          {POOL_CHOICES.map((p) => (
                            <option key={p.value} value={p.value}>
                              {p.label}
                            </option>
                          ))}
                        </select>
                      </td>
                      <td>
                        <input
                          className="input"
                          type="number"
                          inputMode="decimal"
                          min={0.5}
                          step={0.5}
                          aria-label={`${label} 大小（GB，留空＝其餘全部）`}
                          placeholder="其餘全部"
                          value={b.sizeGb}
                          onChange={(e) => setBlock(i, { sizeGb: e.target.value })}
                        />
                      </td>
                      <td className="num">{c?.resident_mib ? mibToGb(c.resident_mib) : '—'}</td>
                      <td className="num" data-testid={`preview-limit-${b.id}`}>
                        {c ? mibToGb(c.task_limit_mib) : '—'}
                      </td>
                      <td>
                        <button
                          type="button"
                          className="btn btn--secondary btn--small"
                          aria-label={`刪除${label}`}
                          disabled={draft.blocks.length <= 1}
                          onClick={() => set('blocks', draft.blocks.filter((_, j) => j !== i))}
                        >
                          刪除
                        </button>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          <div className="row-actions">
            <button
              type="button"
              className="btn btn--secondary btn--small"
              disabled={!cap.cards.length}
              onClick={() =>
                set('blocks', [...draft.blocks, { id: nextBlockId(draft.blocks), card: String(cap.cards[0]?.index ?? 0), pool: 'gpu-exclusive', sizeGb: '' }])
              }
            >
              新增區塊
            </button>
          </div>
          {layout ? (
            <ul className="field__hint" aria-label="每張卡的任務空間">
              {layout.cards.map((c) => (
                <li key={c.index}>
                  GPU {c.index}：任務空間 {mibToGb(c.task_space_mib)}，已切給區塊 {mibToGb(c.assigned_mib)}
                  {cardSpace.get(c.index) && c.task_space_mib - c.assigned_mib > 0 ? `，未使用 ${mibToGb(c.task_space_mib - c.assigned_mib)}` : ''}
                </li>
              ))}
            </ul>
          ) : null}
        </fieldset>

        <fieldset>
          <legend>每張卡的保留</legend>
          <div className="form-grid">
            <div className="field">
              <label htmlFor="cap-driver">驅動保留（GB）</label>
              <input id="cap-driver" className="input" type="number" inputMode="decimal" min={0} step={0.1} value={draft.driverGb}
                onChange={(e) => set('driverGb', e.target.value)} aria-describedby="cap-driver-hint" aria-invalid={bad('driver_reserve_mib')} />
              <span id="cap-driver-hint" className="field__hint">每張卡留給驅動程式的記憶體。</span>
            </div>
            <div className="field">
              <label htmlFor="cap-margin">安全緩衝比例（%）</label>
              <input id="cap-margin" className="input" type="number" inputMode="decimal" min={0} max={49} step={1} value={draft.margin}
                onChange={(e) => set('margin', e.target.value)} aria-describedby="cap-margin-hint" aria-invalid={bad('safety_margin_pct')} />
              <span id="cap-margin-hint" className="field__hint">扣掉驅動保留後再留的比例，任何工作都不能用。</span>
            </div>
          </div>
        </fieldset>

        <fieldset>
          <legend>常駐服務保留（從第一個共享區塊扣）</legend>
          <div className="form-grid">
            {Object.keys(draft.resident).map((k) => (
              <div className="field" key={k}>
                <label htmlFor={`cap-res-${k}`}>{residentName(k)}（GB）</label>
                <input id={`cap-res-${k}`} className="input" type="number" inputMode="decimal" min={0} step={0.5} value={draft.resident[k]}
                  onChange={(e) => set('resident', { ...draft.resident, [k]: e.target.value })} />
              </div>
            ))}
          </div>
        </fieldset>

        <fieldset>
          <legend>共享池與執行時限</legend>
          <div className="form-grid">
            <div className="field">
              <label htmlFor="cap-concurrent">共享池同時執行數上限（件）</label>
              <input id="cap-concurrent" className="input" type="number" inputMode="numeric" min={1} max={64} value={draft.concurrent}
                onChange={(e) => set('concurrent', e.target.value)} aria-invalid={bad('max_concurrent_shared')} />
            </div>
            <div className="field">
              <label htmlFor="cap-timeout">工作執行時限（分鐘，1–1440）</label>
              <input id="cap-timeout" className="input" type="number" inputMode="numeric" min={1} max={1440} value={draft.timeout}
                onChange={(e) => set('timeout', e.target.value)} aria-describedby="cap-timeout-hint" aria-invalid={bad('job_timeout_minutes')} />
              <span id="cap-timeout-hint" className="field__hint">共享池單一工作最多可執行的時間，超過會被結束並標為失敗。</span>
            </div>
          </div>
        </fieldset>

        <section aria-label="試算結果" className="stack">
          {preview?.error?.length ? (
            <Alert tone="error" title="設定不合法，不能儲存">
              <ul className="alert__list">
                {preview.error.map((e) => (
                  <li key={e}>{e}</li>
                ))}
              </ul>
            </Alert>
          ) : null}
          {layout ? (
            <Alert tone="info" title="試算結果">
              獨佔池 {layout.exclusive.blocks} 塊、每張最多 {mibToGb(layout.exclusive.max_vram_mib)}；共享池任務上限合計 {mibToGb(layout.shared.total_mib)}、
              一件最多 {mibToGb(layout.shared.max_vram_mib)}、同時 {layout.shared.max_concurrent} 件。
            </Alert>
          ) : null}
          {preview?.affected?.length ? <AffectedList jobs={preview.affected} lead="依這個設定，以下排隊中的工作會超過新上限：" /> : null}
          {previewError ? <ApiErrorAlert error={previewError} /> : null}
          <ApiErrorAlert error={error} />
        </section>
      </form>
      {confirmAffected && (
        <ConfirmDialog
          title="有排隊中的工作會超過新上限"
          confirmLabel="確認儲存（這些工作會失敗）"
          cancelLabel="返回修改"
          busy={busy}
          onConfirm={() => void save(true)}
          onCancel={() => setConfirmAffected(null)}
        >
          <AffectedList jobs={confirmAffected} lead="儲存後，以下排隊中的工作會標為失敗並通知送出者：" />
        </ConfirmDialog>
      )}
    </SlideOver>
  );
}

function PanelFooter({ busy }: { busy: boolean }) {
  const close = useSlideOverClose();
  return (
    <div className="row-actions">
      <button type="submit" form="gpu-capacity-form" className="btn btn--primary" disabled={busy}>
        {busy ? '儲存中…' : '儲存設定'}
      </button>
      <button type="button" className="btn btn--secondary" onClick={() => close?.()} disabled={busy}>
        取消
      </button>
    </div>
  );
}

function AffectedList({ jobs, lead }: { jobs: AffectedJob[]; lead: string }) {
  return (
    <Alert tone="warning" title="受影響的排隊工作">
      {lead}
      <ul className="alert__list" aria-label="受影響的排隊工作">
        {jobs.map((j) => (
          <li key={j.job_id}>
            {j.ticket_no != null ? `#${j.ticket_no} ` : ''}工作 {j.job_id}（{BLOCK_POOL_SHORT[j.pool as GpuPool] ?? j.pool}池，
            {j.gpu_count > 1 ? `${j.gpu_count} 張 × ` : ''}
            {mibToGb(j.vram_mib)}）：{j.reason}
          </li>
        ))}
      </ul>
    </Alert>
  );
}
