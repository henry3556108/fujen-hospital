import { useId, useState, type FormEvent } from 'react';
import { useResource } from '../../api/useResource';
import { useMe } from '../../auth/SessionContext';
import { ApiErrorAlert, Badge, Card, ConfirmDialog, SegmentedTabs, SlideOver, Toast, tabPanelId } from '../../components/ui';
import { VISIBILITY_LABEL, type PromptTemplate, type PromptVisibility } from './api';
import { LlmHeader } from './LlmLayout';
import { useLlm } from './useLlm';

type Scope = 'all' | PromptVisibility;

/** 只有建立者與 Admin 可以刪除；其他人（含全系統公開範本的其他使用者）只能檢視與在 Playground 套用。 */
export function canManagePrompt(p: PromptTemplate, me: { username: string; account_type: string }): boolean {
  if (typeof p.can_manage === 'boolean') return p.can_manage;
  return me.account_type === 'admin' || p.owner === me.username;
}

export function PromptsPage() {
  const { llm } = useLlm();
  const me = useMe();
  const [query, setQuery] = useState('');
  const [applied, setApplied] = useState('');
  const [scope, setScope] = useState<Scope>('all');
  const [tag, setTag] = useState('');
  const list = useResource(() => llm!.prompts(applied), [llm, applied]);
  const [form, setForm] = useState({ title: '', content: '', tags: '', visibility: 'personal' as PromptVisibility });
  const [error, setError] = useState<unknown>(null);
  // 刪除失敗的錯誤顯示在表格上方
  const [listError, setListError] = useState<unknown>(null);
  const [notice, setNotice] = useState<string | null>(null);
  // 新增表單放在右側滑出面板
  const [adding, setAdding] = useState(false);
  const formId = useId();
  const dirty = form.title !== '' || form.content !== '' || form.tags !== '';
  const [removing, setRemoving] = useState<PromptTemplate | null>(null);

  async function create(e: FormEvent) {
    e.preventDefault();
    setError(null);
    try {
      const tags = form.tags.split(/[,，]/).map((t) => t.trim()).filter(Boolean);
      const p = await llm!.createPrompt({ ...form, tags });
      setNotice(`已新增 Prompt Template「${p.title}」`);
      setForm({ title: '', content: '', tags: '', visibility: 'personal' });
      setAdding(false);
      list.reload();
    } catch (err) {
      setError(err);
    }
  }

  async function remove() {
    if (!removing) return;
    setListError(null);
    try {
      await llm!.deletePrompt(removing.id);
      setNotice(`已刪除「${removing.title}」`);
      list.reload();
    } catch (err) {
      setListError(err);
    } finally {
      setRemoving(null);
    }
  }

  const all = list.data ?? [];
  const inScope = all.filter((p) => scope === 'all' || p.visibility === scope);
  const tags = [...new Set(inScope.flatMap((p) => p.tags))];
  const shown = inScope.filter((p) => !tag || p.tags.includes(tag));

  const addForm = (
    <form id={formId} aria-label="新增 Prompt Template" className="stack" onSubmit={create} noValidate>
      <div className="field">
        <label htmlFor="prompt-title">標題（必填）</label>
        <input id="prompt-title" className="input" value={form.title} onChange={(e) => setForm({ ...form, title: e.target.value })} />
      </div>
      <div className="field">
        <label htmlFor="prompt-content">內容（必填，可用 {'{input}'} 代表使用者輸入）</label>
        <textarea id="prompt-content" className="input" rows={6} value={form.content} onChange={(e) => setForm({ ...form, content: e.target.value })} />
      </div>
      <div className="field">
        <label htmlFor="prompt-tags">tag（以逗號分隔）</label>
        <input id="prompt-tags" className="input" value={form.tags} onChange={(e) => setForm({ ...form, tags: e.target.value })} />
      </div>
      <div className="field">
        <label htmlFor="prompt-visibility">可見範圍</label>
        <select id="prompt-visibility" className="select" value={form.visibility} onChange={(e) => setForm({ ...form, visibility: e.target.value as PromptVisibility })} aria-describedby="prompt-visibility-hint">
          <option value="personal">個人（只有自己看得到）</option>
          <option value="public">公開（專案成員都看得到）</option>
          <option value="global">全系統公開（所有登入的帳號都看得到）</option>
        </select>
        <p id="prompt-visibility-hint" className="field__hint">全系統公開的 Prompt 會出現在每個專案的清單，只有建立者與管理者可以修改或刪除。</p>
      </div>
    </form>
  );

  return (
    <>
      <LlmHeader
        title="Prompt Template"
        subtitle="常用的提問方式存成範本，對話時從左側點選套用。個人 Prompt 只有自己看得到，公開 Prompt 專案成員都看得到，全系統公開的 Prompt 所有登入的帳號都看得到。"
        actions={
          <button
            type="button"
            className="btn btn--primary"
            onClick={() => {
              setError(null);
              setAdding(true);
            }}
          >
            新增 Prompt Template
          </button>
        }
      />
      <Toast message={notice} onClose={() => setNotice(null)} />
      <Card title="Prompt Template" flush>
        <div className="llm-toolbar">
          <SegmentedTabs
            label="Prompt 範圍"
            idPrefix="prompt-scope"
            items={[
              { key: 'all', label: '全部' },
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
          <form
            role="search"
            aria-label="搜尋 Prompt Template"
            className="llm-inline-form"
            onSubmit={(e) => {
              e.preventDefault();
              setApplied(query);
            }}
          >
            <div className="field">
              <label htmlFor="prompt-q">搜尋（標題、內容、tag）</label>
              <input id="prompt-q" className="input" type="search" value={query} onChange={(e) => setQuery(e.target.value)} />
            </div>
            <button type="submit" className="btn btn--secondary">
              搜尋
            </button>
          </form>
          {tags.length > 0 && (
            <div className="llm-tags" role="group" aria-label="依 tag 篩選">
              {tags.map((t) => (
                <button key={t} type="button" className="llm-tag" aria-pressed={tag === t} onClick={() => setTag(tag === t ? '' : t)}>
                  {t}
                </button>
              ))}
            </div>
          )}
        </div>
        <ApiErrorAlert error={list.error} />
        <ApiErrorAlert error={listError} />
        <div role="tabpanel" id={tabPanelId('prompt-scope', scope)} aria-labelledby={`prompt-scope-${scope}-tab`} className="table-wrap">
          <table aria-label="Prompt Template">
            <thead>
              <tr>
                <th>標題</th>
                <th>tag</th>
                <th>可見範圍</th>
                <th>建立者</th>
                <th>操作</th>
              </tr>
            </thead>
            <tbody>
              {shown.map((p) => (
                <tr key={p.id}>
                  <th scope="row" title={p.content}>
                    {p.title}
                  </th>
                  <td>
                    <span className="llm-tags llm-tags--inline">
                      {p.tags.map((t) => (
                        <span key={t} className="llm-tag llm-tag--static">
                          {t}
                        </span>
                      ))}
                    </span>
                  </td>
                  <td>
                    <Badge tone={p.visibility === 'global' ? 'success' : p.visibility === 'public' ? 'info' : 'neutral'}>{VISIBILITY_LABEL[p.visibility] ?? p.visibility}</Badge>
                  </td>
                  <td>{p.owner}</td>
                  <td>
                    {canManagePrompt(p, me) ? (
                      <button type="button" className="btn btn--small btn--danger" onClick={() => setRemoving(p)}>
                        刪除
                      </button>
                    ) : (
                      <span className="text-muted" title="只有建立者與管理者可以修改或刪除">僅供檢視與套用</span>
                    )}
                  </td>
                </tr>
              ))}
              {list.data && shown.length === 0 && (
                <tr>
                  <td colSpan={5} className="llm-empty-row">
                    沒有符合的 Prompt。
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </Card>
      <SlideOver
        open={adding}
        title="新增 Prompt Template"
        onClose={() => setAdding(false)}
        dirty={dirty}
        dirtyMessage="Prompt Template 還沒新增。"
        width="34rem"
        footer={
          <div className="stack">
            <ApiErrorAlert error={error} />
            <button type="submit" form={formId} className="btn btn--primary llm-block-btn">
              新增
            </button>
          </div>
        }
      >
        {addForm}
      </SlideOver>
      {removing && (
        <ConfirmDialog title="刪除 Prompt Template" confirmLabel="刪除" onConfirm={() => void remove()} onCancel={() => setRemoving(null)}>
          確定刪除「{removing.title}」？刪除後無法復原。
        </ConfirmDialog>
      )}
    </>
  );
}
