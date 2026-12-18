// MSW 模擬 platform/api：路徑、狀態碼與錯誤形狀都照後端（401/403/404/409/422）。
import { http, HttpResponse, type JsonBodyType } from 'msw';
import { DEFAULT_ROLE_PERMISSIONS, PERMISSIONS, ROLES, type Permission, type Role, type User } from '../api/types';
import { USERNAME_PATTERN, USERNAME_RULE } from '../api/username';
import { meFor, seedDb, type MockDb } from './data';
import { createDicomReceiveHandlers, resetDicomReceiveMock } from './dicomReceive';
import { createIntegrationHandlers, resetIntegrationMock } from './integration';
import { fhirHandlers, resetFhirMock } from './fhir';
import { createLabelingHandlers } from './labeling';
import { createInferenceHandlers } from './inference';
import { llmHandlers, resetLlmMock } from './llm';
import { trainingHandlers } from './training';
import { trainingStageHandlers } from './trainingStages';
import { mockStudyCounts, setMockAllowlist } from './imaging';
import { mockGpuGroupCount, mockJobs } from './scheduling';
import { mockDatasetCounts } from './tabular';
import { createOverviewHandlers } from './overview';

let db: MockDb = seedDb();
export function resetMockDb(): void {
  db = seedDb();
  resetFhirMock();
  resetLlmMock();
  resetDicomReceiveMock();
  resetIntegrationMock();
}
export function mockDb(): MockDb {
  return db;
}

const API = '*/api';
const json = (body: JsonBodyType, status = 200) => HttpResponse.json(body, { status });
const detail = (status: number, message: string) => json({ detail: message }, status);
const noContent = () => new HttpResponse(null, { status: 204 });

function validation(loc: string[], msg = 'String should have at least 1 character', type = 'string_too_short') {
  return json({ detail: [{ type, loc: ['body', ...loc], msg, input: '' }] }, 422);
}

function authUser(request: Request): User | Response {
  const auth = request.headers.get('authorization') ?? '';
  if (!auth.toLowerCase().startsWith('bearer ')) return detail(401, '未登入');
  const token = auth.slice(7);
  const m = /^test-token:(.+)$/.exec(token);
  if (!m) return detail(401, '登入已失效，請重新登入');
  const user = db.users.find((u) => u.username === m[1]);
  if (!user) return detail(401, '帳號不存在或已停用');
  if (user.enabled === false) return detail(401, '帳號已停用，請洽系統管理者');
  return user;
}

function requireAdmin(request: Request): User | Response {
  const u = authUser(request);
  if (u instanceof Response) return u;
  if (u.account_type !== 'admin') return detail(403, '需要 Admin 權限');
  return u;
}

/** 啟用中的 Admin 數（停用的不能登入，不算） */
const adminCount = () => db.users.filter((u) => u.account_type === 'admin' && u.enabled !== false).length;

async function body(request: Request): Promise<Record<string, unknown>> {
  try {
    return (await request.json()) as Record<string, unknown>;
  } catch {
    return {};
  }
}


/** 模擬稽核：與 platform/api 相同的欄位；來源固定為瀏覽器所在的 127.0.0.1。 */
function audit(actor: User, category: string, action: string, target: string, detail: Record<string, unknown> = {}) {
  db.audit.push({
    id: db.audit.length + 1,
    at: new Date().toISOString(),
    actor: actor.username,
    category,
    action,
    target,
    result: 'success',
    source_ip: '127.0.0.1',
    detail,
  });
}

/** 稽核紀錄所屬的專案：對象 project:{id}… 或內容的 project_id（同 platform/api routers/audit.py） */
function auditProjectOf(r: { target: string; detail: Record<string, unknown> }): number | null {
  const m = /^project:(\d+)(?=\/|$)/.exec(r.target);
  if (m) return Number(m[1]);
  const v = r.detail?.project_id;
  return typeof v === 'number' ? v : null;
}

