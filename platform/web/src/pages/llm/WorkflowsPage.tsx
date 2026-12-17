import { useEffect, useMemo, useRef, useState, type FormEvent, type Ref } from 'react';
import { ApiError, isInterrupted } from '../../api/client';
import { useResource } from '../../api/useResource';
import { ApiErrorAlert, Alert, Badge, Card, CodeBlock, ConfirmDialog, EmptyState, Icon, SegmentedTabs, SlideOver, tabPanelId, type BadgeTone, type IconName } from '../../components/ui';
import type { Workflow, WorkflowNode, WorkflowRun } from './api';
import { LlmHeader } from './LlmLayout';
import { fmtDateTime } from './parts';
import { useLlm } from './useLlm';

const EXAMPLE = JSON.stringify(
  {
    state: { question: '' },
    nodes: [
      { id: 'retrieve', type: 'retrieve', kb_id: 1, query: '{question}', output: 'context' },
      { id: 'draft', type: 'llm', prompt: '請回答：{question}', context: 'context', output: 'draft', temperature: 0 },
      { id: 'final', type: 'template', template: '答覆：{draft}', output: 'answer' },
    ],
    edges: [['retrieve', 'draft'], ['draft', 'final']],
  },
  null,
  2,
);

/** 節點種類的白話名稱與圖示 */
export const NODE_KIND: Record<string, { label: string; icon: IconName }> = {
  template: { label: '套用文字範本', icon: 'doc' },
  retrieve: { label: '查 RAG 知識庫', icon: 'search' },
  wiki: { label: '讀 Wiki 知識庫', icon: 'doc' },
  llm: { label: '產生回答', icon: 'chat' },
  condition: { label: '條件判斷', icon: 'swap' },
};

const NODE_STATUS: Record<string, { label: string; tone: BadgeTone }> = {
  succeeded: { label: '完成', tone: 'success' },
  failed: { label: '失敗', tone: 'error' },
  running: { label: '執行中', tone: 'info' },
  skipped: { label: '略過', tone: 'neutral' },
};

/** 背景執行時多久讀一次結果 */
export const POLL_MS = 2000;

const nodeStatus = (s: string) => NODE_STATUS[s] ?? { label: s, tone: 'neutral' as BadgeTone };

type Definition = { state?: Record<string, unknown>; entry?: string; nodes?: WorkflowNode[]; edges?: unknown[] };

/**
 * 流程圖的方塊順序：從 entry 沿著連線走到 END；條件節點先走「符合」再走「不符合」，
 * 走不到的節點照定義順序接在後面。
 */
export function flowOrder(def: Definition): WorkflowNode[] {
  const nodes = Array.isArray(def.nodes) ? def.nodes.filter((n) => n && typeof n.id === 'string') : [];
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const next = new Map<string, string>();
  for (const e of Array.isArray(def.edges) ? def.edges : []) {
    if (Array.isArray(e) && typeof e[0] === 'string' && typeof e[1] === 'string' && !next.has(e[0])) next.set(e[0], e[1]);
  }
  const out: WorkflowNode[] = [];
  const seen = new Set<string>();
  const stack = [def.entry && byId.has(def.entry) ? def.entry : nodes[0]?.id].filter(Boolean) as string[];
  while (stack.length) {
    const id = stack.shift()!;
    const node = byId.get(id);
    if (!node || seen.has(id)) continue;
    seen.add(id);
    out.push(node);
    if (node.type === 'condition') stack.unshift(...[node.then, node.else].filter((x): x is string => typeof x === 'string'));
    else if (next.has(id)) stack.unshift(next.get(id)!);
  }
  for (const n of nodes) if (!seen.has(n.id)) out.push(n);
  return out;
}

/** 依 state 產生執行輸入的範例 JSON */
export function sampleInput(def: Definition): string {
  const state = def.state && typeof def.state === 'object' ? def.state : {};
  return JSON.stringify(Object.fromEntries(Object.entries(state).map(([k, v]) => [k, v ?? ''])), null, 2);
}

function parse(text: string): Definition | null {
  try {
    const v = JSON.parse(text) as unknown;
    return v && typeof v === 'object' ? (v as Definition) : null;
  } catch {
    return null;
  }
}

