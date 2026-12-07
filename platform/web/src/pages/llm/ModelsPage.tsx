import { useEffect, useState, type ChangeEvent } from 'react';
import { useResource } from '../../api/useResource';
import { useMe } from '../../auth/SessionContext';
import { Alert, ApiErrorAlert, Badge, Card, ConfirmDialog, EmptyState, SegmentedTabs, SidePanel, SplitLayout, tabPanelId, type BadgeTone } from '../../components/ui';
import { gpuOptionLabel, type CatalogModel, type DefaultModelSetting, type Download, type ExternalModel, type ExternalModelIn, type LoadConfig, type ModelInspection, type ModelProposal } from './api';
import { LlmHeader } from './LlmLayout';
import { fmtDateTime } from './parts';
import { useLlm } from './useLlm';

const STATUS: Record<Download['status'], string> = {
  pending: '待審核', approved: '已核准', rejected: '已駁回', downloading: '下載中', completed: '完成', failed: '失敗',
};

const STATUS_TONE: Record<Download['status'], BadgeTone> = {
  pending: 'warning', approved: 'info', rejected: 'neutral', downloading: 'info', completed: 'success', failed: 'error',
};

type Tab = 'catalog' | 'downloads' | 'load' | 'external';

function megabytes(bytes: number) {
  return `${(bytes / 1024 / 1024).toFixed(0)} MB`;
}

export function downloadStatus(d: Download) {
  const label = STATUS[d.status] ?? d.status;
  if (d.status === 'downloading' && d.progress) {
    const { done, total } = d.progress;
    return total ? `${label} ${Math.floor((done / total) * 100)}%（${megabytes(done)} / ${megabytes(total)}）` : `${label} ${megabytes(done)}`;
  }
  return `${label}${d.mode === 'offline' ? '（離線預載）' : ''}`;
}

/** 白名單模型在清單上的狀態徽章（設計稿 B13：已下載、申請中、可申請） */
export function modelState(m: CatalogModel, downloads: Download[]): { label: string; tone: BadgeTone } {
  const mine = downloads.filter((d) => d.name === m.name);
  const active = mine.find((d) => d.status === 'downloading');
  if (m.loaded) return { label: '已載入', tone: 'success' };
  if (m.installed) return { label: '已下載', tone: 'info' };
  if (active) return { label: downloadStatus(active), tone: 'info' };
  if (mine.some((d) => d.status === 'approved')) return { label: '已核准，待下載', tone: 'info' };
  if (mine.some((d) => d.status === 'pending')) return { label: '申請中', tone: 'warning' };
  return { label: '可申請', tone: 'neutral' };
}

function RuntimeStatus({ name, version }: { name: string; version: number }) {
  const { llm } = useLlm();
  const { data } = useResource(() => llm!.modelRuntime(name), [llm, name, version]);
  const rt = data?.runtime;
  if (!rt) return null;
  const parts = [
    `量化 ${rt.quantization_level ?? rt.quantization ?? '—'}`,
    `CPU 執行緒 ${rt.num_thread ?? '—'}`,
    rt.processor === 'gpu' ? '在 GPU 上執行' : rt.processor === 'cpu' ? '在 CPU 上執行' : '未在執行',
  ];
  if (rt.vram_bytes) parts.push(`顯示記憶體 ${megabytes(rt.vram_bytes)}`);
  if (rt.memory_bytes) parts.push(`佔用記憶體 ${(rt.memory_bytes / 1024 ** 3).toFixed(1)} GB（上限 ${data?.config.memory_gb ?? '—'} GB）`);
  return <p className="text-muted" aria-label={`${name} 執行狀態`}>模型服務回報：{parts.join('、')}</p>;
}

function Radios<V extends string>({ name, legend, value, options, onChange, hint }: { name: string; legend: string; value: V; options: { value: V; label: string; disabled?: boolean; note?: string }[]; onChange: (v: V) => void; hint?: string }) {
  return (
    <fieldset className="llm-radios">
      <legend>{legend}</legend>
      <div className="llm-radios__opts">
        {options.map((o) => (
          <label key={o.value} className="llm-radios__opt">
            <input type="radio" name={name} value={o.value} checked={value === o.value} disabled={o.disabled} onChange={() => onChange(o.value)} />
            {o.label}
            {o.note && <span className="llm-cell-note">{o.note}</span>}
          </label>
        ))}
      </div>
      {hint && <p className="field__hint">{hint}</p>}
    </fieldset>
  );
}

