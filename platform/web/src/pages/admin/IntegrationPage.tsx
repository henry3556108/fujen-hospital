import { tokenCode } from '../../api/tokenCode';
import { useEffect, useState, type FormEvent } from 'react';
import { Navigate, Outlet, Route } from 'react-router-dom';
import type { Project } from '../../api/types';
import { useResource } from '../../api/useResource';
import { useSession } from '../../auth/SessionContext';
import { Alert, ApiErrorAlert } from '../../components/Alert';
import { ConfirmDialog } from '../../components/ConfirmDialog';
import { formatTime } from '../../components/format';
import { Badge, Card, CodeBlock, InfoList, PageHeader, SlideOver, Tabs, Toast, usePaged, type BadgeTone } from '../../components/ui';
import './admin.css';

// 管理後台「院方介接」：整合用權杖（app/integration_tokens.py）與 HL7 V2 MLLP 接收對應（app/fhir/mllp_routes.py）。
// 後端路由見 platform/api/app/routers/integration.py。

export type IntegrationTokenStatus = 'active' | 'expired' | 'revoked';

export interface IntegrationTokenRow {
  id: number;
  name: string;
  prefix: string;
  project_id: number;
  project_name: string | null;
  channels: string[];
  allowed_sources: string[];
  note: string;
  created_by: string;
  created_at: string | null;
  expires_at: string | null;
  last_used_at: string | null;
  last_used_ip: string | null;
  revoked_at: string | null;
  revoked_by: string | null;
  status: IntegrationTokenStatus;
}

export interface IntegrationChannel {
  key: string;
  label: string;
  method: string;
}

export interface IntegrationTokenList {
  tokens: IntegrationTokenRow[];
  channels: IntegrationChannel[];
  day_choices: number[];
}

export interface MllpRoute {
  id: number;
  name: string;
  project_id: number;
  project_name: string | null;
  source_host: string;
  sending_application: string;
  sending_facility: string;
  enabled: boolean;
  note: string;
  created_by: string;
  created_at: string | null;
}

export interface MllpEvent {
  id: number;
  at: string | null;
  actor: string;
  source_ip: string | null;
  target: string;
  result: string;
  control_id: string | null;
  message_type: string | null;
  ack: 'AA' | 'AE' | 'AR';
  reason: string | null;
}

const TOKENS = '/api/admin/integration-tokens';
const ROUTES = '/api/admin/hl7-mllp/routes';

const STATUS: Record<IntegrationTokenStatus, [string, BadgeTone]> = {
  active: ['使用中', 'success'],
  expired: ['已過期', 'neutral'],
  revoked: ['已撤銷', 'error'],
};

const ACK_LABEL: Record<MllpEvent['ack'], [string, BadgeTone]> = {
  AA: ['AA 已寫入', 'success'],
  AE: ['AE 內容有誤', 'warning'],
  AR: ['AR 拒收', 'error'],
};

/** 端點代號 → 呼叫範例的路徑 */
const CHANNEL_PATH: Record<string, string> = {
  hl7v2: 'fhir/hl7v2',
  vitals: 'fhir/vitals',
  stow: 'imaging/dicomweb/studies',
  fhir_run: 'fhir/runs',
};

function ProjectSelect({ id, projects, value, onChange }: { id: string; projects: Project[]; value: string; onChange: (v: string) => void }) {
  return (
    <select id={id} className="select" value={value} onChange={(e) => onChange(e.target.value)}>
      <option value="">請選擇專案</option>
      {projects.map((p) => (
        <option key={p.id} value={String(p.id)}>
          {p.name}
        </option>
      ))}
    </select>
  );
}

function IntegrationLayout() {
  return (
    <div className="adm-page">
      <PageHeader
        title="院方介接"
        subtitle="院方介面引擎、監視器閘道器、影像設備閘道器長期送資料進平台用的整合用權杖，以及 HL7 V2 MLLP 接收的來源對應。"
      >
        <Tabs
          label="院方介接分頁"
          items={[
            { to: '/admin/integration/tokens', label: '整合用權杖' },
            { to: '/admin/integration/mllp', label: 'HL7 MLLP 接收' },
          ]}
        />
      </PageHeader>
      <Outlet />
    </div>
  );
}

