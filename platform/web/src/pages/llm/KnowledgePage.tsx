import { useId, useState, type FormEvent } from 'react';
import { useResource } from '../../api/useResource';
import { Alert, ApiErrorAlert, Card, ConfirmDialog, EmptyState, SlideOver, Toast } from '../../components/ui';
import { KB_CHUNK_DEFAULTS, KB_CHUNK_LIMITS, type KnowledgeBase } from './api';
import { LlmHeader } from './LlmLayout';
import { DocumentList, DocumentUpload } from './parts';
import { useLlm } from './useLlm';

export { docStatus } from './parts';

/** 分段設定檢查：長度 200～2000 字、重疊小於長度一半；回傳錯誤訊息或空字串 */
export function chunkProblem(size: number, overlap: number): string {
  if (!Number.isInteger(size) || size < KB_CHUNK_LIMITS.min || size > KB_CHUNK_LIMITS.max)
    return `分段長度需介於 ${KB_CHUNK_LIMITS.min}～${KB_CHUNK_LIMITS.max} 字`;
  if (!Number.isInteger(overlap) || overlap < 0 || overlap >= Math.floor(size / 2)) return '前後重疊需小於分段長度的一半';
  return '';
}

const CHUNK_HINT = `文件會切成一段一段再建索引。中文指引建議 ${KB_CHUNK_DEFAULTS.chunk_size}／${KB_CHUNK_DEFAULTS.chunk_overlap}：一條規定通常不會被切成兩半。`;

function ChunkFields({ idPrefix, size, overlap, onSize, onOverlap }: { idPrefix: string; size: string; overlap: string; onSize: (v: string) => void; onOverlap: (v: string) => void }) {
  return (
    <>
      <div className="field">
        <label htmlFor={`${idPrefix}-size`}>分段長度（字）</label>
        <input id={`${idPrefix}-size`} className="input" type="number" min={KB_CHUNK_LIMITS.min} max={KB_CHUNK_LIMITS.max} step={50} value={size} onChange={(e) => onSize(e.target.value)} aria-describedby={`${idPrefix}-hint`} />
      </div>
      <div className="field">
        <label htmlFor={`${idPrefix}-overlap`}>前後重疊（字）</label>
        <input id={`${idPrefix}-overlap`} className="input" type="number" min={0} step={50} value={overlap} onChange={(e) => onOverlap(e.target.value)} aria-describedby={`${idPrefix}-hint`} />
      </div>
    </>
  );
}

/** 目前知識庫的分段設定：改了且已有文件時，重新切段並重建索引 */
function ChunkSettings({ kb, onSaved }: { kb: KnowledgeBase; onSaved: () => void }) {
  const { llm } = useLlm();
  const [size, setSize] = useState(String(kb.chunk_size ?? KB_CHUNK_DEFAULTS.chunk_size));
  const [overlap, setOverlap] = useState(String(kb.chunk_overlap ?? KB_CHUNK_DEFAULTS.chunk_overlap));
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [done, setDone] = useState('');
  const problem = chunkProblem(Number(size), Number(overlap));
  const changed = Number(size) !== kb.chunk_size || Number(overlap) !== kb.chunk_overlap;

  async function run(work: () => Promise<{ reindexed: { documents: number; chunks: number } | null }>) {
    setConfirming(false);
    setBusy(true);
    setError(null);
    setDone('');
    try {
      const r = await work();
      setDone(r.reindexed ? `已重新建立索引：${r.reindexed.documents} 份文件、${r.reindexed.chunks} 個片段。` : '已儲存分段設定。');
      onSaved();
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
    }
  }
  const save = () => run(() => llm!.updateKb(kb.id, { chunk_size: Number(size), chunk_overlap: Number(overlap) }));
  const reindex = () => run(() => llm!.reindexKb(kb.id));

  return (
    <section aria-label="分段設定" className="stack">
      <h3 className="llm-kb-subhead">分段設定</h3>
      <p id={`kb-${kb.id}-chunk-hint`} className="text-muted">{CHUNK_HINT}改了設定，既有文件要重新建立索引才會套用。</p>
      <div className="llm-inline-form">
        <ChunkFields idPrefix={`kb-${kb.id}-chunk`} size={size} overlap={overlap} onSize={setSize} onOverlap={setOverlap} />
        <button type="button" className="btn btn--secondary" disabled={busy || !!problem || !changed} onClick={() => (kb.documents > 0 ? setConfirming(true) : void save())}>
          儲存分段設定
        </button>
        <button type="button" className="btn btn--secondary" disabled={busy || changed || kb.documents === 0} onClick={() => void reindex()}>
          重新建立索引
        </button>
      </div>
      {problem && <Alert tone="error">{problem}</Alert>}
      {busy && <p role="status">重新切段與建立索引中，文件多時需要一點時間…</p>}
      {done && <Alert tone="success">{done}</Alert>}
      <ApiErrorAlert error={error} />
      {confirming && (
        <ConfirmDialog title="改分段設定並重新建立索引" confirmLabel="儲存並重新建立索引" onConfirm={() => void save()} onCancel={() => setConfirming(false)}>
          這個知識庫已有 {kb.documents} 份文件，會依新的設定（每段 {size} 字、前後重疊 {overlap} 字）重新切段並建立索引。進行中查詢可能暫時找不到結果。
        </ConfirmDialog>
      )}
    </section>
  );
}

