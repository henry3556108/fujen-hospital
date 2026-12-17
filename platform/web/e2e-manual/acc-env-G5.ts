import { execFileSync, spawn, type ChildProcess } from 'node:child_process';

// 第 5 組（九、十）20261217：十-2～十-4 需要的 Grafana／Mailpit 密碼與 Prometheus／Alertmanager 轉送，
// 不必再由執行者另外設環境變數或手動 port-forward。
// 這個檔案要在 acc-common-A／acc-common-D 之前 import（那兩個檔在載入時就讀 process.env）。
// 密碼只放進本行程的環境變數，不寫檔、不印出。

function secret(name: string, key: string): string {
  try {
    const b64 = execFileSync('kubectl', ['--context', 'default', '-n', 'monitoring', 'get', 'secret', name, '-o', `jsonpath={.data.${key}}`], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    return Buffer.from(b64.trim(), 'base64').toString('utf8');
  } catch {
    return '';
  }
}

if (!process.env.GRAFANA_PASSWORD) process.env.GRAFANA_PASSWORD = secret('grafana-admin', 'password');
if (!process.env.MONITOR_UI_PASSWORD) process.env.MONITOR_UI_PASSWORD = secret('monitoring-ui-password', 'password');

async function reachable(url: string): Promise<boolean> {
  try {
    const r = await fetch(url, { signal: AbortSignal.timeout(2000) });
    return r.status < 500;
  } catch {
    return false;
  }
}

/**
 * 本機埠沒有服務時，開 `kubectl -n monitoring port-forward svc/<svc> <local>:<remote>`（唯讀轉送），回傳結束函式。
 * 已有人開著（例如資訊人員手動開的）就直接用，結束時也不關。
 */
export async function ensurePortForward(svc: string, local: number, remote: number, path = '/-/ready'): Promise<() => void> {
  const url = `http://127.0.0.1:${local}${path}`;
  if (await reachable(url)) return () => undefined;
  const child: ChildProcess = spawn('kubectl', ['--context', 'default', '-n', 'monitoring', 'port-forward', `svc/${svc}`, `${local}:${remote}`], {
    stdio: 'ignore',
  });
  for (let i = 0; i < 40; i++) {
    if (await reachable(url)) return () => child.kill();
    await new Promise((r) => setTimeout(r, 500));
  }
  child.kill();
  throw new Error(`port-forward svc/${svc} ${local}:${remote} 沒有起來`);
}
