"""FHIR 流量告警的通知管道：Email（SMTP）與通訊軟體 Webhook（generic／Slack／Teams／LINE）。"""
import json
import threading
from http.server import BaseHTTPRequestHandler, HTTPServer

import httpx
import pytest

from app.fhir import traffic


class FakePost:
    def __init__(self, status: int = 200):
        self.calls: list[dict] = []
        self.status = status

    def __call__(self, url, *, json, headers, timeout):
        self.calls.append({"url": url, "json": json, "headers": headers, "timeout": timeout})
        return httpx.Response(self.status, request=httpx.Request("POST", url))


def test_no_channel_configured_means_not_sent():
    assert traffic.notifier_from_env({}) is None
    assert traffic.notifier_from_env({"ALERT_WEBHOOK_FORMAT": "slack"}) is None


def test_smtp_only_returns_the_mailer():
    n = traffic.notifier_from_env({"ALERT_SMTP_HOST": "mailpit.monitoring.svc", "ALERT_SMTP_PORT": "1025",
                                   "ALERT_EMAIL_TO": "ops@ai-platform.local"})
    assert isinstance(n, traffic.SmtpMailer) and (n.host, n.port) == ("mailpit.monitoring.svc", 1025)


def test_webhook_only_defaults_to_generic_format():
    n = traffic.notifier_from_env({"ALERT_WEBHOOK_URL": "http://alert-webhook.monitoring.svc:8080/platform"})
    assert isinstance(n, traffic.WebhookNotifier) and n.fmt == "generic" and n.token == ""


def test_smtp_and_webhook_together():
    n = traffic.notifier_from_env({"ALERT_SMTP_HOST": "mailpit", "ALERT_EMAIL_TO": "ops@x.test",
                                   "ALERT_WEBHOOK_URL": "https://hooks.slack.test/T/B/C", "ALERT_WEBHOOK_FORMAT": "Slack"})
    assert isinstance(n, traffic.MultiNotifier)
    assert [type(c).__name__ for c in n.channels] == ["SmtpMailer", "WebhookNotifier"]
    assert n.channels[1].fmt == "slack"


def test_invalid_webhook_settings_disable_only_the_webhook():
    assert traffic.webhook_from_env({"ALERT_WEBHOOK_URL": "http://x", "ALERT_WEBHOOK_FORMAT": "discord"}) is None
    # LINE 少了 token 或推播對象：不啟用
    assert traffic.webhook_from_env({"ALERT_WEBHOOK_FORMAT": "line", "ALERT_LINE_TO": "U123"}) is None
    n = traffic.notifier_from_env({"ALERT_SMTP_HOST": "mailpit", "ALERT_EMAIL_TO": "ops@x.test",
                                   "ALERT_WEBHOOK_FORMAT": "line"})
    assert isinstance(n, traffic.SmtpMailer)


def test_generic_payload_is_slack_compatible():
    post = FakePost()
    traffic.WebhookNotifier("http://hook", post=post).send("主旨", "內容")
    [call] = post.calls
    assert call["json"] == {"text": "主旨\n\n內容", "title": "主旨", "body": "內容", "source": "ai-platform"}
    assert call["headers"] == {}


def test_slack_payload():
    post = FakePost()
    traffic.WebhookNotifier("http://hook", "slack", post=post).send("主旨", "內容")
    assert post.calls[0]["json"] == {"text": "主旨\n\n內容"}


def test_teams_payload_is_an_adaptive_card():
    post = FakePost()
    traffic.WebhookNotifier("http://hook", "teams", post=post).send("主旨", "內容")
    [attachment] = post.calls[0]["json"]["attachments"]
    assert attachment["contentType"] == "application/vnd.microsoft.card.adaptive"
    assert [b["text"] for b in attachment["content"]["body"]] == ["主旨", "內容"]


