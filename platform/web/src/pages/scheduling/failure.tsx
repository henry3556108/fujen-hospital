import { StatusBadge } from '../../components/StatusBadge';
import type { Job } from './types';

/** 失敗工作的白話原因與下一步（2026-12-18）。示範用的失敗另外標示；第 2 次以後的送出顯示次數。 */
export function FailureNote({ job }: { job: Job }) {
  const f = job.failure;
  if (job.status !== 'failed' || !f) return null;
  return (
    <span className="sch-failure" data-testid={`job-failure-${job.id}`}>
      <span className="sch-failure__title">
        {f.demo ? <StatusBadge tone="neutral">示範用</StatusBadge> : null} {f.title}
        {f.acknowledged_at ? <span className="text-muted">（已處理：{f.acknowledged_by}）</span> : null}
      </span>
      {f.reason ? <span className="sch-failure__next">為什麼：{f.reason}</span> : null}
      <span className="sch-failure__next">下一步：{f.next_step}</span>
    </span>
  );
}

/** 第幾次送出（只有手動重新送出才會 >1）。 */
export function attemptText(job: Job): string {
  return job.attempt && job.attempt > 1 ? `第 ${job.attempt} 次送出` : '';
}