/** 稽核查詢（/api/admin/audit 與 /api/projects/{id}/audit 共用）；scopedProject 不為 null 時只列該專案的紀錄 */
function auditPage(request: Request, scopedProject: number | null) {
  const q = new URL(request.url).searchParams;
  const page = Number(q.get('page') ?? 1);
  const size = Number(q.get('page_size') ?? 50);
  if (!(page >= 1) || !(size >= 1 && size <= 200)) return validation(['page'], 'Input should be valid', 'greater_than_equal');
  const category = q.get('category');
  const project = scopedProject ?? (q.get('project_id') ? Number(q.get('project_id')) : null);
  const actor = q.get('actor');
  const action = q.get('action');
  const result = q.get('result');
  const since = q.get('since') ? Date.parse(q.get('since')!) : null;
  const until = q.get('until') ? Date.parse(q.get('until')!) : null;
  if (since !== null && until !== null && until <= since) return detail(422, '結束時間不可早於或等於開始時間');
  const rows = db.audit
    .filter(
      (r) =>
        (!category || r.category === category) &&
        (!actor || r.actor === actor) &&
        (!action || r.action.startsWith(action)) &&
        (!result || r.result === result) &&
        (since === null || Date.parse(r.at) >= since) &&
        (until === null || Date.parse(r.at) < until) &&
        (project === null || auditProjectOf(r) === project),
    )
    .sort((x, y) => y.id - x.id);
  const items = rows.slice((page - 1) * size, page * size).map((r) => {
    const pid = auditProjectOf(r);
    return { ...r, project_id: pid, project_name: pid === null ? null : (db.projects.find((p) => p.id === pid)?.name ?? null) };
  });
  return json({ total: rows.length, page, page_size: size, items } as unknown as JsonBodyType);
}

function groupOut(g: MockDb['labelGroups'][number]) {
  const members = g.member_ids
    .map((id) => db.users.find((u) => u.id === id))
    .filter((u): u is User => !!u)
    .sort((x, y) => x.username.localeCompare(y.username))
    .map((u) => ({ user_id: u.id, username: u.username }));
  const { member_ids: _ids, ...rest } = g;
  return { ...rest, members };
}

const groupsOf = (pid: number) =>
  db.labelGroups
    .filter((g) => g.project_id === pid)
    .sort((x, y) => x.name.localeCompare(y.name))
    .map(groupOut);

function checkGroupMembers(pid: number, ids: number[]): Response | null {
  const missing = ids.filter((id) => !db.users.some((u) => u.id === id));
  if (missing.length) return detail(404, `找不到帳號 ${missing.join(', ')}`);
  const outsiders = ids
    .filter((id) => !db.memberships.some((m) => m.project_id === pid && m.user_id === id))
    .map((id) => db.users.find((u) => u.id === id)!.username)
    .sort();
  const project = db.projects.find((p) => p.id === pid)!;
  if (outsiders.length) return detail(409, `${outsiders.join('、')} 不是專案「${project.name}」的成員，請先在「專案成員」加入`);
  return null;
}

