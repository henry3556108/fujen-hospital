"""工作被拒絕或被平台停止時通知送出者（docs/specs/gpu-ticket-vram.md 9.4、9.5）。

沿用告警分類「平台工作失敗」（category=job-failure，alert_routing.CATEGORY_LABELS）：送一則告警到 Alertmanager，
由該類的發送規則與管道（Email／通訊軟體）送出；標籤帶 user（送出者帳號）與 job_name，讓管道依人轉發。
Alertmanager 位址同 alert_test.url_from_env（ALERTMANAGER_URL；JOB_BACKEND=kubernetes 用叢集內預設）；
沒有設定時只寫 log。送出在背景執行緒，失敗只寫 log，不影響 API 回應。

測試以 set_sender() 換成記錄用的函式（同步呼叫）。
"""
from __future__ import annotations

import logging
import threading
from collections.abc import Callable
from datetime import datetime, timedelta, timezone

log = logging.getLogger(__name__)

CATEGORY = "job-failure"
ALERTNAME = "PlatformJobRejected"
TTL = timedelta(minutes=15)

Sender = Callable[[list[dict]], None]
_override: Sender | None = None
_override_set = False


def set_sender(sender: Sender | None) -> None:
    """測試用：換成指定的送出函式（同步呼叫）；傳 None 恢復預設。"""
    global _override, _override_set
    _override, _override_set = sender, sender is not None


def _default_sender() -> Sender | None:
    from app.scheduling import alert_test

    url = alert_test.url_from_env()
    return alert_test.http_sender(url) if url else None


def build(*, user: str, title: str, message: str, job_name: str | None = None, job_id: int | None = None,
          project_id: int | None = None, code: str = "", now: datetime | None = None) -> dict:
    now = now or datetime.now(timezone.utc)
    labels = {"alertname": ALERTNAME, "category": CATEGORY, "severity": "warning", "namespace": "platform-jobs",
              "job_name": job_name or f"rejected-{code or 'job'}-{int(now.timestamp())}", "user": user}
    if job_id is not None:
        labels["job_id"] = str(job_id)
    if project_id is not None:
        labels["project_id"] = str(project_id)
    if code:
        labels["code"] = code
    return {"labels": labels,
            "annotations": {"summary": f"{title}（送出者 {user}）", "description": message},
            "startsAt": now.isoformat().replace("+00:00", "Z"),
            "endsAt": (now + TTL).isoformat().replace("+00:00", "Z")}


def job_failed(*, user: str, title: str, message: str, job_name: str | None = None, job_id: int | None = None,
               project_id: int | None = None, code: str = "") -> None:
    """通知送出者：工作被拒絕／失敗。不丟例外。"""
    log.info("通知 %s：%s — %s", user, title, message)
    alert = build(user=user, title=title, message=message, job_name=job_name, job_id=job_id,
                  project_id=project_id, code=code)
    if _override_set:
        try:
            _override([alert])
        except Exception:  # noqa: BLE001
            log.warning("通知送出失敗", exc_info=True)
        return
    try:
        sender = _default_sender()
    except Exception:  # noqa: BLE001
        log.warning("無法建立告警送出器", exc_info=True)
        return
    if sender is None:
        return

    def send() -> None:
        try:
            sender([alert])
        except Exception as exc:  # noqa: BLE001
            log.warning("通知 %s 沒有送出：%s", user, exc)

    threading.Thread(target=send, name="job-notify", daemon=True).start()
