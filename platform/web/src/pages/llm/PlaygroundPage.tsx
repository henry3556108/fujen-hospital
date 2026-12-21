import { useMemo, useRef, useState, type FormEvent } from 'react';
import { Link } from 'react-router-dom';
import { useResource } from '../../api/useResource';
import { useUnsavedChanges } from '../../components/unsaved';
import { taipeiParts } from '../../components/format';
import { Alert, ApiErrorAlert, Card, Icon, SegmentedTabs, SidePanel, SlideOver, SplitLayout, tabPanelId, usePaged } from '../../components/ui';
import { PARAM_FIELDS, externalHost, isRetryable, modelLabel, type ChatMessage, type GenerationParams, type KnowledgeBase, type LlmApi, type PromptTemplate } from './api';
import { LlmHeader } from './LlmLayout';
import { DocumentList, DocumentUpload, FileBadge, fmtDateTime } from './parts';
import { renderMarkdown } from './markdown';
import { useLlm } from './useLlm';
import { useStickToBottom } from './useStickToBottom';

type Mode = 'free' | 'kb';

interface Turn {
  key: number;
  role: 'user' | 'assistant';
  content: string;
  sources: ChatMessage['sources'];
  at: Date;
  seconds?: number;
  /** 回答達到「Max New Tokens」被截斷 */
  truncated?: boolean;
}

export const TRUNCATED_NOTICE = '回答因長度上限被截斷，可調高最大長度（「設定」裡的 Max New Tokens）。';

const MODES: { key: Mode; label: string }[] = [
  { key: 'free', label: 'Free Chat' },
  { key: 'kb', label: 'Chat with Knowledge Base' },
];

