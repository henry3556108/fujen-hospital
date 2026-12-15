import { useState, type FormEvent } from 'react';
import { ApiError } from '../../api/client';
import { useSession } from '../../auth/SessionContext';
import { ConfirmDialog } from '../../components/ConfirmDialog';
import { Alert, ApiErrorAlert, Badge, Card, SlideOver, useSlideOverClose } from '../../components/ui';
import { SOURCE_KIND_LABELS, SOURCE_KINDS, type BuiltinMapping, type FhirMapping, type SourceKind } from './types';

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

/** 新增自訂規則時的起始內容（格式說明見 platform/api/app/fhir/mapping.py） */
export const RULES_TEMPLATE = {
  resources: [
    {
      resourceType: 'Patient',
      key: { system: 'urn:ai-platform:mrn', from: 'patient_id' },
      fields: [
        { path: 'name[0].family', from: 'family_name' },
        { path: 'gender', from: 'sex', map: { M: 'male', F: 'female' } },
        { path: 'birthDate', from: 'birth_date', transform: 'date', required: false },
      ],
    },
  ],
};

interface Draft {
  mode: 'create' | 'edit' | 'view';
  id?: number;
  name: string;
  sourceKind: SourceKind;
  text: string;
  /** 複製來源（記在稽核） */
  copiedFrom?: string;
}

interface CheckResult {
  ok: boolean;
  messages: string[];
}

const pretty = (rules: unknown) => JSON.stringify(rules, null, 2);

/** 解析文字框的 JSON；回傳值或錯誤訊息 */
function parseJson(text: string, what: string): { value?: unknown; error?: string } {
  try {
    return { value: JSON.parse(text) };
  } catch (e) {
    return { error: `${what}不是合法的 JSON：${e instanceof Error ? e.message : String(e)}` };
  }
}

function problemsOf(err: unknown): string[] {
  if (err instanceof ApiError) return err.fieldErrors.length ? err.fieldErrors.map((f) => f.message) : [err.message];
  return [err instanceof Error ? err.message : String(err)];
}

/** 複本名稱：避開內建規則名稱與已存在的名稱 */
function copyName(base: string, taken: Set<string>): string {
  for (let i = 1; ; i += 1) {
    const name = i === 1 ? `${base}-自訂` : `${base}-自訂${i}`;
    if (!taken.has(name)) return name;
  }
}

/**
 * 對應規則（招標十一-3、十一-4）：專案的規則可自訂、編輯、刪除（Admin）；內建規則唯讀，可加入專案或複製成自訂規則再修改。
 * 儲存前後端都驗證格式；新增、修改、刪除都寫稽核（data_exchange）。
 * 新增、編輯、檢視規則從右側滑出面板（JSON 編輯框較寬）；有修改時關閉會先確認，儲存成功就關閉面板。
 */
