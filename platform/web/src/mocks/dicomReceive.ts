// MSW 模擬 platform/api 的 DICOM 接收管理端點（/api/admin/dicom-receive，招標四-4）。只模擬網頁會用到的部分。
import { http, HttpResponse, type JsonBodyType } from 'msw';
import type { PendingStudy, ReceivedInstance, ReceiveRoute } from '../pages/admin/DicomReceivePage';

const BASE = '*/api/admin/dicom-receive';
const json = (body: unknown, status = 200) => HttpResponse.json(body as JsonBodyType, { status });
const detail = (status: number, message: string) => json({ detail: message }, status);
const AET = /^[!-[\]-~](?:[ -[\]-~]{0,14}[!-[\]-~])?$/;
// 只模擬 IPv4 位址或網段（實際驗證在 platform/api 的 receive.clean_source_host）
const HOST = /^(\d{1,3}\.){3}\d{1,3}(\/(1[6-9]|2\d|3[0-2]))?$/;

interface State {
  routes: ReceiveRoute[];
  pending: PendingStudy[];
  received: ReceivedInstance[];
  nextId: number;
}

function seed(): State {
  return {
    routes: [],
    pending: [
      {
        study_instance_uid: '2.25.9001',
        accession_number: 'ZZB0201',
        patient_id: 'P0201',
        study_date: '20261202',
        study_description: 'CT CHEST',
        modalities: ['CT'],
        remote_aets: ['ZZSUCAI'],
        instances: 3,
        received_at: '2026-12-02T18:03:00Z',
      },
    ],
    received: [1, 2, 3].map((n) => ({
      id: n,
      sop_instance_uid: `2.25.9001.${n}`,
      study_instance_uid: '2.25.9001',
      accession_number: 'ZZB0201',
      patient_id: 'P0201',
      modality: 'CT',
      remote_aet: 'ZZSUCAI',
      remote_ip: '10.0.0.5',
      status: 'pending',
      status_label: '待指派',
      project_id: null,
      project_name: '',
      reason: '',
      handled_by: '',
      received_at: '2026-12-02T18:03:00Z',
    })),
    nextId: 1,
  };
}

let state = seed();
export function resetDicomReceiveMock(): void {
  state = seed();
}

/** projectName：依專案 id 找名稱（由 handlers.ts 傳入模擬資料庫） */
export function createDicomReceiveHandlers(projectName: (id: number) => string | undefined) {
  const counts = () => {
    const c = { assigned: 0, pending: 0, discarded: 0, failed: 0, existing: 0 };
    for (const r of state.received) c[r.status] += 1;
    return c;
  };
  return [
    http.get(BASE, () =>
      json({ counts: counts(), last_change: 3, checked_at: '2026-12-03T00:00:00Z', poll_seconds: 15, node_configured: true, routes: state.routes }),
    ),
    http.post(`${BASE}/routes`, async ({ request }) => {
      const b = (await request.json()) as { calling_aet: string; source_host?: string; project_id: number; note?: string };
      const aet = (b.calling_aet ?? '').trim();
      const host = (b.source_host ?? '').trim();
      if (!AET.test(aet)) return detail(422, 'AE Title 需為 1–16 個英數或符號字元（不可含反斜線）');
      if (!HOST.test(host)) return detail(422, '設備來源需為 IP 位址（例如 192.168.10.21）或網段（例如 192.168.10.0/24），不接受主機名稱');
      const name = projectName(b.project_id);
      if (!name) return detail(404, `找不到專案 ${b.project_id}`);
      if (state.routes.some((r) => r.calling_aet === aet)) return detail(409, `AE Title「${aet}」已經有對應的專案`);
      const route: ReceiveRoute = { id: state.nextId++, calling_aet: aet, source_host: host, project_id: b.project_id, project_name: name, note: b.note ?? '', created_by: 'admin01', created_at: null };
      state.routes.push(route);
      return json(route, 201);
    }),
    http.delete(`${BASE}/routes/:id`, ({ params }) => {
      state.routes = state.routes.filter((r) => r.id !== Number(params.id));
      return new HttpResponse(null, { status: 204 });
    }),
    http.get(`${BASE}/pending`, () => json(state.pending)),
    http.post(`${BASE}/pending/assign`, async ({ request }) => {
      const b = (await request.json()) as { study_instance_uids: string[]; project_id: number };
      const name = projectName(b.project_id);
      if (!name) return detail(404, `找不到專案 ${b.project_id}`);
      const picked = state.pending.filter((s) => b.study_instance_uids.includes(s.study_instance_uid));
      if (picked.length === 0) return detail(404, '選擇的研究不在待指派清單（可能已被指派或捨棄）');
      state.pending = state.pending.filter((s) => !picked.includes(s));
      for (const r of state.received)
        if (b.study_instance_uids.includes(r.study_instance_uid)) Object.assign(r, { status: 'assigned', status_label: '已登記到專案', project_id: b.project_id, project_name: name, handled_by: 'admin01' });
      const imported = picked.reduce((n, s) => n + s.instances, 0);
      return json({ jobs: [{ id: 1, kind: 'dimse', status: 'succeeded', created_by: 'admin01', created_at: '', counts: { imported, duplicate: 0, failed: 0 } }] });
    }),
    http.post(`${BASE}/pending/discard`, async ({ request }) => {
      const b = (await request.json()) as { study_instance_uids: string[] };
      const picked = state.pending.filter((s) => b.study_instance_uids.includes(s.study_instance_uid));
      state.pending = state.pending.filter((s) => !picked.includes(s));
      let n = 0;
      for (const r of state.received)
        if (b.study_instance_uids.includes(r.study_instance_uid) && r.status === 'pending') {
          Object.assign(r, { status: 'discarded', status_label: '已捨棄', handled_by: 'admin01' });
          n += 1;
        }
      return json({ discarded: n });
    }),
    http.get(`${BASE}/received`, () => json([...state.received].reverse())),
    http.post(`${BASE}/sync`, () => json({ changes: 0, assigned: 0, pending: 0, failed: 0, ignored: 0 })),
  ];
}