/** 條件節點的分支（符合／不符合）文字 */
const branchText = (n: WorkflowNode) => `符合 → ${String(n.then ?? '—')}；不符合 → ${String(n.else ?? '—')}`;

/**
 * 節點流程圖預覽（唯讀；設計稿 B15）。每個節點一行：圖示、名稱、執行狀態點；
 * 種類與資料來源放在提示文字（滑鼠停留）與螢幕閱讀器文字，給 onSelect 時整行可點開看細節。
 */
export function FlowChart({
  def,
  statuses,
  describe,
  onSelect,
}: {
  def: Definition;
  statuses?: Map<string, string>;
  describe?: (n: WorkflowNode) => string;
  onSelect?: (n: WorkflowNode) => void;
}) {
  const order = flowOrder(def);
  if (order.length === 0) return <p className="text-muted">定義裡還沒有節點。</p>;
  return (
    <ol className="llm-flow" aria-label="節點流程圖">
      {order.map((n) => {
        const kind = NODE_KIND[n.type] ?? { label: n.type, icon: 'cube' as IconName };
        const status = statuses?.get(n.id);
        const desc = describe?.(n) ?? '';
        const kindText = `${kind.label}${desc ? `：${desc}` : ''}${n.type === 'condition' ? `（${branchText(n)}）` : ''}`;
        const cls = `llm-flow__node llm-flow__node--${n.type} ${status === 'failed' ? 'llm-flow__node--failed' : ''}`;
        const body = (
          <>
            <span className="llm-flow__icon" aria-hidden="true">
              <Icon name={kind.icon} />
            </span>
            <span className="llm-flow__title">{n.id}</span>
            <span className="visually-hidden">{`${kind.label}${desc ? `：${desc}` : ''}`}</span>
            {n.type === 'condition' && <span className="visually-hidden">{branchText(n)}</span>}
            {status && (
              <span className={`llm-flow__status llm-flow__status--${nodeStatus(status).tone}`} title={nodeStatus(status).label}>
                <span className="visually-hidden">{nodeStatus(status).label}</span>
              </span>
            )}
          </>
        );
        return (
          <li key={n.id} className="llm-flow__step">
            {onSelect ? (
              <button type="button" className={cls} title={`${kindText}（點一下看細節）`} onClick={() => onSelect(n)}>
                {body}
              </button>
            ) : (
              <div className={cls} title={kindText}>
                {body}
              </div>
            )}
          </li>
        );
      })}
      <li className="llm-flow__step">
        <span className="llm-flow__end">結束</span>
      </li>
    </ol>
  );
}

/** 節點定義裡要給人看的內容（Prompt、範本、判斷條件），其餘放在「節點定義 JSON」 */
function nodeText(n: WorkflowNode): { label: string; value: string }[] {
  const out: { label: string; value: string }[] = [];
  if (typeof n.prompt === 'string') out.push({ label: 'Prompt', value: n.prompt });
  if (typeof n.template === 'string') out.push({ label: '文字範本', value: n.template });
  if (typeof n.query === 'string') out.push({ label: '查詢', value: n.query });
  if (n.type === 'condition') {
    const cond = [n.key, n.operator, n.value].filter((x) => x !== undefined && x !== null).map(String).join(' ');
    if (cond) out.push({ label: '判斷條件', value: cond });
    out.push({ label: '分支', value: branchText(n) });
  }
  if (typeof n.output === 'string') out.push({ label: '輸出欄位', value: n.output });
  return out;
}

