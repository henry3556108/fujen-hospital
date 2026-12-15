import { useEffect, useRef, useState, type FormEvent } from 'react';
import { Link } from 'react-router-dom';
import { ApiError, isInterrupted } from '../../api/client';
import { recheck } from '../../api/recheck';
import type { Project } from '../../api/types';
import { useResource } from '../../api/useResource';
import { useSession } from '../../auth/SessionContext';
import { Alert, ApiErrorAlert } from '../../components/Alert';
import { ConfirmDialog } from '../../components/ConfirmDialog';
import { FileInput } from '../../components/FileInput';
import { Icon, PageHeader, SlideOver, Toast, usePaged, useSlideOverClose } from '../../components/ui';
import { invalidAccessions, parseAccessionFile, parseAccessions } from '../imaging/AllowlistEditor';
import './admin.css';
import { mibToGb, tierModelText, type CapacityLayout, type GpuCapacity, type GpuGroup } from '../scheduling/types';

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

export interface FormValues {
  name: string;
  description: string;
  gpu_group: string;
  /** 新增專案時的 Accession Number 清單（文字框內容，一行一筆）；編輯時不用 */
  accessions?: string;
}

const EMPTY: FormValues = { name: '', description: '', gpu_group: '', accessions: '' };

/** 招標四-6：新增專案時一併設定 Accession Number 清單（貼上或上傳 .csv／.txt）；留空＝不限制 */
function AccessionField({ value, onChange }: { value: string; onChange: (v: string) => void }) {
  const [note, setNote] = useState<string | null>(null);
  const [fileError, setFileError] = useState<string | null>(null);
  const list = parseAccessions(value);
  const bad = invalidAccessions(list);

  async function readFile(file: File | undefined) {
    setNote(null);
    setFileError(null);
    if (!file) return;
    if (!/\.(csv|txt)$/i.test(file.name)) {
      setFileError(`「${file.name}」不是 .csv 或 .txt 檔。`);
      return;
    }
    const parsed = parseAccessionFile(file.name, await file.text());
    onChange(parsed.join('\n'));
    setNote(`已讀入「${file.name}」，共 ${parsed.length} 筆（重複的已去掉）。`);
  }

  return (
    <fieldset className="field adm-new-accessions">
      <legend>檢查編號（Accession）清單（選填）</legend>
      <label htmlFor="new-accessions">限制專案能存取的影像（一行一筆，也可以直接貼上）</label>
      <textarea
        id="new-accessions"
        className="textarea"
        rows={4}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        aria-describedby="new-accessions-hint"
        aria-invalid={bad.length > 0 || undefined}
        spellCheck={false}
      />
      <label htmlFor="new-accessions-file" className="field__hint">
        或上傳清單檔（.csv、.txt）
      </label>
      <FileInput id="new-accessions-file" accept=".csv,.txt,text/csv,text/plain" onFiles={(files) => void readFile(files[0])} />
      {note && <p className="field__hint">{note}</p>}
      {fileError && <Alert tone="error">{fileError}</Alert>}
      <span id="new-accessions-hint" className="field__hint">
        {list.length === 0
          ? '留空代表不限制：專案內的影像都看得到。建立後可在專案的「檢查編號（Accession）清單」分頁修改。'
          : `目前輸入 ${list.length} 筆；建立後專案成員只看得到清單內的影像。`}
      </span>
      {bad.length > 0 && (
        <Alert tone="warning">
          格式不符 {bad.length} 筆：{bad.slice(0, 5).join('、')}
          {bad.length > 5 ? '…' : ''}。最多 16 個字元，只能用英數字、句點、底線、連字號。
        </Alert>
      )}
    </fieldset>
  );
}
const MODE_SHORT: Record<string, string> = { exclusive: '獨佔', shared: '共享' };

/**
 * GPU 群組選單的選項：不綁定＋已定義的群組；目前綁定的群組若已不存在也列出（標示），避免編輯時被默默改掉。
 * 有 GPU 區塊設定時用區塊的說法（與 GPU Dashboard 一致，smoke G1-11）：「gpu-shared（共享區塊，任務上限 18.3 GB）」
 * 「gpu-exclusive（獨佔區塊 ×2，每塊 24.0 GB）」；設了等級的群組前面加等級，型號在 GPU Dashboard 看。沒有區塊設定（舊版 API）時沿用張數。
 */
