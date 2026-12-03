"""Gateway 流量：每次 FHIR 存取寫一筆稽核，並以稽核筆數計算每分鐘流量；超過門檻建立告警並通知。

通知管道（環境變數，都可不設；都沒設時告警只記錄在平台內、顯示「未寄出」）：
- Email：ALERT_SMTP_HOST、ALERT_SMTP_PORT、ALERT_EMAIL_FROM、ALERT_EMAIL_TO（多位以逗號分隔）；
  院方郵件要登入或加密時再設 ALERT_SMTP_SECURITY（none＝不加密〔預設〕、starttls＝連上後升級 TLS，通常 587、
  ssl＝一連上就 TLS〔SMTPS〕，通常 465）、ALERT_SMTP_USER、ALERT_SMTP_PASSWORD（放 Secret）。
  加密時驗證伺服器憑證；院內自建 CA 用 ALERT_SMTP_CA_FILE 指定 CA 檔（PEM）。
- 通訊軟體 Webhook：ALERT_WEBHOOK_URL、ALERT_WEBHOOK_FORMAT（generic／slack／teams／line）、
  ALERT_WEBHOOK_TOKEN（放 Secret；LINE Messaging API 的 channel access token，其他格式選填，以 Bearer 帶入）、
  ALERT_LINE_TO（LINE 推播對象的 userId／groupId）
兩種都設定時都送，任一管道送達就算「已寄出」。

以資料庫計數（不是程序內的計數器），所以平台 API 水平擴充成多份時結果一致。
"""
import logging
import os
import smtplib
import ssl
from collections.abc import Callable
from collections.abc import Mapping
from datetime import datetime, timedelta
from email.message import EmailMessage
from email.utils import format_datetime
from typing import Protocol

import httpx
from sqlalchemy import func, select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from app.audit import AuditCategory, record
from app.fhir.models import FhirTrafficAlert
from app.models import AuditLog, utcnow
from app.timefmt import TAIPEI, taipei_time

log = logging.getLogger("fhir.traffic")
ACCESS_ACTION = "fhir.gateway.access"
WINDOW_SECONDS = 60


class Mailer(Protocol):
    def send(self, subject: str, body: str) -> None: ...


class InMemoryMailer:
    def __init__(self):
        self.sent: list[tuple[str, str]] = []
        self.fail = False

    def send(self, subject: str, body: str) -> None:
        if self.fail:
            raise OSError("SMTP 無法連線")
        self.sent.append((subject, body))


class SmtpMailer:
    """security：none（直送，不登入也不加密；舊行為）、starttls、ssl。有 username 才登入，且只在加密後登入。"""
    SECURITY = ("none", "starttls", "ssl")

    def __init__(self, host: str, port: int, sender: str, recipients: list[str], timeout: float = 5.0, *,
                 security: str = "none", username: str = "", password: str = "", ca_file: str = "",
                 smtp_factory: Callable[..., smtplib.SMTP] | None = None,
                 smtp_ssl_factory: Callable[..., smtplib.SMTP] | None = None):
        if security not in self.SECURITY:
            raise ValueError(f"ALERT_SMTP_SECURITY 只能是 {'／'.join(self.SECURITY)}")
        if username and security == "none":
            raise ValueError("設了 ALERT_SMTP_USER 就要加密（ALERT_SMTP_SECURITY=starttls 或 ssl），不送明文密碼")
        self.host, self.port, self.sender, self.recipients, self.timeout = host, port, sender, recipients, timeout
        self.security, self.username, self.password, self.ca_file = security, username, password, ca_file
        self._smtp = smtp_factory or smtplib.SMTP
        self._smtp_ssl = smtp_ssl_factory or smtplib.SMTP_SSL

    def _context(self) -> ssl.SSLContext:
        return ssl.create_default_context(cafile=self.ca_file or None)

    def send(self, subject: str, body: str) -> None:
        message = EmailMessage()
        message["Subject"], message["From"], message["To"] = subject, self.sender, ", ".join(self.recipients)
        message["Date"] = format_datetime(datetime.now(TAIPEI))   # 信件時間以台灣時間（+0800）標示
        message.set_content(body)
        if self.security == "ssl":
            smtp = self._smtp_ssl(self.host, self.port, timeout=self.timeout, context=self._context())
        else:
            smtp = self._smtp(self.host, self.port, timeout=self.timeout)
        with smtp:
            if self.security == "starttls":
                smtp.starttls(context=self._context())   # 伺服器不支援 STARTTLS 時丟例外：不退回明文
            if self.username:
                smtp.login(self.username, self.password)
            smtp.send_message(message)


