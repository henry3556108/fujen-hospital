// MSW 模擬 platform/api 的 FHIR 端點（WP6）。狀態碼與錯誤形狀照後端；只模擬網頁會用到的部分。
import { http, HttpResponse, type JsonBodyType } from 'msw';
import type {
  FhirMapping,
  FhirResource,
  FhirRun,
  FhirSchedule,
  FhirSource,
  GatewayRoute,
  ResourceType,
  SourceKind,
  TrafficAlert,
} from '../pages/fhir/types';

const API = '*/api';
const json = (body: unknown, status = 200) => HttpResponse.json(body as JsonBodyType, { status });
const detail = (status: number, message: unknown) => json({ detail: message }, status);

const rule = (resourceType: ResourceType, system: string, from: string) => ({ resourceType, key: { system, from }, fields: [] as unknown[] });
const BUILTIN: { name: string; source_kind: SourceKind; resource_types: ResourceType[]; rules: { resources: ReturnType<typeof rule>[] } }[] = [
  { name: 'sql-patient', source_kind: 'sql', resource_types: ['Patient'], rules: { resources: [rule('Patient', 'urn:ai-platform:mrn', 'patient_id')] } },
  { name: 'csv-encounter', source_kind: 'csv', resource_types: ['Encounter'], rules: { resources: [rule('Encounter', 'urn:ai-platform:encounter', 'encounter_id')] } },
  { name: 'json-lab-observation', source_kind: 'json', resource_types: ['Observation'], rules: { resources: [rule('Observation', 'urn:ai-platform:lab', 'id')] } },
  {
    name: 'hl7v2-adt',
    source_kind: 'hl7v2',
    resource_types: ['Patient', 'Encounter'],
    rules: { resources: [rule('Patient', 'urn:ai-platform:mrn', 'patient_id'), rule('Encounter', 'urn:ai-platform:visit', 'visit_number')] },
  },
  { name: 'monitor-vitals', source_kind: 'json', resource_types: ['Observation'], rules: { resources: [rule('Observation', 'urn:ai-platform:vital', 'device_id')] } },
];

/** 與後端 mapping.validate_mapping 同類的檢查（只做網頁測試會用到的部分） */
function ruleProblems(rules: unknown): string[] {
  const r = rules as { resources?: unknown };
  if (!r || typeof r !== 'object' || !Array.isArray(r.resources) || r.resources.length === 0) return ['規則組需要 resources 清單，且至少一個資源'];
  const problems: string[] = [];
  r.resources.forEach((res: { resourceType?: string; key?: { system?: string }; fields?: unknown }, i: number) => {
    if (!['Patient', 'Encounter', 'Observation'].includes(String(res?.resourceType))) problems.push(`resources[${i}].resourceType 必須是 Patient、Encounter、Observation 之一`);
    if (!res?.key?.system) problems.push(`resources[${i}].key 需要 system，以及 from 或 template 其中之一`);
    if (!Array.isArray(res?.fields)) problems.push(`resources[${i}].fields 必須是清單`);
  });
  return problems;
}

const resourceTypesOf = (rules: unknown) =>
  ((rules as { resources: { resourceType: ResourceType }[] }).resources ?? []).map((x) => x.resourceType);

interface Tenant {
  resources: FhirResource[];
  sources: FhirSource[];
  mappings: FhirMapping[];
  runs: FhirRun[];
  schedules: FhirSchedule[];
  alerts: TrafficAlert[];
}

interface FhirMock {
  tenants: Map<number, Tenant>;
  route: GatewayRoute;
  nextId: number;
}

function seedP1(): FhirResource[] {
  const mrn = 'urn:ai-platform:mrn';
  const ref = { reference: 'Patient/1000' };
  return [
    { resourceType: 'Patient', id: '1000', identifier: [{ system: mrn, value: 'SYN-42-0001' }], name: [{ family: 'TSAI', given: ['JACK'] }], gender: 'male' },
    { resourceType: 'Patient', id: '1001', identifier: [{ system: mrn, value: 'SYN-42-0002' }], name: [{ family: 'LIN', given: ['AMY'] }], gender: 'female' },
    { resourceType: 'Encounter', id: '1002', identifier: [{ value: 'ENC0001' }], class: { code: 'IMP' }, period: { start: '2024-09-12T11:08:00+08:00' }, subject: ref },
    { resourceType: 'Encounter', id: '1003', identifier: [{ value: 'VN0001' }], class: { code: 'IMP' }, period: { start: '2024-09-12T11:08:00+08:00' }, subject: ref },
    { resourceType: 'Observation', id: '1004', identifier: [{ value: 'LAB0001' }], code: { coding: [{ code: '2345-7', display: 'Glucose' }] }, valueQuantity: { value: 101.8, unit: 'mg/dL' }, subject: ref },
    { resourceType: 'Encounter', id: '1005', identifier: [{ value: 'ENC0002' }], class: { code: 'AMB' }, period: { start: '2024-01-05T10:32:00+08:00' }, subject: { reference: 'Patient/1001' } },
  ];
}

