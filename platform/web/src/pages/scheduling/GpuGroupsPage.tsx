import { useState, type FormEvent } from 'react';
import { ApiError } from '../../api/client';
import { relabel } from '../../api/relabel';
import { useResource } from '../../api/useResource';
import { useSession } from '../../auth/SessionContext';
import { Alert, ApiErrorAlert, Card, ConfirmDialog, SlideOver, Toast, useSlideOverClose } from '../../components/ui';
import { SchedulingPage } from './SchedulingRoutes';
import { GPU_TIERS, MODE_LABELS, POOL_LABELS, POOL_MODES, type GpuGroup, type GpuMode, type GpuPool } from './types';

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

const PATH = '/api/admin/gpu-groups';
const POOLS = Object.keys(POOL_MODES) as GpuPool[];

interface FormValues {
  name: string;
  pool: GpuPool;
  gpu_count: string;
  gpu_model: string;
  gpu_tier: string;
}

const EMPTY: FormValues = { name: '', pool: 'gpu-exclusive', gpu_count: '1', gpu_model: '', gpu_tier: '' };

/** 新增／編輯 GPU 群組：從右滑出的面板；有修改時關閉會先確認，成功後由呼叫端關閉面板 */
function GroupForm({
  title,
  initial,
  editing,
  submitLabel,
  onSubmit,
  onCancel,
}: {
  title: string;
  initial: FormValues;
  editing: boolean;
  submitLabel: string;
  onSubmit: (v: FormValues) => Promise<void>;
  onCancel: () => void;
}) {
  const [values, setValues] = useState(initial);
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  const idp = editing ? 'edit-group' : 'new-group';

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await onSubmit(values);
    } catch (err) {
      setError(relabel(err, { name: '群組名稱' }));
    } finally {
      setBusy(false);
    }
  }

  const nameInvalid = error instanceof ApiError && error.fieldErrors.some((f) => f.field === 'name');

  const dirty = (Object.keys(initial) as (keyof FormValues)[]).some((k) => values[k] !== initial[k]);

  return (
    <SlideOver open title={title} onClose={onCancel} dirty={dirty} dirtyMessage="GPU 群組設定還沒儲存。">
      <form aria-label={title} className="sch-form" onSubmit={submit} noValidate>
        <div className="stack">
          <div className="field">
            <label htmlFor={`${idp}-name`}>群組名稱（必填）</label>
            <input
              id={`${idp}-name`}
              className="input"
              value={values.name}
              disabled={editing}
              onChange={(e) => setValues((v) => ({ ...v, name: e.target.value }))}
              aria-required="true"
              aria-invalid={nameInvalid || undefined}
            />
          </div>
          <div className="field">
            <label htmlFor={`${idp}-pool`}>GPU 池</label>
            <select
              id={`${idp}-pool`}
              className="select"
              value={values.pool}
              onChange={(e) => setValues((v) => ({ ...v, pool: e.target.value as GpuPool }))}
              aria-describedby={`${idp}-pool-hint`}
            >
              {POOLS.map((p) => (
                <option key={p} value={p}>
                  {POOL_LABELS[p]}
                </option>
              ))}
            </select>
            <span id={`${idp}-pool-hint`} className="field__hint">
              模式跟著 GPU 池：{MODE_LABELS[POOL_MODES[values.pool]]}
            </span>
          </div>
          <div className="field">
            <label htmlFor={`${idp}-count`}>GPU 數量</label>
            <input
              id={`${idp}-count`}
              className="input"
              type="number"
              inputMode="numeric"
              min={1}
              value={values.gpu_count}
              onChange={(e) => setValues((v) => ({ ...v, gpu_count: e.target.value }))}
            />
          </div>
          <div className="field">
            <label htmlFor={`${idp}-model`}>GPU 型號（選填）</label>
            <input
              id={`${idp}-model`}
              className="input"
              maxLength={128}
              placeholder="例如 NVIDIA RTX PRO 6000 Blackwell"
              value={values.gpu_model}
              onChange={(e) => setValues((v) => ({ ...v, gpu_model: e.target.value }))}
              aria-describedby={`${idp}-model-hint`}
            />
            <span id={`${idp}-model-hint`} className="field__hint">
              不填時使用節點標籤 nvidia.com/gpu.product 偵測到的型號。LLM 模型「載入設定」的 GPU 類型會列出群組與型號。
            </span>
          </div>
          <div className="field">
            <label htmlFor={`${idp}-tier`}>GPU 等級</label>
            <select
              id={`${idp}-tier`}
              className="select"
              value={values.gpu_tier}
              onChange={(e) => setValues((v) => ({ ...v, gpu_tier: e.target.value }))}
              aria-describedby={`${idp}-tier-hint`}
            >
              <option value="">未設定</option>
              {GPU_TIERS.map((t) => (
                <option key={t} value={t}>
                  {t}
                </option>
              ))}
            </select>
            <span id={`${idp}-tier-hint`} className="field__hint">
              依 GPU 等級分群：專案選 GPU 群組與 GPU Dashboard 會顯示「等級・型號」。
            </span>
          </div>
        </div>
        <Alert tone="info">群組建立後，可在「專案」指派給專案使用，並在「佇列排程」調整工作先後。</Alert>
        <ApiErrorAlert error={error} />
        <div className="sch-form__actions">
          <button type="submit" className="btn btn--primary btn--block" disabled={busy}>
            {submitLabel}
          </button>
          <PanelCancelButton className="btn btn--secondary btn--block" />
        </div>
      </form>
    </SlideOver>
  );
}