/** 點節點後的滑出面板：種類、資料來源、Prompt；有執行紀錄時加上這次的狀態與輸出 */
function NodeDetail({ node, describe, run }: { node: WorkflowNode; describe: (n: WorkflowNode) => string; run: WorkflowRun | null }) {
  const kind = NODE_KIND[node.type] ?? { label: node.type, icon: 'cube' as IconName };
  const rec = [...(run?.nodes ?? [])].reverse().find((r) => r.node === node.id);
  const source = describe(node);
  return (
    <div className="stack">
      <dl className="llm-node-facts">
        <div className="llm-node-facts__row">
          <dt>種類</dt>
          <dd>{kind.label}</dd>
        </div>
        {source && (
          <div className="llm-node-facts__row">
            <dt>資料來源</dt>
            <dd>{source}</dd>
          </div>
        )}
        {nodeText(node).map((t) => (
          <div key={t.label} className="llm-node-facts__row">
            <dt>{t.label}</dt>
            <dd className="llm-pre">{t.value}</dd>
          </div>
        ))}
      </dl>
      {rec ? (
        <section className="stack" aria-label="上次執行">
          <h3 className="llm-node-facts__head">
            上次執行 <Badge tone={nodeStatus(rec.status).tone}>{nodeStatus(rec.status).label}</Badge>
          </h3>
          {rec.error && <Alert tone="error">{rec.error}</Alert>}
          {rec.context_source && <p className="text-muted">脈絡來源：{rec.context_source}</p>}
          <details className="llm-node-result__more">
            <summary>節點輸出</summary>
            <CodeBlock title="節點輸出" language="json" code={JSON.stringify(rec.state_out ?? {}, null, 2)} />
          </details>
        </section>
      ) : (
        <p className="text-muted">這個節點還沒有執行紀錄。</p>
      )}
      <details className="llm-node-result__more">
        <summary>節點定義 JSON</summary>
        <CodeBlock title="節點定義" language="json" code={JSON.stringify(node, null, 2)} />
      </details>
    </div>
  );
}

/** 最終回答：最後一個節點的輸出欄位；找不到就列出整個 state */
function finalAnswer(run: WorkflowRun, def: Definition): string | null {
  const last = run.nodes?.[run.nodes.length - 1];
  const node = last && def.nodes?.find((n) => n.id === last.node);
  const key = node && typeof node.output === 'string' ? node.output : null;
  const value = key ? run.final_state?.[key] : undefined;
  if (typeof value === 'string') return value;
  if (value !== undefined) return JSON.stringify(value, null, 2);
  return null;
}

function RunSummary({ run, def, sectionRef }: { run: WorkflowRun; def: Definition; sectionRef?: Ref<HTMLElement> }) {
  const answer = finalAnswer(run, def);
  const [full, setFull] = useState(false);
  return (
    <section ref={sectionRef} tabIndex={-1} className="llm-run" aria-label="上次執行結果">
      <div className="llm-run__head">
        <h3>上次執行結果</h3>
        <span className="text-muted">
          #{run.id}
          {run.started_at ? ` · ${fmtDateTime(run.started_at)}` : ''}
        </span>
        {run.status === 'running' ? (
          <Badge tone="info">執行中</Badge>
        ) : (
          <Badge tone={run.status === 'succeeded' ? 'success' : 'error'}>{run.status === 'succeeded' ? '執行成功' : '執行失敗'}</Badge>
        )}
      </div>
      {run.status === 'running' && (
        <p role="status" className="text-muted">
          流程在伺服器上執行中，完成後結果會自動顯示；可以先離開這一頁，回來時會讀回結果。
        </p>
      )}
      {run.status === 'failed' && run.error && <Alert tone="error">{run.error}</Alert>}
      <details className="llm-node-result__more">
        <summary>各節點狀態（{(run.nodes ?? []).length}）</summary>
        <ol className="llm-run__nodes" aria-label="執行紀錄">
        {(run.nodes ?? []).map((n) => (
          <li key={n.seq} className={`llm-run__node llm-run__node--${n.status}`}>
            <Icon name={n.status === 'succeeded' ? 'success' : n.status === 'failed' ? 'error' : 'info'} />
            <strong>{n.node}</strong>
            <span>
              {nodeStatus(n.status).label}
              {n.context_source ? `（脈絡來源 ${n.context_source}）` : ''}
              {n.error ? `：${n.error}` : ''}
            </span>
          </li>
        ))}
        </ol>
      </details>
      {answer !== null && (
        <div className="llm-run__answer">
          <div className="llm-field-head">
            <h4>最終回答</h4>
            <button type="button" className="btn btn--ghost btn--small" onClick={() => setFull(true)}>
              <Icon name="external" /> 看完整回答
            </button>
          </div>
          <p className="llm-pre llm-run__clamp">{answer}</p>
        </div>
      )}
      <SlideOver open={full && answer !== null} title={`執行 #${run.id} 最終回答`} width="40rem" onClose={() => setFull(false)}>
        <p className="llm-pre">{answer}</p>
      </SlideOver>
    </section>
  );
}

