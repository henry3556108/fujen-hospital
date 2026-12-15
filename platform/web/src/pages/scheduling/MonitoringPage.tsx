import { useState, type FormEvent } from 'react';
import { useResource } from '../../api/useResource';
import { useSession } from '../../auth/SessionContext';
import { platformEnv } from '../../runtimeConfig';
import { Alert, ApiErrorAlert, Badge, Card, Icon, StatTile } from '../../components/ui';
import { formatTime } from '../../components/format';
import { SchedulingPage } from './SchedulingRoutes';
import { blockCountText, useGpuBlocks } from './gpuBlocks';
import { SEVERITY_TONE, ServiceStatusList, useMonitoringStatus } from './serviceStatus';
import {
  gpuShareSummary,
  mibToGb,
  type AlertChannel,
  type AlertRoute,
  type AlertRouting,
  type ClusterNode,
  type GpuAllocation,
  type MonitoringStatus,
  type TestAlertResult,
} from './types';

export interface MonitoringLink {
  key: string;
  name: string;
  /** null：沒有對外網址（未設定），畫面只列名稱與說明、不給連結 */
  url: string | null;
  description: string;
}

/** 沒設定對外網址時顯示的說明（正式機的 Prometheus、Alertmanager 只在叢集內） */
export const INTERNAL_ONLY_NOTE = '僅限資訊室於叢集內存取';

/**
 * 監控工具位址，由環境變數（執行期 config.js，見 runtimeConfig.ts）指定。
 * Grafana 沒設定時沿用 kind 叢集對外的連接埠；Prometheus、Alertmanager 沒設定時不給連結（標示僅限叢集內存取）；
 * Mailpit（告警信收件匣）與告警 Webhook 記錄器沒設定就不列出。kind 的網址寫在 platform/deploy/k8s/overlays/kind，
 * 正式機寫在 overlays/production（platform/deploy/production-monitoring/README.md）。
 */
export function monitoringLinks(env: Record<string, string | undefined> = platformEnv()): MonitoringLink[] {
  const url = (key: string) => env[key]?.trim() || null;
  const links: MonitoringLink[] = [
    {
      key: 'grafana',
      name: 'Grafana',
      url: url('VITE_GRAFANA_URL') ?? 'http://127.0.0.1:33000',
      description: '儀表板：平台叢集總覽，可自訂儀表板、視覺效果與更新頻率',
    },
    {
      key: 'prometheus',
      name: 'Prometheus',
      url: url('VITE_PROMETHEUS_URL'),
      description: '指標查詢與監控目標（節點、Pod、CPU、記憶體、GPU）',
    },
    {
      key: 'alertmanager',
      name: 'Alertmanager',
      url: url('VITE_ALERTMANAGER_URL'),
      description: '告警分類、規則、重複抑制、靜音與通知',
    },
  ];
  const mailpit = url('VITE_MAILPIT_URL');
  if (mailpit) {
    links.push({ key: 'mailpit', name: 'Mailpit', url: mailpit, description: '告警信收件匣：Alertmanager 與 FHIR 流量告警寄出的信' });
  }
  const webhook = url('VITE_ALERT_WEBHOOK_URL');
  if (webhook) {
    links.push({
      key: 'alert-webhook',
      name: '告警 Webhook 記錄器',
      url: webhook,
      description: '通訊軟體通知（Webhook）的示範接收端：列出收到的告警訊息',
    });
  }
  return links;
}

interface Snapshot {
  nodes: ClusterNode[];
  rows: GpuAllocation[];
}

/**
 * GPU 份數：總共＝各節點可分配的份數（時間片切出的份數）；已配置＝排程工作使用中＋常駐服務。
 * 與 Grafana「GPU 份數：已配置／總共」同一個語意；畫面上的說法見 types.ts 的 gpuShareSummary。
 */
export function gpuShares(nodes: ClusterNode[], rows: GpuAllocation[]): { allocated: number; total: number } {
  const s = gpuShareSummary(nodes, rows);
  return { allocated: s.resident + s.jobs, total: s.total };
}

const CHANNEL_TONE = { email: 'info', chat: 'success' } as const;

function channelText(c: AlertChannel): string {
  if (c.kind === 'email') return c.target ? `Email（${c.target}）` : 'Email';
  return c.type === 'Webhook' ? '通訊軟體（Webhook）' : `通訊軟體（${c.type}）`;
}

