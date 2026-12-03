"""招標十-4「選擇發送管道」：系統監控頁讀 Alertmanager 設定，列出每一類告警目前的發送管道。"""
from pathlib import Path

import pytest
import yaml

from app.scheduling import alert_routing

ROUTING = "/api/admin/monitoring/alert-routing"
PLATFORM = Path(__file__).resolve().parents[3]
KIND = PLATFORM / "deploy/kind/monitoring/alertmanager.yaml"
PROD = PLATFORM / "deploy/production-monitoring/base/alertmanager.yaml"


def deployed_config(path: Path) -> str:
    [cm] = [d for d in yaml.safe_load_all(path.read_text(encoding="utf-8"))
            if d and d["kind"] == "ConfigMap" and d["metadata"]["name"] == "alertmanager-config"]
    return cm["data"]["alertmanager.yml"]


@pytest.mark.parametrize("path", [KIND, PROD], ids=["kind", "production"])
def test_deployed_config_gives_each_category_its_own_channels(path):
    out = alert_routing.summarize(deployed_config(path))
    got = {r["category"]: (r["label"], r["receiver"], [c["type"] for c in r["channels"]]) for r in out["routes"]}
    assert got == {
        "job-failure": ("平台工作失敗", "ops-email-webhook", ["Email", "Webhook"]),
        "resource": ("資源異常", "ops-webhook", ["Webhook"]),
        "node": ("節點失聯", "ops-email", ["Email"]),
    }
    job = out["routes"][0]
    assert job["repeat_interval"] == "4h" and job["group_by"] == ["alertname", "namespace", "job_name"]
    assert job["channels"][0] == {"kind": "email", "type": "Email", "target": "ops@ai-platform.local"}
    assert out["default"]["label"] == "未分類（預設路由）" and out["default"]["receiver"] == "ops-email-webhook"
    assert out["inhibit_rules"] == 1
    # Webhook 網址不回傳（可能含權杖）
    assert "alert-webhook.monitoring.svc" not in str(out)


def test_kind_and_production_alertmanager_configs_are_identical():
    assert KIND.read_text(encoding="utf-8") == PROD.read_text(encoding="utf-8")


def test_teams_slack_and_old_match_syntax_are_recognised():
    text = """
route:
  receiver: chat
  repeat_interval: 2h
  routes:
    - match: {category: node}
      receiver: chat
    - matchers: ['category="resource"']
      receiver: missing
receivers:
  - name: chat
    msteamsv2_configs: [{webhook_url: "https://secret.example/x"}]
    slack_configs: [{api_url: "https://hooks.slack.com/services/SECRET"}]
"""
    out = alert_routing.summarize(text)
    node, resource = out["routes"]
    assert node["category"] == "node" and [c["type"] for c in node["channels"]] == ["Microsoft Teams", "Slack"]
    assert node["repeat_interval"] == "2h"          # 沿用上層
    assert resource["category"] == "resource" and resource["channels"] == []
    assert "SECRET" not in str(out) and "secret.example" not in str(out)


def test_endpoint_requires_admin_and_reports_routes(client, app, admin, add_user):
    app.state.alert_config_reader = lambda: deployed_config(KIND)
    _, member = add_user("ra01")
    assert client.get(ROUTING).status_code == 401
    assert client.get(ROUTING, headers=member).status_code == 403
    body = client.get(ROUTING, headers=admin).json()
    assert [r["category"] for r in body["routes"]] == ["job-failure", "resource", "node"]


def test_endpoint_503_when_not_configured_or_unreadable(client, app, admin):
    app.state.alert_config_reader = None
    r = client.get(ROUTING, headers=admin)
    assert r.status_code == 503 and "尚未設定" in r.json()["detail"]

    class Forbidden(Exception):
        status = 403

    def denied():
        raise Forbidden("forbidden: secret detail")
    app.state.alert_config_reader = denied
    r = client.get(ROUTING, headers=admin)
    assert r.status_code == 503 and r.json()["detail"] == "無法讀取 Alertmanager 設定：Forbidden（HTTP 403）"
    app.state.alert_config_reader = lambda: "route: ["
    assert client.get(ROUTING, headers=admin).status_code == 503


def test_reader_from_env(tmp_path):
    f = tmp_path / "am.yml"
    f.write_text("route: {receiver: x}\n", encoding="utf-8")
    assert alert_routing.reader_from_env({"ALERTMANAGER_CONFIG_FILE": str(f)})() == "route: {receiver: x}\n"
    assert alert_routing.reader_from_env({}) is None
    assert alert_routing.reader_from_env({"JOB_BACKEND": "fake"}) is None
    assert alert_routing.reader_from_env({"JOB_BACKEND": "kubernetes"}) is not None
    assert alert_routing.reader_from_env({"JOB_BACKEND": "kubernetes", "ALERTMANAGER_CONFIGMAP": "bad"}) is None