/** TC-C01-02 GPU 群組：建立、修改、刪除；仍綁定專案時不可刪（409）。 */
export function GpuGroupsPage() {
  const { api } = useSession();
  const groups = useResource(() => api.get<GpuGroup[]>(PATH));
  const [notice, setNotice] = useState<string | null>(null);
  const [editing, setEditing] = useState<GpuGroup | null>(null);
  const [creating, setCreating] = useState(false);
  const [deleting, setDeleting] = useState<GpuGroup | null>(null);
  const [deleteError, setDeleteError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);

  const body = (v: FormValues) => ({ pool: v.pool, mode: POOL_MODES[v.pool], gpu_count: Number(v.gpu_count), gpu_model: v.gpu_model.trim(), gpu_tier: v.gpu_tier });

  async function create(v: FormValues) {
    const g = await api.post<GpuGroup>(PATH, { name: v.name, ...body(v) });
    setNotice(`已新增 GPU 群組「${g.name}」`);
    setCreating(false);
    groups.reload();
  }

  async function update(v: FormValues) {
    if (!editing) return;
    const g = await api.patch<GpuGroup>(`${PATH}/${encodeURIComponent(editing.name)}`, body(v));
    setNotice(`已更新 GPU 群組「${g.name}」`);
    setEditing(null);
    groups.reload();
  }

  async function confirmDelete() {
    if (!deleting) return;
    setBusy(true);
    setDeleteError(null);
    try {
      await api.delete(`${PATH}/${encodeURIComponent(deleting.name)}`);
      setNotice(`已刪除 GPU 群組「${deleting.name}」`);
      groups.reload();
    } catch (e) {
      setDeleteError(e);
    } finally {
      setDeleting(null);
      setBusy(false);
    }
  }

  const panel = editing ? (
    <GroupForm
      key={editing.name}
      title="編輯 GPU 群組"
      submitLabel="儲存"
      editing
      initial={{ name: editing.name, pool: editing.pool as GpuPool, gpu_count: String(editing.gpu_count), gpu_model: editing.gpu_model ?? '', gpu_tier: editing.gpu_tier ?? '' }}
      onSubmit={update}
      onCancel={() => setEditing(null)}
    />
  ) : creating ? (
    <GroupForm title="新增 GPU 群組" submitLabel="新增群組" editing={false} initial={EMPTY} onSubmit={create} onCancel={() => setCreating(false)} />
  ) : null;

  return (
    <SchedulingPage
      title="GPU／CPU 伺服器管理"
      subtitle="管理 GPU 資源、群組與叢集節點"
      actions={
        <button
          type="button"
          className="btn btn--primary"
          onClick={() => {
            setNotice(null);
            setEditing(null);
            setCreating(true);
          }}
        >
          新增 GPU 群組 ＋
        </button>
      }
    >
      <p className="text-muted">專案綁定一個 GPU 群組後，該專案的訓練工作會進入這個群組所在 GPU 池的佇列。</p>
      <Toast message={notice} onClose={() => setNotice(null)} />
      {panel}
      <ApiErrorAlert error={deleteError} />
      <ApiErrorAlert error={groups.error} />
      <Card title="GPU 群組" flush>
      <div className="table-wrap">
        <table aria-label="GPU 群組列表">
          <thead>
            <tr>
              <th scope="col">群組名稱</th>
              <th scope="col">GPU 池</th>
              <th scope="col">模式</th>
              <th scope="col" className="num">
                GPU 數量
              </th>
              <th scope="col">佇列</th>
              <th scope="col">GPU 等級</th>
              <th scope="col">GPU 型號</th>
              <th scope="col">操作</th>
            </tr>
          </thead>
          <tbody>
            {groups.loading && !groups.data && (
              <tr>
                <td colSpan={8} role="status">
                  載入中…
                </td>
              </tr>
            )}
            {groups.data?.map((g) => (
              <tr key={g.name}>
                <th scope="row">{g.name}</th>
                <td>{g.pool}</td>
                <td>{MODE_LABELS[g.mode as GpuMode] ?? g.mode}</td>
                <td className="num">{g.gpu_count}</td>
                <td>{g.queue}</td>
                <td>{g.gpu_tier || '未設定'}</td>
                <td>
                  {g.model_label || '未設定'}
                  {!g.gpu_model && g.model_label && <span className="field__hint">（節點標籤偵測）</span>}
                </td>
                <td>
                  <div className="row-actions">
                    <button
                      type="button"
                      className="btn btn--secondary btn--small"
                      aria-label={`編輯 ${g.name}`}
                      onClick={() => {
                        setNotice(null);
                        setEditing(g);
                      }}
                    >
                      編輯
                    </button>
                    <button
                      type="button"
                      className="btn btn--secondary btn--small"
                      aria-label={`刪除 ${g.name}`}
                      onClick={() => {
                        setNotice(null);
                        setDeleteError(null);
                        setDeleting(g);
                      }}
                    >
                      刪除
                    </button>
                  </div>
                </td>
              </tr>
            ))}
            {groups.data?.length === 0 && (
              <tr>
                <td colSpan={8}>目前沒有 GPU 群組</td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
      </Card>

      {deleting && (
        <ConfirmDialog
          title="刪除 GPU 群組"
          confirmLabel="確認刪除"
          busy={busy}
          onConfirm={() => void confirmDelete()}
          onCancel={() => setDeleting(null)}
        >
          <p>
            確定要刪除 GPU 群組「<strong>{deleting.name}</strong>」嗎？仍有專案綁定時無法刪除。
          </p>
        </ConfirmDialog>
      )}
    </SchedulingPage>
  );
}
