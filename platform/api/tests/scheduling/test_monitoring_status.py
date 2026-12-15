"""系統監控「服務狀態」與「目前的告警」（smoke G5-03／G5-04、G1-04）。"""
from app.permissions import AccountType
from app.scheduling import health
from app.scheduling.health import ServiceWorkload

URL = "/api/admin/monitoring/status"


def test_services_and_alerts(client, app, backend, admin):
    backend.services = [ServiceWorkload("StatefulSet", "postgres", 1, 1), ServiceWorkload("Deployment", "api", 1, 1),
                        ServiceWorkload("Deployment", "ollama", 1, 0), ServiceWorkload("Deployment", "x-extra", 2, 1),
                        ServiceWorkload("Deployment", "wiki", 0, 0)]
    app.state.alert_reader = lambda: [
        {"labels": {"alertname": "PlatformJobFailed", "category": "job-failure", "severity": "warning"},
         "annotations": {"summary": "平台工作 job-1 失敗"}, "startsAt": "2026-12-16T01:00:00Z",
         "status": {"state": "active"}},
        {"labels": {"alertname": "PlatformTestAlert", "category": "node", "severity": "info", "test": "true"},
         "annotations": {"summary": "【測試告警】節點失聯"}, "startsAt": "2026-12-16T02:00:00Z",
         "status": {"state": "active"}}]
    got = client.get(URL, headers=admin).json()
    svc = got["services"]
    assert svc["error"] is None
    assert [s["name"] for s in svc["items"]] == ["api", "postgres", "ollama", "wiki", "x-extra"]
    assert [s["state"] for s in svc["items"]] == ["ok", "ok", "down", "stopped", "degraded"]
    assert svc["items"][0]["label"] == "平台 API" and svc["items"][4]["label"] == "x-extra"
    alerts = got["alerts"]["items"]
    assert [a["name"] for a in alerts] == ["PlatformTestAlert", "PlatformJobFailed"]   # 新的在前
    assert alerts[1]["category_label"] == "平台工作失敗" and alerts[1]["severity_label"] == "警告"
    assert alerts[0]["test"] is True


def test_each_part_degrades_separately(client, app, backend, admin):
    def boom():
        raise health.AlertsUnavailable("連不上 Alertmanager：ConnectError")
    app.state.alert_reader = boom
    got = client.get(URL, headers=admin).json()
    assert got["services"] == {"items": [], "error": None}
    assert got["alerts"]["error"] == "連不上 Alertmanager：ConnectError"
    app.state.alert_reader = None
    assert "尚未設定 Alertmanager" in client.get(URL, headers=admin).json()["alerts"]["error"]


def test_admin_only(client, add_user):
    _, headers = add_user("pi01", AccountType.USER)
    assert client.get(URL, headers=headers).status_code == 403