/** 同一份文件的同一段只列一次 */
export function uniqueSources(sources: ChatMessage['sources']): ChatMessage['sources'] {
  const seen = new Set<string>();
  return sources.filter((s) => {
    const k = `${s.document_id}:${s.chunk_index}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

/** System Prompt 與文字產生設定參數的資料：放在頁面層，關掉面板再打開，未儲存的修改還在，離開時也會提醒。 */
function useParamsDraft(llm: LlmApi | null) {
  const res = useResource(() => llm!.getParams(), [llm]);
  const [dirty, setDirty] = useState(false);
  const [savedAt, setSavedAt] = useState<Date | null>(null);
  const [saveError, setSaveError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  useUnsavedChanges(dirty, 'System Prompt 與文字產生設定參數還沒儲存。');
  const set = (key: keyof GenerationParams, value: string | number) => {
    if (!res.data) return;
    setSavedAt(null);
    setDirty(true);
    res.setData({ ...res.data, [key]: value });
  };
  async function save() {
    if (!res.data) return;
    setBusy(true);
    setSaveError(null);
    try {
      res.setData(await llm!.putParams(res.data));
      setSavedAt(new Date());
      setDirty(false);
    } catch (err) {
      setSaveError(err);
    } finally {
      setBusy(false);
    }
  }
  return { data: res.data, error: res.error, set, save, dirty, savedAt, saveError, busy };
}

type ParamsDraft = ReturnType<typeof useParamsDraft>;

/** 右側「System Prompt 與文字產生設定參數」：六個文字產生設定參數＋System Prompt＋儲存設定（設計稿 B14）。 */
function ParamsForm({ draft }: { draft: ParamsDraft }) {
  const { data, error, set, save, savedAt, saveError, busy } = draft;
  if (error) return <ApiErrorAlert error={error} />;
  if (!data) return <p role="status" className="loading">載入 System Prompt 與文字產生設定參數…</p>;
  return (
    <form
      aria-label="文字產生設定參數"
      className="llm-params"
      noValidate
      onSubmit={(e) => {
        e.preventDefault();
        void save();
      }}
    >
      <ApiErrorAlert error={saveError} />
      {savedAt && (
        <Alert tone="success">
          已儲存文字產生設定參數（{taipeiParts(savedAt).hour}:{taipeiParts(savedAt).minute}）
        </Alert>
      )}
      {PARAM_FIELDS.map((f) => (
        <div className="llm-params__row" key={f.key}>
          <div>
            <label htmlFor={`param-${f.key}`} className="llm-params__label">
              {f.label}
            </label>
            <p id={`param-${f.key}-hint`} className="llm-params__hint">
              {f.hint}
            </p>
          </div>
          <input
            id={`param-${f.key}`}
            className="input llm-params__input"
            type="number"
            min={f.min}
            max={f.max}
            step={f.step}
            value={data[f.key]}
            aria-describedby={`param-${f.key}-hint`}
            onChange={(e) => set(f.key, Number(e.target.value))}
          />
        </div>
      ))}
      <div className="llm-params__system">
        <label htmlFor="param-system" className="llm-params__label">
          System Prompt
        </label>
        <p id="param-system-hint" className="llm-params__hint">
          設定模型的角色與回答方式。發布內部服務時也會帶入這一組設定。
        </p>
        <textarea id="param-system" className="input" rows={4} aria-describedby="param-system-hint" value={data.system_prompt} onChange={(e) => set('system_prompt', e.target.value)} />
      </div>
      <button type="submit" className="btn btn--primary llm-block-btn" disabled={busy}>
        儲存設定
      </button>
    </form>
  );
}

/** 左側「Prompt Template」：個人／共用、搜尋與 tag，點一下套用（設計稿 B14）。 */
function PromptPicker({ prompts, value, onChange }: { prompts: PromptTemplate[]; value: number | null; onChange: (id: number | null) => void }) {
  const [scope, setScope] = useState<'personal' | 'public' | 'global'>('personal');
  const [q, setQ] = useState('');
  const [tag, setTag] = useState('');
  const inScope = prompts.filter((p) => p.visibility === scope);
  const tags = [...new Set(inScope.flatMap((p) => p.tags))];
  const shown = inScope.filter(
    (p) => (!tag || p.tags.includes(tag)) && (!q || p.title.includes(q) || p.content.includes(q) || p.tags.some((t) => t.includes(q))),
  );
  // 範本多時分頁，左欄不會比對話區長出一大截
  const { rows, pager } = usePaged(shown, { pageSize: 10, label: 'Prompt 清單分頁' });
  return (
    <Card
      title="Prompt Template"
      className="llm-chat__side"
      extra={
        <Link to="/llm/prompts" className="btn btn--small btn--secondary">
          ＋ 新增
        </Link>
      }
    >
      <SegmentedTabs
        label="Prompt 範圍"
        idPrefix="chat-prompt-scope"
        items={[
          { key: 'personal', label: '個人 Prompt' },
          { key: 'public', label: '公開 Prompt' },
          { key: 'global', label: '全系統公開' },
        ]}
        value={scope}
        onChange={(k) => {
          setScope(k);
          setTag('');
        }}
      />
      <div role="tabpanel" id={tabPanelId('chat-prompt-scope', scope)} aria-labelledby={`chat-prompt-scope-${scope}-tab`} className="llm-picker">
        <label htmlFor="chat-prompt-q" className="visually-hidden">
          搜尋 Prompt
        </label>
        <input id="chat-prompt-q" className="input" type="search" placeholder="搜尋標題、內容或 tag" value={q} onChange={(e) => setQ(e.target.value)} />
        {tags.length > 0 && (
          <div className="llm-tags" aria-label="依 tag 篩選" role="group">
            {tags.map((t) => (
              <button key={t} type="button" className="llm-tag" aria-pressed={tag === t} onClick={() => setTag(tag === t ? '' : t)}>
                {t}
              </button>
            ))}
          </div>
        )}
        {shown.length === 0 ? (
          <p className="text-muted">{inScope.length === 0 ? (scope === 'personal' ? '還沒有個人 Prompt。' : scope === 'global' ? '還沒有全系統公開的 Prompt。' : '還沒有公開 Prompt。') : '沒有符合的 Prompt。'}</p>
        ) : (
          <ul aria-label="Prompt 清單" className="llm-picker__list">
            {rows.map((p) => (
              <li key={p.id}>
                <button type="button" className="llm-picker__item" aria-pressed={value === p.id} title={p.content} onClick={() => onChange(value === p.id ? null : p.id)}>
                  <Icon name="chat" />
                  <span>{p.title}</span>
                </button>
              </li>
            ))}
          </ul>
        )}
        {pager}
      </div>
    </Card>
  );
}

/** 左側「RAG 知識庫」：選 RAG 知識庫、看文件與狀態、加入文件（設計稿 A08）。 */
function DocsPanel({ llm, kbs, kbId, onKb, reloadKbs }: { llm: LlmApi; kbs: KnowledgeBase[]; kbId: number | null; onKb: (id: number | null) => void; reloadKbs: () => void }) {
  const docs = useResource(() => (kbId ? llm.documents(kbId) : Promise.resolve([])), [llm, kbId]);
  const [adding, setAdding] = useState(false);
  // 外觀同 Card，但不用 aria-labelledby：標題「RAG 知識庫」只留給下拉選單當名稱（e2e 以「RAG 知識庫」找這個下拉）
  return (
    <div className="ui-card llm-chat__side">
      <div className="ui-card__head">
        <h2 className="ui-card__title">RAG 知識庫</h2>
        <div className="ui-card__extra">
          <button type="button" className="btn btn--small btn--secondary" disabled={kbId === null} onClick={() => setAdding(true)}>
            <Icon name="upload" /> 加入文件
          </button>
        </div>
      </div>
      <div className="ui-card__body">
      <div className="field">
        <label htmlFor="chat-kb" className="visually-hidden">
          RAG 知識庫
        </label>
        <select id="chat-kb" className="select" value={kbId ?? ''} onChange={(e) => onKb(e.target.value ? Number(e.target.value) : null)}>
          <option value="">請選擇 RAG 知識庫</option>
          {kbs.map((k) => (
            <option key={k.id} value={k.id}>
              {k.name}（{k.documents} 份文件）
            </option>
          ))}
        </select>
      </div>
      {kbs.length === 0 && (
        <p className="text-muted">
          還沒有 RAG 知識庫，請到 <Link to="/llm/docs">RAG 知識庫</Link> 建立。
        </p>
      )}
      <ApiErrorAlert error={docs.error} />
      {kbId !== null && docs.data && (
        <DocumentList
          llm={llm}
          kbId={kbId}
          docs={docs.data}
          onChanged={() => {
            docs.reload();
            reloadKbs();
          }}
        />
      )}
      <SlideOver open={adding && kbId !== null} title="加入文件" onClose={() => setAdding(false)}>
        {kbId !== null && (
          <DocumentUpload
            llm={llm}
            kbId={kbId}
            idPrefix="chat-kb"
            onUploaded={() => {
              docs.reload();
              reloadKbs();
            }}
          />
        )}
      </SlideOver>
      </div>
    </div>
  );
}

function SourceCards({ sources }: { sources: ChatMessage['sources'] }) {
  const list = uniqueSources(sources);
  if (list.length === 0) return null;
  return (
    <div className="llm-sources">
      <p className="llm-sources__title">參考來源：</p>
      <ul aria-label="參考來源" className="llm-sources__list">
        {list.map((s) => (
          <li key={`${s.document_id}:${s.chunk_index}`} className="llm-source" title={s.content || undefined}>
            <FileBadge name={s.filename} />
            <span className="llm-source__text">
              <span className="llm-source__name">
                {s.filename} · 段落 {s.chunk_index + 1}
              </span>
              {s.content && <span className="llm-source__excerpt">{s.content}</span>}
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}

export function PlaygroundPage() {
  const { llm } = useLlm();
  const kbs = useResource(() => llm!.knowledgeBases(), [llm]);
  const prompts = useResource(() => llm!.prompts(), [llm]);
  const available = useResource(() => llm!.availableModels(), [llm]);
  const params = useParamsDraft(llm);
  // 空字串＝預設對話模型；已載入的其他對話模型可以在標題列切換（換模型會開新對話）
  const [model, setModel] = useState('');
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [mode, setMode] = useState<Mode>('free');
  const [kbId, setKbId] = useState<number | null>(null);
  const [promptId, setPromptId] = useState<number | null>(null);
  const [sessionId, setSessionId] = useState<number | null>(null);
  const [turns, setTurns] = useState<Turn[]>([]);
  const [draft, setDraft] = useState('');
  const [pending, setPending] = useState<string | null>(null);
  const [failed, setFailed] = useState<{ message: string; error: unknown } | null>(null);
  const nextKey = useRef(1);
  const prompt = useMemo(() => (prompts.data ?? []).find((p) => p.id === promptId) ?? null, [prompts.data, promptId]);

  // 送出時一定捲到最新一則；回答進來時，使用者若已往上捲去看舊訊息就不拉回底部
  const log = useStickToBottom<HTMLOListElement>(`${turns.length}|${pending ?? ''}|${failed ? 'failed' : ''}`);

  function newConversation(nextMode: Mode, nextKb: number | null) {
    setMode(nextMode);
    setKbId(nextKb);
    setSessionId(null);
    setTurns([]);
    setFailed(null);
  }

  async function send(message: string) {
    if (!llm || !message.trim() || pending !== null) return;
    setFailed(null);
    setPending(message);
    log.follow();
    const asked = new Date();
    const started = performance.now();
    try {
      const reply = await llm.chat({ mode, message, kb_id: mode === 'kb' ? kbId : null, session_id: sessionId, prompt_id: promptId, model: model || null });
      const seconds = (performance.now() - started) / 1000;
      setSessionId(reply.session_id);
      setTurns((t) => [
        ...t,
        { key: nextKey.current++, role: 'user', content: message, sources: [], at: asked },
        { key: nextKey.current++, role: 'assistant', content: reply.message.content, sources: reply.message.sources, at: new Date(), seconds, truncated: !!reply.truncated || reply.finish_reason === 'length' },
      ]);
    } catch (error) {
      // 失敗的訊息留在畫面上，按「重試」重送；輸入框立刻可以再用
      setFailed({ message, error });
    } finally {
      setPending(null);
    }
  }

  function submit(e: FormEvent) {
    e.preventDefault();
    const message = draft.trim();
    if (!message) return;
    setDraft('');
    void send(message);
  }

  const needsKb = mode === 'kb' && kbId === null;
  const chosen = model || available.data?.default || '';
  const remoteHost = externalHost(available.data, chosen);
  // 「發布內部服務」帶入目前測試中的模型、RAG 知識庫與 Prompt Template（System Prompt 與參數由發布時自動帶入）
  const publishLink = (() => {
    const q = new URLSearchParams();
    if (model) q.set('model', model);
    if (mode === 'kb' && kbId !== null) q.set('kb', String(kbId));
    if (promptId !== null) q.set('prompt', String(promptId));
    const qs = q.toString();
    return `/llm/services${qs ? `?${qs}` : ''}`;
  })();

  const settings = settingsOpen ? (
    <div data-testid="chat-settings" id="chat-settings">
      <SidePanel title="System Prompt 與文字產生設定參數" onClose={() => setSettingsOpen(false)}>
        <p className="field__hint">模型的載入、量化與資源在「LLM 模型管理」分頁設定。</p>
        {remoteHost && (
          <Alert tone="info">外部服務的模型只使用 Temperature、Max New Tokens、Top P 與 System Prompt；Repetition Penalty、Length Penalty、Top K 不會送出，量化與 GPU 資源設定也不適用。</Alert>
        )}
        <ParamsForm draft={params} />
      </SidePanel>
    </div>
  ) : undefined;

  return (
    <>
      <LlmHeader
        title="LLM Playground"
        subtitle="選好 RAG 知識庫，再問需要查證的內容；不需要文件時用 Free Chat。"
        actions={
          <>
            {available.data && (
              <div className="llm-model-pick">
                <label htmlFor="chat-model">模型</label>
                <select
                  id="chat-model"
                  className="select"
                  value={model || available.data.default}
                  title="已載入的對話模型；換模型會開始新的對話"
                  onChange={(e) => {
                    setModel(e.target.value === available.data!.default ? '' : e.target.value);
                    newConversation(mode, kbId);
                  }}
                >
                  {available.data.models.map((m) => (
                    <option key={m} value={m}>
                      {modelLabel(available.data!, m)}
                    </option>
                  ))}
                </select>
              </div>
            )}
            <button type="button" className="btn btn--secondary" aria-expanded={settingsOpen} aria-controls="chat-settings" onClick={() => setSettingsOpen((o) => !o)}>
              <Icon name="gear" /> 設定
            </button>
            <Link to={publishLink} className="btn btn--secondary">
              發布內部服務
            </Link>
          </>
        }
      />
      <SplitLayout side={settings}>
        <SegmentedTabs label="Playground 模式" idPrefix="chat-mode" items={MODES} value={mode} onChange={(m) => newConversation(m, kbId)} />
        <div role="tabpanel" id={tabPanelId('chat-mode', mode)} aria-labelledby={`chat-mode-${mode}-tab`} className={mode === 'kb' ? 'llm-chat llm-chat--kb' : 'llm-chat'}>
          {mode === 'free' ? (
            <PromptPicker prompts={prompts.data ?? []} value={promptId} onChange={setPromptId} />
          ) : (
            // Chat with Knowledge Base 也能直接套用 Prompt Template（G4-04）：左欄上面選知識庫、下面選範本
            <div className="llm-chat__sidecol">
              {llm && <DocsPanel llm={llm} kbs={kbs.data ?? []} kbId={kbId} onKb={(id) => newConversation('kb', id)} reloadKbs={kbs.reload} />}
              <PromptPicker prompts={prompts.data ?? []} value={promptId} onChange={setPromptId} />
            </div>
          )}

          <section className="llm-chat__main" aria-labelledby="chat-title">
            <h2 id="chat-title" className="visually-hidden">
              對話
            </h2>
            <ApiErrorAlert error={kbs.error ?? prompts.error} />
            {remoteHost && (
              <Alert tone="warning" title="外部服務模型">
                {chosen} 是外部服務的模型：對話內容（含 System Prompt、Prompt Template 與 RAG 知識庫檢索到的段落）會送到 {remoteHost}，不在院內處理。請勿輸入病人個資。
              </Alert>
            )}
            {turns.length === 0 && pending === null && (
              <p className="chat-log__empty">
                {mode === 'kb' ? '先在左側選擇 RAG 知識庫（可以再選一個 Prompt Template 套用），再輸入想查證的內容。回答會附上參考來源。' : '輸入問題，或從左側選一個 Prompt Template 套用。'}
              </p>
            )}
            <ol ref={log.listRef} onScroll={log.onScroll} className="chat-log" aria-label="對話內容" aria-live="polite">
              {turns.map((t) => (
                <li key={t.key} className={`chat-log__turn chat-log__turn--${t.role}`} data-role={t.role}>
                  <span className="chat-log__avatar" aria-hidden="true">
                    <Icon name={t.role === 'user' ? 'user' : mode === 'kb' ? 'doc' : 'chat'} />
                  </span>
                  <div className="chat-log__body">
                    <div className="chat-log__bubble">
                      <span className="visually-hidden">{t.role === 'user' ? '你：' : '模型：'}</span>
                      {t.role === 'assistant' ? <div className="chat-log__md">{renderMarkdown(t.content)}</div> : <p>{t.content}</p>}
                      {t.role === 'assistant' && <SourceCards sources={t.sources} />}
                    </div>
                    {t.truncated && (
                      <p className="chat-log__truncated" role="note">
                        {TRUNCATED_NOTICE}
                      </p>
                    )}
                    <p className="chat-log__meta">
                      {fmtDateTime(t.at)}
                      {t.seconds !== undefined && ` · 回應時間 ${t.seconds.toFixed(1)} 秒`}
                    </p>
                  </div>
                </li>
              ))}
              {pending !== null && (
                <li className="chat-log__turn chat-log__turn--user" data-role="pending">
                  <span className="chat-log__avatar" aria-hidden="true">
                    <Icon name="user" />
                  </span>
                  <div className="chat-log__body">
                    <div className="chat-log__bubble">
                      <p>{pending}</p>
                    </div>
                    <p role="status" className="chat-log__meta">
                      模型回應中…
                    </p>
                  </div>
                </li>
              )}
            </ol>
            <div ref={log.endRef} />

            {failed && (
              <div className="stack llm-chat__failed" data-testid="chat-failed">
                <Alert tone="error" title={isRetryable(failed.error) ? '模型沒有回應' : '送出失敗'}>
                  {failed.error instanceof Error ? failed.error.message : String(failed.error)}
                  {isRetryable(failed.error) && '。你的訊息還沒送出，可以直接重試。'}
                </Alert>
                <div className="row-actions">
                  <button type="button" className="btn btn--primary" onClick={() => void send(failed.message)}>
                    重試
                  </button>
                  <button type="button" className="btn btn--secondary" onClick={() => setFailed(null)}>
                    取消
                  </button>
                </div>
              </div>
            )}

            <form aria-label="送出訊息" className="llm-composer" onSubmit={submit}>
              {needsKb && <Alert tone="info">請先選擇 RAG 知識庫。</Alert>}
              {prompt && (
                <p className="llm-composer__prompt">
                  使用 Prompt：<strong>{prompt.title}</strong>
                  <button type="button" className="btn btn--ghost btn--small" onClick={() => setPromptId(null)}>
                    不使用 Prompt
                  </button>
                </p>
              )}
              <div className="llm-composer__row">
                <label htmlFor="chat-input" className="visually-hidden">
                  訊息
                </label>
                <textarea
                  id="chat-input"
                  className="input"
                  rows={2}
                  placeholder={mode === 'kb' ? '輸入想查證的內容…' : '輸入問題，或從左側選擇 Prompt…'}
                  aria-describedby="chat-input-hint"
                  value={draft}
                  onChange={(e) => setDraft(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                      e.preventDefault();
                      e.currentTarget.form?.requestSubmit();
                    }
                  }}
                  disabled={pending !== null}
                />
                <button type="submit" className="btn btn--primary llm-composer__send" aria-label="送出" disabled={pending !== null || needsKb || !draft.trim()}>
                  <Icon name="arrow" />
                </button>
              </div>
              <div className="llm-composer__foot">
                <p id="chat-input-hint" className="field__hint">
                  Enter 送出，Shift + Enter 換行。
                </p>
                <button type="button" className="btn btn--ghost btn--small" onClick={() => newConversation(mode, kbId)} disabled={pending !== null}>
                  開新對話
                </button>
              </div>
            </form>
          </section>
        </div>
      </SplitLayout>
    </>
  );
}
