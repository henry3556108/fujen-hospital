"""GPU 用量代理（docs/specs/gpu-ticket-vram.md 9.5）：每個 GPU 節點一份（DaemonSet，hostPID、只讀）。

每 5 秒執行 `nvidia-smi --query-compute-apps=pid,used_memory,gpu_uuid`，由 `/proc/<pid>/cgroup` 對出 Pod UID，
HTTP `GET /usage` 回 `[{pod_uid, namespace, pod, gpu_uuid, used_mib}]`（同一個 Pod 在同一張卡上的多個行程合計）。
namespace／pod 由 Kubernetes API 查本節點的 Pod 補上（ServiceAccount 只能讀 Pod）；查不到時為空字串，平台 API 只用 pod_uid。
不是 Pod 的行程（主機上直接執行的程式）pod_uid 為空，仍列出，方便看整張卡被誰占用。

只用標準函式庫；設定都從環境變數讀：
  LISTEN_PORT（9411）、INTERVAL_SECONDS（5）、NODE_NAME（downward API）、NVIDIA_SMI（nvidia-smi）、PROC_ROOT（/proc）
"""
from __future__ import annotations

import json
import logging
import os
import re
import ssl
import subprocess
import threading
import time
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

log = logging.getLogger("gpu-usage-agent")

PORT = int(os.environ.get("LISTEN_PORT", "9411"))
INTERVAL = float(os.environ.get("INTERVAL_SECONDS", "5"))
NODE_NAME = os.environ.get("NODE_NAME", "")
NVIDIA_SMI = os.environ.get("NVIDIA_SMI", "nvidia-smi")
PROC_ROOT = os.environ.get("PROC_ROOT", "/proc")
SA_DIR = "/var/run/secrets/kubernetes.io/serviceaccount"
POD_CACHE_SECONDS = 30

# systemd cgroup driver：kubepods-besteffort-pod<uid 以底線分隔>.slice；cgroupfs：/kubepods/besteffort/pod<uid>/
POD_UID_RE = re.compile(r"pod([0-9a-f]{8}[-_][0-9a-f]{4}[-_][0-9a-f]{4}[-_][0-9a-f]{4}[-_][0-9a-f]{12})")

_lock = threading.Lock()
_rows: list[dict] = []
_updated = 0.0
_error = ""
_pods: dict[str, tuple[str, str]] = {}
_pods_at = 0.0


def query_compute_apps() -> list[tuple[int, int, str]]:
    """(pid, used_mib, gpu_uuid)。nvidia-smi 失敗時丟例外。"""
    out = subprocess.run([NVIDIA_SMI, "--query-compute-apps=pid,used_memory,gpu_uuid", "--format=csv,noheader,nounits"],
                         capture_output=True, text=True, timeout=20, check=True).stdout
    rows = []
    for line in out.splitlines():
        parts = [p.strip() for p in line.split(",")]
        if len(parts) < 3 or not parts[0].isdigit():
            continue
        used = int(parts[1]) if parts[1].isdigit() else 0
        rows.append((int(parts[0]), used, parts[2]))
    return rows


def pod_uid_of(pid: int) -> str:
    try:
        with open(f"{PROC_ROOT}/{pid}/cgroup", encoding="utf-8") as f:
            text = f.read()
    except OSError:
        return ""
    m = POD_UID_RE.search(text)
    return m.group(1).replace("_", "-") if m else ""


def _node_pods() -> dict[str, tuple[str, str]]:
    """pod uid → (namespace, name)，本節點的 Pod，快取 30 秒。讀不到回上次的結果。"""
    global _pods, _pods_at
    if time.monotonic() - _pods_at < POD_CACHE_SECONDS:
        return _pods
    _pods_at = time.monotonic()
    host, port = os.environ.get("KUBERNETES_SERVICE_HOST"), os.environ.get("KUBERNETES_SERVICE_PORT", "443")
    if not host or not NODE_NAME:
        return _pods
    try:
        with open(f"{SA_DIR}/token", encoding="utf-8") as f:
            token = f.read().strip()
        ctx = ssl.create_default_context(cafile=f"{SA_DIR}/ca.crt")
        host = f"[{host}]" if ":" in host else host
        req = urllib.request.Request(f"https://{host}:{port}/api/v1/pods?fieldSelector=spec.nodeName%3D{NODE_NAME}",
                                     headers={"Authorization": f"Bearer {token}"})
        with urllib.request.urlopen(req, context=ctx, timeout=10) as resp:   # noqa: S310 —— 叢集內 API server
            items = json.loads(resp.read().decode("utf-8")).get("items") or []
        _pods = {i["metadata"]["uid"]: (i["metadata"].get("namespace", ""), i["metadata"].get("name", "")) for i in items}
    except Exception:   # noqa: BLE001 —— 名稱只是補充，平台以 pod_uid 對應
        log.warning("讀取本節點 Pod 清單失敗，namespace／pod 先留空", exc_info=True)
    return _pods


def collect() -> list[dict]:
    totals: dict[tuple[str, str], int] = {}
    for pid, used, gpu in query_compute_apps():
        key = (pod_uid_of(pid), gpu)
        totals[key] = totals.get(key, 0) + used
    pods = _node_pods() if any(uid for uid, _ in totals) else {}
    out = []
    for (uid, gpu), used in sorted(totals.items()):
        ns, name = pods.get(uid, ("", ""))
        out.append({"pod_uid": uid, "namespace": ns, "pod": name, "gpu_uuid": gpu, "used_mib": used})
    return out


def loop() -> None:
    global _rows, _updated, _error
    while True:
        try:
            rows = collect()
            with _lock:
                _rows, _updated, _error = rows, time.time(), ""
        except Exception as exc:   # noqa: BLE001 —— 下一輪再試；/healthz 回報錯誤
            log.warning("讀取 GPU 用量失敗：%s", exc)
            with _lock:
                _error = str(exc)
        time.sleep(INTERVAL)


class Handler(BaseHTTPRequestHandler):
    def _send(self, status: int, body) -> None:
        data = json.dumps(body, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self) -> None:   # noqa: N802
        with _lock:
            rows, updated, error = list(_rows), _updated, _error
        path = self.path.split("?", 1)[0]
        if path == "/usage":
            # 超過 3 個週期沒更新：回空，平台視為讀不到，不拿舊數字判斷超用
            self._send(200, rows if time.time() - updated <= INTERVAL * 3 + 5 else [])
        elif path == "/healthz":
            ok = updated and time.time() - updated <= INTERVAL * 3 + 5
            self._send(200 if ok else 503, {"node": NODE_NAME, "updated": updated, "error": error})
        else:
            self._send(404, {"error": "not found"})

    def log_message(self, fmt, *args) -> None:   # 不記每個請求
        pass


def main() -> None:
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
    threading.Thread(target=loop, daemon=True).start()
    log.info("GPU 用量代理啟動：節點 %s，埠 %d，每 %.0f 秒", NODE_NAME or "?", PORT, INTERVAL)
    ThreadingHTTPServer(("", PORT), Handler).serve_forever()


if __name__ == "__main__":
    main()