/** 右側「載入設定」表單：量化、CPU、記憶體、GPU 類型與張數；已載入時「套用並重新載入」（設計稿 B13）。 */
function LoadConfigForm({ model, onChange }: { model: CatalogModel; onChange: () => void }) {
  const { llm } = useLlm();
  const { data, error, setData } = useResource(() => llm!.getLoadConfig(model.name), [llm, model.name]);
  const gpus = useResource(() => llm!.gpuOptions(), [llm]);
  const [message, setMessage] = useState<{ tone: 'success' | 'error'; text: unknown } | null>(null);
  const [version, setVersion] = useState(0);
  const [busy, setBusy] = useState(false);
  if (error) return <ApiErrorAlert error={error} />;
  if (!data) return <p role="status" className="loading">載入設定…</p>;
  const set = <K extends keyof LoadConfig>(k: K, v: LoadConfig[K]) => setData({ ...data, [k]: v });
  const id = (k: string) => `load-${model.name}-${k}`;
  async function run(work: () => Promise<unknown>, done: string) {
    setBusy(true);
    try {
      await work();
      setMessage({ tone: 'success', text: done });
      onChange();
    } catch (e) {
      setMessage({ tone: 'error', text: e });
    } finally {
      setBusy(false);
      setVersion((v) => v + 1);
    }
  }
  return (
    <form
      aria-label={`${model.name} 載入設定`}
      className="llm-load-form"
      onSubmit={(e) => {
        e.preventDefault();
        void run(() => llm!.putLoadConfig(model.name, data), '已儲存載入設定');
      }}
    >
      {message?.tone === 'success' && <Alert tone="success">{String(message.text)}</Alert>}
      {message?.tone === 'error' && <ApiErrorAlert error={message.text} />}
      <div className="llm-load-form__row">
        <label htmlFor={id('name')}>模型名稱</label>
        <input id={id('name')} className="input" value={model.name} readOnly />
      </div>
      <Radios
        name={id('q')}
        legend="量化設定"
        value={data.quantization}
        onChange={(v) => set('quantization', v)}
        options={[
          { value: 'none', label: '不量化' },
          { value: '4bit', label: '4-bit' },
          { value: '8bit', label: '8-bit' },
        ]}
      />
      <div className="llm-load-form__row">
        <label htmlFor={id('cpu')}>CPU 核心數</label>
        <input id={id('cpu')} className="input" type="number" min={1} value={data.cpu} onChange={(e) => set('cpu', Number(e.target.value))} />
      </div>
      <div className="llm-load-form__row">
        <label htmlFor={id('mem')}>記憶體（GB）</label>
        <input id={id('mem')} className="input" type="number" min={1} value={data.memory_gb} aria-describedby={id('mem-hint')} onChange={(e) => set('memory_gb', Number(e.target.value))} />
      </div>
      <p id={id('mem-hint')} className="field__hint">模型佔用記憶體的上限：模型檔或載入後的實際佔用超過時不載入。</p>
      <ApiErrorAlert error={gpus.error} />
      <Radios
        name={id('gpu')}
        legend="GPU 類型"
        value={data.gpu_type}
        onChange={(v) => setData({ ...data, gpu_type: v, gpu_count: v === 'cpu' ? 0 : Math.max(1, data.gpu_count) })}
        hint="GPU 類型是「GPU／CPU 伺服器管理 › GPU 群組」管理的群組與 GPU 型號。"
        options={(gpus.data ?? []).map((o) => ({ value: o.value, label: gpuOptionLabel(o), disabled: !o.available, note: o.available ? undefined : o.reason }))}
      />
      <div className="llm-load-form__row">
        <label htmlFor={id('count')}>GPU 張數</label>
        <input id={id('count')} className="input" type="number" min={0} max={(gpus.data ?? []).find((o) => o.value === data.gpu_type)?.gpu_count} value={data.gpu_count} onChange={(e) => set('gpu_count', Number(e.target.value))} />
      </div>
      {model.loaded ? (
        <>
          <button
            type="button"
            className="btn btn--primary llm-block-btn"
            disabled={busy}
            onClick={() => void run(() => llm!.putLoadConfig(model.name, data).then(() => llm!.loadModel(model.name)), '已依新設定重新載入')}
          >
            {busy ? '處理中…' : '套用並重新載入'}
          </button>
          <div className="llm-btn-pair">
            <button type="submit" className="btn btn--secondary" disabled={busy}>
              儲存載入設定
            </button>
            <button type="button" className="btn btn--secondary" disabled={busy} onClick={() => void run(() => llm!.unloadModel(model.name), '已卸載')}>
              卸載
            </button>
          </div>
        </>
      ) : (
        <>
          <button
            type="button"
            className="btn btn--primary llm-block-btn"
            disabled={busy}
            onClick={() => void run(() => llm!.putLoadConfig(model.name, data).then(() => llm!.loadModel(model.name)), '已載入')}
          >
            {busy ? '處理中…' : '載入'}
          </button>
          <button type="submit" className="btn btn--secondary llm-block-btn" disabled={busy}>
            儲存載入設定
          </button>
        </>
      )}
      <p className="field__hint">修改資源後要重新載入才會生效。</p>
      {model.loaded && <RuntimeStatus name={model.name} version={version} />}
    </form>
  );
}

function LoadPanel({ model, onClose, onChange }: { model: CatalogModel; onClose: () => void; onChange: () => void }) {
  return (
    <SidePanel title="載入設定" onClose={onClose}>
      <section aria-label={`${model.name} 資源設定`} className="stack">
        {model.loaded ? (
          <Alert tone="success" title="已載入">
            {model.name} 目前已載入，可開始使用。
          </Alert>
        ) : (
          <Alert tone="info" title="已下載，尚未載入">
            確認下面的設定後按「載入」。
          </Alert>
        )}
        <LoadConfigForm model={model} onChange={onChange} />
      </section>
    </SidePanel>
  );
}

