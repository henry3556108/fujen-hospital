"""發送測試告警（招標十-4、契約 C-02-4「3 類告警各觸發 1 次、重複告警抑制實測」）。

Admin 在「系統監控 › 告警分類與發送管道」選一類，平台 API 以 Alertmanager v2 API（POST /api/v2/alerts）送出一則
測試告警。告警走的是 Alertmanager 設定裡那一類的路由與管道（Email／Webhook），和真實告警一樣：
- 標籤：alertname=PlatformTestAlert、category=<類別>、severity=info、test=true，另加該類 group_by 用到的標籤
  （job_name／pod／node），值為 test-alert-<test_id>，一看就知道是測試、不會和真的工作或節點混在一起。
- 註解：summary／description 開頭標「【測試告警】」。
- endsAt 設為 10 分鐘後，到時自動解除（設定是 send_resolved: false，不會再寄「已解除」）。
重複抑制：同一個 test_id 再送一次是同一則告警（標籤相同），Alertmanager 在 repeat_interval（4 小時）內不重送，
所以只會收到一次；換一個新的 test_id（再按一次「發送測試告警」）才是新的一則。

Alertmanager 位址：ALERTMANAGER_URL；沒設定時 JOB_BACKEND=kubernetes 用叢集內預設
http://alertmanager.monitoring.svc:9093，其他環境不送（回 503）。
"""
import os
import re
import secrets
from collections.abc import Callable, Mapping
from datetime import datetime, timedelta, timezone

import httpx

from app.scheduling.alert_routing import CATEGORY_LABELS

DEFAULT_URL = "http://alertmanager.monitoring.svc:9093"
ALERTNAME = "PlatformTestAlert"
TTL = timedelta(minutes=10)
TEST_ID = re.compile(r"^[a-z0-9]{6,16}$")

# 每一類 group_by 用到、測試告警要帶的標籤（platform/deploy/*/monitoring/alertmanager.yaml 的 route.routes）
GROUP_LABELS = {"job-failure": ("namespace", "job_name"), "resource": ("namespace", "pod", "node"), "node": ("node",)}


class AlertSendError(Exception):
    pass


Sender = Callable[[list[dict]], None]


def url_from_env(env: Mapping[str, str] = os.environ) -> str | None:
    url = env.get("ALERTMANAGER_URL", "").strip()
    if url:
        return url.rstrip("/")
    if env.get("JOB_BACKEND", "").strip().lower() == "kubernetes":
        return DEFAULT_URL
    return None


def http_sender(url: str, *, timeout: float = 10.0) -> Sender:
    def send(alerts: list[dict]) -> None:
        try:
            r = httpx.post(f"{url}/api/v2/alerts", json=alerts, timeout=timeout)
        except httpx.HTTPError as exc:
            raise AlertSendError(f"連不上 Alertmanager：{type(exc).__name__}")
        if r.status_code >= 300:
            raise AlertSendError(f"Alertmanager 回應 HTTP {r.status_code}")
    return send


def new_test_id() -> str:
    return secrets.token_hex(4)


def build_alert(category: str, test_id: str, *, actor: str, now: datetime | None = None) -> dict:
    if category not in CATEGORY_LABELS:
        raise ValueError(category)
    now = now or datetime.now(timezone.utc)
    marker = f"test-alert-{test_id}"
    labels = {"alertname": ALERTNAME, "category": category, "severity": "info", "test": "true",
              "test_id": test_id}
    for key in GROUP_LABELS[category]:
        labels[key] = "ai-platform" if key == "namespace" else marker
    label = CATEGORY_LABELS[category]
    return {
        "labels": labels,
        "annotations": {
            "summary": f"【測試告警】{label}（category={category}）",
            "description": f"由 {actor} 在平台「系統監控」發送的測試告警，用來確認「{label}」的發送管道；"
                           f"不是真的故障，不需處理。測試編號 {test_id}。",
        },
        "startsAt": now.isoformat().replace("+00:00", "Z"),
        "endsAt": (now + TTL).isoformat().replace("+00:00", "Z"),
    }
