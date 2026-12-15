import { useId, useState, type FormEvent } from 'react';
import { useSearchParams } from 'react-router-dom';
import { useResource } from '../../api/useResource';
import { useUserLookup } from '../../api/userLookup';
import { UserPicker } from '../../components/UserPicker';
import { platformTokenSteps, serviceCallExample } from '../../components/apiToken';
import { Alert, ApiErrorAlert, Badge, Card, CodeBlock, ConfirmDialog, EmptyState, InfoList, SlideOver, Toast } from '../../components/ui';
import type { PublishedService } from './api';
import { PARAM_FIELDS, externalHost, modelLabel, promptOptionLabel } from './api';
import { LlmHeader } from './LlmLayout';
import { useLlm } from './useLlm';

export function ServicesPage() {
  const { llm } = useLlm();
  const lookup = useUserLookup();
  const services = useResource(() => llm!.services(), [llm]);
  const kbs = useResource(() => llm!.knowledgeBases(), [llm]);
  const params = useResource(() => llm!.getParams(), [llm]);
  const available = useResource(() => llm!.availableModels(), [llm]);
  const prompts = useResource(() => llm!.prompts(), [llm]);
  // 從 LLM Playground 按「發布內部服務」：帶入正在測試的模型、RAG 知識庫與 Prompt Template（招標八-8）
  const [search] = useSearchParams();
  const fromPlayground = ['model', 'kb', 'prompt'].some((k) => search.has(k));
  const initialForm = { slug: '', name: '', kb: search.get('kb') ?? '', grants: '', model: search.get('model') ?? '', prompt: search.get('prompt') ?? '' };
  const [form, setForm] = useState(initialForm);
  // 發布表單放在右側滑出面板；從 Playground 帶設定過來時直接打開
  const [publishing, setPublishing] = useState(fromPlayground);
  const formId = useId();
  const [error, setError] = useState<unknown>(null);
  // 表格上「停用／啟用」「取消發布」的錯誤顯示在表格正上方
  const [rowError, setRowError] = useState<unknown>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const dirty = form.slug !== '' || form.name !== '' || form.grants !== '';

  function openPublish() {
    setError(null);
    setPublishing(true);
  }
  function closePublish() {
    setPublishing(false);
    setError(null);
  }
  // 「RESTful API 呼叫方式」顯示哪一個服務的範例：預設最新發布的，剛發布的服務會自動選上
  const [callId, setCallId] = useState<number | null>(null);
  const [unpublishing, setUnpublishing] = useState<PublishedService | null>(null);

  async function publish(e: FormEvent) {
    e.preventDefault();
    setError(null);
    try {
      const s = await llm!.publish({ slug: form.slug, name: form.name, kb_id: form.kb ? Number(form.kb) : null,
        grants: form.grants.split(/[,，\s]+/).filter(Boolean), model: form.model || null, prompt_id: form.prompt ? Number(form.prompt) : null });
      setNotice(`已發布「${s.name}」：POST ${s.endpoint}`);
      setCallId(s.id);
      setForm(initialForm);
      closePublish();
      services.reload();
    } catch (err) {
      setError(err);
    }
  }

  // 摘要只列這個服務實際會用的模型：對話模型；選了 RAG 知識庫時再加上該知識庫的向量模型
  const chosenKb = (kbs.data ?? []).find((k) => String(k.id) === form.kb);
  const chatModel = form.model || available.data?.default || '';
  const usedModels = [chatModel && `${chatModel}（對話）`, chosenKb && `${chosenKb.embed_model}（RAG 知識庫檢索）`].filter(Boolean).join('、');

  const serviceList = services.data ?? [];
  const callTarget =
    serviceList.find((s) => s.id === callId) ?? serviceList.reduce<PublishedService | null>((a, s) => (a && a.id > s.id ? a : s), null);

  const kbName = (id: number | null) => (id === null ? '不使用' : (kbs.data ?? []).find((k) => k.id === id)?.name ?? `#${id}`);
  const chosenPrompt = (prompts.data ?? []).find((p) => String(p.id) === form.prompt);
  const remoteHost = externalHost(available.data, chatModel);

  const publishForm = (
    <form id={formId} aria-label="發布為內部服務" className="stack" onSubmit={publish} noValidate>
      <p className="text-muted">發布時帶入你在 LLM Playground 測試好的設定：System Prompt 與文字產生設定參數（自動帶入），加上下面選的模型、RAG 知識庫與 Prompt Template。發布後改 Playground 不影響已發布的服務。只有授權名單內的帳號可以經 Gateway 呼叫。</p>
      {fromPlayground && <Alert tone="info">已帶入 LLM Playground 目前的模型、RAG 知識庫與 Prompt Template，請確認下方的發布內容摘要。</Alert>}
      <div className="field">
        <label htmlFor="svc-slug">服務代號（小寫英數字與 -）</label>
        <input id="svc-slug" className="input" value={form.slug} onChange={(e) => setForm({ ...form, slug: e.target.value })} />
      </div>
      <div className="field">
        <label htmlFor="svc-name">名稱</label>
        <input id="svc-name" className="input" value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} />
      </div>
      {available.data && available.data.models.length > 1 && (
        <div className="field">
          <label htmlFor="svc-model">模型</label>
          <select id="svc-model" className="select" value={chatModel} onChange={(e) => setForm({ ...form, model: e.target.value === available.data!.default ? '' : e.target.value })}>
            {available.data.models.map((m) => (
              <option key={m} value={m}>
                {modelLabel(available.data!, m)}
              </option>
            ))}
          </select>
        </div>
      )}
      {remoteHost && <Alert tone="warning">這是外部服務的模型：呼叫這個服務時，問題與 RAG 知識庫段落會送到 {remoteHost}。</Alert>}
      <div className="field">
        <label htmlFor="svc-kb">RAG 知識庫</label>
        <select id="svc-kb" className="select" value={form.kb} onChange={(e) => setForm({ ...form, kb: e.target.value })}>
          <option value="">不使用</option>
          {(kbs.data ?? []).map((k) => (
            <option key={k.id} value={k.id}>
              {k.name}
            </option>
          ))}
        </select>
      </div>
      <div className="field">
        <label htmlFor="svc-prompt">Prompt Template</label>
        <select id="svc-prompt" className="select" value={form.prompt} onChange={(e) => setForm({ ...form, prompt: e.target.value })}>
          <option value="">不使用</option>
          {(prompts.data ?? []).map((p) => (
            <option key={p.id} value={p.id}>
              {promptOptionLabel(p)}
            </option>
          ))}
        </select>
        <p className="field__hint">發布時存下範本內容，之後修改範本不影響已發布的服務。</p>
      </div>
      <div className="field">
        <label htmlFor="svc-grants">授權帳號（以逗號分隔）</label>
        <UserPicker id="svc-grants" value={form.grants} lookup={lookup} onChange={(grants) => setForm({ ...form, grants })} />
      </div>
      <h3 className="llm-subhead">發布內容摘要</h3>
      <PublishSummary
        model={usedModels || '—'}
        docs={chosenKb?.name ?? '不使用'}
        prompt={chosenPrompt?.title ?? '不使用'}
        rules={params.data?.system_prompt ?? ''}
        params={params.data ? PARAM_FIELDS.map((f) => `${f.label} ${params.data![f.key]}`).join('、') : '—'}
        grants={form.grants.split(/[,，\s]+/).filter(Boolean)}
      />
    </form>
  );

  return (
    <>
      <LlmHeader
        title="內部服務"
        subtitle="把目前的模型、RAG 知識庫與 System Prompt 與文字產生設定參數發布成內部服務，只開放給指定帳號呼叫。"
        actions={
          <button type="button" className="btn btn--primary" onClick={openPublish}>
            發布為內部服務
          </button>
        }
      />
      <Toast message={notice} onClose={() => setNotice(null)} />
      <div className="stack">
      <ApiErrorAlert error={services.error} />
      <ApiErrorAlert error={rowError} />
      <Card title="已發布的服務" flush>
        {services.data && services.data.length === 0 ? (
          <EmptyState icon="server" title="還沒有發布的服務" description="按右上「發布為內部服務」，填好服務代號、名稱與授權帳號後發布。" />
        ) : (
          <div className="table-wrap">
            <table aria-label="已發布的服務">
              <thead>
                <tr>
                  <th>名稱</th>
                  <th>端點</th>
                  <th>模型</th>
                  <th>RAG 知識庫</th>
                  <th>授權帳號</th>
                  <th>狀態</th>
                  <th>操作</th>
                </tr>
              </thead>
              <tbody>
                {(services.data ?? []).map((s) => (
                  <tr key={s.id}>
                    <th scope="row">{s.name}</th>
                    <td>
                      <code>{s.endpoint}</code>
                    </td>
                    <td>{s.model}</td>
                    <td>{kbName(s.kb_id)}</td>
                    <td>{s.grants.join('、') || '（無）'}</td>
                    <td>
                      <Badge tone={s.enabled ? 'success' : 'neutral'}>{s.enabled ? '啟用' : '停用'}</Badge>
                    </td>
                    <td>
                      <div className="row-actions">
                        <button type="button" className="btn btn--small btn--secondary" onClick={() => {
                          setRowError(null);
                          void llm!.setEnabled(s.id, !s.enabled).then(services.reload, setRowError);
                        }}>
                          {s.enabled ? '停用' : '啟用'}
                        </button>
                        <button type="button" className="btn btn--small btn--danger" onClick={() => setUnpublishing(s)}>
                          取消發布
                        </button>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>
      {callTarget && (
        <Card title="RESTful API 呼叫方式">
          <p className="text-muted">外部工具用授權帳號在「API 存取權杖」申請的權杖（沒有加入專案的帳號選「服務呼叫」）呼叫下方端點；不在授權名單的帳號會被拒絕。</p>
          {serviceList.length > 1 && (
            <div className="field">
              <label htmlFor="svc-call-target">要呼叫的服務</label>
              <select id="svc-call-target" className="select" value={callTarget.id} onChange={(e) => setCallId(Number(e.target.value))}>
                {serviceList.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.name}（{s.slug}）
                  </option>
                ))}
              </select>
            </div>
          )}
          <CodeBlock code={platformTokenSteps()} title="取得 Token" />
          <CodeBlock code={serviceCallExample(window.location.origin, callTarget.endpoint)} title={`呼叫「${callTarget.name}」`} />
        </Card>
      )}
      </div>
      <SlideOver
        open={publishing}
        title="發布為內部服務"
        onClose={closePublish}
        dirty={dirty}
        dirtyMessage="發布表單還沒送出。"
        width="36rem"
        footer={
          <div className="stack">
            <ApiErrorAlert error={error} />
            <button type="submit" form={formId} className="btn btn--primary llm-block-btn">
              發布
            </button>
          </div>
        }
      >
        {publishForm}
      </SlideOver>
      {unpublishing && (
        <ConfirmDialog
          title="取消發布"
          confirmLabel="取消發布"
          cancelLabel="保留服務"
          onConfirm={() => {
            const target = unpublishing;
            setUnpublishing(null);
            setRowError(null);
            void llm!.unpublish(target.id).then(() => {
              setNotice(`已取消發布「${target.name}」。`);
              services.reload();
            }, setRowError);
          }}
          onCancel={() => setUnpublishing(null)}
        >
          取消發布「{unpublishing.name}」？端點 {unpublishing.endpoint} 會立即停止服務，授權帳號再呼叫會被拒絕；要恢復需要重新發布。只想暫停可以改按「停用」。
        </ConfirmDialog>
      )}
    </>
  );
}

/** 發布前的摘要：這次會用的模型、RAG 知識庫、回答規則、文字產生設定參數與授權對象，避免發布到另一組設定。 */
export function PublishSummary({ model, docs, prompt = '不使用', rules, params, grants }: { model: string; docs: string; prompt?: string; rules: string; params: string; grants: string[] }) {
  return (
    <div data-testid="publish-summary" aria-label="發布內容摘要" role="group">
      <InfoList
        items={[
          { label: '模型', value: model },
          { label: 'RAG 知識庫', value: docs },
          { label: 'Prompt Template', value: prompt },
          { label: 'System Prompt', value: rules || '（沒有設定）' },
          { label: '文字產生設定參數', value: params },
          { label: '授權對象', value: grants.length ? grants.join('、') : '（還沒有指定）' },
        ]}
      />
    </div>
  );
}