/** 右側「新增模型」（限管理者）：輸入 Hugging Face 模型名稱與 Token，系統查出版本與內容後加入白名單。 */
function AddModelPanel({ onClose, onAdded }: { onClose: () => void; onAdded: (name: string) => void }) {
  const { llm } = useLlm();
  const [repo, setRepo] = useState('');
  const [token, setToken] = useState('');
  const [patterns, setPatterns] = useState('');
  const [seen, setSeen] = useState<ModelInspection | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const files = patterns.split(/[,，\s]+/).filter(Boolean);
  const name = repo.trim().split('/').pop() ?? '';
  // 改了內容就要重新檢查，才不會把舊的查詢結果加進白名單
  const edit = (set: (v: string) => void) => (e: ChangeEvent<HTMLInputElement>) => {
    set(e.target.value);
    setSeen(null);
  };
  async function run(work: () => Promise<void>) {
    setBusy(true);
    setError(null);
    try {
      await work();
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
    }
  }
  return (
    <SidePanel title="新增模型" onClose={onClose}>
      <form
        aria-label="新增模型"
        className="stack"
        onSubmit={(e) => {
          e.preventDefault();
          void run(async () => setSeen(await llm!.inspectModel(repo.trim(), token, files)));
        }}
      >
        <div className="field">
          <label htmlFor="add-model-repo">Hugging Face 模型名稱</label>
          <input id="add-model-repo" className="input" required pattern="[^\s/]+/[^\s/]+" title="格式：組織/模型" placeholder="例如 ggml-org/gemma-3-4b-it-GGUF" value={repo} onChange={edit(setRepo)} />
        </div>
        <div className="field">
          <label htmlFor="add-model-token">Token（選填）</label>
          <input id="add-model-token" className="input" type="password" autoComplete="off" placeholder="需要授權的模型才要填，不會被儲存" value={token} onChange={edit(setToken)} />
        </div>
        <div className="field">
          <label htmlFor="add-model-files">只下載這些檔案（選填）</label>
          <input id="add-model-files" className="input" placeholder="例如 *Q4_K_M.gguf" value={patterns} onChange={edit(setPatterns)} />
          <p className="field__hint">不填就下載整個模型。多個條件用空白或逗號分開。</p>
        </div>
        <button type="submit" className="btn btn--secondary llm-block-btn" disabled={busy}>
          檢查模型
        </button>
      </form>
      <ApiErrorAlert error={error} />
      {seen && (
        <section aria-label="檢查結果" className="stack">
          <Alert tone="success" title="檢查完成">
            {name}：版本 {seen.commit.slice(0, 8)}，{seen.files.length} 個檔案，共 {megabytes(seen.total_bytes)}
            {seen.gated ? '，下載時需要 Token' : ''}
            {seen.has_remote_code ? '，夾帶程式碼，需另外核准才能載入' : ''}。
          </Alert>
          {!seen.files.some((f) => f.toLowerCase().endsWith('.gguf')) && (
            <Alert tone="warning">這個模型沒有 GGUF 檔案，下載後可能無法載入。</Alert>
          )}
          <button
            type="button"
            className="btn btn--primary llm-block-btn"
            disabled={busy}
            onClick={() => void run(async () => {
              await llm!.addModel(name, seen, files);
              onAdded(name);
            })}
          >
            加入白名單
          </button>
        </section>
      )}
    </SidePanel>
  );
}

const PROPOSAL_STATUS: Record<ModelProposal['status'], { label: string; tone: BadgeTone }> = {
  pending: { label: '待審核', tone: 'warning' },
  approved: { label: '已核准，已加入可用模型', tone: 'success' },
  rejected: { label: '已駁回', tone: 'neutral' },
};

/**
 * 右側「新增模型」（一般使用者，招標八-1）：自行輸入 Hugging Face 模型名稱與 Token 送出申請。
 * 平台用 Token 查出版本與內容後交管理者審核；核准後模型出現在「可用模型」，申請人按「下載」。Token 不會被儲存或顯示。
 */
function ProposeModelPanel({ onClose, onSent }: { onClose: () => void; onSent: (p: ModelProposal) => void }) {
  const { llm } = useLlm();
  const [repo, setRepo] = useState('');
  const [token, setToken] = useState('');
  const [patterns, setPatterns] = useState('');
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const files = patterns.split(/[,，\s]+/).filter(Boolean);
  return (
    <SidePanel title="新增模型" onClose={onClose}>
      <form
        aria-label="申請新增模型"
        className="stack"
        onSubmit={(e) => {
          e.preventDefault();
          setBusy(true);
          setError(null);
          llm!
            .proposeModel(repo.trim(), token, files, note.trim())
            .then((p) => {
              setToken('');
              onSent(p);
            })
            .catch(setError)
            .finally(() => setBusy(false));
        }}
      >
        <p className="text-muted">輸入 Hugging Face 上的模型名稱送出申請；系統會先查出版本與檔案，由管理者核准後加入「可用模型」，你再按「下載」。</p>
        <div className="field">
          <label htmlFor="propose-model-repo">Hugging Face 模型名稱</label>
          <input id="propose-model-repo" className="input" required pattern="[^\s/]+/[^\s/]+" title="格式：組織/模型" placeholder="例如 ggml-org/gemma-3-4b-it-GGUF" value={repo} onChange={(e) => setRepo(e.target.value)} />
        </div>
        <div className="field">
          <label htmlFor="propose-model-token">Token（選填）</label>
          <input id="propose-model-token" className="input" type="password" autoComplete="off" placeholder="需要授權的模型才要填，不會被儲存" value={token} onChange={(e) => setToken(e.target.value)} />
          <p className="field__hint">只用來向 Hugging Face 確認你有權限下載；核准後按「下載」時要再填一次。</p>
        </div>
        <div className="field">
          <label htmlFor="propose-model-files">只下載這些檔案（選填）</label>
          <input id="propose-model-files" className="input" placeholder="例如 *Q4_K_M.gguf" value={patterns} onChange={(e) => setPatterns(e.target.value)} />
          <p className="field__hint">不填就下載整個模型。多個條件用空白或逗號分開。</p>
        </div>
        <div className="field">
          <label htmlFor="propose-model-note">用途說明（選填）</label>
          <input id="propose-model-note" className="input" maxLength={512} placeholder="例如 門診衛教問答" value={note} onChange={(e) => setNote(e.target.value)} />
        </div>
        <button type="submit" className="btn btn--primary llm-block-btn" disabled={busy}>
          送出申請
        </button>
      </form>
      <ApiErrorAlert error={error} />
    </SidePanel>
  );
}

