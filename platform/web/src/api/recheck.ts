// 送出的操作連線中斷（瀏覽器沒收到回應）時，依間隔重新讀取伺服器的狀態，確認操作是否已完成。

/** 重新讀取的間隔（毫秒）：先立刻讀一次，之後間隔拉長，合計約 2 分鐘 */
export const RECHECK_DELAYS_MS = [0, 3000, 5000, 5000, 10000, 10000, 15000, 15000, 20000, 30000];

export interface RecheckOptions {
  delays?: number[];
  sleep?: (ms: number) => Promise<void>;
  /** 畫面已關閉等情況：停止重新讀取 */
  cancelled?: () => boolean;
}

/** 依間隔呼叫 read，pick 回傳非 null 就結束並回傳它；讀取失敗當成還沒有結果；超過次數或被取消回傳 null。 */
export async function recheck<T, R>(read: () => Promise<T>, pick: (value: T) => R | null | undefined,
  { delays = RECHECK_DELAYS_MS, sleep = (ms) => new Promise<void>((r) => setTimeout(r, ms)), cancelled = () => false }: RecheckOptions = {},
): Promise<R | null> {
  for (const delay of delays) {
    if (delay) await sleep(delay);
    if (cancelled()) return null;
    let value: T;
    try {
      value = await read();
    } catch {
      continue;
    }
    const found = pick(value);
    if (found !== null && found !== undefined) return found;
  }
  return null;
}