class WebhookNotifier:
    """通訊軟體通知：POST JSON 到 Webhook。格式：
    generic  {"text", "title", "body", "source"}；text 欄位讓 Slack、Mattermost、Rocket.Chat 等直接顯示
    slack    Slack Incoming Webhook（{"text"}）
    teams    Microsoft Teams「工作流程（Workflows）」的 Webhook：一張 Adaptive Card
    line     LINE Messaging API 推播（https://api.line.me/v2/bot/message/push），需 token 與推播對象
    """
    FORMATS = ("generic", "slack", "teams", "line")
    LINE_PUSH_URL = "https://api.line.me/v2/bot/message/push"
    LINE_MAX_TEXT = 5000

    def __init__(self, url: str, fmt: str = "generic", *, token: str = "", line_to: str = "", timeout: float = 5.0,
                 post: Callable[..., httpx.Response] | None = None):
        if fmt not in self.FORMATS:
            raise ValueError(f"ALERT_WEBHOOK_FORMAT 只能是 {'／'.join(self.FORMATS)}")
        if fmt == "line" and not (token and line_to):
            raise ValueError("LINE 通知需要 ALERT_WEBHOOK_TOKEN 與 ALERT_LINE_TO")
        self.url, self.fmt, self.token, self.line_to, self.timeout = url, fmt, token, line_to, timeout
        self._post = post or httpx.post

    def payload(self, subject: str, body: str) -> dict:
        text = f"{subject}\n\n{body}".strip()
        if self.fmt == "slack":
            return {"text": text}
        if self.fmt == "teams":
            return {"type": "message", "attachments": [{
                "contentType": "application/vnd.microsoft.card.adaptive",
                "content": {"$schema": "http://adaptivecards.io/schemas/adaptive-card.json", "type": "AdaptiveCard",
                            "version": "1.4", "body": [
                                {"type": "TextBlock", "text": subject, "weight": "Bolder", "size": "Medium",
                                 "wrap": True},
                                {"type": "TextBlock", "text": body, "wrap": True}]}}]}
        if self.fmt == "line":
            return {"to": self.line_to, "messages": [{"type": "text", "text": text[:self.LINE_MAX_TEXT]}]}
        return {"text": text, "title": subject, "body": body, "source": "ai-platform"}

    def send(self, subject: str, body: str) -> None:
        headers = {"Authorization": f"Bearer {self.token}"} if self.token else {}
        response = self._post(self.url, json=self.payload(subject, body), headers=headers, timeout=self.timeout)
        response.raise_for_status()


class MultiNotifier:
    """同時送多個管道；任一管道成功就算送出，全部失敗才拋錯（個別失敗記在日誌）。"""

    def __init__(self, channels: list[Mailer]):
        self.channels = channels

    def send(self, subject: str, body: str) -> None:
        errors = []
        for channel in self.channels:
            try:
                channel.send(subject, body)
            except Exception as exc:
                log.warning("告警通知管道 %s 送出失敗：%s", type(channel).__name__, exc)
                errors.append(exc)
        if len(errors) == len(self.channels):
            raise errors[0] if errors else OSError("沒有通知管道")


def webhook_from_env(env: Mapping[str, str] = os.environ) -> WebhookNotifier | None:
    fmt = env.get("ALERT_WEBHOOK_FORMAT", "").strip().lower() or "generic"
    url = env.get("ALERT_WEBHOOK_URL", "").strip()
    if fmt == "line" and not url:
        url = WebhookNotifier.LINE_PUSH_URL
    if not url:
        return None
    try:
        return WebhookNotifier(url, fmt, token=env.get("ALERT_WEBHOOK_TOKEN", "").strip(),
                               line_to=env.get("ALERT_LINE_TO", "").strip())
    except ValueError as exc:   # 設定錯誤不能讓 Gateway 起不來：不啟用 Webhook，記在日誌
        log.error("告警 Webhook 設定錯誤，不啟用：%s", exc)
        return None


def notifier_from_env(env: Mapping[str, str] = os.environ) -> Mailer | None:
    """Email 與 Webhook 依設定組合；都沒設定回 None（告警顯示「未寄出」）。"""
    channels = [c for c in (mailer_from_env(env), webhook_from_env(env)) if c is not None]
    if not channels:
        return None
    return channels[0] if len(channels) == 1 else MultiNotifier(channels)