function emptyTenant(resources: FhirResource[] = []): Tenant {
  return { resources, sources: [], mappings: [], runs: [], schedules: [], alerts: [] };
}

function seed(): FhirMock {
  const tenants = new Map<number, Tenant>([[1, emptyTenant(seedP1())]]);
  tenants.get(1)!.alerts.push({
    id: 1, project_id: 1, actor: 'md01', window_start: '2026-09-29T08:00:00Z', request_count: 131, threshold: 120,
    notified: true, created_at: '2026-09-29T08:00:41Z',
  });
  return {
    tenants,
    nextId: 1,
    route: {
      id: 'fhir-rest', managed: true, description: 'FHIR REST（外部系統存取各專案租戶的 FHIR 資料）',
      uri: '/fhir/projects/*', upstream: ['hapi:8080'], enabled: true, methods: ['GET', 'HEAD', 'POST', 'PUT', 'DELETE'],
      alert_threshold_per_minute: 120, plugins: ['forward-auth'], updated_by: null, updated_at: null,
    },
  };
}

let state = seed();
export function resetFhirMock(): void {
  state = seed();
}

const STATIC_ROUTES: GatewayRoute[] = [
  { id: '/api/*', managed: false, description: '', uri: '/api/*', upstream: ['api:8000'], enabled: true,
    methods: ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE'], alert_threshold_per_minute: null, plugins: ['cors'],
    updated_by: null, updated_at: null },
  { id: '/dicomweb/projects/*', managed: false, description: '', uri: '/dicomweb/projects/*', upstream: ['orthanc:8042'],
    enabled: true, methods: ['GET', 'HEAD'], alert_threshold_per_minute: null,
    plugins: ['forward-auth', 'proxy-rewrite', 'serverless-post-function'], updated_by: null, updated_at: null },
];

/** 測試登入模式的 token 是 test-token:<帳號>；FHIR 管理頁只給 Admin，這裡只認 admin01。 */
function admin(request: Request): Response | null {
  const auth = request.headers.get('authorization') ?? '';
  if (!auth.toLowerCase().startsWith('bearer ')) return detail(401, '未登入');
  if (auth.slice(7) !== 'test-token:admin01') return detail(403, '需要 Admin 權限');
  return null;
}

function tenant(pid: string | readonly string[] | undefined): Tenant {
  const id = Number(pid);
  if (!state.tenants.has(id)) state.tenants.set(id, emptyTenant());
  return state.tenants.get(id)!;
}

async function body(request: Request): Promise<Record<string, unknown>> {
  try {
    return (await request.json()) as Record<string, unknown>;
  } catch {
    return {};
  }
}

function graphFor(t: Tenant, mrn: string) {
  const patient = t.resources.find((r) => r.resourceType === 'Patient' && r.identifier?.[0]?.value === mrn);
  if (!patient) return null;
  const ref = `Patient/${patient.id}`;
  const related = t.resources.filter((r) => (r.subject as { reference?: string } | undefined)?.reference === ref);
  const label = (r: FhirResource) =>
    r.resourceType === 'Patient'
      ? `${(r.name as { family: string; given: string[] }[])[0].family} ${(r.name as { given: string[] }[])[0].given[0]}（${mrn}）`
      : String(r.identifier?.[0]?.value ?? '');
  return {
    patient: mrn,
    nodes: [patient, ...related].map((r) => ({ id: `${r.resourceType}/${r.id}`, type: r.resourceType, label: label(r),
      identifier: String(r.identifier?.[0]?.value ?? '') })),
    edges: related.map((r) => ({ from: `${r.resourceType}/${r.id}`, to: ref, relation: 'subject' })),
    truncated: false,
  };
}

