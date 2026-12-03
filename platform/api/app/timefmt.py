"""給人看的時間一律以台灣時間（Asia/Taipei，+08:00）顯示。

台灣沒有日光節約時間，固定 +08:00，不依賴映像內的 tzdata。資料庫與 API 仍存、回 UTC；只有報表、通知信等
直接給人看的文字才轉換。
"""
from datetime import datetime, timedelta, timezone

TAIPEI = timezone(timedelta(hours=8), "Asia/Taipei")


def taipei_time(value: datetime | str | None) -> str:
    """YYYY-MM-DD HH:MM:SS（台灣時間）；沒有時區的時間視為 UTC，None／空字串回「—」。"""
    if value is None or value == "":
        return "—"
    if isinstance(value, str):
        try:
            value = datetime.fromisoformat(value.replace("Z", "+00:00"))
        except ValueError:
            return value
    if value.tzinfo is None:
        value = value.replace(tzinfo=timezone.utc)
    return value.astimezone(TAIPEI).strftime("%Y-%m-%d %H:%M:%S")
