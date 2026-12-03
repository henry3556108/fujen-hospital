// 研究區「專案設定」（招標三-4「User：可管理專案(Project)」）：
// 專案的計畫主持人（PI）管理自己主持的專案：編修專案說明、加入／移除成員、調整成員角色與功能權限。
// 新增／刪除／改名專案、GPU 群組、指派 PI 仍在管理後台（Admin）。後端規則見 platform/api routers/project_manage.py。
import { useEffect, useState, type FormEvent } from 'react';
import {
  DEFAULT_ROLE_PERMISSIONS,
  PERMISSIONS,
  PERMISSION_LABELS,
  ROLES,
  ROLE_LABELS,
  type Permission,
  type Role,
} from '../../api/types';
import { useResource } from '../../api/useResource';
import { useMe, useSession } from '../../auth/SessionContext';
import { Alert, ApiErrorAlert } from '../../components/Alert';
import { ConfirmDialog } from '../../components/ConfirmDialog';
import { Card, InfoList, PageHeader } from '../../components/ui';
import { AccessDenied } from '../SimplePages';
import { ProjectAccessInfo } from '../../components/ProjectAccessInfo';

interface ManagedMember {
  user_id: number;
  username: string;
  role: Role;
  enabled: boolean;
  permissions: Permission[];
  /** false：自己或其他 PI，只有系統管理者能調整 */
  editable: boolean;
}

interface ManageOverview {
  project: { id: number; name: string; description: string; gpu_group: string | null };
  as_admin: boolean;
  members: ManagedMember[];
}

const PI: Role = 'principal_investigator';
const ordered = (ps: Iterable<Permission>) => {
  const set = new Set(ps);
  return PERMISSIONS.filter((p) => set.has(p));
};
const permText = (ps: Permission[]) => ordered(ps).map((p) => PERMISSION_LABELS[p]).join('、') || '（無）';

/** 只有 Admin 或目前專案的 PI 能進入 */
export function canManageProject(accountType: string, role: Role | null | undefined): boolean {
  return accountType === 'admin' || role === PI;
}

export function ProjectSettingsPage() {
  const me = useMe();
  const { project } = useSession();
  if (!project) return <AccessDenied reason="你尚未加入任何專案，請聯絡管理者將你加入專案。" />;
  if (!canManageProject(me.account_type, project.role)) {
    return <AccessDenied reason={`只有專案「${project.name}」的計畫主持人（PI）或系統管理者可以使用「專案設定」。`} />;
  }
  return <ProjectSettings projectId={project.id} />;
}

