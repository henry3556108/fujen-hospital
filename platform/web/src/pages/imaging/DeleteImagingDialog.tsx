import { useEffect, useState } from 'react';
import { useSession } from '../../auth/SessionContext';
import { ApiError } from '../../api/client';
import { Alert, ApiErrorAlert } from '../../components/Alert';
import { ConfirmDialog } from '../../components/ConfirmDialog';
import type { DeleteImpact, DeleteResult, DeleteTarget } from './types';

const STATUS_TEXT: Record<string, string> = { draft: '待確認', confirmed: '已確認', superseded: '已取代' };

/** 「將刪除 1 個檢查、1 個序列、120 張影像」 */
export function countText(c: DeleteImpact['counts']): string {
  const parts = [c.studies ? `${c.studies} 個檢查` : '', c.series ? `${c.series} 個序列` : '', `${c.instances} 張影像`];
  return parts.filter(Boolean).join('、');
}

/** 刪除完成的提示文字（Toast 用） */
export function deletedText(name: string, r: DeleteResult): string {
  const extra = [
    r.annotations_deleted ? `標註 ${r.annotations_deleted} 筆` : '',
    r.node.failed ? `影像節點有 ${r.node.failed} 張暫時刪不掉，下次有人刪除影像時會再重試` : '',
    r.node.deferred ? `影像節點有 ${r.node.deferred} 張稍後清理` : '',
  ].filter(Boolean);
  return `已刪除 ${name}：${countText(r.counts)}${extra.length ? `（${extra.join('；')}）` : ''}`;
}

/**
 * 刪除影像的確認視窗：先向 API 取影響範圍（POST /imaging/delete/impact），寫明會刪什麼、被什麼引用、無法復原；
 * 有標註或訓練引用時要勾選「我了解…」才能刪；訓練準備資料中時不能刪。錯誤顯示在視窗內。
 */
export function DeleteImagingDialog({
  target,
  name,
  onDone,
  onCancel,
}: {
  target: DeleteTarget;
  /** 顯示用名稱，例如「檢查 ACC0001」「序列 AX T1」 */
  name: string;
  onDone: (result: DeleteResult) => void;
  onCancel: () => void;
}) {
  const { api, project } = useSession();
  const base = `/api/projects/${project!.id}/imaging`;
  const [impact, setImpact] = useState<DeleteImpact | null>(null);
  const [loadError, setLoadError] = useState<unknown>(null);
  const [ack, setAck] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);

  useEffect(() => {
    let cancelled = false;
    api
      .post<DeleteImpact>(`${base}/delete/impact`, target)
      .then((r) => !cancelled && setImpact(r))
      .catch((e: unknown) => !cancelled && setLoadError(e));
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [base, JSON.stringify(target)]);

  async function confirm() {
    setBusy(true);
    setError(null);
    try {
      const result = await api.post<DeleteResult>(`${base}/delete`, { ...target, acknowledge: ack });
      onDone(result);
    } catch (e) {
      // 409：送出時影響範圍變了（例如期間有人加了標註、開始準備訓練）→ 換成最新的影響範圍，要重新勾選確認
      const fresh = e instanceof ApiError && e.status === 409 ? (e.detail as { impact?: DeleteImpact } | undefined)?.impact : undefined;
      if (fresh) {
        setImpact(fresh);
        setAck(false);
      }
      setError(e);
    } finally {
      setBusy(false);
    }
  }

  const needsAck = Boolean(impact?.requires_acknowledgement);
  const disabled = !impact || impact.blocked || (needsAck && !ack);
  return (
    <ConfirmDialog
      title={`刪除${name}`}
      confirmLabel="確認刪除"
      busy={busy}
      busyLabel="刪除中…"
      confirmDisabled={disabled}
      onConfirm={() => void confirm()}
      onCancel={onCancel}
    >
      <ApiErrorAlert error={loadError} />
      {!impact && !loadError && <p role="status">正在確認影響範圍…</p>}
      {impact && (
        <div data-testid="delete-impact">
          <p>
            將刪除 <strong>{countText(impact.counts)}</strong>
            {impact.study.accession_number ? `（檢查編號 ${impact.study.accession_number}）` : ''}。
            影像會從本專案移除，<strong>此動作無法復原</strong>；之後可以重新上傳同一批影像。
            平台影像節點上的檔案只在沒有其他專案使用時才一併刪除（其他專案也匯入了同一張影像時會保留給它們）。
          </p>
          {impact.blocked && <Alert tone="error" title="目前不能刪除">{impact.blocked_reason}</Alert>}
          {(impact.annotations.total > 0 || impact.label_datasets.length > 0 || impact.training_runs.length > 0) && (
            <Alert tone="warning" title="這些影像正被使用">
              <ul className="alert__list">
                {impact.annotations.total > 0 && (
                  <li>
                    標註 {impact.annotations.total} 筆（
                    {Object.entries(impact.annotations.by_status)
                      .map(([k, n]) => `${STATUS_TEXT[k] ?? k} ${n}`)
                      .join('、')}
                    ）會一併刪除。
                  </li>
                )}
                {impact.label_datasets.length > 0 && (
                  <li>
                    標註資料集 {impact.label_datasets.map((d) => `「${d.name}」（版本 ${d.versions.join('、')}）`).join('、')}
                    用到這些標註：既有版本的紀錄保留，之後建立的新版本不再包含它們。
                  </li>
                )}
                {impact.training_runs.length > 0 && (
                  <li>
                    訓練 {impact.training_runs.map((r) => `#${r.id}${r.name ? ` ${r.name}` : ''}`).join('、')} 用過這些影像：
                    訓練時已另存一份資料，訓練紀錄、模型與指標都不受影響，也仍可依原版本重跑。
                  </li>
                )}
              </ul>
            </Alert>
          )}
          {impact.autolabel_pending > 0 && (
            <p className="text-muted">批次自動影像標注還沒處理的 {impact.autolabel_pending} 張會記為「略過：影像已刪除」。</p>
          )}
          {impact.training_check?.partial && (
            <p className="text-muted">
              訓練引用只檢查了最近的資料版本（另有 {impact.training_check.unchecked_versions} 個較舊的版本未逐一檢查）；
              已完成的訓練都另存了資料，不受刪除影響。
            </p>
          )}
          {needsAck && !impact.blocked && (
            <label className="checkbox">
              <input type="checkbox" checked={ack} onChange={(e) => setAck(e.target.checked)} />
              我已確認上述影響（標註會一併刪除），並了解刪除後無法復原
            </label>
          )}
        </div>
      )}
      <ApiErrorAlert error={error} />
    </ConfirmDialog>
  );
}