export const handlers = [
  http.get(`${API}/me`, ({ request }) => {
    const u = authUser(request);
    if (u instanceof Response) return u;
    return json(meFor(db, u.username) as unknown as JsonBodyType);
  }),
  // 登入／登出稽核：test 登入模式的 token 沒有登入工作階段（sid），後端不記（與真實 API 相同）
  ...['login-event', 'logout-event'].map((name) =>
    http.post(`${API}/me/${name}`, ({ request }) => {
      const u = authUser(request);
      if (u instanceof Response) return u;
      return json({ recorded: false });
    }),
  ),

  http.get(`${API}/admin/dashboard`, ({ request }) => {
    const a = requireAdmin(request);
    if (a instanceof Response) return a;
    const jobs = mockJobs();
    const studies = mockStudyCounts();
    const datasets = mockDatasetCounts();
    const byStatus: Record<string, number> = { queued: 0, running: 0, succeeded: 0, failed: 0, cancelled: 0 };
    for (const j of jobs) byStatus[j.status] = (byStatus[j.status] ?? 0) + 1;
    const sum = (m: Map<number, number>) => [...m.values()].reduce((x, y) => x + y, 0);
    return json({
      generated_at: new Date().toISOString(),
      accounts: {
        total: db.users.length,
        admin: db.users.filter((u) => u.account_type === 'admin').length,
        user: db.users.filter((u) => u.account_type === 'user').length,
      },
      projects: db.projects.length,
      memberships: db.memberships.length,
      labeling_groups: db.labelGroups.length,
      labeling_group_members: db.labelGroups.reduce((n, g) => n + g.member_ids.length, 0),
      tabular_datasets: sum(datasets),
      imaging_studies: sum(studies),
      gpu_groups: mockGpuGroupCount(),
      jobs: {
        total: jobs.length,
        by_status: byStatus,
        failures: {
          total: byStatus.failed ?? 0,
          unacknowledged: byStatus.failed ?? 0,
          demo_unacknowledged: 0,
          acknowledged: 0,
          by_reason: byStatus.failed ? [{ code: 'other', title: '工作失敗', count: byStatus.failed }] : [],
        },
      },
      per_project: db.projects.map((p) => ({
        id: p.id,
        name: p.name,
        gpu_group: p.gpu_group,
        members: db.memberships.filter((m) => m.project_id === p.id).length,
        labeling_groups: db.labelGroups.filter((g) => g.project_id === p.id).length,
        tabular_datasets: datasets.get(p.id) ?? 0,
        imaging_studies: studies.get(p.id) ?? 0,
        jobs: jobs.filter((j) => j.project_id === p.id).length,
      })),
    });
  }),

  // ---- 稽核（唯讀） ----
  http.get(`${API}/admin/audit`, ({ request }) => {
    const a = requireAdmin(request);
    if (a instanceof Response) return a;
    return auditPage(request, null);
  }),

  // ---- 專案 ----
  http.get(`${API}/admin/projects`, ({ request }) => {
    const a = requireAdmin(request);
    if (a instanceof Response) return a;
    return json(db.projects as unknown as JsonBodyType);
  }),
  http.post(`${API}/admin/projects`, async ({ request }) => {
    const a = requireAdmin(request);
    if (a instanceof Response) return a;
    const b = await body(request);
    const name = typeof b.name === 'string' ? b.name : '';
    if (!name) return validation(['name']);
    if (db.projects.some((p) => p.name === name)) return detail(409, `專案名稱「${name}」已存在`);
    const accessions = Array.isArray(b.accession_numbers)
      ? [...new Set((b.accession_numbers as unknown[]).map((x) => String(x).trim()).filter(Boolean))].sort()
      : [];
    const bad = accessions.filter((x) => !/^[A-Za-z0-9._-]{1,16}$/.test(x));
    if (bad.length) return detail(422, `檢查編號（Accession）格式錯誤：${bad.slice(0, 5).join(', ')}`);
    const p = {
      id: db.nextProjectId++,
      name,
      description: typeof b.description === 'string' ? b.description : '',
      gpu_group: typeof b.gpu_group === 'string' && b.gpu_group ? b.gpu_group : null,
    };
    db.projects.push(p);
    audit(a, 'project', 'create', `project:${p.id}`, { name: p.name, gpu_group: p.gpu_group, accession_count: accessions.length });
    if (accessions.length) {
      setMockAllowlist(p.id, accessions);
      audit(a, 'dataset', 'imaging.set_allowlist', `project:${p.id}`, { count: accessions.length, via: 'project.create' });
    }
    return json({ ...p, accession_count: accessions.length }, 201);
  }),
  http.patch(`${API}/admin/projects/:id`, async ({ request, params }) => {
    const a = requireAdmin(request);
    if (a instanceof Response) return a;
    const p = db.projects.find((x) => x.id === Number(params.id));
    if (!p) return detail(404, `找不到 projects ${params.id}`);
    const b = await body(request);
    if ('name' in b) {
      if (typeof b.name !== 'string' || !b.name) return validation(['name']);
      if (db.projects.some((x) => x.name === b.name && x.id !== p.id)) return detail(409, `專案名稱「${b.name}」已存在`);
      p.name = b.name;
    }
    if (typeof b.description === 'string') p.description = b.description;
    if ('gpu_group' in b) p.gpu_group = typeof b.gpu_group === 'string' && b.gpu_group ? b.gpu_group : null;
    audit(a, 'project', 'update', `project:${p.id}`, b);
    return json(p);
  }),
  http.delete(`${API}/admin/projects/:id`, ({ request, params }) => {
    const a = requireAdmin(request);
    if (a instanceof Response) return a;
    const id = Number(params.id);
    if (!db.projects.some((p) => p.id === id)) return detail(404, `找不到 projects ${id}`);
    db.projects = db.projects.filter((p) => p.id !== id);
    db.memberships = db.memberships.filter((m) => m.project_id !== id);
    db.labelGroups = db.labelGroups.filter((g) => g.project_id !== id);
    audit(a, 'project', 'delete', `project:${id}`);
    return noContent();
  }),

  // ---- 帳號 ----
  http.get(`${API}/admin/users`, ({ request }) => {
    const a = requireAdmin(request);
    if (a instanceof Response) return a;
    return json(db.users as unknown as JsonBodyType);
  }),
  http.post(`${API}/admin/users`, async ({ request }) => {
    const a = requireAdmin(request);
    if (a instanceof Response) return a;
    const b = await body(request);
    if (typeof b.username !== 'string' || !b.username) return validation(['username']);
    if (!USERNAME_PATTERN.test(b.username)) return validation(['username'], `Value error, ${USERNAME_RULE}`, 'value_error');
    if (typeof b.password !== 'string' || !b.password) return validation(['password']);
    if (b.account_type !== 'admin' && b.account_type !== 'user')
      return validation(['account_type'], "Input should be 'admin' or 'user'", 'enum');
    if (db.users.some((u) => u.username === b.username)) return detail(409, `帳號「${b.username}」已存在`);
    const u: User = { id: db.nextUserId++, username: b.username, account_type: b.account_type, enabled: true };
    db.users.push(u);
    db.passwords[u.id] = b.password;
    audit(a, 'account', 'create', `user:${u.id}`, { username: u.username, account_type: u.account_type });
    return json(u as unknown as JsonBodyType, 201);
  }),
  http.patch(`${API}/admin/users/:id`, async ({ request, params }) => {
    const a = requireAdmin(request);
    if (a instanceof Response) return a;
    const u = db.users.find((x) => x.id === Number(params.id));
    if (!u) return detail(404, `找不到 users ${params.id}`);
    const b = await body(request);
    if (b.account_type !== 'admin' && b.account_type !== 'user')
      return validation(['account_type'], "Input should be 'admin' or 'user'", 'enum');
    if (u.account_type === 'admin' && u.enabled !== false && b.account_type === 'user' && adminCount() <= 1)
      return detail(409, '至少要保留 1 個 Admin');
    audit(a, 'account', 'update', `user:${u.id}`, { account_type: { from: u.account_type, to: b.account_type } });
    u.account_type = b.account_type;
    return json(u as unknown as JsonBodyType);
  }),
  http.delete(`${API}/admin/users/:id`, ({ request, params }) => {
    const a = requireAdmin(request);
    if (a instanceof Response) return a;
    const u = db.users.find((x) => x.id === Number(params.id));
    if (!u) return detail(404, `找不到 users ${params.id}`);
    if (u.id === a.id) return detail(409, '不能刪除自己的帳號');
    if (u.account_type === 'admin' && u.enabled !== false && adminCount() <= 1) return detail(409, '至少要保留 1 個 Admin');
    db.users = db.users.filter((x) => x.id !== u.id);
    db.memberships = db.memberships.filter((m) => m.user_id !== u.id);
    for (const g of db.labelGroups) g.member_ids = g.member_ids.filter((x) => x !== u.id);
    audit(a, 'account', 'delete', `user:${u.id}`, { username: u.username });
    return noContent();
  }),
  http.put(`${API}/admin/users/:id/enabled`, async ({ request, params }) => {
    const a = requireAdmin(request);
    if (a instanceof Response) return a;
    const u = db.users.find((x) => x.id === Number(params.id));
    if (!u) return detail(404, `找不到 users ${params.id}`);
    const b = await body(request);
    if (typeof b.enabled !== 'boolean') return validation(['enabled'], 'Input should be a valid boolean', 'bool_type');
    const current = u.enabled !== false;
    if (current === b.enabled) return json(u as unknown as JsonBodyType);
    if (!b.enabled) {
      if (u.id === a.id) return detail(409, '不能停用自己的帳號');
      if (u.account_type === 'admin' && adminCount() <= 1) return detail(409, '至少要保留 1 個啟用中的 Admin');
    }
    u.enabled = b.enabled;
    audit(a, 'account', b.enabled ? 'enable' : 'disable', `user:${u.id}`, { username: u.username });
    return json(u as unknown as JsonBodyType);
  }),
  http.post(`${API}/admin/users/:id/reset-password`, async ({ request, params }) => {
    const a = requireAdmin(request);
    if (a instanceof Response) return a;
    const u = db.users.find((x) => x.id === Number(params.id));
    if (!u) return detail(404, `找不到 users ${params.id}`);
    const b = await body(request);
    if (typeof b.new_password !== 'string' || !b.new_password) return validation(['new_password']);
    db.passwords[u.id] = b.new_password;
    audit(a, 'account', 'reset_password', `user:${u.id}`);
    return noContent();
  }),

  // ---- 專案成員 ----
  http.put(`${API}/admin/projects/:pid/members/:uid`, async ({ request, params }) => {
    const a = requireAdmin(request);
    if (a instanceof Response) return a;
    const pid = Number(params.pid);
    const uid = Number(params.uid);
    if (!db.projects.some((p) => p.id === pid)) return detail(404, `找不到 projects ${pid}`);
    if (!db.users.some((u) => u.id === uid)) return detail(404, `找不到 users ${uid}`);
    const b = await body(request);
    if (!ROLES.includes(b.role as Role)) return validation(['role'], 'Input should be a valid role', 'enum');
    let permissions: Permission[];
    if (b.permissions === null || b.permissions === undefined) {
      permissions = [...DEFAULT_ROLE_PERMISSIONS[b.role as Role]];
    } else if (Array.isArray(b.permissions) && b.permissions.every((x) => PERMISSIONS.includes(x as Permission))) {
      permissions = [...new Set(b.permissions as Permission[])];
    } else {
      return validation(['permissions'], 'Input should be a valid permission', 'enum');
    }
    const existing = db.memberships.find((m) => m.project_id === pid && m.user_id === uid);
    const m = { project_id: pid, user_id: uid, role: b.role as Role, permissions: permissions.sort() };
    const target = `project:${pid}/user:${uid}`;
    if (!existing) {
      audit(a, 'role', 'assign', target, { role: m.role });
      audit(a, 'permission', 'grant', target, { permissions: m.permissions });
    } else {
      if (existing.role !== m.role) audit(a, 'role', 'change', target, { from: existing.role, to: m.role });
      if ([...existing.permissions].sort().join() !== m.permissions.join())
        audit(a, 'permission', 'change', target, { from: existing.permissions, to: m.permissions });
    }
    if (existing) Object.assign(existing, m);
    else db.memberships.push(m);
    return json(m);
  }),
  http.delete(`${API}/admin/projects/:pid/members/:uid`, ({ request, params }) => {
    const a = requireAdmin(request);
    if (a instanceof Response) return a;
    const pid = Number(params.pid);
    const uid = Number(params.uid);
    const before = db.memberships.length;
    db.memberships = db.memberships.filter((m) => !(m.project_id === pid && m.user_id === uid));
    if (db.memberships.length === before) return detail(404, `找不到成員資格：使用者 ${uid} 不在專案 ${pid}`);
    for (const g of db.labelGroups) if (g.project_id === pid) g.member_ids = g.member_ids.filter((x) => x !== uid);
    audit(a, 'role', 'revoke', `project:${pid}/user:${uid}`);
    return noContent();
  }),
  http.get(`${API}/admin/projects/:pid/members`, ({ request, params }) => {
    const a = requireAdmin(request);
    if (a instanceof Response) return a;
    const pid = Number(params.pid);
    if (!db.projects.some((p) => p.id === pid)) return detail(404, `找不到 projects ${pid}`);
    const rows = db.memberships
      .filter((m) => m.project_id === pid)
      .map((m) => {
        const u = db.users.find((x) => x.id === m.user_id)!;
        return { user_id: u.id, username: u.username, role: m.role, permissions: [...m.permissions].sort() };
      })
      .sort((x, y) => x.username.localeCompare(y.username));
    return json(rows as unknown as JsonBodyType);
  }),

  // ---- 研究區「專案設定」：PI 管理自己主持的專案（招標三-4），規則同 platform/api routers/project_manage.py ----
  ...(() => {
    const PI: Role = 'principal_investigator';
    function manager(request: Request, pid: number): User | Response {
      const u = authUser(request);
      if (u instanceof Response) return u;
      const project = db.projects.find((p) => p.id === pid);
      if (u.account_type === 'admin') return project ? u : detail(404, `找不到專案 ${pid}`);
      const m = db.memberships.find((x) => x.project_id === pid && x.user_id === u.id);
      if (!project || m?.role !== PI)
        return json({ detail: { code: 'forbidden', message: '只有本專案的計畫主持人（PI）或系統管理者可以管理專案' } }, 403);
      return u;
    }
    const forbid = (message: string) => json({ detail: { code: 'forbidden', message } }, 403);
    function limits(actor: User, pid: number, target: User, role: Role | null): Response | null {
      if (actor.account_type === 'admin') return null;
      if (target.id === actor.id) return forbid('不能調整自己的成員資格，請洽系統管理者');
      if (target.account_type === 'admin') return forbid('系統管理者帳號不需要加入專案');
      const current = db.memberships.find((x) => x.project_id === pid && x.user_id === target.id);
      if (current?.role === PI || role === PI) return forbid('計畫主持人（PI）角色只能由系統管理者指派或調整');
      return null;
    }
    const base = `${API}/projects/:pid/manage`;
    return [
      http.get(`${API}/projects/:pid/audit`, ({ request, params }) => {
        const pid = Number(params.pid);
        const a = manager(request, pid);
        if (a instanceof Response) return a;
        return auditPage(request, pid);
      }),
      http.get(base, ({ request, params }) => {
        const pid = Number(params.pid);
        const a = manager(request, pid);
        if (a instanceof Response) return a;
        const p = db.projects.find((x) => x.id === pid)!;
        const members = db.memberships
          .filter((m) => m.project_id === pid)
          .map((m) => {
            const u = db.users.find((x) => x.id === m.user_id)!;
            const editable = a.account_type === 'admin' || (u.id !== a.id && m.role !== PI);
            return { user_id: u.id, username: u.username, role: m.role, enabled: u.enabled !== false, permissions: [...m.permissions].sort(), editable };
          })
          .sort((x, y) => x.username.localeCompare(y.username));
        return json({
          project: { id: p.id, name: p.name, description: p.description, gpu_group: p.gpu_group },
          as_admin: a.account_type === 'admin',
          members,
        } as unknown as JsonBodyType);
      }),
      http.put(`${base}/description`, async ({ request, params }) => {
        const pid = Number(params.pid);
        const a = manager(request, pid);
        if (a instanceof Response) return a;
        const b = await body(request);
        if (typeof b.description !== 'string') return validation(['description']);
        if (b.description.length > 1024) return validation(['description'], 'String should have at most 1024 characters', 'string_too_long');
        const p = db.projects.find((x) => x.id === pid)!;
        p.description = b.description;
        audit(a, 'project', 'update', `project:${pid}`, { description: b.description });
        return json({ id: pid, description: p.description });
      }),
      http.put(`${base}/members/:username`, async ({ request, params }) => {
        const pid = Number(params.pid);
        const a = manager(request, pid);
        if (a instanceof Response) return a;
        const target = db.users.find((u) => u.username === params.username);
        if (!target) return detail(404, `找不到帳號「${String(params.username)}」`);
        const b = await body(request);
        if (!ROLES.includes(b.role as Role)) return validation(['role'], 'Input should be a valid role', 'enum');
        const role = b.role as Role;
        const blocked = limits(a, pid, target, role);
        if (blocked) return blocked;
        let permissions: Permission[];
        if (b.permissions === null || b.permissions === undefined) permissions = [...DEFAULT_ROLE_PERMISSIONS[role]];
        else if (Array.isArray(b.permissions) && b.permissions.every((x) => PERMISSIONS.includes(x as Permission)))
          permissions = [...new Set(b.permissions as Permission[])];
        else return validation(['permissions'], 'Input should be a valid permission', 'enum');
        const existing = db.memberships.find((m) => m.project_id === pid && m.user_id === target.id);
        const m = { project_id: pid, user_id: target.id, role, permissions: permissions.sort() };
        const t = `project:${pid}/user:${target.id}`;
        if (!existing) {
          audit(a, 'role', 'assign', t, { role });
          audit(a, 'permission', 'grant', t, { permissions: m.permissions });
          db.memberships.push(m);
        } else {
          if (existing.role !== role) audit(a, 'role', 'change', t, { from: existing.role, to: role });
          if ([...existing.permissions].sort().join() !== m.permissions.join())
            audit(a, 'permission', 'change', t, { from: existing.permissions, to: m.permissions });
          Object.assign(existing, m);
        }
        return json({ user_id: target.id, username: target.username, role, permissions: m.permissions });
      }),
      http.delete(`${base}/members/:username`, ({ request, params }) => {
        const pid = Number(params.pid);
        const a = manager(request, pid);
        if (a instanceof Response) return a;
        const target = db.users.find((u) => u.username === params.username);
        if (!target) return detail(404, `找不到帳號「${String(params.username)}」`);
        const blocked = limits(a, pid, target, null);
        if (blocked) return blocked;
        const before = db.memberships.length;
        db.memberships = db.memberships.filter((m) => !(m.project_id === pid && m.user_id === target.id));
        if (db.memberships.length === before) return detail(404, `找不到成員資格：使用者 ${target.id} 不在專案 ${pid}`);
        for (const g of db.labelGroups) if (g.project_id === pid) g.member_ids = g.member_ids.filter((x) => x !== target.id);
        audit(a, 'role', 'revoke', `project:${pid}/user:${target.id}`);
        return noContent();
      }),
      http.get(`${base}/user-lookup`, ({ request, params }) => {
        const pid = Number(params.pid);
        const a = manager(request, pid);
        if (a instanceof Response) return a;
        const q = (new URL(request.url).searchParams.get('q') ?? '').trim().toLowerCase();
        if (!q) return json([]);
        const inProject = new Set(db.memberships.filter((m) => m.project_id === pid).map((m) => m.user_id));
        const hits = db.users.filter((u) => u.username.toLowerCase().startsWith(q)).sort((x, y) => x.username.localeCompare(y.username));
        return json([
          ...hits.filter((u) => inProject.has(u.id)).map((u) => ({ username: u.username, member: true })),
          ...hits.filter((u) => !inProject.has(u.id)).map((u) => ({ username: u.username, member: false })),
        ].slice(0, 10));
      }),
    ];
  })(),

  // ---- 標註群組 ----
  http.get(`${API}/admin/projects/:pid/labeling-groups`, ({ request, params }) => {
    const a = requireAdmin(request);
    if (a instanceof Response) return a;
    const pid = Number(params.pid);
    if (!db.projects.some((p) => p.id === pid)) return detail(404, `找不到專案 ${pid}`);
    return json(groupsOf(pid) as unknown as JsonBodyType);
  }),
  http.post(`${API}/admin/projects/:pid/labeling-groups`, async ({ request, params }) => {
    const a = requireAdmin(request);
    if (a instanceof Response) return a;
    const pid = Number(params.pid);
    if (!db.projects.some((p) => p.id === pid)) return detail(404, `找不到專案 ${pid}`);
    const b = await body(request);
    const name = typeof b.name === 'string' ? b.name.trim() : '';
    if (!name) return validation(['name']);
    if (db.labelGroups.some((g) => g.project_id === pid && g.name === name))
      return detail(409, `標註群組「${name}」已存在於這個專案`);
    const ids = Array.isArray(b.member_ids) ? (b.member_ids as number[]) : [];
    const bad = checkGroupMembers(pid, ids);
    if (bad) return bad;
    const g = {
      id: db.nextLabelGroupId++,
      project_id: pid,
      name,
      description: typeof b.description === 'string' ? b.description.trim() : '',
      created_by: a.username,
      created_at: new Date().toISOString(),
      member_ids: [...new Set(ids)],
    };
    db.labelGroups.push(g);
    audit(a, 'project', 'labeling_group.create', `project:${pid}/labeling_group:${g.id}`, { name: g.name });
    return json(groupOut(g) as unknown as JsonBodyType, 201);
  }),
  http.patch(`${API}/admin/projects/:pid/labeling-groups/:gid`, async ({ request, params }) => {
    const a = requireAdmin(request);
    if (a instanceof Response) return a;
    const pid = Number(params.pid);
    const g = db.labelGroups.find((x) => x.id === Number(params.gid) && x.project_id === pid);
    if (!g) return detail(404, `找不到標註群組 ${params.gid}（專案 ${pid}）`);
    const b = await body(request);
    if ('name' in b) {
      const name = typeof b.name === 'string' ? b.name.trim() : '';
      if (!name) return validation(['name']);
      if (db.labelGroups.some((x) => x.project_id === pid && x.name === name && x.id !== g.id))
        return detail(409, `標註群組「${name}」已存在於這個專案`);
      g.name = name;
    }
    if (typeof b.description === 'string') g.description = b.description.trim();
    if (Array.isArray(b.member_ids)) {
      const bad = checkGroupMembers(pid, b.member_ids as number[]);
      if (bad) return bad;
      g.member_ids = [...new Set(b.member_ids as number[])];
    }
    audit(a, 'project', 'labeling_group.update', `project:${pid}/labeling_group:${g.id}`, b);
    return json(groupOut(g) as unknown as JsonBodyType);
  }),
  http.delete(`${API}/admin/projects/:pid/labeling-groups/:gid`, ({ request, params }) => {
    const a = requireAdmin(request);
    if (a instanceof Response) return a;
    const pid = Number(params.pid);
    const before = db.labelGroups.length;
    db.labelGroups = db.labelGroups.filter((x) => !(x.id === Number(params.gid) && x.project_id === pid));
    if (db.labelGroups.length === before) return detail(404, `找不到標註群組 ${params.gid}（專案 ${pid}）`);
    audit(a, 'project', 'labeling_group.delete', `project:${pid}/labeling_group:${params.gid}`);
    return noContent();
  }),
  // WP6 FHIR（C-03）
  ...fhirHandlers,
  // 招標四-4 DICOM 接收（管理後台）
  ...createDicomReceiveHandlers((id) => db.projects.find((p) => p.id === id)?.name),
  // 院方介接：整合用權杖、HL7 MLLP 接收對應（管理後台）
  ...createIntegrationHandlers((id) => db.projects.find((p) => p.id === id)?.name),
  // M2 建模管理與 AI 模型部署：定義在 mocks/training.ts（標註頁「建立訓練任務」也走這裡）
  ...trainingStageHandlers,
  ...trainingHandlers,
  // WP5a 影像標註：定義在 mocks/labeling.ts
  ...createLabelingHandlers(() => db),
  // WP5b 推論服務管理：定義在 mocks/inference.ts
  ...createInferenceHandlers(() => db),
  ...llmHandlers, // WP7
  ...createOverviewHandlers(() => db), // 專案首頁
];
