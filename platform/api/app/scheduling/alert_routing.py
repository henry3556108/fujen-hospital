"""告警分類與發送管道（招標十-4「選擇發送管道」）：讀 Alertmanager 設定，列出每一類告警目前送到哪些管道。

設定來源（唯讀）：
- ALERTMANAGER_CONFIG_FILE：設定檔路徑（開發環境）
- 否則 JOB_BACKEND=kubernetes 時讀 ConfigMap ALERTMANAGER_CONFIGMAP（預設 monitoring/alertmanager-config，鍵 alertmanager.yml）；
  平台 API 的 ServiceAccount 只有讀這一份 ConfigMap 的權限（platform/deploy/kind/monitoring/alertmanager.yaml 的 Role）
都沒有時回「未設定」。管道的改法：改 Alertmanager 設定裡該類路由的 receiver 後重新套用（見設定檔開頭說明）。

只回管道種類與 Email 收件者；Webhook／Teams／Slack 網址可能含權杖，一律不回。
"""
import os
import re
from collections.abc import Callable, Mapping

import yaml

DEFAULT_CONFIGMAP = "monitoring/alertmanager-config"
CONFIG_KEY = "alertmanager.yml"

# 告警規則的 category 標籤（platform/deploy/kind/monitoring/prometheus.yaml 的 rules.yml）
CATEGORY_LABELS = {"job-failure": "平台工作失敗", "resource": "資源異常", "node": "節點失聯"}

# Alertmanager receiver 的 *_configs → 畫面上的管道名稱；kind＝email 或 chat（通訊軟體）
CHANNELS = {
    "email_configs": ("email", "Email"),
    "webhook_configs": ("chat", "Webhook"),
    "msteamsv2_configs": ("chat", "Microsoft Teams"),
    "msteams_configs": ("chat", "Microsoft Teams"),
    "slack_configs": ("chat", "Slack"),
    "telegram_configs": ("chat", "Telegram"),
    "discord_configs": ("chat", "Discord"),
    "webex_configs": ("chat", "Webex"),
    "rocketchat_configs": ("chat", "Rocket.Chat"),
    "pagerduty_configs": ("chat", "PagerDuty"),
    "opsgenie_configs": ("chat", "Opsgenie"),
    "pushover_configs": ("chat", "Pushover"),
    "sns_configs": ("chat", "Amazon SNS"),
    "victorops_configs": ("chat", "VictorOps"),
    "wechat_configs": ("chat", "WeChat"),
    "jira_configs": ("chat", "Jira"),
}

_MATCHER = re.compile(r'^\s*category\s*=\s*"?([^"]*?)"?\s*$')


class RoutingUnavailable(Exception):
    pass


Reader = Callable[[], str]


def reader_from_env(env: Mapping[str, str] = os.environ) -> Reader | None:
    path = env.get("ALERTMANAGER_CONFIG_FILE", "").strip()
    if path:
        def read_file() -> str:
            with open(path, encoding="utf-8") as f:
                return f.read()
        return read_file
    if env.get("JOB_BACKEND", "").strip().lower() != "kubernetes":
        return None
    namespace, _, name = (env.get("ALERTMANAGER_CONFIGMAP", "").strip() or DEFAULT_CONFIGMAP).partition("/")
    if not namespace or not name:
        return None

    def read_configmap() -> str:
        from kubernetes import client, config

        try:
            config.load_incluster_config()
        except config.ConfigException:
            config.load_kube_config(context=env.get("KUBE_CONTEXT") or None)
        cm = client.CoreV1Api().read_namespaced_config_map(name, namespace)
        text = (cm.data or {}).get(CONFIG_KEY)
        if text is None:
            raise RoutingUnavailable(f"ConfigMap {namespace}/{name} 沒有 {CONFIG_KEY}")
        return text
    return read_configmap


def _category(route: dict) -> str | None:
    for matcher in route.get("matchers") or []:
        m = _MATCHER.match(str(matcher))
        if m:
            return m.group(1)
    match = route.get("match") or {}   # 舊寫法 match: {category: x}
    value = match.get("category") if isinstance(match, dict) else None
    return str(value) if value is not None else None


def _channels(receiver: dict | None) -> list[dict]:
    out = []
    for key, items in (receiver or {}).items():
        if not key.endswith("_configs") or not items:
            continue
        kind, label = CHANNELS.get(key, ("chat", key.removesuffix("_configs")))
        for item in items:
            entry = {"kind": kind, "type": label}
            if key == "email_configs" and isinstance(item, dict) and item.get("to"):
                entry["target"] = str(item["to"])
            out.append(entry)
    return out


def _route_out(route: dict, parent: dict, receivers: dict, category: str | None) -> dict:
    name = route.get("receiver") or parent.get("receiver")
    pick = lambda key: route.get(key, parent.get(key))  # noqa: E731  子路由沒寫的值沿用上層
    return {"category": category, "label": CATEGORY_LABELS.get(category or "", category or "未分類（預設路由）"),
            "receiver": name, "channels": _channels(receivers.get(name)),
            "group_by": pick("group_by") or [], "group_wait": pick("group_wait"),
            "group_interval": pick("group_interval"), "repeat_interval": pick("repeat_interval")}


def summarize(text: str) -> dict:
    try:
        config = yaml.safe_load(text) or {}
    except yaml.YAMLError as exc:
        raise RoutingUnavailable(f"Alertmanager 設定不是合法的 YAML：{exc}")
    if not isinstance(config, dict) or not isinstance(config.get("route"), dict):
        raise RoutingUnavailable("Alertmanager 設定沒有 route")
    receivers = {r.get("name"): r for r in config.get("receivers") or [] if isinstance(r, dict)}
    top = config["route"]
    routes = [_route_out(r, top, receivers, _category(r)) for r in top.get("routes") or [] if isinstance(r, dict)]
    return {
        "routes": routes,
        "default": _route_out(top, {}, receivers, None),
        "receivers": [{"name": name, "channels": _channels(r)} for name, r in receivers.items()],
        "inhibit_rules": len(config.get("inhibit_rules") or []),
    }


def read_routing(reader: Reader) -> dict:
    try:
        text = reader()
    except RoutingUnavailable:
        raise
    except Exception as exc:   # 權限不足、ConfigMap 不存在、連不上 Kubernetes API
        status = getattr(exc, "status", None)
        raise RoutingUnavailable(f"無法讀取 Alertmanager 設定：{type(exc).__name__}"
                                 + (f"（HTTP {status}）" if status else ""))
    return summarize(text)