function RunDetail({ run }: { run: WorkflowRun }) {
  return (
    <div className="stack">
      <p>
        執行 #{run.id}：{run.status === 'running' ? '執行中' : run.status === 'succeeded' ? '成功' : `失敗（${run.error}）`}
        {run.finished_at ? ` · 結束於 ${fmtDateTime(run.finished_at)}` : ''}
      </p>
      <ol className="llm-node-results" aria-label="逐節點結果">
        {(run.nodes ?? []).map((n) => (
          <li key={n.seq} className="llm-node-result">
            <div className="llm-node-result__head">
              <span className="llm-node-result__seq">{n.seq}</span>
              <strong>{n.node}</strong>
              <span className="text-muted">{NODE_KIND[n.type]?.label ?? n.type}</span>
              <Badge tone={nodeStatus(n.status).tone}>{nodeStatus(n.status).label}</Badge>
            </div>
            {n.error && <Alert tone="error">{n.error}</Alert>}
            {n.context_source && <p className="text-muted">脈絡來源：{n.context_source}</p>}
            {/* 輸出預設收合，展開後依內容長度顯示，不再每個節點各一個捲動框 */}
            <details className="llm-node-result__more">
              <summary>節點輸出</summary>
              <CodeBlock title="節點輸出" language="json" code={JSON.stringify(n.state_out ?? {}, null, 2)} />
            </details>
            {(n.llm_request != null || n.llm_response != null) && (
              <details className="llm-node-result__more">
                <summary>模型請求與回應</summary>
                <CodeBlock title="請求" language="json" code={JSON.stringify(n.llm_request, null, 2)} />
                <CodeBlock title="回應" language="json" code={JSON.stringify(n.llm_response, null, 2)} />
              </details>
            )}
          </li>
        ))}
      </ol>
      {run.final_state && (
        <details className="llm-node-result__more">
          <summary>最後的 state</summary>
          <CodeBlock title="最後的 state" language="json" code={JSON.stringify(run.final_state, null, 2)} />
        </details>
      )}
    </div>
  );
}

type Tab = 'settings' | 'input' | 'result';