/**
 * 招標十-4／C-02-4：三類告警各送一則測試告警，並示範重複告警抑制。
 * 「發送測試告警」＝新的一則（Email／Webhook 約 5 秒後收到）；「同一則再送一次」＝同一個測試編號再送，
 * Alertmanager 在重複告警間隔內不重送，Email／Webhook 不會再收到。
 */
function TestAlertForm({ routes }: { routes: AlertRoute[] }) {
  const { api } = useSession();
  const categories = routes.filter((r) => r.category);
  const [category, setCategory] = useState(categories[0]?.category ?? 'job-failure');
  const [last, setLast] = useState<Record<string, string>>({});
  const [result, setResult] = useState<TestAlertResult | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  const route = categories.find((r) => r.category === category);
  const channels = route?.channels.length ? route.channels.map(channelText).join('、') : '（這類沒有設定管道）';

  async function send(repeat: boolean) {
    setBusy(true);
    setError(null);
    try {
      const r = await api.post<TestAlertResult>('/api/admin/monitoring/test-alert', {
        category,
        test_id: repeat ? last[category] : null,
      });
      setLast((m) => ({ ...m, [category]: r.test_id }));
      setResult(r);
    } catch (err) {
      setError(err);
      setResult(null);
    } finally {
      setBusy(false);
    }
  }

  function submit(e: FormEvent) {
    e.preventDefault();
    void send(false);
  }

  const resultRoute = result ? categories.find((r) => r.category === result.category) : undefined;
  const resultChannels = resultRoute?.channels.length ? resultRoute.channels.map(channelText).join('、') : '設定的管道';
  return (
    <form className="sch-mon-test" aria-label="發送測試告警" onSubmit={submit}>
      <div className="field">
        <label htmlFor="test-alert-category">測試哪一類告警</label>
        <select id="test-alert-category" className="select" value={category} onChange={(e) => setCategory(e.target.value)}>
          {categories.map((r) => (
            <option key={r.category} value={r.category ?? ''}>
              {r.label}（category={r.category}）
            </option>
          ))}
        </select>
        <p className="field__hint">送到：{channels}。告警會標「【測試告警】」，10 分鐘後自動解除。</p>
      </div>
      <div className="sch-mon-test__actions">
        <button type="submit" className="btn btn--primary" disabled={busy || categories.length === 0}>
          發送測試告警
        </button>
        <button type="button" className="btn btn--secondary" disabled={busy || !last[category]} onClick={() => void send(true)}>
          同一則再送一次（示範重複抑制）
        </button>
      </div>
      <ApiErrorAlert error={error} />
      {result && !result.repeat && (
        <Alert tone="success">
          已送出測試告警「{result.label}」（測試編號 {result.test_id}）。約 5 秒後送到：{resultChannels}。
        </Alert>
      )}
      {result && result.repeat && (
        <Alert tone="info">
          已把同一則測試告警「{result.label}」（測試編號 {result.test_id}）再送一次。Alertmanager 視為重複告警，
          {resultRoute?.repeat_interval ? `${resultRoute.repeat_interval} 內` : '重複告警間隔內'}不重送：{resultChannels}不會再收到。
        </Alert>
      )}
    </form>
  );
}