/** 管理區 /admin/integration/* 的子路由 */
export function integrationRoutes() {
  return (
    <Route element={<IntegrationLayout />}>
      <Route index element={<Navigate to="tokens" replace />} />
      <Route path="tokens" element={<IntegrationTokensPanel />} />
      <Route path="mllp" element={<MllpPanel />} />
    </Route>
  );
}

// ---------------------------------------------------------------- 整合用權杖

export function tokenExample(origin: string, projectId: number, channel: string, token = '<整合用權杖>'): string {
  const path = `${origin}/api/projects/${projectId}/${CHANNEL_PATH[channel] ?? 'fhir/hl7v2'}`;
  if (channel === 'vitals') {
    return `curl -X POST -H "Authorization: Bearer ${token}" -H "Content-Type: application/json" \\\n  -d '{"device_id":"ICU-01","patient_id":"A123456","sequence":1,"timestamp":"2026-12-03T10:15:00+08:00","heart_rate":78,"spo2":97,"resp_rate":16}' \\\n  "${path}"`;
  }
  if (channel === 'stow') {
    return `curl -X POST -H "Authorization: Bearer ${token}" \\\n  -H 'Content-Type: multipart/related; type="application/dicom"; boundary=XYZ' \\\n  --data-binary @stow-body.bin "${path}"`;
  }
  if (channel === 'fhir_run') {
    return `curl -X POST -H "Authorization: Bearer ${token}" -H "Content-Type: application/json" \\\n  -d '{"source_id": <來源編號>, "mapping_id": <對應規則編號>}' "${path}"`;
  }
  return `curl -X POST -H "Authorization: Bearer ${token}" -H "Content-Type: text/plain" \\\n  --data-binary @message.hl7 "${path}"`;
}