const EXTERNAL_WARNING = '外部模型的對話內容（含 System Prompt、Prompt Template 與 RAG 知識庫檢索到的段落）會送到外部服務，不在院內處理。請勿送出病人個資。';

/**
 * 右側「登錄外部模型」／「編輯外部模型」（限管理者，招標八-1）：OpenAI 相容 API 的服務網址、模型名稱、API Key。
 * API Key 存進平台後不會再顯示；編輯時留白＝不變。
 */
function ExternalModelPanel({ editing, onClose, onSaved }: { editing: ExternalModel | null; onClose: () => void; onSaved: (m: ExternalModel) => void }) {
  const { llm } = useLlm();
  const [form, setForm] = useState({
    name: editing?.name ?? '', base_url: editing?.base_url ?? '', remote_model: editing?.remote_model ?? '',
    api_key: '', note: editing?.note ?? '', enabled: editing?.enabled ?? false, clear: false,
  });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const field = (k: 'name' | 'base_url' | 'remote_model' | 'api_key' | 'note') => (e: ChangeEvent<HTMLInputElement>) => setForm({ ...form, [k]: e.target.value });
  return (
    <SidePanel title={editing ? '編輯外部模型' : '登錄外部模型'} onClose={onClose}>
      <form
        aria-label={editing ? '編輯外部模型' : '登錄外部模型'}
        className="stack"
        noValidate
        onSubmit={(e) => {
          e.preventDefault();
          setBusy(true);
          setError(null);
          const body: ExternalModelIn = { base_url: form.base_url.trim(), remote_model: form.remote_model.trim(), note: form.note, enabled: form.enabled };
          if (form.api_key) body.api_key = form.api_key;
          const work = editing ? llm!.updateExternal(editing.name, { ...body, clear_api_key: form.clear }) : llm!.createExternal({ ...body, name: form.name.trim() });
          work
            .then((m) => {
              setForm((f) => ({ ...f, api_key: '' }));
              onSaved(m);
            })
            .catch(setError)
            .finally(() => setBusy(false));
        }}
      >
        <Alert tone="warning" title="資料會送到外部服務">
          {EXTERNAL_WARNING}
        </Alert>
        <div className="field">
          <label htmlFor="ext-name">名稱（平台上顯示）</label>
          <input id="ext-name" className="input" required disabled={!!editing} placeholder="例如 openai-gpt-4o-mini" value={form.name} onChange={field('name')} />
        </div>
        <div className="field">
          <label htmlFor="ext-url">服務網址（OpenAI 相容 API）</label>
          <input id="ext-url" className="input" required placeholder="例如 https://api.openai.com/v1" value={form.base_url} onChange={field('base_url')} />
          <p className="field__hint">平台會呼叫「服務網址/chat/completions」。</p>
        </div>
        <div className="field">
          <label htmlFor="ext-remote">模型名稱（外部服務上的）</label>
          <input id="ext-remote" className="input" required placeholder="例如 gpt-4o-mini" value={form.remote_model} onChange={field('remote_model')} />
        </div>
        <div className="field">
          <label htmlFor="ext-key">API Key{editing ? '（留白＝不變）' : '（選填）'}</label>
          <input id="ext-key" className="input" type="password" autoComplete="off" placeholder={editing?.has_api_key ? '已設定，不會顯示' : '加密儲存，不會再顯示'} value={form.api_key} onChange={field('api_key')} />
          {editing?.has_api_key && (
            <label className="llm-radios__opt">
              <input type="checkbox" checked={form.clear} onChange={(e) => setForm({ ...form, clear: e.target.checked })} />
              清除已設定的 API Key
            </label>
          )}
        </div>
        <div className="field">
          <label htmlFor="ext-note">說明（選填）</label>
          <input id="ext-note" className="input" maxLength={512} value={form.note} onChange={field('note')} />
        </div>
        <label className="llm-radios__opt">
          <input type="checkbox" checked={form.enabled} onChange={(e) => setForm({ ...form, enabled: e.target.checked })} />
          啟用（LLM Playground 與內部服務可以選用）
        </label>
        <p className="field__hint">外部模型不需下載與載入；量化、CPU、記憶體、GPU 設定不適用。Repetition Penalty、Length Penalty、Top K 不會送出。</p>
        <button type="submit" className="btn btn--primary llm-block-btn" disabled={busy}>
          {editing ? '儲存' : '登錄外部模型'}
        </button>
      </form>
      <ApiErrorAlert error={error} />
    </SidePanel>
  );
}

