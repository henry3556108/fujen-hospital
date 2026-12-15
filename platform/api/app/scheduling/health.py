"""系統監控的「服務狀態」與「目前的告警」（smoke G5-03／G5-04、G1-04）。

- 服務狀態：平台命名空間（PLATFORM_NAMESPACE，預設 ai-platform）每個 Deployment／StatefulSet 的就緒副本數
  （後端 service_workloads()；權限沿用路由檢查的 base/rbac.yaml ai-platform-api-routing Role，只讀）。
- 目前的告警：Alertmanager v2 API GET /api/v2/alerts（沿用「發送測試告警」的位址與網路政策），只回告警名稱、
  類別、嚴重度、摘要、開始時間與狀態，不回標籤以外的設定。
兩部分各自降級：讀不到時該部分回 error，另一部分照常。
"""
from __future__ import annotations

from collections.abc import Callable
from dataclasses import dataclass

import httpx

from app.scheduling.alert_routing import CATEGORY_LABELS


@dataclass(frozen=True)
class ServiceWorkload:
    kind: str           # Deployment／StatefulSet
    name: str
    desired: int
    ready: int


# 工作負載名稱 → 畫面上的服務名稱（依順序排列；沒列到的排在後面、用原名）
SERVICE_LABELS: dict[str, str] = {
    "web": "平台網頁",
    "api": "平台 API",
    "apisix": "API Gateway（APISIX）",
    "keycloak": "登入服務（Keycloak）",
    "postgres": "資料庫（PostgreSQL）",
    "minio": "物件儲存（MinIO）",
    "orthanc": "影像伺服器（Orthanc）",
    "ohif": "影像檢視器（OHIF）",
    "hapi": "FHIR 伺服器（HAPI）",
    "hapi-ingest": "FHIR 資料接入",
    "fhir-worker": "FHIR 轉換排程",
    "hl7-mllp": "HL7 MLLP 接收",
    "inference": "推論服務",
    "ollama": "大型語言模型（Ollama）",
    "monai-label": "MONAI Label 標註服務",
    "monai-autolabel": "自動影像標注",
    "mlflow": "模型紀錄（MLflow）",
    "clamav": "防毒掃描（ClamAV）",
    "wiki": "說明文件（Wiki）",
}

SEVERITY_LABELS = {"critical": "嚴重", "warning": "警告", "info": "資訊"}


def service_status(workloads: list[ServiceWorkload]) -> list[dict]:
    order = {name: i for i, name in enumerate(SERVICE_LABELS)}
    rows = []
    for w in sorted(workloads, key=lambda w: (order.get(w.name, len(order)), w.name)):
        if w.desired == 0:
            state, text = "stopped", "已停用"
        elif w.ready >= w.desired:
            state, text = "ok", "正常"
        elif w.ready == 0:
            state, text = "down", "無法使用"
        else:
            state, text = "degraded", "部分可用"
        rows.append({"name": w.name, "label": SERVICE_LABELS.get(w.name, w.name), "kind": w.kind,
                     "desired": w.desired, "ready": w.ready, "state": state, "state_label": text})
    return rows


AlertReader = Callable[[], list[dict]]


class AlertsUnavailable(Exception):
    pass


def http_alert_reader(url: str, *, timeout: float = 5.0) -> AlertReader:
    def read() -> list[dict]:
        try:
            r = httpx.get(f"{url}/api/v2/alerts", params={"silenced": "false", "inhibited": "false"},
                          timeout=timeout)
        except httpx.HTTPError as exc:
            raise AlertsUnavailable(f"連不上 Alertmanager：{type(exc).__name__}")
        if r.status_code >= 300:
            raise AlertsUnavailable(f"Alertmanager 回應 HTTP {r.status_code}")
        return r.json()
    return read


def alert_rows(raw: list[dict], *, limit: int = 20) -> list[dict]:
    rows = []
    for a in raw or []:
        labels = a.get("labels") or {}
        ann = a.get("annotations") or {}
        category = labels.get("category", "")
        severity = labels.get("severity", "")
        rows.append({
            "name": labels.get("alertname", ""),
            "category": category, "category_label": CATEGORY_LABELS.get(category, category or "—"),
            "severity": severity, "severity_label": SEVERITY_LABELS.get(severity, severity or "—"),
            "summary": ann.get("summary") or ann.get("description") or "",
            "starts_at": a.get("startsAt"),
            "state": (a.get("status") or {}).get("state", ""),
            "test": labels.get("test") == "true",
        })
    rows.sort(key=lambda r: r["starts_at"] or "", reverse=True)
    return rows[:limit]