function IntegrationTokensPanel() {
  const { api } = useSession();
  const list = useResource(() => api.get<IntegrationTokenList>(TOKENS));
  const projects = useResource(() => api.get<Project[]>('/api/admin/projects'));
  const [created, setCreated] = useState<{ raw: string; row: IntegrationTokenRow } | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [revoking, setRevoking] = useState<IntegrationTokenRow | null>(null);
  const [busy, setBusy] = useState(false);
  /** 建立面板：表單或剛建立的權杖（只顯示這一次） */
  const [creating, setCreating] = useState(false);
  const [formDirty, setFormDirty] = useState(false);
  const channels = list.data?.channels ?? [];
  const label = (key: string) => channels.find((c) => c.key === key)?.label ?? key;

  async function revoke() {
    if (!revoking) return;
    setBusy(true);
    setError(null);
    try {
      await api.post(`${TOKENS}/${revoking.id}/revoke`, {});
      setNotice(`已撤銷「${revoking.name}」。之後用這張權杖送來的資料一律拒收。`);
      setRevoking(null);
      list.reload();
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <ApiErrorAlert error={list.error ?? error} />
      <Toast message={notice} onClose={() => setNotice(null)} />
      <Card
        title="整合用權杖"
        extra={
          <button
            type="button"
            className="btn btn--primary"
            onClick={() => {
              setCreated(null);
              setFormDirty(false);
              setCreating(true);
            }}
          >
            建立整合用權杖 ＋
          </button>
        }
      >
        <p className="text-muted">
          給院方系統長期使用的服務帳號權杖：不屬於任何人、綁定一個專案、只能呼叫勾選的「送資料進來」端點，不能讀取任何資料或進管理區。可設較長期限或「不過期」，
          也可限定來源 IP；不再使用時請「撤銷」（撤銷後不能恢復）。每次使用與被拒都記在稽核紀錄。個人程式存取請改用右上角帳號選單的「API 存取權杖」。
        </p>
        <div className="table-wrap">
          <table aria-label="整合用權杖">
            <thead>
              <tr>
                <th scope="col">名稱</th>
                <th scope="col">代號</th>
                <th scope="col">專案</th>
                <th scope="col">可用端點</th>
                <th scope="col">來源 IP</th>
                <th scope="col">到期</th>
                <th scope="col">最後使用</th>
                <th scope="col">狀態</th>
                <th scope="col">操作</th>
              </tr>
            </thead>
            <tbody>
              {(list.data?.tokens ?? []).map((t) => {
                const [statusLabel, tone] = STATUS[t.status];
                return (
                  <tr key={t.id}>
                    <th scope="row">
                      {t.name}
                      {t.note && <div className="text-muted">{t.note}</div>}
                    </th>
                    <td>
                      <code>{tokenCode(t.prefix)}</code>
                    </td>
                    <td>{t.project_name ?? `#${t.project_id}`}</td>
                    <td>{t.channels.map(label).join('、')}</td>
                    <td>{t.allowed_sources.length ? t.allowed_sources.join('、') : '不限'}</td>
                    <td>{t.expires_at ? formatTime(t.expires_at) : '不過期'}</td>
                    <td>{t.last_used_at ? `${formatTime(t.last_used_at)}（${t.last_used_ip ?? '—'}）` : '尚未使用'}</td>
                    <td>
                      <Badge tone={tone}>{statusLabel}</Badge>
                      {t.revoked_by && <div className="text-muted">由 {t.revoked_by} 撤銷</div>}
                    </td>
                    <td>
                      {t.status !== 'revoked' && (
                        <button type="button" className="btn btn--ghost btn--small" aria-label={`撤銷 ${t.name}`} onClick={() => setRevoking(t)}>
                          撤銷
                        </button>
                      )}
                    </td>
                  </tr>
                );
              })}
              {list.data && list.data.tokens.length === 0 && (
                <tr>
                  <td colSpan={9}>尚未建立整合用權杖</td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </Card>
      <SlideOver
        open={creating}
        title={created ? '新的整合用權杖' : '建立整合用權杖'}
        width="36rem"
        onClose={() => {
          setCreating(false);
          setCreated(null);
        }}
        dirty={!created && formDirty}
        dirtyMessage="整合用權杖還沒建立。"
        // 完整權杖只顯示這一次：不讓誤點遮罩就關掉，要按「我已複製，關閉」
        closeOnBackdrop={!created}
      >
        {created ? (
          <section className="stack" aria-label="新的整合用權杖">
            <Alert tone="warning">這是唯一一次顯示完整權杖，請立即複製並交給院方設定在介面引擎；離開後無法再查看，遺失只能撤銷後重新建立。</Alert>
            <CodeBlock code={created.raw} title="整合用權杖" lineNumbers={false} />
            <CodeBlock
              code={tokenExample(window.location.origin, created.row.project_id, created.row.channels[0] ?? 'hl7v2')}
              title="使用方式（HTTP 標頭 Authorization: Bearer）"
            />
            <div className="row-actions">
              <button
                type="button"
                className="btn btn--secondary"
                onClick={() => {
                  setCreated(null);
                  setCreating(false);
                }}
              >
                我已複製，關閉
              </button>
            </div>
          </section>
        ) : (
          <TokenForm
            channels={channels}
            dayChoices={list.data?.day_choices ?? []}
            projects={projects.data ?? []}
            onDirty={setFormDirty}
            onCreated={(raw, row) => {
              setCreated({ raw, row });
              setNotice(null);
              list.reload();
            }}
          />
        )}
      </SlideOver>
      {revoking && (
        <ConfirmDialog title="撤銷整合用權杖" confirmLabel="確認撤銷" busy={busy} onConfirm={() => void revoke()} onCancel={() => setRevoking(null)}>
          <p>
            確定要撤銷「<strong>{revoking.name}</strong>」嗎？撤銷後立即失效且不能恢復，院方系統需改用新的權杖。
          </p>
        </ConfirmDialog>
      )}
    </>
  );
}

function TokenForm({
  channels,
  dayChoices,
  projects,
  onCreated,
  onDirty,
}: {
  channels: IntegrationChannel[];
  dayChoices: number[];
  projects: Project[];
  onCreated: (raw: string, row: IntegrationTokenRow) => void;
  /** 表單和初始值不同時回報 true（關閉面板前要確認） */
  onDirty: (dirty: boolean) => void;
}) {
  const { api } = useSession();
  const [name, setName] = useState('');
  const [projectId, setProjectId] = useState('');
  const [chosen, setChosen] = useState<Set<string>>(new Set(['hl7v2']));
  const [days, setDays] = useState('365');
  const [sources, setSources] = useState('');
  const [note, setNote] = useState('');
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  const dirty = name !== '' || projectId !== '' || sources !== '' || note !== '' || days !== '365' || chosen.size !== 1 || !chosen.has('hl7v2');
  useEffect(() => onDirty(dirty), [dirty, onDirty]);

  function toggle(key: string) {
    setChosen((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (!name.trim() || !projectId || chosen.size === 0) {
      setError(new Error('請輸入名稱、選擇專案，並至少勾選一個可用端點'));
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const out = await api.post<{ token: string; integration_token: IntegrationTokenRow }>(TOKENS, {
        name: name.trim(),
        project_id: Number(projectId),
        channels: channels.filter((c) => chosen.has(c.key)).map((c) => c.key),
        days: days === 'never' ? null : Number(days),
        allowed_sources: sources
          .split(/[\s,，、]+/)
          .map((s) => s.trim())
          .filter(Boolean),
        note: note.trim(),
      });
      setName('');
      setSources('');
      setNote('');
      onCreated(out.token, out.integration_token);
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  }

  return (
    <form aria-label="建立整合用權杖" className="adm-form" onSubmit={submit} noValidate>
      <div className="field">
        <label htmlFor="itok-name">名稱（必填）</label>
        <input id="itok-name" className="input" maxLength={48} value={name} onChange={(e) => setName(e.target.value)} placeholder="例如 院方介面引擎" />
      </div>
      <div className="field">
        <label htmlFor="itok-project">專案</label>
        <ProjectSelect id="itok-project" projects={projects} value={projectId} onChange={setProjectId} />
      </div>
      <fieldset className="field adm-checklist">
        <legend>可用端點（只限送資料進來）</legend>
        {channels.map((c) => (
          <label key={c.key} className="checkbox">
            <input type="checkbox" checked={chosen.has(c.key)} onChange={() => toggle(c.key)} /> {c.label}
          </label>
        ))}
      </fieldset>
      <div className="field">
        <label htmlFor="itok-days">有效期限</label>
        <select id="itok-days" className="select" value={days} onChange={(e) => setDays(e.target.value)}>
          {dayChoices.map((d) => (
            <option key={d} value={String(d)}>
              {d} 天
            </option>
          ))}
          <option value="never">不過期（需要時再撤銷）</option>
        </select>
      </div>
      <div className="field">
        <label htmlFor="itok-sources">限定來源 IP（選填）</label>
        <input
          id="itok-sources"
          className="input"
          value={sources}
          onChange={(e) => setSources(e.target.value)}
          placeholder="例如 10.1.2.3, 10.1.2.0/24"
          aria-describedby="itok-sources-hint"
        />
        <span id="itok-sources-hint" className="field__hint">
          填院方介面引擎的 IP 或網段（最大 /16），多個以逗號分隔；留空＝不限。其他位址拿到權杖也不能用。
        </span>
      </div>
      <div className="field">
        <label htmlFor="itok-note">備註</label>
        <input id="itok-note" className="input" maxLength={256} value={note} onChange={(e) => setNote(e.target.value)} placeholder="例如 資訊室 王先生 負責" />
      </div>
      <ApiErrorAlert error={error} />
      <div className="row-actions">
        <button type="submit" className="btn btn--primary" disabled={busy}>
          建立權杖
        </button>
      </div>
    </form>
  );
}

// ---------------------------------------------------------------- HL7 MLLP 接收

function MllpPanel() {
  const { api } = useSession();
  const routes = useResource(() => api.get<MllpRoute[]>(ROUTES));
  // 後端最多回 200 筆；在前端分頁
  const events = useResource(() => api.get<MllpEvent[]>('/api/admin/hl7-mllp/events?limit=200'));
  const { rows: eventRows, pager: eventPager } = usePaged(events.data, { label: '最近收到的訊息分頁' });
  const [adding, setAdding] = useState(false);
  const [addDirty, setAddDirty] = useState(false);
  const projects = useResource(() => api.get<Project[]>('/api/admin/projects'));
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [deleting, setDeleting] = useState<MllpRoute | null>(null);
  const [busy, setBusy] = useState(false);

  async function run(action: () => Promise<string>) {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      setNotice(await action());
      routes.reload();
      events.reload();
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  }

  const toggle = (r: MllpRoute) =>
    run(async () => {
      await api.patch(`${ROUTES}/${r.id}`, { enabled: !r.enabled });
      return r.enabled ? `已停用「${r.name}」：之後這個來源送來的訊息回 AR 拒收。` : `已啟用「${r.name}」。`;
    });

  const remove = () =>
    run(async () => {
      const target = deleting!;
      await api.delete(`${ROUTES}/${target.id}`);
      setDeleting(null);
      return `已刪除對應「${target.name}」。`;
    });

  return (
    <>
      <ApiErrorAlert error={routes.error ?? error} />
      <Toast message={notice} onClose={() => setNotice(null)} />
      <Card title="接收方式">
        <InfoList
          items={[
            { label: '連線位置', value: '院方介面引擎以 MLLP（TCP）連主機 IP 的 HL7 連接埠（依部署設定，預設 30575）；需部署 hl7-mllp 元件才會開啟' },
            { label: '支援的訊息', value: 'ADT^A01、ADT^A04、ADT^A08（病人與就診）、ORU^R01（檢驗結果，每個 OBX 一筆 Observation；病人需先建立）' },
            { label: '回覆（HL7 ACK）', value: 'AA＝已寫入；AE＝內容不合格或暫時無法寫入（原因在 MSA-3／ERR）；AR＝拒收（來源沒有對應、對應已停用、不支援的訊息類型等）' },
            { label: '歸到哪個專案', value: '依下方對應表：來源 IP＋傳送端應用程式（MSH-3）＋傳送端機構（MSH-4）都相符才收；對不上回 AR 並記稽核' },
          ]}
        />
      </Card>
      <Card
        title="來源對應"
        extra={
          <button
            type="button"
            className="btn btn--primary"
            onClick={() => {
              setAddDirty(false);
              setAdding(true);
            }}
          >
            新增對應 ＋
          </button>
        }
      >
        <div className="table-wrap">
          <table aria-label="MLLP 來源對應">
            <thead>
              <tr>
                <th scope="col">名稱</th>
                <th scope="col">來源 IP／網段</th>
                <th scope="col">傳送端應用程式（MSH-3）</th>
                <th scope="col">傳送端機構（MSH-4）</th>
                <th scope="col">專案</th>
                <th scope="col">狀態</th>
                <th scope="col">操作</th>
              </tr>
            </thead>
            <tbody>
              {(routes.data ?? []).map((r) => (
                <tr key={r.id}>
                  <th scope="row">
                    {r.name}
                    {r.note && <div className="text-muted">{r.note}</div>}
                  </th>
                  <td>{r.source_host}</td>
                  <td>{r.sending_application}</td>
                  <td>{r.sending_facility || '不限'}</td>
                  <td>{r.project_name ?? `#${r.project_id}`}</td>
                  <td>
                    <Badge tone={r.enabled ? 'success' : 'neutral'}>{r.enabled ? '啟用' : '停用'}</Badge>
                  </td>
                  <td>
                    <button type="button" className="btn btn--ghost btn--small" disabled={busy} onClick={() => void toggle(r)}>
                      {r.enabled ? '停用' : '啟用'}
                    </button>
                    <button type="button" className="btn btn--ghost btn--small" aria-label={`刪除 ${r.name} 的對應`} onClick={() => setDeleting(r)}>
                      刪除
                    </button>
                  </td>
                </tr>
              ))}
              {routes.data && routes.data.length === 0 && (
                <tr>
                  <td colSpan={7}>尚未設定對應，收到的訊息一律回 AR 拒收</td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </Card>
      <SlideOver open={adding} title="新增 MLLP 對應" onClose={() => setAdding(false)} dirty={addDirty} dirtyMessage="新的對應還沒新增。">
        <RouteForm
          projects={projects.data ?? []}
          onDirty={setAddDirty}
          onCreated={(r) => {
            setAdding(false);
            setNotice(`已新增對應：${r.source_host}／${r.sending_application}${r.sending_facility ? `／${r.sending_facility}` : ''} → ${r.project_name}。`);
            routes.reload();
          }}
        />
      </SlideOver>
      <Card
        title="最近收到的訊息（最近 200 筆）"
        extra={
          <button type="button" className="btn btn--secondary" onClick={() => events.reload()}>
            重新整理
          </button>
        }
      >
        <ApiErrorAlert error={events.error} />
        <div className="table-wrap">
          <table aria-label="最近收到的訊息">
            <thead>
              <tr>
                <th scope="col">時間</th>
                <th scope="col">來源 IP</th>
                <th scope="col">對應／傳送端</th>
                <th scope="col">訊息類型</th>
                <th scope="col">控制編號（MSH-10）</th>
                <th scope="col">回覆</th>
                <th scope="col">原因</th>
              </tr>
            </thead>
            <tbody>
              {eventRows.map((e) => {
                const [ackLabel, tone] = ACK_LABEL[e.ack] ?? ACK_LABEL.AE;
                return (
                  <tr key={e.id}>
                    <td>{formatTime(e.at)}</td>
                    <td>{e.source_ip ?? '—'}</td>
                    <td>{e.actor.replace(/^mllp:/, '')}</td>
                    <td>{e.message_type || '—'}</td>
                    <td>{e.control_id || '—'}</td>
                    <td>
                      <Badge tone={tone}>{ackLabel}</Badge>
                    </td>
                    <td>{e.reason || '—'}</td>
                  </tr>
                );
              })}
              {events.data && events.data.length === 0 && (
                <tr>
                  <td colSpan={7}>還沒有收到任何 MLLP 訊息</td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
        {eventPager}
      </Card>
      {deleting && (
        <ConfirmDialog title="刪除對應" confirmLabel="確認刪除" busy={busy} onConfirm={() => void remove()} onCancel={() => setDeleting(null)}>
          <p>
            確定要刪除「<strong>{deleting.name}</strong>」嗎？之後這個來源送來的訊息會回 AR 拒收；已寫入的資料不受影響。
          </p>
        </ConfirmDialog>
      )}
    </>
  );
}

function RouteForm({
  projects,
  onCreated,
  onDirty,
}: {
  projects: Project[];
  onCreated: (r: MllpRoute) => void;
  /** 表單有輸入時回報 true（關閉面板前要確認） */
  onDirty: (dirty: boolean) => void;
}) {
  const { api } = useSession();
  const [name, setName] = useState('');
  const [host, setHost] = useState('');
  const [application, setApplication] = useState('');
  const [facility, setFacility] = useState('');
  const [projectId, setProjectId] = useState('');
  const [note, setNote] = useState('');
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  const dirty = name !== '' || host !== '' || application !== '' || facility !== '' || projectId !== '' || note !== '';
  useEffect(() => onDirty(dirty), [dirty, onDirty]);

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (!name.trim() || !host.trim() || !application.trim() || !projectId) {
      setError(new Error('請輸入名稱、來源 IP、傳送端應用程式，並選擇專案'));
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const r = await api.post<MllpRoute>(ROUTES, {
        name: name.trim(),
        source_host: host.trim(),
        sending_application: application.trim(),
        sending_facility: facility.trim(),
        project_id: Number(projectId),
        note: note.trim(),
      });
      setName('');
      setHost('');
      setApplication('');
      setFacility('');
      setNote('');
      onCreated(r);
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  }

  return (
    <form aria-label="新增 MLLP 對應" className="adm-form" onSubmit={submit} noValidate>
      <div className="field">
        <label htmlFor="mllp-name">名稱</label>
        <input id="mllp-name" className="input" maxLength={48} value={name} onChange={(e) => setName(e.target.value)} placeholder="例如 院方介面引擎（HIS）" />
      </div>
      <div className="field">
        <label htmlFor="mllp-host">來源 IP 或網段</label>
        <input
          id="mllp-host"
          className="input"
          maxLength={64}
          value={host}
          onChange={(e) => setHost(e.target.value)}
          placeholder="例如 10.1.2.3"
          aria-describedby="mllp-host-hint"
        />
        <span id="mllp-host-hint" className="field__hint">
          介面引擎連進來的 IP；多台時可填網段（例如 10.1.2.0/24，最大 /16）。不接受主機名稱。
        </span>
      </div>
      <div className="field">
        <label htmlFor="mllp-app">傳送端應用程式（MSH-3）</label>
        <input id="mllp-app" className="input" maxLength={64} value={application} onChange={(e) => setApplication(e.target.value)} placeholder="例如 HIS" />
      </div>
      <div className="field">
        <label htmlFor="mllp-facility">傳送端機構（MSH-4，選填）</label>
        <input
          id="mllp-facility"
          className="input"
          maxLength={64}
          value={facility}
          onChange={(e) => setFacility(e.target.value)}
          placeholder="留空＝不限"
        />
      </div>
      <div className="field">
        <label htmlFor="mllp-project">專案</label>
        <ProjectSelect id="mllp-project" projects={projects} value={projectId} onChange={setProjectId} />
      </div>
      <div className="field">
        <label htmlFor="mllp-note">備註</label>
        <input id="mllp-note" className="input" maxLength={256} value={note} onChange={(e) => setNote(e.target.value)} />
      </div>
      <ApiErrorAlert error={error} />
      <div className="row-actions">
        <button type="submit" className="btn btn--primary" disabled={busy}>
          新增對應
        </button>
      </div>
    </form>
  );
}
