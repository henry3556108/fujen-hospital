/** 失敗的白話說明（2026-12-18）：標題、為什麼、下一步，由 API 依錯誤訊息判斷（app/scheduling/failures.py）。 */
export interface FailureInfo {
  code: string;
  title: string;
  reason?: string;
  next_step: string;
}

export function FailureExplain({ failure, testId = 'failure-explain' }: { failure?: FailureInfo | null; testId?: string }) {
  if (!failure) return null;
  return (
    <span className="failure-explain" data-testid={testId}>
      {failure.title ? <strong className="failure-explain__title">{failure.title}</strong> : null}
      {failure.reason ? <span>為什麼：{failure.reason}</span> : null}
      <span>下一步：{failure.next_step}</span>
    </span>
  );
}
