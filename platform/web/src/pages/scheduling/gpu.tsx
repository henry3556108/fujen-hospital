// GPU 號碼牌與 VRAM 共用的畫面元件（docs/specs/gpu-ticket-vram.md 第 9 節）：
// - 送出被 GPU 容量拒絕（HTTP 422）的四段說明：不允許什麼／為什麼／怎麼辦／技術代碼（樣式沿用自動影像標注的拒絕說明 lb-reject）
// - 訓練精靈與測試工作「進階設定」的 GPU 張數與 VRAM 需求（呼叫 vram-estimate）
// - 記憶體不足失敗的建議值與「用建議值重新送出」
import { useEffect, useId, useState } from 'react';
import { ApiError, withQuery } from '../../api/client';
import { useSession } from '../../auth/SessionContext';
import { Alert, ApiErrorAlert } from '../../components/ui';
import { gbToMib, mibToGb, mibToGbValue, type CapacityRejection, type Job, type VramEstimate } from './types';
import './gpu.css';

/** 送出被 GPU 容量拒絕時的說明；不是這種錯誤回 null。 */
export function capacityRejection(err: unknown): CapacityRejection | null {
  if (!(err instanceof ApiError) || err.status !== 422) return null;
  const d = err.detail as Partial<CapacityRejection> | undefined;
  if (!d || typeof d !== 'object' || typeof d.title !== 'string') return null;
  return { code: String(d.code ?? ''), title: d.title, reason: String(d.reason ?? ''), action: String(d.action ?? ''), technical: String(d.technical ?? '') };
}

/** 四段說明（不允許什麼／為什麼／怎麼辦／技術代碼）；版面與自動影像標注的拒絕說明相同。 */
export function CapacityRejectionText({ r }: { r: CapacityRejection }) {
  return (
    <span className="lb-reject" data-testid="capacity-rejection">
      <span className="lb-reject__line lb-reject__what">{r.title}</span>
      {r.reason ? (
        <span className="lb-reject__line">
          <strong>為什麼：</strong>
          {r.reason}
        </span>
      ) : null}
      {r.action ? (
        <span className="lb-reject__line">
          <strong>怎麼辦：</strong>
          {r.action}
        </span>
      ) : null}
      <span className="lb-reject__line lb-reject__tech">技術代碼：{r.technical || r.code}</span>
    </span>
  );
}

/** 送出錯誤：GPU 容量拒絕顯示四段說明，其他錯誤照一般方式顯示。 */
export function SubmitErrorAlert({ error }: { error: unknown }) {
  const r = capacityRejection(error);
  if (!r) return <ApiErrorAlert error={error} />;
  return (
    <Alert tone="warning" title="工作沒有送出">
      <CapacityRejectionText r={r} />
    </Alert>
  );
}

/** 進階設定的 GPU 需求（字串，直接接輸入框）：vramGb 空白＝用平台預估 */
export interface GpuRequest {
  gpuCount: string;
  vramGb: string;
}
export const EMPTY_GPU_REQUEST: GpuRequest = { gpuCount: '1', vramGb: '' };

/** 送出時附在本文的欄位：gpu_count 一律帶；vram_mib 只有使用者有填才帶（沒填由平台預估）。 */
export function gpuRequestBody(req: GpuRequest): { gpu_count: number; vram_mib?: number } {
  const out: { gpu_count: number; vram_mib?: number } = { gpu_count: Math.max(1, Number(req.gpuCount) || 1) };
  const mib = gbToMib(req.vramGb);
  if (mib !== null && mib > 0) out.vram_mib = mib;
  return out;
}

export interface EstimateParams {
  kind: string;
  template?: string;
  backbone?: string;
  image_size?: string | number;
  batch_size?: string | number;
}

/** 依目前選擇查 VRAM 預估與上限（GET /api/projects/{id}/vram-estimate）。讀不到時 estimate 為 null，不擋送出。 */
export function useVramEstimate(projectId: number | undefined, params: EstimateParams, gpuCount: string) {
  const { api } = useSession();
  const [estimate, setEstimate] = useState<VramEstimate | null>(null);
  const [error, setError] = useState<unknown>(null);
  const key = JSON.stringify([projectId, params, gpuCount]);
  useEffect(() => {
    if (!projectId) return;
    let cancelled = false;
    const t = window.setTimeout(() => {
      api
        .get<VramEstimate>(
          withQuery(`/api/projects/${projectId}/vram-estimate`, {
            kind: params.kind,
            template: params.template,
            backbone: params.backbone,
            image_size: params.image_size === undefined ? undefined : String(params.image_size),
            batch_size: params.batch_size === undefined ? undefined : String(params.batch_size),
            gpu_count: gpuCount || '1',
          }),
        )
        .then(
          (e) => {
            if (!cancelled) {
              setEstimate(e);
              setError(null);
            }
          },
          (err: unknown) => {
            if (!cancelled) {
              setEstimate(null);
              setError(err);
            }
          },
        );
    }, 250);
    return () => {
      cancelled = true;
      window.clearTimeout(t);
    };
    // key 已含全部輸入（params 每次 render 都是新物件，不能直接當相依）
  }, [api, key]);
  return { estimate, error };
}

const POOL_SHORT: Record<string, string> = { 'gpu-exclusive': '獨佔池', 'gpu-shared': '共享池' };

/**
 * 「進階設定」裡的 GPU 張數與 VRAM 需求。
 * - GPU 張數：獨佔池才可選 >1，上限＝API 回的 limits.max_gpu_count；共享池固定 1。
 * - VRAM 需求：預設收合，只顯示「預估 X GB（依歷史紀錄）」；展開才可自己填（GB，一位小數）。
 */