export function WorkflowsPage() {
  const { llm } = useLlm();
  const flows = useResource(() => llm!.workflows(), [llm]);
  const kbs = useResource(() => llm!.knowledgeBases(), [llm]);
  const pages = useResource(() => llm!.wikiPages(), [llm]);
  // undefined＝還沒選（載入後自動選第一個）；null＝新增流程
  const [selectedId, setSelectedId] = useState<number | null | undefined>(undefined);
  const [tab, setTab] = useState<Tab>('settings');
  const [form, setForm] = useState({ name: '', description: '', definition: EXAMPLE });
  const [input, setInput] = useState('{"question": ""}');
  const [run, setRun] = useState<WorkflowRun | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [done, setDone] = useState('');
  // 送出中（等「執行中」的紀錄回來）；之後的等待由輪詢負責
  const [posting, setPosting] = useState(false);
  // 輪詢遇到找不到紀錄、沒有權限等錯誤就停下（記下是哪一筆），按鈕不再鎖住
  const [stalled, setStalled] = useState<number | null>(null);
  const busy = posting || (run?.status === 'running' && stalled !== run.id);
  const [removing, setRemoving] = useState<Workflow | null>(null);
  // 編輯 JSON 定義的滑出面板、點節點看細節的滑出面板
  const [editingDef, setEditingDef] = useState(false);
  const [nodeOpen, setNodeOpen] = useState<WorkflowNode | null>(null);
  // 按「執行流程」後把結果捲進畫面（結果就在按鈕下方）
  const summaryRef = useRef<HTMLElement>(null);
  const [justRan, setJustRan] = useState(false);
  useEffect(() => {
    if (justRan && run) {
      summaryRef.current?.scrollIntoView?.({ block: 'nearest', behavior: 'smooth' });
      setJustRan(false);
    }
  }, [justRan, run]);

  const list = flows.data ?? [];
  const currentId = selectedId === undefined ? (list[0]?.id ?? null) : selectedId;
  const current = list.find((w) => w.id === currentId) ?? null;

  // 換流程時：表單帶入這個流程、執行輸入換成範例格式、讀最近一次執行
  useEffect(() => {
    setError(null);
    setDone('');
    setRun(null);
    if (!current) {
      setForm({ name: '', description: '', definition: EXAMPLE });
      setTab('settings');
      return;
    }
    setForm({ name: current.name, description: current.description ?? '', definition: JSON.stringify(current.definition, null, 2) });
    setInput(sampleInput(current.definition));
    let cancelled = false;
    llm!
      .workflowRuns(current.id)
      .then((runs) => {
        const latest = [...runs].sort((a, b) => b.id - a.id)[0];
        return latest ? llm!.workflowRun(current.id, latest.id) : null;
      })
      .then((r) => {
        if (!cancelled && r) setRun(r);
      })
      .catch(() => undefined); // 讀不到舊紀錄不影響其他操作
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [llm, current?.id]);

  // 背景執行：結果還是「執行中」就定時讀一次，直到成功或失敗。讀取失敗（暫時斷線）就下一輪再試；換流程或離開頁面就停。
  const pollKey = run?.status === 'running' && stalled !== run.id ? run.id : null;
  useEffect(() => {
    if (pollKey === null || !current) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout>;
    const tick = () => {
      timer = setTimeout(() => {
        llm!
          .workflowRun(current.id, pollKey)
          .then((r) => {
            if (cancelled) return;
            if (r.status === 'running') tick();
            else {
              setRun(r);
              setJustRan(true);
            }
          })
          .catch((err) => {
            if (cancelled) return;
            // 暫時連不上（中斷、閘道逾時、伺服器錯誤）下一輪再讀；找不到紀錄、沒有權限等就停下來顯示原因
            if (isInterrupted(err) || (err instanceof ApiError && err.status >= 500)) tick();
            else {
              setStalled(pollKey);
              setError(err);
            }
          });
      }, POLL_MS);
    };
    tick();
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [llm, pollKey]);

  const draftDef = useMemo(() => parse(form.definition), [form.definition]);
  const previewDef: Definition | null = draftDef ?? current?.definition ?? null;
  const statuses = useMemo(() => new Map((run?.nodes ?? []).map((n) => [n.node, n.status])), [run]);

  const describe = (n: WorkflowNode) => {
    if (n.type === 'retrieve' && typeof n.kb_id === 'number') return kbs.data?.find((k) => k.id === n.kb_id)?.name ?? `RAG 知識庫 #${n.kb_id}`;
    if (n.type === 'wiki' && typeof n.page_id === 'number') return pages.data?.find((p) => p.id === n.page_id)?.title ?? `頁面 #${n.page_id}`;
    return '';
  };
  const sources = (previewDef?.nodes ?? [])
    .filter((n) => n.type === 'retrieve' || n.type === 'wiki')
    .map((n) => (n.type === 'retrieve' ? `RAG 知識庫「${describe(n)}」` : `Wiki 知識庫「${describe(n)}」`));

  async function save(e: FormEvent) {
    e.preventDefault();
    setError(null);
    setDone('');
    let definition: unknown;
    try {
      definition = JSON.parse(form.definition);
    } catch (err) {
      setError(new Error(`定義不是合法的 JSON：${(err as Error).message}`));
      return;
    }
    try {
      if (current) {
        await llm!.updateWorkflow(current.id, { name: form.name, description: form.description, definition });
        setDone('已儲存流程');
        flows.reload();
      } else {
        const w = await llm!.createWorkflow(form.name, definition, form.description);
        flows.reload();
        setSelectedId(w.id);
      }
    } catch (err) {
      setError(err);
    }
  }

  async function start() {
    if (!current) return;
    setError(null);
    let body: unknown;
    try {
      body = JSON.parse(input);
    } catch (err) {
      setError(new Error(`輸入不是合法的 JSON：${(err as Error).message}`));
      return;
    }
    setPosting(true);
    const lastId = run?.id ?? 0;
    try {
      // 伺服器建立「執行中」的紀錄就回傳，流程在背景跑；結果由上面的輪詢讀回
      const started = await llm!.runWorkflow(current.id, body);
      setRun(started);
      if (started.status !== 'running') setJustRan(true);
    } catch (err) {
      // 送出時連線中斷：伺服器可能已經建立了這次執行，先讀最近一筆接上，找不到才顯示錯誤
      const found = isInterrupted(err) ? await latestRun(current.id).catch(() => null) : null;
      if (found && found.id > lastId) setRun(found);
      else setError(err);
    } finally {
      setPosting(false);
    }
  }

  async function latestRun(workflowId: number): Promise<WorkflowRun | null> {
    const runs = await llm!.workflowRuns(workflowId);
    const latest = [...runs].sort((a, b) => b.id - a.id)[0];
    return latest ? llm!.workflowRun(workflowId, latest.id) : null;
  }

  async function remove() {
    if (!removing) return;
    try {
      await llm!.deleteWorkflow(removing.id);
      setSelectedId(undefined);
      flows.reload();
    } catch (err) {
      setError(err);
    } finally {
      setRemoving(null);
    }
  }

  return (
    <>
      <LlmHeader title="LangGraph 工作流" subtitle="使用 Wiki 知識庫與 RAG 知識庫，建立多步驟的問答流程；設定與結果和 Free Chat 分開。" />
      <ApiErrorAlert error={flows.error} />
      <div className="llm-wf">
        <Card className="llm-wf__list">
          <button type="button" className="btn btn--primary llm-block-btn" onClick={() => setSelectedId(null)}>
            ＋ 新增流程
          </button>
          {list.length === 0 ? (
            <p className="text-muted">還沒有流程。</p>
          ) : (
            <ul aria-label="工作流列表" className="llm-wf__items">
              {list.map((w) => (
                <li key={w.id}>
                  <button type="button" className="llm-wf__item" aria-pressed={w.id === currentId} onClick={() => setSelectedId(w.id)}>
                    <span className="llm-wf__name">{w.name}</span>
                    <span className="llm-wf__desc" title={w.description || undefined}>{w.description || `${w.definition.nodes.length} 個節點`}</span>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </Card>

        <Card title="流程預覽" className="llm-wf__preview">
          {sources.length > 0 && (
            <p className="llm-wf__sources" title="資料來源">
              <Icon name="database" />
              <span className="visually-hidden">資料來源：</span>
              {sources.join('、')}
            </p>
          )}
          {previewDef ? (
            <FlowChart
              def={previewDef}
              statuses={draftDef && current && form.definition !== JSON.stringify(current.definition, null, 2) ? undefined : statuses}
              describe={describe}
              onSelect={setNodeOpen}
            />
          ) : (
            <Alert tone="warning">定義不是合法的 JSON，無法預覽。</Alert>
          )}
        </Card>

        <Card className="llm-wf__detail">
          <SegmentedTabs
            label="LangGraph 工作流分頁"
            idPrefix="wf-tab"
            value={tab}
            onChange={setTab}
            items={[
              { key: 'settings', label: '流程設定' },
              { key: 'input', label: '執行輸入' },
              { key: 'result', label: '執行結果' },
            ]}
          />
          <div role="tabpanel" id={tabPanelId('wf-tab', tab)} aria-labelledby={`wf-tab-${tab}-tab`} className="stack llm-wf__panel">
            {tab === 'settings' && (
              <form aria-label={current ? '流程設定' : '新增工作流'} className="stack" onSubmit={save}>
                <div className="field">
                  <label htmlFor="wf-name">名稱</label>
                  <input id="wf-name" className="input" value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} />
                </div>
                <div className="field">
                  <label htmlFor="wf-desc">流程用途（選填）</label>
                  <input id="wf-desc" className="input" value={form.description} onChange={(e) => setForm({ ...form, description: e.target.value })} />
                </div>
                <div className="field">
                  <span className="llm-wf__label">流程定義</span>
                  <div className="llm-wf__defrow">
                    <span className={draftDef ? 'text-muted' : 'llm-wf__bad'}>
                      {draftDef ? `${Array.isArray(draftDef.nodes) ? draftDef.nodes.length : 0} 個節點` : '定義不是合法的 JSON'}
                    </span>
                    <button type="button" className="btn btn--secondary btn--small" onClick={() => setEditingDef(true)}>
                      <Icon name="pen" /> 編輯 JSON 定義
                    </button>
                  </div>
                </div>
                <div className="row-actions">
                  <button type="submit" className="btn btn--primary">
                    {current ? '儲存流程' : '新增工作流'}
                  </button>
                  {current && (
                    <button type="button" className="btn btn--danger" onClick={() => setRemoving(current)}>
                      刪除流程
                    </button>
                  )}
                  {done && (
                    <span role="status" className="llm-saved">
                      <Icon name="check" /> {done}
                    </span>
                  )}
                </div>
                <ApiErrorAlert error={error} />
              </form>
            )}

            {tab === 'input' &&
              (current ? (
                <>
                  <div className="field">
                    <div className="llm-field-head">
                      <label htmlFor="wf-input">執行輸入（JSON）</label>
                      <button type="button" className="btn btn--ghost btn--small" onClick={() => setInput(sampleInput(current.definition))}>
                        範例格式
                      </button>
                    </div>
                    <textarea id="wf-input" className="input llm-mono" rows={6} spellCheck={false} value={input} onChange={(e) => setInput(e.target.value)} />
                    <p className="field__hint">欄位要和定義的 state 相同。</p>
                  </div>
                  <div className="row-actions">
                    <button type="button" className="btn btn--primary" disabled={busy} onClick={() => void start()}>
                      <Icon name="play" /> {busy ? '執行中…' : '執行流程'}
                    </button>
                    {posting && (
                      <span role="status" className="text-muted">
                        送出中…
                      </span>
                    )}
                  </div>
                  <ApiErrorAlert error={error} />
                  {run ? <RunSummary run={run} def={current.definition} sectionRef={summaryRef} /> : <p className="text-muted">這個流程還沒有執行過。</p>}
                </>
              ) : (
                <p className="text-muted">先在「流程設定」新增流程，才能執行。</p>
              ))}

            {tab === 'result' &&
              (run ? <RunDetail run={run} /> : <EmptyState icon="play" title="還沒有執行結果" description="在「執行輸入」按「執行流程」後，這裡會列出每個節點的結果。只保留最近一次。" />)}
          </div>
        </Card>
      </div>

      <SlideOver
        open={editingDef}
        title={`${form.name || '新流程'}：編輯 JSON 定義`}
        width="44rem"
        onClose={() => setEditingDef(false)}
        footer={
          <button type="button" className="btn btn--primary" onClick={() => setEditingDef(false)}>
            完成
          </button>
        }
      >
        <div className="field llm-wf__jsonfield">
          <div className="llm-field-head">
            <label htmlFor="wf-def">定義（JSON）</label>
            <details className="llm-hint">
              <summary aria-label="參數說明" title="參數說明">
                <Icon name="info" />
              </summary>
              <p id="wf-def-hint" className="field__hint">
                state、nodes、edges；節點種類 template、retrieve、wiki、llm、condition。llm 節點的取樣參數寫在節點裡：temperature（0～2，預設 0）、seed（預設 42）、max_tokens（預設 2048）；不使用 Playground 的文字產生設定參數與 System Prompt，結果不受執行者個人設定影響。
              </p>
            </details>
          </div>
          <textarea id="wf-def" className="input llm-mono llm-wf__json" spellCheck={false} value={form.definition} onChange={(e) => setForm({ ...form, definition: e.target.value })} />
          {!draftDef && <p className="llm-wf__bad">定義不是合法的 JSON，流程預覽會停在上一次正確的內容。</p>}
          <p className="field__hint">修改會先套用到流程預覽；按「完成」後，記得在「流程設定」按「{current ? '儲存流程' : '新增工作流'}」。</p>
        </div>
      </SlideOver>
      <SlideOver open={!!nodeOpen} title={nodeOpen ? `節點 ${nodeOpen.id}` : ''} onClose={() => setNodeOpen(null)}>
        {nodeOpen && <NodeDetail node={nodeOpen} describe={describe} run={run} />}
      </SlideOver>
      {removing && (
        <ConfirmDialog title="刪除流程" confirmLabel="刪除流程" onConfirm={() => void remove()} onCancel={() => setRemoving(null)}>
          確定刪除「{removing.name}」？刪除後無法復原。
        </ConfirmDialog>
      )}
    </>
  );
}