/** RAG 知識庫（原知識庫）：左邊 RAG 知識庫，右邊這個 RAG 知識庫的文件與加入文件（照 A08 的文件清單樣式）。 */
export function KnowledgePage() {
  const { llm } = useLlm();
  const kbs = useResource(() => llm!.knowledgeBases(), [llm]);
  const [selected, setSelected] = useState<number | null>(null);
  const docs = useResource(() => (selected ? llm!.documents(selected) : Promise.resolve([])), [llm, selected]);
  const [name, setName] = useState('');
  const [size, setSize] = useState(String(KB_CHUNK_DEFAULTS.chunk_size));
  const [overlap, setOverlap] = useState(String(KB_CHUNK_DEFAULTS.chunk_overlap));
  const [error, setError] = useState<unknown>(null);
  // 新增 RAG 知識庫：右側滑出面板，錯誤顯示在新增鈕旁
  const [adding, setAdding] = useState(false);
  const [createError, setCreateError] = useState<unknown>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const formId = useId();
  const [removing, setRemoving] = useState<KnowledgeBase | null>(null);
  const [uploadKey, setUploadKey] = useState(0);
  const newProblem = chunkProblem(Number(size), Number(overlap));

  function openAdd() {
    setName('');
    setSize(String(KB_CHUNK_DEFAULTS.chunk_size));
    setOverlap(String(KB_CHUNK_DEFAULTS.chunk_overlap));
    setCreateError(null);
    setAdding(true);
  }

  async function create(e: FormEvent) {
    e.preventDefault();
    setCreateError(null);
    if (newProblem) return;
    try {
      const kb = await llm!.createKb(name, '', { chunk_size: Number(size), chunk_overlap: Number(overlap) });
      setName('');
      setAdding(false);
      setNotice(`已新增 RAG 知識庫「${kb.name}」，可以開始加入文件。`);
      kbs.reload();
      setSelected(kb.id);
    } catch (err) {
      setCreateError(err);
    }
  }

  async function remove() {
    if (!removing) return;
    setError(null);
    try {
      await llm!.deleteKb(removing.id);
      if (selected === removing.id) setSelected(null);
      kbs.reload();
    } catch (err) {
      setError(err);
    } finally {
      setRemoving(null);
    }
  }

  const current = kbs.data?.find((k) => k.id === selected);

  return (
    <>
      <LlmHeader
        title="RAG 知識庫"
        subtitle="「Chat with Knowledge Base」會從這裡的文件找答案。加入文件後狀態變成「可使用」；「未完成」的文件請重新加入。"
        actions={
          <button type="button" className="btn btn--primary" onClick={openAdd}>
            新增 RAG 知識庫
          </button>
        }
      />
      <Toast message={notice} onClose={() => setNotice(null)} />
      <ApiErrorAlert error={kbs.error ?? error} />
      <div className="llm-two-col">
        <Card title="RAG 知識庫" flush>
          <div className="table-wrap">
            <table aria-label="RAG 知識庫">
              <thead>
                <tr>
                  <th>名稱</th>
                  <th>文件數</th>
                  <th>片段</th>
                  <th>操作</th>
                </tr>
              </thead>
              <tbody>
                {(kbs.data ?? []).map((k) => (
                  <tr key={k.id} aria-selected={k.id === selected} className={k.id === selected ? 'llm-row--selected' : undefined}>
                    <th scope="row">{k.name}</th>
                    <td>{k.documents}</td>
                    <td>{k.chunks}</td>
                    <td>
                      <div className="row-actions">
                        <button
                          type="button"
                          className="btn btn--small btn--secondary"
                          onClick={() => {
                            setSelected(k.id);
                            setUploadKey((n) => n + 1);
                          }}
                        >
                          管理文件
                        </button>
                        <button type="button" className="btn btn--small btn--danger" onClick={() => setRemoving(k)}>
                          刪除
                        </button>
                      </div>
                    </td>
                  </tr>
                ))}
                {kbs.data && kbs.data.length === 0 && (
                  <tr>
                    <td colSpan={4} className="llm-empty-row">
                      尚無 RAG 知識庫，按右上「新增 RAG 知識庫」建立。
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </Card>

        {selected && current ? (
          <Card title={`文件（${current.name}）`}>
            <ChunkSettings
              key={`${current.id}-${current.chunk_size}-${current.chunk_overlap}`}
              kb={current}
              onSaved={() => {
                docs.reload();
                kbs.reload();
              }}
            />
            <DocumentUpload
              key={uploadKey}
              llm={llm!}
              kbId={selected}
              onUploaded={() => {
                docs.reload();
                kbs.reload();
              }}
            />
            <ApiErrorAlert error={docs.error} />
            {docs.data && (
              <DocumentList
                llm={llm!}
                kbId={selected}
                docs={docs.data}
                onChanged={() => {
                  docs.reload();
                  kbs.reload();
                }}
              />
            )}
          </Card>
        ) : (
          <Card>
            <EmptyState icon="doc" title="選一個 RAG 知識庫" description="在左邊按「管理文件」，就能加入文件並查看每份文件的處理狀態。" />
          </Card>
        )}
      </div>
      <SlideOver
        open={adding}
        title="新增 RAG 知識庫"
        onClose={() => setAdding(false)}
        dirty={name.trim() !== ''}
        dirtyMessage="RAG 知識庫還沒新增。"
        footer={
          <div className="stack">
            {newProblem && <Alert tone="error">{newProblem}</Alert>}
            <ApiErrorAlert error={createError} />
            <button type="submit" form={formId} className="btn btn--primary llm-block-btn" disabled={!!newProblem}>
              新增 RAG 知識庫
            </button>
          </div>
        }
      >
        <form id={formId} aria-label="新增 RAG 知識庫" className="stack" onSubmit={create}>
          <div className="field">
            <label htmlFor="kb-name">RAG 知識庫名稱</label>
            <input id="kb-name" className="input" value={name} onChange={(e) => setName(e.target.value)} />
          </div>
          <ChunkFields idPrefix="kb-new-chunk" size={size} overlap={overlap} onSize={setSize} onOverlap={setOverlap} />
          <p id="kb-new-chunk-hint" className="text-muted">
            {CHUNK_HINT}
          </p>
        </form>
      </SlideOver>
      {removing && (
        <ConfirmDialog title="刪除 RAG 知識庫" confirmLabel="刪除 RAG 知識庫" onConfirm={() => void remove()} onCancel={() => setRemoving(null)}>
          「{removing.name}」裡的 {removing.documents} 份文件會一起刪除，無法復原。
        </ConfirmDialog>
      )}
    </>
  );
}