def mailer_from_env(env: Mapping[str, str] = os.environ) -> Mailer | None:
    host = env.get("ALERT_SMTP_HOST", "").strip()
    recipients = [r.strip() for r in env.get("ALERT_EMAIL_TO", "").split(",") if r.strip()]
    if not host or not recipients:
        return None
    security = env.get("ALERT_SMTP_SECURITY", "").strip().lower() or "none"
    port = env.get("ALERT_SMTP_PORT", "").strip() or {"ssl": "465", "starttls": "587"}.get(security, "25")
    try:
        return SmtpMailer(host, int(port),
                          env.get("ALERT_EMAIL_FROM", "ai-platform@localhost"), recipients, security=security,
                          username=env.get("ALERT_SMTP_USER", "").strip(),
                          password=env.get("ALERT_SMTP_PASSWORD", ""),
                          ca_file=env.get("ALERT_SMTP_CA_FILE", "").strip())
    except ValueError as exc:   # 設定錯誤不能讓 Gateway 起不來：不啟用 Email，記在日誌（訊息不含密碼）
        log.error("告警 Email 設定錯誤，不啟用：%s", exc)
        return None


def record_access(session: Session, *, actor: str, project_id: int, method: str, path: str, allowed: bool,
                  reason: str | None, source_ip: str | None, threshold: int, mailer: Mailer | None,
                  now=utcnow) -> FhirTrafficAlert | None:
    """寫存取稽核並檢查流量。回傳這次新建立的告警（沒有就回 None）。呼叫端負責 commit。"""
    moment = now()
    prefix = f"project:{project_id}/"
    entry = record(session, actor=actor, category=AuditCategory.DATA_EXCHANGE, action=ACCESS_ACTION,
                   target=(prefix + path)[:128], result="success" if allowed else "denied", source_ip=source_ip,
                   detail={"method": method, "path": path[:512], **({"reason": reason} if reason else {})})
    entry.at = moment
    session.flush()
    count = session.scalar(
        select(func.count()).select_from(AuditLog).where(
            AuditLog.category == AuditCategory.DATA_EXCHANGE.value, AuditLog.action == ACCESS_ACTION,
            AuditLog.actor == actor, AuditLog.target.like(prefix + "%"),
            AuditLog.at > moment - timedelta(seconds=WINDOW_SECONDS)))
    if count <= threshold:
        return None
    window = moment.replace(second=0, microsecond=0)
    exists = session.scalar(select(FhirTrafficAlert.id).where(
        FhirTrafficAlert.project_id == project_id, FhirTrafficAlert.actor == actor,
        FhirTrafficAlert.window_start == window))
    if exists is not None:
        return None   # 同一分鐘已告警過：抑制重複
    alert = FhirTrafficAlert(project_id=project_id, actor=actor, window_start=window, request_count=count,
                             threshold=threshold, created_at=moment)
    try:
        with session.begin_nested():
            session.add(alert)
    except IntegrityError:
        return None   # 另一份 API 同時建立了同一筆告警
    alert.notified = _notify(mailer, alert, moment)
    return alert


def _notify(mailer: Mailer | None, alert: FhirTrafficAlert, moment: datetime) -> bool:
    if mailer is None:
        return False
    subject = f"[AI 平台] FHIR 流量異常：專案 {alert.project_id}、使用者 {alert.actor}"
    body = (f"時間：{taipei_time(moment)}（台灣時間）\n專案（租戶）：{alert.project_id}\n"
            f"使用者：{alert.actor}\n最近 {WINDOW_SECONDS} 秒請求數：{alert.request_count}\n"
            f"門檻：每分鐘 {alert.threshold} 次\n\n同一使用者在同一專案每分鐘只會通知一次。\n")
    try:
        mailer.send(subject, body)
        return True
    except Exception:   # 寄信失敗不能影響 Gateway 的授權判斷
        log.exception("流量告警寄信失敗")
        return False


def alert_out(a: FhirTrafficAlert) -> dict:
    return {"id": a.id, "project_id": a.project_id, "actor": a.actor, "window_start": a.window_start.isoformat(),
            "request_count": a.request_count, "threshold": a.threshold, "notified": a.notified,
            "created_at": a.created_at.isoformat()}