function ProjectSettings({ projectId }: { projectId: number }) {
  const { api, refreshMe } = useSession();
  const me = useMe();
  const base = `/api/projects/${projectId}/manage`;
  const data = useResource(() => api.get<ManageOverview>(base), [base]);
  const d = data.data;

  // null＝還沒動過，顯示伺服器上的說明
  const [draft, setDraft] = useState<string | null>(null);
  const description = draft ?? d?.project.description ?? '';
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);

  const [username, setUsername] = useState('');
  const [role, setRole] = useState<Role>('viewer');
  const [perms, setPerms] = useState<Permission[]>([...DEFAULT_ROLE_PERMISSIONS.viewer]);
  const [suggestions, setSuggestions] = useState<{ username: string; member: boolean }[]>([]);
  const [removing, setRemoving] = useState<ManagedMember | null>(null);

  const members = d?.members ?? [];
  const existing = members.find((m) => m.username === username.trim()) ?? null;
  const roleChoices = ROLES.filter((r) => d?.as_admin || r !== PI);

  // 帳號開頭查詢（加入成員用）
  useEffect(() => {
    const q = username.trim();
    if (!q) {
      setSuggestions([]);
      return;
    }
    let cancelled = false;
    const t = setTimeout(() => {
      api
        .get<{ username: string; member: boolean }[]>(`${base}/user-lookup?q=${encodeURIComponent(q)}`)
        .then((rows) => !cancelled && setSuggestions(rows))
        .catch(() => !cancelled && setSuggestions([]));
    }, 250);
    return () => {
      cancelled = true;
      clearTimeout(t);
    };
  }, [api, base, username]);

  function begin() {
    setNotice(null);
    setError(null);
    setBusy(true);
  }

  async function saveDescription(e: FormEvent) {
    e.preventDefault();
    begin();
    try {
      await api.put(`${base}/description`, { description });
      setNotice('已儲存專案說明');
      setDraft(null);
      data.reload();
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  }

  function edit(m: ManagedMember) {
    setNotice(null);
    setError(null);
    setUsername(m.username);
    setRole(m.role);
    setPerms(ordered(m.permissions));
    document.getElementById('pm-username')?.focus();
  }

  function changeRole(r: Role) {
    setRole(r);
    setPerms([...DEFAULT_ROLE_PERMISSIONS[r]]); // 換角色時權限重設為該角色預設
  }

  function toggle(p: Permission) {
    setPerms((cur) => (cur.includes(p) ? cur.filter((x) => x !== p) : ordered([...cur, p])));
  }

  async function saveMember(e: FormEvent) {
    e.preventDefault();
    const name = username.trim();
    if (!name) {
      setError(new Error('請輸入要加入的帳號'));
      return;
    }
    begin();
    try {
      await api.put(`${base}/members/${encodeURIComponent(name)}`, { role, permissions: ordered(perms) });
      setNotice(`${existing ? '已調整' : '已加入'}「${name}」：${ROLE_LABELS[role]}（權限：${permText(perms)}）`);
      setUsername('');
      setRole('viewer');
      setPerms([...DEFAULT_ROLE_PERMISSIONS.viewer]);
      data.reload();
      refreshMe();
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  }

  async function confirmRemove() {
    if (!removing) return;
    const name = removing.username;
    begin();
    try {
      await api.delete(`${base}/members/${encodeURIComponent(name)}`);
      setNotice(`已將「${name}」移出專案`);
      data.reload();
      refreshMe();
    } catch (err) {
      setError(err);
    } finally {
      setRemoving(null);
      setBusy(false);
    }
  }

  return (
    <>
      <PageHeader title="專案設定" subtitle={d?.project.name} />
      <p className="text-muted">
        你是這個專案的{d?.as_admin ? '系統管理者' : '計畫主持人（PI）'}，可以編修專案說明、加入或移除成員、調整成員的角色與功能權限。變更都會記入稽核紀錄。
        專案名稱、GPU 群組與計畫主持人由系統管理者在管理後台設定。
      </p>
      {data.loading && !d && <p role="status">載入中…</p>}
      <ApiErrorAlert error={data.error} />
      {notice && <Alert tone="success">{notice}</Alert>}
      <ApiErrorAlert error={error} />

      {d && (
        <>
          <Card title="專案資訊">
            <InfoList
              items={[
                { label: '專案名稱', value: d.project.name },
                { label: 'GPU 群組', value: d.project.gpu_group ?? '（未設定）' },
              ]}
            />
            <ProjectAccessInfo projectId={d.project.id} />
            <form aria-label="編修專案說明" onSubmit={saveDescription} noValidate>
              <div className="field">
                <label htmlFor="pm-description">專案說明</label>
                <textarea
                  id="pm-description"
                  className="input"
                  rows={3}
                  maxLength={1024}
                  value={description}
                  onChange={(e) => setDraft(e.target.value)}
                />
              </div>
              <button type="submit" className="btn btn--primary" disabled={busy || description === d.project.description}>
                儲存說明
              </button>
            </form>
          </Card>

          <Card title={`成員與角色（${members.length} 人）`} flush>
            <div className="table-wrap">
              <table aria-label="專案成員">
                <thead>
                  <tr>
                    <th scope="col">帳號</th>
                    <th scope="col">角色</th>
                    <th scope="col">功能權限</th>
                    <th scope="col">操作</th>
                  </tr>
                </thead>
                <tbody>
                  {members.map((m) => (
                    <tr key={m.user_id}>
                      <th scope="row">
                        {m.username}
                        {m.username === me.username && '（你）'}
                        {!m.enabled && <span className="text-muted">（已停用）</span>}
                      </th>
                      <td>{ROLE_LABELS[m.role] ?? m.role}</td>
                      <td>{permText(m.permissions)}</td>
                      <td>
                        {m.editable ? (
                          <>
                            <button type="button" className="btn btn--secondary btn--small" onClick={() => edit(m)} aria-label={`調整 ${m.username}`}>
                              調整
                            </button>{' '}
                            <button
                              type="button"
                              className="btn btn--danger btn--small"
                              onClick={() => setRemoving(m)}
                              aria-label={`移除 ${m.username}`}
                            >
                              移除
                            </button>
                          </>
                        ) : (
                          <span className="text-muted">由系統管理者調整</span>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </Card>

          <Card title={existing ? '調整成員' : '加入成員'}>
            <form aria-label="設定專案成員" onSubmit={saveMember} noValidate>
              <div className="field">
                <label htmlFor="pm-username">帳號</label>
                <input
                  id="pm-username"
                  className="input"
                  list="pm-username-options"
                  autoComplete="off"
                  value={username}
                  placeholder="輸入帳號開頭，例如 md"
                  onChange={(e) => setUsername(e.target.value)}
                />
                <datalist id="pm-username-options">
                  {suggestions.map((s) => (
                    <option key={s.username} value={s.username}>
                      {s.member ? '已是成員' : '尚未加入'}
                    </option>
                  ))}
                </datalist>
              </div>
              <div className="field">
                <label htmlFor="pm-role">角色</label>
                <select id="pm-role" className="select" value={role} onChange={(e) => changeRole(e.target.value as Role)}>
                  {roleChoices.map((r) => (
                    <option key={r} value={r}>
                      {ROLE_LABELS[r]}
                    </option>
                  ))}
                </select>
              </div>
              <fieldset className="field">
                <legend>功能權限（選角色時帶入預設，可再調整）</legend>
                {PERMISSIONS.map((p) => (
                  <label key={p} className="checkbox">
                    <input type="checkbox" checked={perms.includes(p)} onChange={() => toggle(p)} /> {PERMISSION_LABELS[p]}
                  </label>
                ))}
              </fieldset>
              <button type="submit" className="btn btn--primary" disabled={busy}>
                {existing ? '儲存變更' : '加入成員'}
              </button>
            </form>
          </Card>
        </>
      )}

      {removing && (
        <ConfirmDialog
          title="移除成員"
          confirmLabel="移除"
          busy={busy}
          onConfirm={() => void confirmRemove()}
          onCancel={() => setRemoving(null)}
        >
          確定要將「{removing.username}」移出專案？移除後他立即不能使用這個專案，他在本專案的 API 存取權杖也會停用。
        </ConfirmDialog>
      )}
    </>
  );
}
