"""FHIR 流量告警 Email：帳密登入與 STARTTLS／SMTPS（院方介接需求單第六節）。預設行為（直送不登入）不變。"""
import os
import smtplib

import pytest

from app.fhir import traffic


class FakeSmtp:
    calls: list = []

    def __init__(self, host, port, timeout=None, context=None):
        FakeSmtp.calls.append(("connect", type(self).__name__, host, port, context is not None))

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        FakeSmtp.calls.append(("quit",))

    def starttls(self, context=None):
        FakeSmtp.calls.append(("starttls", context is not None))

    def login(self, user, password):
        FakeSmtp.calls.append(("login", user, bool(password)))

    def send_message(self, message):
        FakeSmtp.calls.append(("send", message["To"]))


class FakeSmtpSsl(FakeSmtp):
    pass


@pytest.fixture(autouse=True)
def reset():
    FakeSmtp.calls = []


def mailer(env):
    m = traffic.mailer_from_env({"ALERT_SMTP_HOST": "mail.hosp", "ALERT_EMAIL_TO": "it@hosp.test", **env})
    if m is not None:
        m._smtp, m._smtp_ssl = FakeSmtp, FakeSmtpSsl
    return m


def test_default_is_unchanged_plain_relay_without_login():
    m = mailer({})
    assert (m.port, m.security, m.username) == (25, "none", "")
    m.send("s", "b")
    assert [c[0] for c in FakeSmtp.calls] == ["connect", "send", "quit"]
    assert FakeSmtp.calls[0][1] == "FakeSmtp"


def test_starttls_with_login_defaults_to_587():
    m = mailer({"ALERT_SMTP_SECURITY": "STARTTLS", "ALERT_SMTP_USER": "ai-platform", "ALERT_SMTP_PASSWORD": "pw"})
    assert m.port == 587
    m.send("s", "b")
    assert FakeSmtp.calls[:4] == [("connect", "FakeSmtp", "mail.hosp", 587, False), ("starttls", True),
                                  ("login", "ai-platform", True), ("send", "it@hosp.test")]


def test_smtps_connects_with_tls_and_defaults_to_465():
    m = mailer({"ALERT_SMTP_SECURITY": "ssl", "ALERT_SMTP_USER": "u", "ALERT_SMTP_PASSWORD": "pw"})
    m.send("s", "b")
    assert FakeSmtp.calls[0] == ("connect", "FakeSmtpSsl", "mail.hosp", 465, True)
    assert ("login", "u", True) in FakeSmtp.calls


def test_tls_without_login_and_explicit_port():
    m = mailer({"ALERT_SMTP_SECURITY": "starttls", "ALERT_SMTP_PORT": "2525"})
    m.send("s", "b")
    assert m.port == 2525 and not any(c[0] == "login" for c in FakeSmtp.calls)


@pytest.mark.parametrize("env", [
    {"ALERT_SMTP_SECURITY": "tls13"},
    {"ALERT_SMTP_USER": "u", "ALERT_SMTP_PASSWORD": "Sup3r-Secret"},   # 不加密卻要登入：拒絕送明文密碼
])
def test_bad_settings_disable_email_without_crashing(env, caplog):
    assert mailer(env) is None
    assert "Sup3r-Secret" not in caplog.text


def test_starttls_failure_does_not_fall_back_to_plain():
    class NoTls(FakeSmtp):
        def starttls(self, context=None):
            raise smtplib.SMTPNotSupportedError("STARTTLS extension not supported by server.")
    m = mailer({"ALERT_SMTP_SECURITY": "starttls", "ALERT_SMTP_USER": "u", "ALERT_SMTP_PASSWORD": "pw"})
    m._smtp = NoTls
    with pytest.raises(smtplib.SMTPNotSupportedError):
        m.send("s", "b")
    assert not any(c[0] in ("login", "send") for c in FakeSmtp.calls)


def test_live_smtp_server():
    """設 ALERT_SMTP_TEST_HOST 等環境變數時，對真的 SMTP 伺服器寄一封（例如 docker 起的 Mailpit 開 STARTTLS＋帳密）。"""
    if not os.environ.get("ALERT_SMTP_TEST_HOST"):
        pytest.skip("設 ALERT_SMTP_TEST_HOST 才跑實機測試")
    env = {k.replace("ALERT_SMTP_TEST_", "ALERT_SMTP_"): v for k, v in os.environ.items()
           if k.startswith("ALERT_SMTP_TEST_")}
    m = traffic.mailer_from_env({"ALERT_EMAIL_TO": "it@hosp.test", **env})
    m.send("[AI 平台] SMTP 測試", "STARTTLS＋帳密")


def test_mail_date_header_is_taiwan_time():
    sent = []

    class Capture(FakeSmtp):
        def send_message(self, message):
            sent.append(message)

    m = mailer({})
    m._smtp = Capture
    m.send("s", "b")
    assert sent[0]["Date"].endswith("+0800")