export function MappingsCard({
  base,
  mappings,
  builtin,
  onChanged,
}: {
  base: string;
  mappings: FhirMapping[] | null;
  builtin: BuiltinMapping[] | null;
  onChanged: (notice: string) => void;
}) {
  const { api } = useSession();
  const [builtinName, setBuiltinName] = useState('');
  const [draft, setDraft] = useState<Draft | null>(null);
  /** 打開面板時的內容：用來判斷有沒有還沒儲存的修改 */
  const [initial, setInitial] = useState<Draft | null>(null);
  const [sample, setSample] = useState('');
  const [check, setCheck] = useState<CheckResult | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  const [deleting, setDeleting] = useState<FhirMapping | null>(null);

  const taken = new Set([...(mappings ?? []).map((m) => m.name), ...(builtin ?? []).map((b) => b.name)]);

  function open(next: Draft) {
    setDraft(next);
    setInitial(next);
    setCheck(null);
    setError(null);
    setSample('');
  }

  function copyOf(name: string, sourceKind: SourceKind, rules: unknown) {
    open({ mode: 'create', name: copyName(name, taken), sourceKind, text: pretty(rules), copiedFrom: name });
  }

  async function addBuiltin() {
    setError(null);
    try {
      const m = await api.post<FhirMapping>(`${base}/mappings`, { builtin: builtinName });
      onChanged(`已加入對應規則「${m.name}」`);
    } catch (e) {
      setError(e);
    }
  }

  /** 「檢查格式」：先檢查 JSON，再請後端驗證規則；有試算資料時一併轉換並列出每筆結果（不寫入） */
  async function runCheck(): Promise<unknown | undefined> {
    if (!draft) return undefined;
    setCheck(null);
    const rules = parseJson(draft.text, '規則內容');
    if (rules.error) {
      setCheck({ ok: false, messages: [rules.error] });
      return undefined;
    }
    let records: unknown[] = [];
    if (sample.trim()) {
      const parsed = parseJson(sample, '試算資料');
      if (parsed.error) {
        setCheck({ ok: false, messages: [parsed.error] });
        return undefined;
      }
      records = Array.isArray(parsed.value) ? parsed.value : [parsed.value];
    }
    try {
      const res = await api.post<{ results: { index: number; ok: boolean; reasons: string[]; resources: unknown[] }[] }>(
        `${base}/mappings/preview`,
        { rules: rules.value, records },
      );
      const bad = res.results.filter((r) => !r.ok);
      const messages = ['規則格式正確。'];
      if (res.results.length) {
        messages.push(`試算 ${res.results.length} 筆：${res.results.length - bad.length} 筆可轉換、${bad.length} 筆不合格。`);
        for (const r of bad.slice(0, 5)) messages.push(`第 ${r.index + 1} 筆：${r.reasons.join('；')}`);
      }
      setCheck({ ok: bad.length === 0, messages });
      return rules.value;
    } catch (e) {
      setCheck({ ok: false, messages: problemsOf(e) });
      return undefined;
    }
  }

  async function save(e: FormEvent) {
    e.preventDefault();
    if (!draft || draft.mode === 'view') return;
    setBusy(true);
    setError(null);
    try {
      const rules = parseJson(draft.text, '規則內容');
      if (rules.error) {
        setCheck({ ok: false, messages: [rules.error] });
        return;
      }
      const m =
        draft.mode === 'create'
          ? await api.post<FhirMapping>(`${base}/mappings`, {
              name: draft.name,
              source_kind: draft.sourceKind,
              rules: rules.value,
              ...(draft.copiedFrom ? { copied_from: draft.copiedFrom } : {}),
            })
          : await api.put<FhirMapping>(`${base}/mappings/${draft.id}`, { name: draft.name, rules: rules.value });
      setDraft(null);
      onChanged(draft.mode === 'create' ? `已新增對應規則「${m.name}」` : `已儲存對應規則「${m.name}」`);
    } catch (err) {
      if (err instanceof ApiError && err.status === 422 && err.fieldErrors.length) setCheck({ ok: false, messages: problemsOf(err) });
      else setError(err);
    } finally {
      setBusy(false);
    }
  }

  async function confirmDelete() {
    if (!deleting) return;
    setBusy(true);
    setError(null);
    try {
      await api.delete(`${base}/mappings/${deleting.id}`);
      if (draft?.id === deleting.id) setDraft(null);
      onChanged(
        deleting.builtin
          ? `已從專案移除內建規則「${deleting.name}」`
          : `已刪除對應規則「${deleting.name}」`,
      );
    } catch (e) {
      setError(e);
    } finally {
      setDeleting(null);
      setBusy(false);
    }
  }

  const selectedBuiltin = builtin?.find((b) => b.name === builtinName);
  const readOnly = draft?.mode === 'view';
  const dirty =
    !!draft &&
    !readOnly &&
    (!initial || draft.name !== initial.name || draft.text !== initial.text || draft.sourceKind !== initial.sourceKind || sample.trim() !== '');
  const title = !draft ? '' : draft.mode === 'create' ? '新增自訂規則' : draft.mode === 'edit' ? `編輯對應規則「${draft.name}」` : `檢視內建規則「${draft.name}」`;

  return (
    <Card
      title="對應規則"
      extra={
        <button
          type="button"
          className="btn btn--secondary btn--small"
          onClick={() => open({ mode: 'create', name: '', sourceKind: 'csv', text: pretty(RULES_TEMPLATE) })}
        >
          新增自訂規則
        </button>
      }
    >
      <p className="text-muted fhir-card-note">
        自訂規則可編輯與刪除；內建規則唯讀，按「複製」建立自訂規則後再修改，按「移除」只是從這個專案拿掉，之後可再從「內建規則」加入。
      </p>
      {!draft && <ApiErrorAlert error={error} />}
      <div className="table-wrap">
        <table aria-label="對應規則列表">
          <thead>
            <tr>
              <th scope="col">名稱</th>
              <th scope="col">適用來源</th>
              <th scope="col">轉出資源</th>
              <th scope="col">操作</th>
            </tr>
          </thead>
          <tbody>
            {mappings?.map((m) => (
              <tr key={m.id}>
                <th scope="row">
                  {m.name} {m.builtin ? <Badge tone="neutral">內建</Badge> : <Badge tone="info">自訂</Badge>}
                </th>
                <td>{SOURCE_KIND_LABELS[m.source_kind]}</td>
                <td>{m.resource_types.join('、')}</td>
                <td>
                  <div className="fhir-row-actions">
                    {m.builtin ? (
                      <button
                        type="button"
                        className="btn btn--secondary btn--small"
                        aria-label={`檢視 ${m.name}`}
                        onClick={() => open({ mode: 'view', id: m.id, name: m.name, sourceKind: m.source_kind, text: pretty(m.rules) })}
                      >
                        檢視
                      </button>
                    ) : (
                      <button
                        type="button"
                        className="btn btn--secondary btn--small"
                        aria-label={`編輯 ${m.name}`}
                        onClick={() => open({ mode: 'edit', id: m.id, name: m.name, sourceKind: m.source_kind, text: pretty(m.rules) })}
                      >
                        編輯
                      </button>
                    )}
                    <button
                      type="button"
                      className="btn btn--secondary btn--small"
                      aria-label={`複製 ${m.name}`}
                      onClick={() => copyOf(m.name, m.source_kind, m.rules)}
                    >
                      複製
                    </button>
                    <button
                      type="button"
                      className="btn btn--small fhir-btn--danger-outline"
                      aria-label={`${m.builtin ? '移除' : '刪除'} ${m.name}`}
                      onClick={() => setDeleting(m)}
                    >
                      {m.builtin ? '移除' : '刪除'}
                    </button>
                  </div>
                </td>
              </tr>
            ))}
            {mappings?.length === 0 && (
              <tr>
                <td colSpan={4}>還沒有對應規則</td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
      <div className="field field--inline fhir-builtin">
        <label htmlFor="builtin-mapping">內建規則</label>
        <select id="builtin-mapping" className="select" value={builtinName} onChange={(e) => setBuiltinName(e.target.value)}>
          <option value="">請選擇</option>
          {builtin?.map((b) => (
            <option key={b.name} value={b.name}>
              {b.name}（{SOURCE_KIND_LABELS[b.source_kind]} → {b.resource_types.join('、')}）
            </option>
          ))}
        </select>
        <button type="button" className="btn btn--secondary" disabled={!builtinName} onClick={() => void addBuiltin()}>
          加入
        </button>
        <button
          type="button"
          className="btn btn--secondary"
          disabled={!selectedBuiltin?.rules}
          onClick={() => selectedBuiltin && copyOf(selectedBuiltin.name, selectedBuiltin.source_kind, selectedBuiltin.rules)}
        >
          複製為自訂規則
        </button>
      </div>

      <SlideOver open={!!draft} title={title} onClose={() => setDraft(null)} width="48rem" dirty={dirty} dirtyMessage="對應規則還沒儲存。">
        {draft && (
          <form aria-label={title} className="stack fhir-mapping-editor" onSubmit={save} noValidate>
            {readOnly && <Alert tone="info">內建規則唯讀。要修改請按下方「複製為自訂規則」。</Alert>}
            <div className="form-grid">
              <div className="field">
                <label htmlFor="mapping-name">規則名稱（必填）</label>
                <input
                  id="mapping-name"
                  className="input"
                  value={draft.name}
                  readOnly={readOnly}
                  onChange={(e) => setDraft({ ...draft, name: e.target.value })}
                />
              </div>
              <div className="field">
                <label htmlFor="mapping-kind">適用來源類型</label>
                <select
                  id="mapping-kind"
                  className="select"
                  value={draft.sourceKind}
                  disabled={draft.mode !== 'create'}
                  onChange={(e) => setDraft({ ...draft, sourceKind: e.target.value as SourceKind })}
                  aria-describedby="mapping-kind-hint"
                >
                  {SOURCE_KINDS.map((k) => (
                    <option key={k} value={k}>
                      {SOURCE_KIND_LABELS[k]}
                    </option>
                  ))}
                </select>
                <span id="mapping-kind-hint" className="field__hint">
                  建立後不能更改
                </span>
              </div>
            </div>
            <div className="field">
              <label htmlFor="mapping-rules">規則內容（JSON）</label>
              <textarea
                id="mapping-rules"
                className="input fhir-textarea fhir-code"
                rows={14}
                value={draft.text}
                readOnly={readOnly}
                spellCheck={false}
                aria-describedby="mapping-rules-hint"
                onChange={(e) => {
                  setDraft({ ...draft, text: e.target.value });
                  setCheck(null);
                }}
              />
              <span id="mapping-rules-hint" className="field__hint">
                resources 每一項是一種 FHIR 資源（Patient、Encounter、Observation）：key 決定識別碼，fields 每一欄的值來自 from（來源欄位）、const（固定值）或
                template（樣板）其中之一；可加 map（代碼對照）、transform（string、date、datetime、number、integer、upper、lower）、required。
              </span>
            </div>
            {!readOnly && (
              <div className="field">
                <label htmlFor="mapping-sample">試算資料（選填，JSON 物件或陣列；只試算、不寫入）</label>
                <textarea
                  id="mapping-sample"
                  className="input fhir-textarea fhir-code"
                  rows={3}
                  value={sample}
                  spellCheck={false}
                  placeholder='[{"patient_id": "SYN-0001", "family_name": "ZZTEST", "sex": "F"}]'
                  onChange={(e) => {
                    setSample(e.target.value);
                    setCheck(null);
                  }}
                />
              </div>
            )}
            {check && (
              <Alert tone={check.ok ? 'success' : 'error'} title={check.ok ? '檢查通過' : '檢查未通過'}>
                <ul className="alert__list" aria-label="檢查結果">
                  {check.messages.map((m, i) => (
                    <li key={i}>{m}</li>
                  ))}
                </ul>
              </Alert>
            )}
            <ApiErrorAlert error={error} />
            <div className="row-actions">
              {readOnly ? (
                <button type="button" className="btn btn--primary" onClick={() => copyOf(draft.name, draft.sourceKind, JSON.parse(draft.text))}>
                  複製為自訂規則
                </button>
              ) : (
                <>
                  <button type="button" className="btn btn--secondary" onClick={() => void runCheck()}>
                    檢查格式
                  </button>
                  <button type="submit" className="btn btn--primary" disabled={busy || !draft.name.trim()}>
                    儲存規則
                  </button>
                </>
              )}
              {readOnly ? (
                <button type="button" className="btn btn--secondary" onClick={() => setDraft(null)}>
                  關閉
                </button>
              ) : (
                <PanelCancelButton />
              )}
            </div>
          </form>
        )}
      </SlideOver>

      {deleting && (
        <ConfirmDialog
          title={deleting.builtin ? '從專案移除內建規則' : '刪除對應規則'}
          confirmLabel={deleting.builtin ? '確認移除' : '確認刪除'}
          busy={busy}
          onConfirm={() => void confirmDelete()}
          onCancel={() => setDeleting(null)}
        >
          {deleting.builtin ? (
            <p>
              確定要把內建規則「<strong>{deleting.name}</strong>」從這個專案移除嗎？內建規則本身不會被刪掉，之後可從「內建規則」再加入；過去的執行紀錄會保留；仍有排程使用時無法移除。
            </p>
          ) : (
            <p>
              確定要刪除對應規則「<strong>{deleting.name}</strong>」嗎？過去的執行紀錄會保留；仍有排程使用時無法刪除。
            </p>
          )}
        </ConfirmDialog>
      )}
    </Card>
  );
}
