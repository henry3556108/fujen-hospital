import { useEffect } from 'react';
import { useResource } from '../../api/useResource';
import { useSession } from '../../auth/SessionContext';
import { Alert, StatusDot } from '../../components/ui';
import { SERVICE_STATE_TONE, type MonitoringStatus } from './types';

const STATUS_POLL_MS = 15000;

export const SEVERITY_TONE: Record<string, 'error' | 'warning' | 'info'> = { critical: 'error', warning: 'warning', info: 'info' };

/** 服務狀態（各元件就緒數）與目前的告警（Alertmanager），每 15 秒更新；smoke G5-03／G5-04 */
export function useMonitoringStatus() {
  const { api } = useSession();
  const status = useResource(() => api.get<MonitoringStatus>('/api/admin/monitoring/status'));
  const { reload } = status;
  useEffect(() => {
    const timer = window.setInterval(reload, STATUS_POLL_MS);
    return () => window.clearInterval(timer);
  }, [reload]);
  return status;
}

export function ServiceStatusList({ status, compact = false }: { status: MonitoringStatus['services']; compact?: boolean }) {
  if (status.error) return <Alert tone="warning">{status.error}</Alert>;
  if (status.items.length === 0) return <p className="text-muted">沒有讀到服務。</p>;
  return (
    <ul className={`sch-mon-services ${compact ? 'sch-mon-services--compact' : ''}`} aria-label="服務狀態">
      {status.items.map((s) => (
        <li key={s.name} className="sch-mon-service" data-state={s.state} title={`${s.kind} ${s.name}`}>
          <span className="sch-mon-service__name">{s.label}</span>
          <StatusDot tone={SERVICE_STATE_TONE[s.state]}>
            {s.state_label}
            {s.state !== 'ok' && s.state !== 'stopped' ? `（${s.ready}／${s.desired}）` : ''}
          </StatusDot>
        </li>
      ))}
    </ul>
  );
}