export function groupOptions(groups: GpuGroup[] | null, current: string, layout: CapacityLayout | null = null): { value: string; label: string }[] {
  const options = [{ value: '', label: '不綁定' }];
  for (const g of groups ?? []) {
    let detail: string;
    const tier = g.gpu_tier ? `${g.gpu_tier}，` : '';   // 區塊說法只帶等級，型號在 GPU Dashboard（選項太長會被截斷）
    if (layout && g.pool === 'gpu-shared') detail = `${tier}共享區塊，任務上限 ${mibToGb(layout.shared.max_vram_mib)}`;
    else if (layout && g.pool === 'gpu-exclusive') detail = `${tier}獨佔區塊 ×${layout.exclusive.blocks}，每塊 ${mibToGb(layout.exclusive.max_vram_mib)}`;
    else detail = `${[g.gpu_tier ? tierModelText(g) : '', MODE_SHORT[g.mode] ?? g.mode].filter(Boolean).join('，')}，${g.gpu_count} 張`;
    options.push({ value: g.name, label: `${g.name}（${detail}）` });
  }
  if (current && !(groups ?? []).some((g) => g.name === current)) {
    options.push({ value: current, label: groups ? `${current}（已不存在）` : current });
  }
  return options;
}

function invalid(error: unknown, field: string): boolean {
  return error instanceof ApiError && error.fieldErrors.some((f) => f.field === field);
}

export function ProjectForm({
  title,
  initial,
  submitLabel,
  onSubmit,
  onCancel,
  groups,
  groupsError,
  keepValues = false,
  bare = false,
  onDirtyChange,
}: {
  title: string;
  initial: FormValues;
  submitLabel: string;
  onSubmit: (v: FormValues) => Promise<void>;
  onCancel?: () => void;
  groups: GpuGroup[] | null;
  groupsError: unknown;
  /** 儲存後保留欄位內容（單一專案頁） */
  keepValues?: boolean;
  /** 放在 SlideOver 裡：不畫卡片外框與標題（標題由面板顯示） */
  bare?: boolean;
  /** 欄位與初始值不同時回報（SlideOver 關閉前確認用） */
  onDirtyChange?: (dirty: boolean) => void;
}) {
  const [values, setValues] = useState(initial);
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  const idp = title === '新增專案' ? 'new' : 'edit';
  // GPU 區塊設定（有的話選項用區塊的說法）；讀不到就沿用張數
  const { api } = useSession();
  const capacity = useResource(() => api.get<GpuCapacity>('/api/admin/cluster/gpu-capacity').catch(() => null));
  const dirty = (Object.keys(values) as (keyof FormValues)[]).some((k) => (values[k] ?? '') !== (initial[k] ?? ''));
  useEffect(() => onDirtyChange?.(dirty), [dirty, onDirtyChange]);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await onSubmit(values);
      if (!onCancel && !keepValues) setValues(EMPTY);
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  }

  const set = (k: keyof FormValues) => (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement>) =>
    setValues((v) => ({ ...v, [k]: e.target.value }));

  return (
    <form aria-label={title} className={bare ? 'adm-form-panel' : 'ui-card adm-form-card'} onSubmit={submit} noValidate>
      {!bare && <h2 className="ui-card__title">{title}</h2>}
      <ApiErrorAlert error={groupsError} />
      <div className="adm-form">
        <div className="field">
          <label htmlFor={`${idp}-name`}>專案名稱（必填）</label>
          <input
            id={`${idp}-name`}
            className="input"
            value={values.name}
            onChange={set('name')}
            aria-required="true"
            aria-invalid={invalid(error, 'name') || undefined}
          />
        </div>
        <div className="field">
          <label htmlFor={`${idp}-description`}>說明</label>
          <input id={`${idp}-description`} className="input" value={values.description} onChange={set('description')} />
        </div>
        <div className="field">
          <label htmlFor={`${idp}-gpu`}>GPU 群組</label>
          <select
            id={`${idp}-gpu`}
            className="select"
            value={values.gpu_group}
            onChange={set('gpu_group')}
            aria-describedby={`${idp}-gpu-hint`}
          >
            {groupOptions(groups, values.gpu_group, capacity.data?.layout ?? null).map((o) => (
              <option key={o.value} value={o.value}>
                {o.label}
              </option>
            ))}
          </select>
          <span id={`${idp}-gpu-hint`} className="field__hint">
            群組在「GPU／CPU 伺服器管理 › GPU 群組」定義
          </span>
        </div>
        {idp === 'new' && <AccessionField value={values.accessions ?? ''} onChange={(accessions) => setValues((v) => ({ ...v, accessions }))} />}
      </div>
      {/* 錯誤顯示在送出鈕旁 */}
      <ApiErrorAlert error={error} />
      <div className="row-actions">
        <button type="submit" className="btn btn--primary" disabled={busy}>
          {submitLabel}
        </button>
        <PanelCancelButton fallback={onCancel} />
      </div>
    </form>
  );
}