export function GpuRequestFields({
  projectId,
  params,
  value,
  onChange,
  idPrefix = 'gpu',
}: {
  projectId: number | undefined;
  params: EstimateParams;
  value: GpuRequest;
  onChange: (v: GpuRequest) => void;
  idPrefix?: string;
}) {
  const uid = useId();
  const id = (s: string) => `${idPrefix}-${s}-${uid}`;
  const { estimate, error } = useVramEstimate(projectId, params, value.gpuCount);
  const limits = estimate?.limits;
  const exclusive = limits?.pool === 'gpu-exclusive';
  const maxCount = exclusive ? Math.max(1, limits?.max_gpu_count ?? 1) : 1;
  const count = Math.min(maxCount, Math.max(1, Number(value.gpuCount) || 1));
  // 池子換成共享（或上限變小）時，張數跟著收回
  useEffect(() => {
    if (limits && String(count) !== value.gpuCount) onChange({ ...value, gpuCount: String(count) });
  }, [limits, count, value, onChange]);
  const userMib = gbToMib(value.vramGb);
  const over = limits && userMib !== null && userMib > limits.max_vram_mib;
  const [open, setOpen] = useState(Boolean(value.vramGb));

  return (
    <fieldset className="gpu-req" aria-label="GPU 資源">
      <legend>GPU 資源</legend>
      <div className="form-grid">
        <div className="field">
          <label htmlFor={id('count')}>GPU 張數（區塊數）</label>
          <select
            id={id('count')}
            className="select"
            value={String(count)}
            disabled={maxCount <= 1}
            onChange={(e) => onChange({ ...value, gpuCount: e.target.value })}
            aria-describedby={id('count-hint')}
          >
            {Array.from({ length: maxCount }, (_, i) => (
              <option key={i + 1} value={String(i + 1)}>
                {i + 1}
              </option>
            ))}
          </select>
          <span id={id('count-hint')} className="field__hint">
            {!limits
              ? '讀不到池的上限，先以 1 張送出。'
              : exclusive
                ? `這個專案使用獨佔池，一件工作最多 ${maxCount} 張（每張是一個獨佔區塊）。`
                : `這個專案使用${POOL_SHORT[limits.pool] ?? limits.pool}，一件工作固定 1 張；要多張請改用獨佔池的 GPU 群組。`}
          </span>
        </div>
      </div>
      <details className="gpu-req__vram" open={open} onToggle={(e) => setOpen((e.target as HTMLDetailsElement).open)}>
        <summary>
          VRAM 需求：
          {userMib !== null ? (
            <span data-testid="vram-summary">自己指定 {mibToGb(userMib)}（每張）</span>
          ) : estimate ? (
            <span data-testid="vram-summary">
              預估 {mibToGb(estimate.vram_mib)}（{estimate.source_label}）
            </span>
          ) : (
            <span data-testid="vram-summary">由平台預估</span>
          )}
        </summary>
        <div className="stack">
          {estimate?.detail ? <p className="field__hint">{estimate.detail}</p> : null}
          <div className="field">
            <label htmlFor={id('vram')}>每張需要的 VRAM（GB，空白＝用平台預估）</label>
            <input
              id={id('vram')}
              className="input"
              type="number"
              inputMode="decimal"
              min={0.5}
              step={0.5}
              placeholder={estimate ? mibToGbValue(estimate.vram_mib) : ''}
              value={value.vramGb}
              onChange={(e) => onChange({ ...value, vramGb: e.target.value })}
              aria-invalid={over || undefined}
              aria-describedby={id('vram-hint')}
            />
            <span id={id('vram-hint')} className="field__hint">
              {limits ? `${POOL_SHORT[limits.pool] ?? limits.pool}每張最多 ${mibToGb(limits.max_vram_mib)}。` : ''}
              填太小，訓練可能因記憶體不足失敗；填太大，要等比較久才排得到。不確定就留空。
            </span>
          </div>
          {over ? (
            <Alert tone="warning" title="超過上限">
              每張 {mibToGb(userMib)} 超過{POOL_SHORT[limits!.pool] ?? limits!.pool}的上限 {mibToGb(limits!.max_vram_mib)}，送出會被拒絕。
            </Alert>
          ) : null}
          {error ? <p className="field__hint">目前讀不到 VRAM 預估，送出時由平台決定。</p> : null}
        </div>
      </details>
    </fieldset>
  );
}

/** 記憶體不足失敗：「實際用到 X GB，建議改成 Y GB」＋「用建議值重新送出」。 */
export function VramSuggestion({
  job,
  onResubmit,
  busy = false,
  subject,
}: {
  job: Pick<Job, 'id' | 'status' | 'peak_vram_mib' | 'vram_mib' | 'suggested_vram_mib'>;
  onResubmit?: (vramMib: number) => void;
  busy?: boolean;
  /** 按鈕的無障礙名稱裡的對象，預設「工作 {id}」（訓練紀錄用「訓練 #{id}」） */
  subject?: string;
}) {
  if (job.status !== 'failed' || !job.suggested_vram_mib) return null;
  const used = job.peak_vram_mib ?? job.vram_mib ?? null;
  return (
    <div className="gpu-suggest" data-testid={`vram-suggestion-${job.id}`}>
      <span>
        {used ? `實際用到 ${mibToGb(used)}，` : ''}建議改成 {mibToGb(job.suggested_vram_mib)}
      </span>
      {onResubmit ? (
        <button
          type="button"
          className="btn btn--primary btn--small"
          disabled={busy}
          aria-label={`用建議值 ${mibToGb(job.suggested_vram_mib)} 重新送出${subject ?? `工作 ${job.id}`}`}
          onClick={() => onResubmit(job.suggested_vram_mib!)}
        >
          用建議值重新送出
        </button>
      ) : null}
    </div>
  );
}