/** 「外部模型」分頁：OpenAI 相容 API 的模型清單。一般使用者唯讀；管理者可登錄、編輯、啟用／停用、測試連線、刪除。 */
function ExternalModelsTab({ admin, list, onEdit, onAdd, onChanged }: { admin: boolean; list: ExternalModel[] | null; onEdit: (m: ExternalModel) => void; onAdd: () => void; onChanged: () => void }) {
  const { llm } = useLlm();
  const [message, setMessage] = useState<{ tone: 'success' | 'warning'; text: string } | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [removing, setRemoving] = useState<string | null>(null);
  async function act(work: () => Promise<unknown>) {
    setError(null);
    setMessage(null);
    try {
      await work();
      onChanged();
    } catch (e) {
      setError(e);
    }
  }
  return (
    <>
      <p className="text-muted">
        除了 Hugging Face 與離線預載的開源模型，平台也可以接 OpenAI 等外部服務的模型（OpenAI 相容 API）。外部模型由管理者登錄，預設不啟用；啟用後在「LLM Playground」與「內部服務」的模型清單出現，名稱後面標示「外部服務」。
      </p>
      <Alert tone="warning">{EXTERNAL_WARNING}</Alert>
      {admin && (
        <div className="row-actions">
          <button type="button" className="btn btn--primary" onClick={onAdd}>
            登錄外部模型
          </button>
        </div>
      )}
      {message && <Alert tone={message.tone}>{message.text}</Alert>}
      <ApiErrorAlert error={error} />
      <Card flush>
        <div className="table-wrap">
          <table aria-label="外部模型">
            <thead>
              <tr>
                <th>名稱</th>
                <th>服務網址與模型</th>
                <th>API Key</th>
                <th>狀態</th>
                {admin && <th>操作</th>}
              </tr>
            </thead>
            <tbody>
              {(list ?? []).map((m) => (
                <tr key={m.name}>
                  <th scope="row">{m.name}</th>
                  <td>
                    {m.base_url}
                    <span className="llm-cell-note">模型 {m.remote_model}{m.note ? `・${m.note}` : ''}</span>
                  </td>
                  <td>{m.has_api_key ? '已設定（不顯示）' : '未設定'}</td>
                  <td>
                    <Badge tone={m.enabled ? 'success' : 'neutral'}>{m.enabled ? '啟用' : '停用'}</Badge>
                  </td>
                  {admin && (
                    <td>
                      <div className="row-actions">
                        <button type="button" className="btn btn--small btn--secondary" onClick={() => onEdit(m)}>
                          編輯
                        </button>
                        <button type="button" className="btn btn--small btn--secondary" onClick={() => void act(() => llm!.updateExternal(m.name, { enabled: !m.enabled }))}>
                          {m.enabled ? '停用' : '啟用'}
                        </button>
                        <button
                          type="button"
                          className="btn btn--small btn--secondary"
                          onClick={() =>
                            void act(async () => {
                              const r = await llm!.testExternal(m.name);
                              setMessage({ tone: r.ok && r.listed ? 'success' : 'warning', text: `${m.name}：${r.message}` });
                            })
                          }
                        >
                          測試連線
                        </button>
                        <button type="button" className="btn btn--small btn--danger" onClick={() => setRemoving(m.name)}>
                          刪除
                        </button>
                      </div>
                    </td>
                  )}
                </tr>
              ))}
              {list && list.length === 0 && (
                <tr>
                  <td colSpan={admin ? 5 : 4} className="llm-empty-row">
                    還沒有登錄外部模型。
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </Card>
      {removing && (
        <ConfirmDialog
          title="刪除外部模型"
          confirmLabel="刪除"
          onConfirm={() => {
            const name = removing;
            setRemoving(null);
            void act(() => llm!.deleteExternal(name));
          }}
          onCancel={() => setRemoving(null)}
        >
          刪除外部模型「{removing}」？已儲存的 API Key 會一起刪除。
        </ConfirmDialog>
      )}
    </>
  );
}

/** 管理者指定 Playground、Prompt Template、發布服務預設選的模型（只能選目前可用的模型）。 */
export function DefaultModelCard() {
  const { llm } = useLlm();
  const setting = useResource(() => llm!.defaultModel(), [llm]);
  const [choice, setChoice] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [saved, setSaved] = useState('');
  const data = setting.data;
  const current = choice || data?.configured || data?.effective || '';

  async function apply(work: () => Promise<DefaultModelSetting>, message: (d: DefaultModelSetting) => string) {
    setBusy(true);
    setError(null);
    setSaved('');
    try {
      const d = await work();
      setChoice('');
      setSaved(message(d));
      setting.reload();
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card title="預設模型">
      <div className="stack">
        <p className="text-muted">Playground、Prompt Template 與發布的內部服務沒有指定模型時，預設使用這個模型。只能選已載入（或已啟用的外部）模型；之後被卸載時自動改回部署設定的預設模型。</p>
        <ApiErrorAlert error={setting.error ?? error} />
        {data && (
          <>
            {data.configured && !data.available && (
              <Alert tone="warning">設定的預設模型 {data.configured} 目前沒有載入，暫時改用 {data.effective}。</Alert>
            )}
            <div className="llm-inline-form">
              <div className="field">
                <label htmlFor="llm-default-model">各頁面預設使用的模型</label>
                <select id="llm-default-model" className="input" value={current} onChange={(e) => setChoice(e.target.value)}>
                  {data.models.map((m) => (
                    <option key={m} value={m}>
                      {m}
                    </option>
                  ))}
                </select>
              </div>
              <button
                type="button"
                className="btn btn--primary"
                disabled={busy || !current || current === data.configured}
                onClick={() => void apply(() => llm!.setDefaultModel(current), (d) => `已將預設模型設為 ${d.configured}。`)}
              >
                設為預設模型
              </button>
              <button
                type="button"
                className="btn btn--secondary"
                disabled={busy || !data.configured}
                onClick={() => void apply(() => llm!.clearDefaultModel(), (d) => `已清除設定，改用部署設定的預設模型 ${d.effective ?? ''}。`)}
              >
                清除設定
              </button>
            </div>
            <p className="text-muted">
              目前各頁面預設：{data.effective ?? '（沒有可用的模型）'}
              {data.configured ? `（${data.updated_by} 於 ${fmtDateTime(data.updated_at)} 設定）` : '（未設定，沿用部署設定）'}
            </p>
          </>
        )}
        {saved && <Alert tone="success">{saved}</Alert>}
      </div>
    </Card>
  );
}

export function ModelsPage() {
  const me = useMe();
  const { llm } = useLlm();
  const catalog = useResource(() => llm!.catalog(), [llm]);
  const downloads = useResource(() => llm!.downloads(), [llm]);
  const proposals = useResource(() => llm!.proposals(), [llm]);
  const externals = useResource(() => llm!.externalModels(), [llm]);
  // undefined＝沒有開；null＝登錄新的
  const [externalEdit, setExternalEdit] = useState<ExternalModel | null | undefined>(undefined);
  const [tab, setTab] = useState<Tab>('catalog');
  const [q, setQ] = useState('');
  const [recordsOf, setRecordsOf] = useState('');
  // undefined＝還沒選，自動開第一個已載入（或已下載）的模型
  const [selected, setSelected] = useState<string | null | undefined>(undefined);
  const [removing, setRemoving] = useState<string | null>(null);
  const [unlisting, setUnlisting] = useState<string | null>(null);
  const [unlistNote, setUnlistNote] = useState<{ tone: 'success' | 'warning'; text: string } | null>(null);
  const [adding, setAdding] = useState(false);
  const [added, setAdded] = useState('');
  const [proposed, setProposed] = useState('');
  const [token, setToken] = useState('');
  const [error, setError] = useState<unknown>(null);
  const reload = () => {
    catalog.reload();
    downloads.reload();
    proposals.reload();
    externals.reload();
  };
  async function act(work: () => Promise<unknown>) {
    setError(null);
    try {
      await work();
      reload();
    } catch (e) {
      setError(e);
    }
  }
  const list = downloads.data ?? [];
  const models = catalog.data ?? [];
  const running = list.filter((d) => d.status === 'downloading');
  // 大檔在背景下載：有下載中的項目就每 3 秒更新進度
  useEffect(() => {
    if (running.length === 0) return;
    const timer = window.setInterval(reload, 3000);
    return () => window.clearInterval(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [running.length]);

  const auto = models.find((m) => m.loaded) ?? models.find((m) => m.installed);
  const openName = selected === undefined ? auto?.name : selected;
  const open = models.find((m) => m.name === openName && m.installed) ?? null;
  const shown = models.filter((m) => !q || m.name.toLowerCase().includes(q.toLowerCase()) || m.repo.toLowerCase().includes(q.toLowerCase()));
  const records = list.filter((d) => !recordsOf || d.name === recordsOf);
  const installed = models.filter((m) => m.installed);

  const showRecords = (name: string) => {
    setRecordsOf(name);
    setTab('downloads');
  };

  return (
    <>
      <LlmHeader
        title="LLM 模型管理"
        subtitle="管理可用的大型語言模型，申請下載並設定載入參數。下載前需管理者核准。"
        actions={
          <button type="button" className="btn btn--primary" onClick={() => setAdding(true)}>
            新增模型
          </button>
        }
      />
      <div className="llm-stretch">
        <SplitLayout
          side={
            externalEdit !== undefined && me.account_type === 'admin' ? (
              <ExternalModelPanel
                key={externalEdit?.name ?? 'new'}
                editing={externalEdit}
                onClose={() => setExternalEdit(undefined)}
                onSaved={() => {
                  setExternalEdit(undefined);
                  externals.reload();
                }}
              />
            ) : adding && me.account_type !== 'admin' ? (
              <ProposeModelPanel
                onClose={() => setAdding(false)}
                onSent={(p) => {
                  setAdding(false);
                  setProposed(p.name);
                  reload();
                }}
              />
            ) : adding ? (
              <AddModelPanel
                onClose={() => setAdding(false)}
                onAdded={(name) => {
                  setAdding(false);
                  setAdded(name);
                  setTab('catalog');
                  reload();
                }}
              />
            ) : open ? (
              <LoadPanel key={open.name} model={open} onClose={() => setSelected(null)} onChange={catalog.reload} />
            ) : undefined
          }
        >
          <SegmentedTabs
            label="LLM 模型管理分頁"
            idPrefix="llm-models"
            value={tab}
            onChange={setTab}
            items={[
              { key: 'catalog', label: '可用模型' },
              { key: 'downloads', label: '下載申請' },
              { key: 'load', label: '載入設定' },
              { key: 'external', label: '外部模型' },
            ]}
          />
          <ApiErrorAlert error={catalog.error ?? downloads.error ?? error} />
          {added && <Alert tone="success">已將 {added} 加入白名單，可以在清單上按「申請下載」。</Alert>}
          {unlistNote && <Alert tone={unlistNote.tone}>{unlistNote.text}</Alert>}
          {proposed && (
            <Alert tone="success">已送出「{proposed}」的新增申請。管理者核准後會出現在「可用模型」，再按「下載」；申請狀態在「下載申請」分頁。</Alert>
          )}
          <div role="tabpanel" id={tabPanelId('llm-models', tab)} aria-labelledby={`llm-models-${tab}-tab`} className="stack llm-fill">
            {tab === 'catalog' && (
              <>
                <section aria-label="模型來源說明" className="stack">
                  <p className="text-muted">
                    下方「預載模型清單」是系統預先登錄、可以下載的 LLM 模型（白名單：已核對版本與檔案 hash，來源是 Hugging Face，沒有對外網路時改用離線預載目錄）。只有清單內的模型可以下載；按「申請下載」並經管理者在「管理後台 › 稽核與審核」核准後，回到這裡按「下載」。夾帶程式碼的模型需另外核准才能載入。
                  </p>
                  <p className="text-muted">要用清單外的模型（使用者自行輸入）：</p>
                  <ol className="text-muted" aria-label="自行輸入模型的流程">
                    <li>按右上「新增模型」，輸入 Hugging Face 模型名稱與 Token（需要授權的模型才填），送出申請。</li>
                    <li>管理者在「管理後台 › 稽核與審核」核准後，模型加入預載模型清單。</li>
                    <li>回到這裡，在清單上按「下載」（需要授權的模型再填一次 Token）。</li>
                  </ol>
                  <p className="text-muted">OpenAI 等外部服務的模型見「外部模型」分頁。</p>
                </section>
                <div className="llm-model-filters">
                  <div className="field">
                    <label htmlFor="model-q">搜尋模型</label>
                    <input id="model-q" className="input" type="search" placeholder="搜尋模型名稱或來源" value={q} onChange={(e) => setQ(e.target.value)} />
                  </div>
                  <div className="field">
                    <label htmlFor="model-token">下載 Token（選填）</label>
                    <input id="model-token" className="input" type="password" autoComplete="off" placeholder="需要時填寫，不會被儲存" value={token} onChange={(e) => setToken(e.target.value)} />
                  </div>
                </div>
                <Card title="預載模型清單" flush>
                  <div className="table-wrap">
                    <table aria-label="白名單模型">
                      <thead>
                        <tr>
                          <th>模型名稱</th>
                          <th>來源與授權</th>
                          <th>狀態</th>
                          <th>操作</th>
                        </tr>
                      </thead>
                      <tbody>
                        {shown.map((m) => {
                          const mine = list.filter((d) => d.name === m.name);
                          const approved = mine.find((d) => d.status === 'approved');
                          const active = mine.find((d) => d.status === 'downloading');
                          const requested = mine.find((d) => d.status === 'pending');
                          const state = modelState(m, list);
                          return (
                            <tr key={m.name} className={open?.name === m.name ? 'llm-row--selected' : undefined}>
                              <th scope="row" className="llm-nowrap">
                                {m.name}
                              </th>
                              <td>
                                {m.repo}@{m.revision.slice(0, 8)}
                                <span className="llm-cell-note">
                                  授權 {m.license || '—'}
                                  {m.has_remote_code ? '（夾帶程式碼）' : ''}
                                </span>
                              </td>
                              <td>
                                <Badge tone={state.tone}>{state.label}</Badge>
                              </td>
                              <td>
                                <div className="row-actions">
                                  {m.installed && (
                                    <button type="button" className="btn btn--small btn--secondary" aria-pressed={open?.name === m.name} onClick={() => setSelected(m.name)}>
                                      載入設定
                                    </button>
                                  )}
                                  {!m.installed && !approved && !active && !requested && (
                                    <button type="button" className="btn btn--small btn--secondary" onClick={() => void act(() => llm!.requestDownload(m.name))}>
                                      申請下載
                                    </button>
                                  )}
                                  {approved && (
                                    <button type="button" className="btn btn--small btn--primary" onClick={() => void act(() => llm!.executeDownload(approved.id, token))}>
                                      下載
                                    </button>
                                  )}
                                  {me.account_type === 'admin' && m.has_remote_code && !m.remote_code_approved && (
                                    <button type="button" className="btn btn--small btn--secondary" onClick={() => void act(() => llm!.approveRemoteCode(m.name))}>
                                      核准程式碼
                                    </button>
                                  )}
                                  <button type="button" className="btn btn--small btn--ghost" onClick={() => showRecords(m.name)}>
                                    下載紀錄
                                  </button>
                                  {m.installed && m.can_manage !== false && (
                                    <button type="button" className="btn btn--small btn--danger" onClick={() => setRemoving(m.name)}>
                                      刪除模型
                                    </button>
                                  )}
                                  {me.account_type === 'admin' && (
                                    <button
                                      type="button"
                                      className="btn btn--small btn--ghost"
                                      onClick={() => {
                                        setUnlistNote(null);
                                        if (m.installed || active) {
                                          setUnlistNote({
                                            tone: 'warning',
                                            text: `「${m.name}」${active ? '正在下載' : '已下載'}，不能移出清單。請${active ? '等下載結束後' : ''}先按「刪除模型」刪除模型檔，再按「移出清單」。`,
                                          });
                                          return;
                                        }
                                        setUnlisting(m.name);
                                      }}
                                    >
                                      移出清單
                                    </button>
                                  )}
                                </div>
                              </td>
                            </tr>
                          );
                        })}
                        {catalog.data && shown.length === 0 && (
                          <tr>
                            <td colSpan={4} className="llm-empty-row">
                              {q ? '沒有符合的模型。' : '白名單內還沒有模型。'}
                            </td>
                          </tr>
                        )}
                      </tbody>
                    </table>
                  </div>
                </Card>
              </>
            )}

            {tab === 'downloads' && (
              <>
                {recordsOf && (
                  <p className="llm-filter">
                    只看「{recordsOf}」
                    <button type="button" className="btn btn--ghost btn--small" onClick={() => setRecordsOf('')}>
                      顯示全部
                    </button>
                  </p>
                )}
                <p className="text-muted">申請由管理者在「管理後台 › 稽核與審核」核准或駁回；核准後回到「可用模型」按「下載」。</p>
                {(proposals.data ?? []).length > 0 && (
                  <Card title="新增模型申請" flush>
                    <div className="table-wrap">
                      <table aria-label="新增模型申請">
                        <thead>
                          <tr>
                            <th>模型</th>
                            <th>Hugging Face 模型名稱</th>
                            <th>狀態</th>
                            <th>申請人</th>
                            <th>審核人</th>
                            <th>時間</th>
                          </tr>
                        </thead>
                        <tbody>
                          {(proposals.data ?? []).map((p) => (
                            <tr key={p.id}>
                              <th scope="row">{p.name}</th>
                              <td>
                                {p.repo}@{p.revision.slice(0, 8)}
                              </td>
                              <td>
                                <Badge tone={PROPOSAL_STATUS[p.status]?.tone ?? 'neutral'}>{PROPOSAL_STATUS[p.status]?.label ?? p.status}</Badge>
                                {p.message && <span className="llm-cell-note">{p.message}</span>}
                              </td>
                              <td>{p.user}</td>
                              <td>{p.reviewer ?? '—'}</td>
                              <td>{p.requested_at ? fmtDateTime(p.requested_at) : '—'}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </Card>
                )}
                <Card flush>
                  <div className="table-wrap">
                    <table aria-label="下載紀錄">
                      <thead>
                        <tr>
                          <th>模型</th>
                          <th>狀態</th>
                          <th>申請人</th>
                          <th>審核人</th>
                          <th>commit</th>
                          <th>hash</th>
                          <th>時間</th>
                        </tr>
                      </thead>
                      <tbody>
                        {records.map((d) => (
                          <tr key={d.id}>
                            <th scope="row">{d.name}</th>
                            <td>
                              <Badge tone={STATUS_TONE[d.status] ?? 'neutral'}>{downloadStatus(d)}</Badge>
                              {d.message && <span className="llm-cell-note">{d.message}</span>}
                            </td>
                            <td>{d.user}</td>
                            <td>{d.reviewer ?? '—'}</td>
                            <td>{d.commit?.slice(0, 8) ?? '—'}</td>
                            <td>{d.hash?.slice(0, 12) ?? '—'}</td>
                            <td>{d.time ? fmtDateTime(d.time) : '—'}</td>
                          </tr>
                        ))}
                        {downloads.data && records.length === 0 && (
                          <tr>
                            <td colSpan={7} className="llm-empty-row">
                              還沒有下載申請。
                            </td>
                          </tr>
                        )}
                      </tbody>
                    </table>
                  </div>
                </Card>
              </>
            )}

            {tab === 'external' && (
              <ExternalModelsTab
                admin={me.account_type === 'admin'}
                list={externals.data}
                onAdd={() => setExternalEdit(null)}
                onEdit={(m) => setExternalEdit(m)}
                onChanged={externals.reload}
              />
            )}

            {tab === 'load' && me.account_type === 'admin' && <DefaultModelCard />}
            {tab === 'load' &&
              (installed.length === 0 ? (
                <EmptyState icon="cube" title="還沒有下載的模型" description="先在「可用模型」申請下載，核准並下載後才能設定載入。" />
              ) : (
                <Card flush>
                  <div className="table-wrap">
                    <table aria-label="已下載的模型">
                      <thead>
                        <tr>
                          <th>模型名稱</th>
                          <th>狀態</th>
                          <th>操作</th>
                        </tr>
                      </thead>
                      <tbody>
                        {installed.map((m) => (
                          <tr key={m.name} className={open?.name === m.name ? 'llm-row--selected' : undefined}>
                            <th scope="row">{m.name}</th>
                            <td>
                              <Badge tone={m.loaded ? 'success' : 'info'}>{m.loaded ? '已載入' : '已下載'}</Badge>
                            </td>
                            <td>
                              <div className="row-actions">
                                <button type="button" className="btn btn--small btn--secondary" aria-pressed={open?.name === m.name} onClick={() => setSelected(m.name)}>
                                  載入設定
                                </button>
                                {m.can_manage !== false && (
                                  <button type="button" className="btn btn--small btn--danger" onClick={() => setRemoving(m.name)}>
                                    刪除模型
                                  </button>
                                )}
                              </div>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </Card>
              ))}
          </div>
        </SplitLayout>
      </div>
      {unlisting && (
        <ConfirmDialog
          title="移出預載模型清單"
          confirmLabel="移出清單"
          onConfirm={() => {
            const name = unlisting;
            setUnlisting(null);
            void act(async () => {
              await llm!.removeFromList(name);
              setUnlistNote({ tone: 'success', text: `已將「${name}」移出預載模型清單。之後要使用，請按「新增模型」重新加入。` });
            });
          }}
          onCancel={() => setUnlisting(null)}
        >
          將「{unlisting}」移出預載模型清單？移出後清單上不再顯示，也不能申請下載；尚未核准的下載申請將無法核准。
        </ConfirmDialog>
      )}
      {removing && (
        <ConfirmDialog
          title="刪除模型"
          confirmLabel="刪除模型"
          onConfirm={() => {
            const name = removing;
            setRemoving(null);
            void act(() => llm!.deleteModel(name));
          }}
          onCancel={() => setRemoving(null)}
        >
          刪除「{removing}」的模型檔案？刪除後若要再使用，需要重新下載。
        </ConfirmDialog>
      )}
    </>
  );
}