export function ProjectsPage() {
  // 新增／改名／刪除專案後重新讀取「我的專案」，其他頁的專案下拉（例如「測試工作」）不必重新整理就有新專案（walk A1 #20）
  const { api, refreshMe } = useSession();
  const projects = useResource(() => api.get<Project[]>('/api/admin/projects'));
  const groups = useResource(() => api.get<GpuGroup[]>('/api/admin/gpu-groups'));
  const [notice, setNotice] = useState<string | null>(null);
  const [editing, setEditing] = useState<Project | null>(null);
  const [creating, setCreating] = useState(false);
  const [formDirty, setFormDirty] = useState(false);
  const [deleting, setDeleting] = useState<Project | null>(null);
  const [deleteError, setDeleteError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  async function create(v: FormValues) {
    const p = await api.post<Project & { accession_count?: number }>('/api/admin/projects', {
      name: v.name,
      description: v.description,
      gpu_group: v.gpu_group || null,
      accession_numbers: parseAccessions(v.accessions ?? ''),
    });
    setNotice(
      p.accession_count
        ? `已新增專案「${p.name}」，檢查編號（Accession）清單共 ${p.accession_count} 筆`
        : `已新增專案「${p.name}」`,
    );
    closeForm();
    projects.reload();
    refreshMe();
  }

  async function update(v: FormValues) {
    if (!editing) return;
    const p = await api.patch<Project>(`/api/admin/projects/${editing.id}`, {
      name: v.name,
      description: v.description,
      gpu_group: v.gpu_group || null,
    });
    setNotice(`已更新專案「${p.name}」`);
    closeForm();
    projects.reload();
    refreshMe();
  }

  function closeForm() {
    setEditing(null);
    setCreating(false);
    setFormDirty(false);
  }

  async function confirmDelete() {
    if (!deleting) return;
    setBusy(true);
    setDeleteError(null);
    try {
      await api.delete(`/api/admin/projects/${deleting.id}`);
      setNotice(`已刪除專案「${deleting.name}」`);
      setDeleting(null);
      projects.reload();
      refreshMe();
    } catch (e) {
      if (isInterrupted(e)) {
        // 連線中斷（例如 FHIR 資料多、刪除要數十秒）：伺服器可能已刪除或仍在刪除，重新讀取專案清單確認
        const target = deleting;
        const gone = await recheck(() => api.get<Project[]>('/api/admin/projects'), (list) => (list.some((p) => p.id === target.id) ? null : true),
          { cancelled: () => !alive.current });
        if (!alive.current) return;
        setDeleting(null);
        if (gone) {
          setNotice(`已刪除專案「${target.name}」（連線曾中斷，已重新讀取專案清單確認）`);
          projects.reload();
          refreshMe();
        } else {
          setDeleteError(new ApiError(0, `連線中斷，刪除專案「${target.name}」可能仍在伺服器執行；請稍後重新整理專案清單，確認還在再決定是否重刪。`, [], 'interrupted'));
          projects.reload();
        }
        return;
      }
      setDeleteError(e);
      setDeleting(null);
    } finally {
      if (alive.current) setBusy(false);
    }
  }

  // 搜尋專案名稱或說明（正式機有很多測試專案，smoke G1-05）
  const [q, setQ] = useState('');
  const needle = q.trim().toLowerCase();
  const shown = (projects.data ?? []).filter(
    (p) => !needle || p.name.toLowerCase().includes(needle) || (p.description ?? '').toLowerCase().includes(needle),
  );
  const { rows, pager } = usePaged(projects.data ? shown : null, { label: '專案列表分頁' });
  const formTitle = editing ? '編輯專案' : '新增專案';
  const form = editing ? (
    <ProjectForm
      key={editing.id}
      bare
      title="編輯專案"
      submitLabel="儲存"
      initial={{ name: editing.name, description: editing.description, gpu_group: editing.gpu_group ?? '' }}
      onSubmit={update}
      onCancel={closeForm}
      onDirtyChange={setFormDirty}
      groups={groups.data}
      groupsError={groups.error}
    />
  ) : (
    <ProjectForm
      bare
      title="新增專案"
      submitLabel="新增專案"
      initial={EMPTY}
      onSubmit={create}
      onCancel={closeForm}
      onDirtyChange={setFormDirty}
      groups={groups.data}
      groupsError={groups.error}
    />
  );

  return (
    <div className="adm-page">
      <PageHeader
        title="專案管理"
        subtitle="點專案名稱設定 GPU 群組、成員與權限、標註群組、檢查編號（Accession）清單。"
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
            新增專案 ＋
          </button>
        }
      />
      <Toast message={notice} onClose={() => setNotice(null)} />
      <ApiErrorAlert error={deleteError} />
      <ApiErrorAlert error={projects.error} />
      <SlideOver open={creating || !!editing} title={formTitle} onClose={closeForm} dirty={formDirty} dirtyMessage="專案設定還沒儲存。" width="32rem">
        {form}
      </SlideOver>
      <section className="ui-card adm-card" aria-labelledby="projects-title">
        <div className="ui-card__head">
          <h2 id="projects-title" className="ui-card__title">
            專案列表{projects.data ? (needle ? `（符合 ${shown.length}／${projects.data.length} 個）` : `（${projects.data.length} 個）`) : ''}
          </h2>
        </div>
        <div className="adm-toolbar">
          <div className="adm-search">
            <Icon name="search" />
            <input
              className="input"
              type="search"
              aria-label="搜尋專案名稱或說明"
              placeholder="搜尋專案名稱或說明"
              value={q}
              onChange={(e) => setQ(e.target.value)}
            />
          </div>
        </div>
      <div className="table-wrap">
        <table aria-label="專案列表">
          <thead>
            <tr>
              <th scope="col">專案名稱</th>
              <th scope="col">說明</th>
              <th scope="col">GPU 群組</th>
              <th scope="col">操作</th>
            </tr>
          </thead>
          <tbody>
            {projects.loading && !projects.data && (
              <tr>
                <td colSpan={4} role="status">
                  載入中…
                </td>
              </tr>
            )}
            {rows.map((p) => (
              <tr key={p.id}>
                <th scope="row">
                  <Link to={`/admin/projects/${p.id}`}>{p.name}</Link>
                </th>
                <td>{p.description || '—'}</td>
                <td>{p.gpu_group ?? '未綁定'}</td>
                <td>
                  <div className="adm-row-btns">
                    <Link to={`/admin/projects/${p.id}/members`} className="btn btn--secondary btn--small">
                      成員與權限
                    </Link>
                    <button
                      type="button"
                      className="btn btn--secondary btn--small"
                      aria-label={`編輯 ${p.name}`}
                      onClick={() => {
                        setNotice(null);
                        setCreating(false);
                        setEditing(p);
                      }}
                    >
                      編輯
                    </button>
                    <button
                      type="button"
                      className="btn btn--small adm-btn--danger-outline"
                      aria-label={`刪除 ${p.name}`}
                      onClick={() => {
                        setNotice(null);
                        setDeleting(p);
                      }}
                    >
                      刪除
                    </button>
                  </div>
                </td>
              </tr>
            ))}
            {projects.data?.length === 0 && (
              <tr>
                <td colSpan={4}>目前沒有專案</td>
              </tr>
            )}
            {!!projects.data?.length && shown.length === 0 && (
              <tr>
                <td colSpan={4}>沒有符合「{q}」的專案。</td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
      {pager}
      </section>

      {deleting && (
        <ConfirmDialog
          title="刪除專案"
          confirmLabel="確認刪除"
          busy={busy}
          // 刪專案會同步清掉這個專案的 FHIR 租戶資料，資料多時要數十秒（十一-3 走查）
          busyLabel="刪除中…（含 FHIR 資料，可能需要數十秒）"
          onConfirm={() => void confirmDelete()}
          onCancel={() => setDeleting(null)}
        >
          <p>
            確定要刪除專案「<strong>{deleting.name}</strong>」嗎？專案成員資格會一併移除，此動作無法復原。
          </p>
        </ConfirmDialog>
      )}
    </div>
  );
}
