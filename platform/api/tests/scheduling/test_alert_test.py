"""發送測試告警（招標十-4、C-02-4）：三類各送一則到 Alertmanager；同一 test_id 再送一次是同一則告警，會被重複抑制。"""
from datetime import datetime, timezone

import httpx
import pytest

from app.audit import AuditLog
from app.scheduling import alert_routing, alert_test
from tests.scheduling.test_alert_routing import KIND, PROD, deployed_config

URL = "/api/admin/monitoring/test-alert"


@pytest.fixture
def sent(app):
    box: list[list[dict]] = []
    app.state.alert_sender = box.append
    return box


@pytest.mark.parametrize("path", [KIND, PROD], ids=["kind", "production"])
def test_alert_carries_every_group_by_label_of_its_route(path):
    """測試告警要帶該類路由 group_by 的每個標籤，Alertmanager 才會把同一個 test_id 當成同一組（重複抑制）。"""
    routes = {r["category"]: r for r in alert_routing.summarize(deployed_config(path))["routes"]}
    assert set(routes) == set(alert_test.GROUP_LABELS)
    for category, route in routes.items():
        labels = alert_test.build_alert(category, "abc123", actor="admin01")["labels"]
        assert set(route["group_by"]) <= set(labels), category
        assert labels["category"] == category and labels["test"] == "true"
        # 不會被「節點失聯抑制同節點 warning」規則吃掉，也不會冒充真的節點或工作
        assert labels["alertname"] == "PlatformTestAlert" and labels["severity"] == "info"
        assert all(labels[k].startswith("test-alert-") for k in ("job_name", "pod", "node") if k in labels)


def test_build_alert_marks_test_and_expires():
    now = datetime(2026, 12, 3, 8, 0, tzinfo=timezone.utc)
    a = alert_test.build_alert("node", "abc123", actor="admin01", now=now)
    assert a["annotations"]["summary"] == "【測試告警】節點失聯（category=node）"
    assert "admin01" in a["annotations"]["description"] and "不是真的故障" in a["annotations"]["description"]
    assert (a["startsAt"], a["endsAt"]) == ("2026-12-03T08:00:00Z", "2026-12-03T08:10:00Z")


def test_admin_sends_each_category_and_resend_reuses_same_labels(client, admin, add_user, sent, session):
    _, member = add_user("ra01")
    assert client.post(URL, json={"category": "node"}).status_code == 401
    assert client.post(URL, json={"category": "node"}, headers=member).status_code == 403
    assert sent == []

    ids = {}
    for category in ("job-failure", "resource", "node"):
        r = client.post(URL, json={"category": category}, headers=admin)
        assert r.status_code == 200, r.text
        body = r.json()
        assert body["repeat"] is False and body["label"] == alert_routing.CATEGORY_LABELS[category]
        ids[category] = body["test_id"]
    assert [batch[0]["labels"]["category"] for batch in sent] == ["job-failure", "resource", "node"]
    assert len(set(ids.values())) == 3

    # 同一則再送一次：標籤完全相同（Alertmanager 視為同一則，repeat_interval 內不重送）
    again = client.post(URL, json={"category": "node", "test_id": ids["node"]}, headers=admin).json()
    assert again["repeat"] is True and again["test_id"] == ids["node"]
    assert sent[-1][0]["labels"] == sent[2][0]["labels"]
    # 新的一則：test_id 不同，是新的告警群組
    new = client.post(URL, json={"category": "node"}, headers=admin).json()
    assert new["test_id"] != ids["node"] and sent[-1][0]["labels"] != sent[2][0]["labels"]

    logs = session.query(AuditLog).filter_by(action="monitoring.test_alert").order_by(AuditLog.id).all()
    assert len(logs) == 5 and all(log.actor == "admin01" and log.result == "success" for log in logs)
    assert logs[3].detail == {"category": "node", "test_id": ids["node"], "repeat": True}


def test_rejects_unknown_category_and_bad_test_id(client, admin, sent):
    assert client.post(URL, json={"category": "disk"}, headers=admin).status_code == 422
    assert client.post(URL, json={"category": "node", "test_id": "../x"}, headers=admin).status_code == 422
    assert sent == []


def test_503_when_not_configured_and_502_when_alertmanager_fails(client, app, admin, session):
    app.state.alert_sender = None
    r = client.post(URL, json={"category": "node"}, headers=admin)
    assert r.status_code == 503 and "ALERTMANAGER_URL" in r.json()["detail"]

    def down(alerts):
        raise alert_test.AlertSendError("連不上 Alertmanager：ConnectError")
    app.state.alert_sender = down
    r = client.post(URL, json={"category": "node"}, headers=admin)
    assert r.status_code == 502 and "連不上 Alertmanager" in r.json()["detail"]
    log = session.query(AuditLog).filter_by(action="monitoring.test_alert").one()
    assert log.result == "failure"


def test_url_from_env_and_http_sender(monkeypatch):
    assert alert_test.url_from_env({}) is None
    assert alert_test.url_from_env({"JOB_BACKEND": "fake"}) is None
    assert alert_test.url_from_env({"JOB_BACKEND": "kubernetes"}) == "http://alertmanager.monitoring.svc:9093"
    assert alert_test.url_from_env({"ALERTMANAGER_URL": "http://am:9093/"}) == "http://am:9093"

    calls = []

    def fake_post(url, json, timeout):
        calls.append((url, json))
        return httpx.Response(200 if len(calls) == 1 else 400)
    monkeypatch.setattr(alert_test.httpx, "post", fake_post)
    send = alert_test.http_sender("http://am:9093")
    send([{"labels": {}}])
    assert calls[0] == ("http://am:9093/api/v2/alerts", [{"labels": {}}])
    with pytest.raises(alert_test.AlertSendError, match="HTTP 400"):
        send([{"labels": {}}])