export const fhirHandlers = [
  http.get(`${API}/projects/:pid/fhir/summary`, ({ request, params }) => {
    const denied = admin(request);
    if (denied) return denied;
    const t = tenant(params.pid);
    const count = (k: ResourceType) => t.resources.filter((r) => r.resourceType === k).length;
    return json({ tenant: Number(params.pid), counts: { Patient: count('Patient'), Encounter: count('Encounter'), Observation: count('Observation') } });
  }),
  http.get(`${API}/projects/:pid/fhir/resources/:type`, ({ request, params }) => {
    const denied = admin(request);
    if (denied) return denied;
    const url = new URL(request.url);
    const count = Number(url.searchParams.get('count') ?? 20);
    const offset = Number(url.searchParams.get('offset') ?? 0);
    const rows = tenant(params.pid).resources.filter((r) => r.resourceType === params.type);
    return json({ total: rows.length, count, offset, items: rows.slice(offset, offset + count) });
  }),
  // G1-14：FHIR → 結構式資料集（模擬：只回結果摘要，不寫進結構式資料的模擬資料）
  http.post(`${API}/projects/:pid/fhir/export-dataset`, async ({ request, params }) => {
    const denied = admin(request);
    if (denied) return denied;
    const body = (await request.json().catch(() => ({}))) as { name?: string };
    const rows = tenant(params.pid).resources;
    const count = (k: ResourceType) => rows.filter((r) => r.resourceType === k).length;
    if (!count('Patient')) return detail(409, '本專案的 FHIR 資料還沒有任何病人（Patient），請先執行資料接入或 HL7 接收');
    const columns = ['病歷號', '性別', '生日', ...(count('Encounter') ? ['就診次數', '最近就診開始時間'] : [])];
    return json(
      { dataset: { id: 900 + Number(params.pid), name: body.name ?? 'FHIR 匯出' }, report: {}, patients: count('Patient'),
        observations: count('Observation'), encounters: count('Encounter'), columns },
      201,
    );
  }),
  http.get(`${API}/projects/:pid/fhir/graph`, ({ request, params }) => {
    const denied = admin(request);
    if (denied) return denied;
    const mrn = new URL(request.url).searchParams.get('patient') ?? '';
    const g = graphFor(tenant(params.pid), mrn);
    return g ? json(g) : detail(404, `找不到病人 ${mrn}`);
  }),
  http.get(`${API}/projects/:pid/fhir/sources`, ({ request, params }) => admin(request) ?? json(tenant(params.pid).sources)),
  http.post(`${API}/projects/:pid/fhir/sources`, async ({ request, params }) => {
    const denied = admin(request);
    if (denied) return denied;
    const b = await body(request);
    const t = tenant(params.pid);
    const name = String(b.name ?? '').trim();
    if (!name) return detail(422, '名稱必填，且不可超過 128 個字元');
    if (t.sources.some((s) => s.name === name)) return detail(409, `來源名稱 ${name} 已存在`);
    const kind = b.kind as SourceKind;
    const config = (b.config as Record<string, unknown>) ?? {};
    if (kind !== 'sql' && !String(b.content ?? '').trim()) return detail(422, `${kind} 來源需要 content`);
    const s: FhirSource = {
      id: state.nextId++, project_id: Number(params.pid), name, kind,
      config: kind === 'sql'
        ? { ...config, dsn: String(config.dsn ?? '').replace(/:[^:@/]+@/, ':****@'),
            password: config.password || /:[^:@/]+@/.test(String(config.dsn ?? '')) ? '****' : '' }
        : {},
      content_bytes: new TextEncoder().encode(String(b.content ?? '')).length, created_by: 'admin01', created_at: new Date().toISOString(),
    };
    t.sources.push(s);
    return json(s, 201);
  }),
  http.get(`${API}/projects/:pid/fhir/mappings/builtin`, ({ request }) => admin(request) ?? json(BUILTIN)),
  http.get(`${API}/projects/:pid/fhir/mappings`, ({ request, params }) => admin(request) ?? json(tenant(params.pid).mappings)),
  http.post(`${API}/projects/:pid/fhir/mappings/preview`, async ({ request }) => {
    const denied = admin(request);
    if (denied) return denied;
    const b = await body(request);
    const problems = ruleProblems(b.rules);
    if (problems.length) return detail(422, { message: '對應規則格式錯誤', problems });
    const records = Array.isArray(b.records) ? b.records : [];
    return json({ results: records.map((_r, index) => ({ index, ok: true, reasons: [], resources: [] })) });
  }),
  http.post(`${API}/projects/:pid/fhir/mappings`, async ({ request, params }) => {
    const denied = admin(request);
    if (denied) return denied;
    const b = await body(request);
    const t = tenant(params.pid);
    const now = new Date().toISOString();
    if (b.builtin !== undefined) {
      const spec = BUILTIN.find((x) => x.name === b.builtin);
      if (!spec) return detail(422, `沒有內建規則 ${String(b.builtin)}`);
      if (t.mappings.some((m) => m.name === spec.name)) return detail(409, `對應規則名稱 ${spec.name} 已存在`);
      const m: FhirMapping = { id: state.nextId++, project_id: Number(params.pid), name: spec.name, source_kind: spec.source_kind,
        rules: spec.rules, resource_types: spec.resource_types, builtin: true, created_by: 'admin01', updated_at: now };
      t.mappings.push(m);
      return json(m, 201);
    }
    const name = String(b.name ?? '').trim();
    if (!name) return detail(422, '名稱必填，且不可超過 128 個字元');
    if (BUILTIN.some((x) => x.name === name)) return detail(409, `「${name}」是內建規則的名稱，自訂規則請換一個名稱`);
    const problems = ruleProblems(b.rules);
    if (problems.length) return detail(422, { message: '對應規則格式錯誤', problems });
    if (t.mappings.some((m) => m.name === name)) return detail(409, `對應規則名稱 ${name} 已存在`);
    const m: FhirMapping = { id: state.nextId++, project_id: Number(params.pid), name, source_kind: b.source_kind as SourceKind,
      rules: b.rules, resource_types: resourceTypesOf(b.rules), builtin: false, created_by: 'admin01', updated_at: now };
    t.mappings.push(m);
    return json(m, 201);
  }),
  http.put(`${API}/projects/:pid/fhir/mappings/:id`, async ({ request, params }) => {
    const denied = admin(request);
    if (denied) return denied;
    const t = tenant(params.pid);
    const m = t.mappings.find((x) => x.id === Number(params.id));
    if (!m) return detail(404, `找不到對應規則 ${String(params.id)}`);
    if (m.builtin) return detail(409, `「${m.name}」是內建規則，不能修改；請按「複製」建立自訂規則後再修改`);
    const b = await body(request);
    if (b.name !== undefined) {
      const name = String(b.name).trim();
      if (BUILTIN.some((x) => x.name === name)) return detail(409, `「${name}」是內建規則的名稱，自訂規則請換一個名稱`);
      if (t.mappings.some((x) => x.name === name && x.id !== m.id)) return detail(409, `對應規則名稱 ${name} 已存在`);
      m.name = name;
    }
    if (b.rules !== undefined) {
      const problems = ruleProblems(b.rules);
      if (problems.length) return detail(422, { message: '對應規則格式錯誤', problems });
      m.rules = b.rules;
      m.resource_types = resourceTypesOf(b.rules);
    }
    m.updated_at = new Date().toISOString();
    return json(m);
  }),
  http.delete(`${API}/projects/:pid/fhir/mappings/:id`, ({ request, params }) => {
    const denied = admin(request);
    if (denied) return denied;
    const t = tenant(params.pid);
    const m = t.mappings.find((x) => x.id === Number(params.id));
    if (!m) return detail(404, `找不到對應規則 ${String(params.id)}`);
    if (t.schedules.some((x) => x.mapping_id === m.id)) return detail(409, '仍有排程使用這組對應規則，請先刪除排程');
    t.mappings = t.mappings.filter((x) => x.id !== m.id);
    return new HttpResponse(null, { status: 204 });
  }),
  http.post(`${API}/projects/:pid/fhir/runs`, async ({ request, params }) => {
    const denied = admin(request);
    if (denied) return denied;
    const b = await body(request);
    const t = tenant(params.pid);
    const source = t.sources.find((s) => s.id === b.source_id);
    const mapping = t.mappings.find((m) => m.id === b.mapping_id);
    if (!source || !mapping) return detail(404, '找不到來源或對應規則');
    const ok = mapping.source_kind === source.kind;
    const run: FhirRun = {
      id: state.nextId++, project_id: Number(params.pid), trigger: 'manual', source_id: source.id, mapping_id: mapping.id,
      schedule_id: null, actor: 'admin01', status: ok ? 'succeeded' : 'rejected', records_read: ok ? 20 : 0,
      resources_written: ok ? Object.fromEntries(mapping.resource_types.map((k) => [k, 20])) : {},
      errors: ok ? [] : [{ reasons: [`對應規則適用的來源類型是 ${mapping.source_kind}，與來源的 ${source.kind} 不符`] }],
      planned_at: null, started_at: new Date().toISOString(), finished_at: new Date().toISOString(), deviation_seconds: null,
      duration_ms: 250, records_per_second: ok ? 80 : 0, resources_total: ok ? 20 * mapping.resource_types.length : 0,
      resources_per_second: ok ? 80 * mapping.resource_types.length : null, timings: ok ? { read: 10, map: 40, write: 200 } : { read: 10, map: 5 },
    };
    t.runs.unshift(run);
    return ok ? json(run, 201) : detail(422, { message: '資料不合格，整批未寫入', run });
  }),
  http.get(`${API}/projects/:pid/fhir/runs`, ({ request, params }) => {
    const denied = admin(request);
    if (denied) return denied;
    const q = new URL(request.url).searchParams;
    const limit = Number(q.get('limit') ?? 100);
    const source = q.get('source_id');
    return json(tenant(params.pid).runs.filter((r) => !source || r.source_id === Number(source)).slice(0, limit));
  }),
  http.get(`${API}/projects/:pid/fhir/schedules`, ({ request, params }) => admin(request) ?? json(tenant(params.pid).schedules)),
  http.post(`${API}/projects/:pid/fhir/schedules`, async ({ request, params }) => {
    const denied = admin(request);
    if (denied) return denied;
    const b = await body(request);
    const minutes = Number(b.interval_minutes);
    if (!(minutes >= 1 && minutes <= 10080)) return detail(422, 'interval_minutes 必須介於 1 與 10080');
    const s: FhirSchedule = {
      id: state.nextId++, project_id: Number(params.pid), name: String(b.name), source_id: Number(b.source_id),
      mapping_id: Number(b.mapping_id), interval_minutes: minutes, enabled: true,
      next_run_at: new Date(Date.now() + minutes * 60_000).toISOString(), last_run_at: null, created_by: 'admin01', last_run: null,
    };
    tenant(params.pid).schedules.push(s);
    return json(s, 201);
  }),
  http.patch(`${API}/projects/:pid/fhir/schedules/:sid`, async ({ request, params }) => {
    const denied = admin(request);
    if (denied) return denied;
    const s = tenant(params.pid).schedules.find((x) => x.id === Number(params.sid));
    if (!s) return detail(404, `找不到排程 ${String(params.sid)}`);
    Object.assign(s, await body(request));
    return json(s);
  }),
  http.delete(`${API}/projects/:pid/fhir/schedules/:sid`, ({ request, params }) => {
    const denied = admin(request);
    if (denied) return denied;
    const t = tenant(params.pid);
    t.schedules = t.schedules.filter((x) => x.id !== Number(params.sid));
    return new HttpResponse(null, { status: 204 });
  }),
  http.get(`${API}/projects/:pid/fhir/alerts`, ({ request, params }) => admin(request) ?? json(tenant(params.pid).alerts)),
  http.get(`${API}/admin/gateway/routes`, ({ request }) => admin(request) ?? json([state.route, ...STATIC_ROUTES])),
  http.patch(`${API}/admin/gateway/routes/:id`, async ({ request, params }) => {
    const denied = admin(request);
    if (denied) return denied;
    if (params.id !== 'fhir-rest') {
      return STATIC_ROUTES.some((r) => r.id === params.id)
        ? detail(409, `路由 ${String(params.id)} 是部署設定檔內的靜態路由，請修改設定檔後重新部署`)
        : detail(404, `找不到路由 ${String(params.id)}`);
    }
    const b = await body(request);
    if (Array.isArray(b.methods) && b.methods.length === 0) return detail(422, 'methods 至少一個');
    const threshold = b.alert_threshold_per_minute;
    if (threshold !== undefined && !(Number(threshold) >= 1 && Number(threshold) <= 100000)) {
      return detail(422, 'alert_threshold_per_minute 必須介於 1 與 100000');
    }
    state.route = { ...state.route, ...(b as Partial<GatewayRoute>), updated_by: 'admin01', updated_at: new Date().toISOString() };
    return json(state.route);
  }),
];