def test_line_uses_messaging_api_push_with_bearer_token():
    env = {"ALERT_WEBHOOK_FORMAT": "line", "ALERT_WEBHOOK_TOKEN": "tok", "ALERT_LINE_TO": "Cgroup"}
    n = traffic.webhook_from_env(env)
    assert n.url == traffic.WebhookNotifier.LINE_PUSH_URL
    post = FakePost()
    n._post = post
    n.send("主旨", "x" * 6000)
    [call] = post.calls
    assert call["headers"] == {"Authorization": "Bearer tok"}
    assert call["json"]["to"] == "Cgroup"
    [msg] = call["json"]["messages"]
    assert msg["type"] == "text" and len(msg["text"]) == traffic.WebhookNotifier.LINE_MAX_TEXT


def test_http_error_raises():
    with pytest.raises(httpx.HTTPStatusError):
        traffic.WebhookNotifier("http://hook", post=FakePost(500)).send("s", "b")


def test_multi_notifier_succeeds_if_any_channel_succeeds():
    ok, bad = traffic.InMemoryMailer(), traffic.InMemoryMailer()
    bad.fail = True
    traffic.MultiNotifier([bad, ok]).send("s", "b")
    assert ok.sent == [("s", "b")]
    bad2 = traffic.InMemoryMailer()
    bad2.fail = True
    with pytest.raises(OSError):
        traffic.MultiNotifier([bad, bad2]).send("s", "b")


def test_webhook_posts_to_a_real_http_receiver():
    """不注入假 post：實際以 httpx 送到本機 HTTP 伺服器（與叢集內 alert-webhook 接收端相同的收法）。"""
    received: list[tuple[str, dict]] = []

    class Handler(BaseHTTPRequestHandler):
        def do_POST(self):
            body = self.rfile.read(int(self.headers["Content-Length"]))
            received.append((self.path, json.loads(body)))
            self.send_response(200)
            self.end_headers()

        def log_message(self, *args):
            pass

    server = HTTPServer(("127.0.0.1", 0), Handler)
    threading.Thread(target=server.handle_request, daemon=True).start()
    try:
        n = traffic.webhook_from_env({"ALERT_WEBHOOK_URL": f"http://127.0.0.1:{server.server_port}/platform"})
        n.send("[AI 平台] FHIR 流量異常", "門檻：每分鐘 5 次")
    finally:
        server.server_close()
    assert received == [("/platform", {"text": "[AI 平台] FHIR 流量異常\n\n門檻：每分鐘 5 次",
                                       "title": "[AI 平台] FHIR 流量異常", "body": "門檻：每分鐘 5 次",
                                       "source": "ai-platform"})]


def test_traffic_alert_is_marked_notified_when_webhook_succeeds(monkeypatch):
    """record_access 用的是 Mailer 介面：Webhook 成功時告警標記為已寄出。"""
    from datetime import datetime

    from app.fhir.models import FhirTrafficAlert
    post = FakePost()
    hook = traffic.WebhookNotifier("http://hook", post=post)
    alert = FhirTrafficAlert(project_id=7, actor="md01", window_start=datetime(2026, 12, 3, 8, 0), request_count=9,
                             threshold=5)
    assert traffic._notify(hook, alert, datetime(2026, 12, 3, 8, 0, 30)) is True
    assert "FHIR 流量異常" in post.calls[0]["json"]["title"]
    assert traffic._notify(traffic.WebhookNotifier("http://hook", post=FakePost(502)), alert,
                           datetime(2026, 12, 3, 8, 0, 30)) is False


def test_traffic_alert_body_uses_taiwan_time():
    """通知內文的時間以台灣時間顯示（資料庫存 UTC；SQLite 讀回沒有時區，視為 UTC）。"""
    from datetime import datetime

    from app.fhir.models import FhirTrafficAlert
    post = FakePost()
    alert = FhirTrafficAlert(project_id=7, actor="md01", window_start=datetime(2026, 12, 3, 8, 0), request_count=9,
                             threshold=5)
    assert traffic._notify(traffic.WebhookNotifier("http://hook", post=post), alert,
                           datetime(2026, 12, 3, 8, 0, 30)) is True
    assert "時間：2026-12-03 16:00:30（台灣時間）" in post.calls[0]["json"]["body"]
