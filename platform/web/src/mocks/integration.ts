// MSW 模擬 platform/api 的院方介接管理端點（/api/admin/integration-tokens、/api/admin/hl7-mllp/*）。只模擬網頁會用到的部分。
import { http, HttpResponse, type JsonBodyType } from 'msw';
import type { IntegrationTokenRow, MllpEvent, MllpRoute } from '../pages/admin/IntegrationPage';

const json = (body: unknown, status = 200) => HttpResponse.json(body as JsonBodyType, { status });
const invalid = (field: string, message: string) =>
  json({ detail: { code: 'invalid', message, errors: [{ field, message }] } }, 422);
// 只模擬 IPv4 位址或網段（實際驗證在 platform/api）
const HOST = /^(\d{1,3}\.){3}\d{1,3}(\/(1[6-9]|2\d|3[0-2]))?$/;
const CHANNELS = [
  { key: 'hl7v2', label: 'HL7 V2 即時送入', method: 'POST' },
  { key: 'vitals', label: '生理監視器讀數', method: 'POST' },
  { key: 'stow', label: 'DICOMweb 存入影像（STOW-RS）', method: 'POST' },
  { key: 'fhir_run', label: '執行資料接入（已設定的來源與對應規則）', method: 'POST' },
];

interface State {
  tokens: IntegrationTokenRow[];
  routes: MllpRoute[];
  events: MllpEvent[];
  nextId: number;
}

function seed(): State {
  return {
    tokens: [],
    routes: [],
    events: [
      { id: 2, at: '2026-12-03T02:01:00Z', actor: 'mllp:10.9.9.9', source_ip: '10.9.9.9', target: 'hl7v2-mllp', result: 'rejected', control_id: 'X1', message_type: 'ADT^A01', ack: 'AR', reason: '沒有對應：來源 10.9.9.9、傳送端 LIS／HOSP 未在平台登錄' },
      { id: 1, at: '2026-12-03T02:00:00Z', actor: 'mllp:院方介面引擎', source_ip: '10.1.2.3', target: 'project:1/hl7v2', result: 'success', control_id: 'MSG0001', message_type: 'ADT^A01', ack: 'AA', reason: null },
    ],
    nextId: 1,
  };
}

let state = seed();
export function resetIntegrationMock(): void {
  state = seed();
}

export function createIntegrationHandlers(projectName: (id: number) => string | undefined) {
  return [
    http.get('*/api/admin/integration-tokens', () => json({ tokens: state.tokens, channels: CHANNELS, day_choices: [30, 90, 180, 365, 730] })),
    http.post('*/api/admin/integration-tokens', async ({ request }) => {
      const b = (await request.json()) as { name: string; project_id: number; channels: string[]; days: number | null; allowed_sources: string[]; note: string };
      if (!b.name?.trim()) return invalid('name', '名稱必填，最多 48 字（中英文、數字、空白、. - _ 與括號）');
      if (state.tokens.some((t) => t.name === b.name.trim())) return invalid('name', `名稱 ${b.name.trim()} 已被使用`);
      const name = projectName(b.project_id);
      if (!name) return invalid('project_id', '找不到這個專案');
      if (!b.channels?.length) return invalid('channels', '請至少勾選一個可用端點');
      const bad = (b.allowed_sources ?? []).find((s) => !HOST.test(s));
      if (bad) return invalid('allowed_sources', `來源 ${bad} 不是 IP 位址或網段（例如 10.1.2.3 或 10.1.2.0/24）`);
      const raw = `fji_mock${String(state.nextId).padStart(4, '0')}abcdefghijklmnopqrstuvwxyz`;
      const row: IntegrationTokenRow = {
        id: state.nextId++, name: b.name.trim(), prefix: raw.slice(0, 12), project_id: b.project_id, project_name: name,
        channels: b.channels, allowed_sources: b.allowed_sources ?? [], note: b.note ?? '', created_by: 'admin01',
        created_at: '2026-12-03T00:00:00Z',
        expires_at: b.days == null ? null : new Date(Date.parse('2026-12-03T00:00:00Z') + b.days * 86400000).toISOString(),
        last_used_at: null, last_used_ip: null, revoked_at: null, revoked_by: null, status: 'active',
      };
      state.tokens.unshift(row);
      return json({ token: raw, integration_token: row }, 201);
    }),
    http.post('*/api/admin/integration-tokens/:id/revoke', ({ params }) => {
      const t = state.tokens.find((x) => x.id === Number(params.id));
      if (!t) return json({ detail: '找不到這張整合用權杖' }, 404);
      Object.assign(t, { status: 'revoked', revoked_at: '2026-12-03T01:00:00Z', revoked_by: 'admin01' });
      return json(t);
    }),
    http.get('*/api/admin/hl7-mllp/routes', () => json(state.routes)),
    http.post('*/api/admin/hl7-mllp/routes', async ({ request }) => {
      const b = (await request.json()) as Omit<MllpRoute, 'id' | 'enabled' | 'project_name' | 'created_by' | 'created_at'>;
      if (!HOST.test(b.source_host)) return invalid('source_host', '來源需為 IP 位址（例如 10.1.2.3）或網段（例如 10.1.2.0/24），不接受主機名稱');
      const name = projectName(b.project_id);
      if (!name) return invalid('project_id', '找不到這個專案');
      const route: MllpRoute = {
        ...b, id: state.nextId++, sending_application: b.sending_application.toUpperCase(),
        sending_facility: (b.sending_facility ?? '').toUpperCase(), enabled: true, project_name: name,
        created_by: 'admin01', created_at: '2026-12-03T00:00:00Z',
      };
      state.routes.push(route);
      return json(route, 201);
    }),
    http.patch('*/api/admin/hl7-mllp/routes/:id', async ({ params, request }) => {
      const r = state.routes.find((x) => x.id === Number(params.id));
      if (!r) return json({ detail: '找不到這個對應' }, 404);
      r.enabled = ((await request.json()) as { enabled: boolean }).enabled;
      return json(r);
    }),
    http.delete('*/api/admin/hl7-mllp/routes/:id', ({ params }) => {
      state.routes = state.routes.filter((r) => r.id !== Number(params.id));
      return new HttpResponse(null, { status: 204 });
    }),
    http.get('*/api/admin/hl7-mllp/events', () => json(state.events)),
  ];
}