/** 招標十-4「選擇發送管道」：每一類告警目前送到哪些管道（讀 Alertmanager 設定，唯讀） */
function AlertRoutingCard() {
  const { api } = useSession();
  const routing = useResource(() => api.get<AlertRouting>('/api/admin/monitoring/alert-routing'));
  const routes = routing.data ? [...routing.data.routes, routing.data.default] : [];
  return (
    <Card title="告警分類與發送管道" flush extra={<span className="text-muted">讀自 Alertmanager 設定</span>}>
      {routing.error ? (
        <div className="sch-mon-routing__note">
          <ApiErrorAlert error={routing.error} />
        </div>
      ) : !routing.data ? (
        <p role="status" className="sch-mon-routing__note">
          載入中…
        </p>
      ) : (
        <div className="table-wrap">
          <table aria-label="告警分類與發送管道">
            <thead>
              <tr>
                <th scope="col">告警分類</th>
                <th scope="col">發送管道</th>
                <th scope="col">分組依據</th>
                <th scope="col">重複告警</th>
              </tr>
            </thead>
            <tbody>
              {routes.map((r) => (
                <tr key={r.category ?? '_default'}>
                  <th scope="row">
                    {r.label}
                    {r.category && <span className="text-muted mono sch-mon-routing__cat">category={r.category}</span>}
                  </th>
                  <td>
                    <div className="sch-mon-routing__channels">
                      {r.channels.length === 0 ? (
                        <Badge tone="error">未設定管道</Badge>
                      ) : (
                        r.channels.map((c, i) => (
                          <Badge key={i} tone={CHANNEL_TONE[c.kind]}>
                            {channelText(c)}
                          </Badge>
                        ))
                      )}
                    </div>
                    <span className="text-muted mono sch-mon-routing__cat">receiver：{r.receiver ?? '—'}</span>
                  </td>
                  <td className="mono">{r.group_by.join(', ') || '—'}</td>
                  <td>{r.repeat_interval ? `${r.repeat_interval} 內不重送` : '—'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {routing.data && <TestAlertForm routes={routing.data.routes} />}
      <p className="text-muted sch-mon-routing__note">
        每一類告警的管道由 Alertmanager 設定的 receiver 決定：ops-email（Email）、ops-webhook（通訊軟體）、ops-email-webhook（兩者）。
        改管道請資訊室修改 Alertmanager 設定後重新套用；節點失聯時同節點的其他警告會被抑制。
      </p>
    </Card>
  );
}

function ServiceStatusCard({ status }: { status: MonitoringStatus['services'] }) {
  const ok = status.items.filter((s) => s.state === 'ok').length;
  const total = status.items.filter((s) => s.state !== 'stopped').length;
  return (
    <Card title="服務狀態" extra={<span className="text-muted">{status.error ? '' : `正常 ${ok}／${total}・每 15 秒更新`}</span>}>
      <ServiceStatusList status={status} />
    </Card>
  );
}

function ActiveAlertsCard({ alerts }: { alerts: MonitoringStatus['alerts'] }) {
  return (
    <Card title="目前的告警" flush extra={<span className="text-muted">讀自 Alertmanager，解除後自動移除</span>}>
      {alerts.error ? (
        <div className="sch-mon-routing__note">
          <Alert tone="warning">{alerts.error}</Alert>
        </div>
      ) : alerts.items.length === 0 ? (
        <p className="sch-mon-routing__note">目前沒有觸發中的告警。</p>
      ) : (
        <div className="table-wrap">
          <table aria-label="目前的告警">
            <thead>
              <tr>
                <th scope="col">開始時間</th>
                <th scope="col">告警分類</th>
                <th scope="col">嚴重度</th>
                <th scope="col">內容</th>
              </tr>
            </thead>
            <tbody>
              {alerts.items.map((a, i) => (
                <tr key={`${a.name}-${a.starts_at}-${i}`}>
                  <td>{formatTime(a.starts_at)}</td>
                  <td>{a.category_label}</td>
                  <td>
                    <Badge tone={SEVERITY_TONE[a.severity] ?? 'neutral'}>{a.severity_label}</Badge>
                    {a.test && <span className="text-muted">（測試）</span>}
                  </td>
                  <td>
                    {a.summary || a.name}
                    <span className="text-muted mono sch-mon-routing__cat">{a.name}</span>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </Card>
  );
}

/** 平台自己知道的叢集狀態（節點與 GPU 份數）；CPU、記憶體曲線與告警規則在外部監控工具內 */
function ClusterSnapshot() {
  const { api } = useSession();
  // 有 GPU 容量設定時改用「實體卡＋區塊」的說法（區塊不算成卡）
  const gpuBlocks = useGpuBlocks();
  const snap = useResource<Snapshot>(async () => {
    const [nodes, rows] = await Promise.all([
      api.get<ClusterNode[]>('/api/admin/cluster/nodes'),
      api.get<GpuAllocation[]>('/api/admin/cluster/gpu-dashboard'),
    ]);
    return { nodes, rows };
  });
  if (snap.error) return <ApiErrorAlert error={snap.error} />;
  if (!snap.data || gpuBlocks.loading) return <p role="status">載入中…</p>;
  const { nodes, rows } = snap.data;
  const ready = nodes.filter((n) => n.ready).length;
  const s = gpuShareSummary(nodes, rows);
  const b = gpuBlocks.data?.summary;
  if (b) {
    return (
      <div className="sch-mon-tiles" aria-label="叢集狀態">
        <StatTile label="就緒節點" value={`${ready} / ${nodes.length}`} icon="server" tone={ready === nodes.length ? 'secondary' : 'error'} to="/admin/compute/nodes" />
        <StatTile label="實體 GPU" value={`${b.cards} 張`} icon="grid" tone="neutral" to="/admin/compute/gpu" hint={`區塊 ${blockCountText(b)}`} />
        <StatTile label="獨佔區塊使用中" value={`${b.exclusive.used} / ${b.exclusive.blocks}`} icon="pulse" to="/admin/compute/gpu" />
        <StatTile label="共享池 VRAM 使用中" value={`${mibToGb(b.shared.used_mib)} / ${mibToGb(b.shared.total_mib)}`} icon="pulse" tone="neutral"
          hint={`同時執行 ${b.shared.running}／${b.shared.max_concurrent} 件`} />
        <StatTile label="常駐服務保留" value={mibToGb(b.shared.resident_mib)} icon="lock" tone="neutral" hint="LLM、自動影像標注，不經排程佇列" />
      </div>
    );
  }
  return (
    <div className="sch-mon-tiles" aria-label="叢集狀態">
      <StatTile label="就緒節點" value={`${ready} / ${nodes.length}`} icon="server" tone={ready === nodes.length ? 'secondary' : 'error'} to="/admin/compute/nodes" />
      <StatTile label="GPU 總份數" value={s.total} icon="grid" tone="neutral" to="/admin/compute/gpu" />
      <StatTile label="常駐服務占用" value={s.resident} icon="lock" tone="neutral" hint="LLM、自動影像標注，不經排程佇列" />
      <StatTile label="排程工作使用中" value={s.jobs} icon="pulse" to="/admin/compute/gpu" />
      <StatTile label="可用份數" value={s.free} icon="check" tone="neutral" />
    </div>
  );
}

/** TC-C02-03 的入口（設計稿 B23）：監控圖表、告警規則與通知在外部工具內編輯與保存，這頁提供入口與叢集摘要。 */
export function MonitoringPage() {
  const links = monitoringLinks();
  const status = useMonitoringStatus();
  return (
    <SchedulingPage title="系統監控" subtitle="監控運算資源與服務狀態" tabs={false}>
      <ClusterSnapshot />
      {status.error ? (
        <ApiErrorAlert error={status.error} />
      ) : !status.data ? (
        <p role="status">載入服務狀態…</p>
      ) : (
        <>
          <ServiceStatusCard status={status.data.services} />
          <ActiveAlertsCard alerts={status.data.alerts} />
        </>
      )}
      <AlertRoutingCard />
      <Card title="監控工具" extra={<span className="text-muted">在新分頁開啟，需使用各工具自己的帳號登入</span>}>
        <ul className="sch-mon-links" aria-label="監控工具">
          {links.map((l) => (
            <li key={l.key} className="sch-mon-link">
              <strong className="sch-mon-link__name">{l.name}</strong>
              <span className="sch-mon-link__desc">{l.description}</span>
              {l.url ? (
                <>
                  <span className="text-muted mono sch-mon-link__url">{l.url}</span>
                  <a
                    className="btn btn--secondary btn--small"
                    href={l.url}
                    target="_blank"
                    rel="noreferrer"
                    aria-label={`${l.name}（開新分頁）：${l.description}`}
                  >
                    開啟
                    <Icon name="external" />
                  </a>
                </>
              ) : (
                <span className="text-muted sch-mon-link__url">{INTERNAL_ONLY_NOTE}</span>
              )}
            </li>
          ))}
        </ul>
      </Card>
      <Card title="預設儀表板">
        <p>
          <a href={`${links[0].url}/dashboards`} target="_blank" rel="noreferrer">
            在 Grafana 瀏覽所有儀表板（開新分頁）
          </a>
        </p>
        <p className="text-muted">「平台叢集總覽」第一屏是 GPU 使用率、顯示記憶體與功耗曲線，下面是 GPU 區塊（獨佔區塊使用中、共享池 VRAM 與件數）、各節點池 CPU、記憶體與執行中的 GPU 工作。告警規則、重複通知抑制與通知管道在 Alertmanager 設定。</p>
      </Card>
    </SchedulingPage>
  );
}
