"""招標二-3：多人同時上線要查得到登入紀錄。網頁完成登入後呼叫 /api/me/login-event，
同一個登入工作階段（token 的 sid）只記一次；稽核頁可用「登入」類別篩選。"""
import time

import jwt
import pytest

from app.identity import session_id_of
from app.models import AuditLog
from app.permissions import AccountType
from app.routers.me import browser_label
from tests.conftest import AUDIENCE, ISSUER

CHROME = ("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) "
          "Chrome/131.0.6778.86 Safari/537.36")
EDGE = CHROME + " Edg/131.0.2903.70"
FIREFOX = "Mozilla/5.0 (X11; Ubuntu; Linux x86_64; rv:133.0) Gecko/20100101 Firefox/133.0"
SAFARI = ("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) "
          "Version/17.6 Safari/605.1.15")


def _token(rsa_key, sub, username, **extra):
    now = int(time.time())
    claims = {"sub": sub, "preferred_username": username, "iss": ISSUER, "aud": AUDIENCE, "iat": now,
              "exp": now + 300, "typ": "Bearer", **extra}
    return {"Authorization": f"Bearer {jwt.encode(claims, rsa_key, algorithm='RS256')}"}


def _login_rows(session):
    session.expire_all()
    return session.query(AuditLog).filter(AuditLog.category == "login").order_by(AuditLog.id).all()


def test_login_recorded_once_per_session_with_ip_and_browser(client, add_user, session, rsa_key):
    user, _ = add_user("pi01")
    headers = {**_token(rsa_key, user.idp_subject, "pi01", sid="s-1"), "User-Agent": CHROME,
               "X-Forwarded-For": "1.2.3.4, 10.20.30.40"}
    assert client.post("/api/me/login-event", headers=headers).json() == {"recorded": True}
    # 重新整理頁面、換發 token（同一個 sid）都不會再記
    assert client.post("/api/me/login-event", headers=headers).json() == {"recorded": False}
    again = {**_token(rsa_key, user.idp_subject, "pi01", sid="s-1"), "User-Agent": CHROME}
    assert client.post("/api/me/login-event", headers=again).json() == {"recorded": False}
    [row] = _login_rows(session)
    assert (row.actor, row.action, row.target, row.result, row.source_ip) == (
        "pi01", "auth.login", "session:s-1", "success", "10.20.30.40")   # 取 Gateway 附加的最右邊
    assert row.detail["browser"] == "Chrome 131 / Windows" and row.detail["user_agent"] == CHROME


def test_two_users_logged_in_at_the_same_time_are_both_listed(client, add_user, session, rsa_key):
    _, admin = add_user("admin01", AccountType.ADMIN)
    pi, _ = add_user("pi01")
    md, _ = add_user("md01")
    client.post("/api/me/login-event", headers={**_token(rsa_key, pi.idp_subject, "pi01", sid="a"), "User-Agent": EDGE})
    client.post("/api/me/login-event", headers={**_token(rsa_key, md.idp_subject, "md01", sid="b"), "User-Agent": FIREFOX})
    # 同一帳號另開一次登入（新的 sid）另記一筆
    client.post("/api/me/login-event", headers=_token(rsa_key, pi.idp_subject, "pi01", sid="c"))
    page = client.get("/api/admin/audit", headers=admin, params={"category": "login"}).json()
    assert page["total"] == 3
    assert [(i["actor"], i["detail"]["browser"]) for i in page["items"]] == [
        ("pi01", "其他"), ("md01", "Firefox 133 / Linux"), ("pi01", "Edge 131 / Windows")]
    assert client.get("/api/admin/audit", headers=admin, params={"category": "login", "actor": "md01"}).json()["total"] == 1


def test_logout_recorded_once(client, add_user, session, rsa_key):
    user, _ = add_user("pi01")
    headers = _token(rsa_key, user.idp_subject, "pi01", sid="s-9")
    client.post("/api/me/login-event", headers=headers)
    assert client.post("/api/me/logout-event", headers=headers).json() == {"recorded": True}
    assert client.post("/api/me/logout-event", headers=headers).json() == {"recorded": False}
    assert [r.action for r in _login_rows(session)] == ["auth.login", "auth.logout"]


def test_without_session_id_nothing_is_recorded(client, add_user, session):
    _, headers = add_user("pi01")   # 測試 token 沒有 sid／auth_time
    assert client.post("/api/me/login-event", headers=headers).json() == {"recorded": False}
    assert _login_rows(session) == []


def test_requires_login_and_enabled_account(client, add_user, session, rsa_key):
    assert client.post("/api/me/login-event").status_code == 401
    user, _ = add_user("pi01")
    user.enabled = False
    session.commit()
    assert client.post("/api/me/login-event", headers=_token(rsa_key, user.idp_subject, "pi01", sid="x")).status_code == 401
    assert _login_rows(session) == []


def test_session_id_fallbacks():
    assert session_id_of({"sub": "u", "sid": "abc", "session_state": "old"}) == "abc"
    assert session_id_of({"sub": "u", "session_state": "old"}) == "old"
    assert session_id_of({"sub": "u", "auth_time": 1700000000}) == "u@1700000000"
    assert session_id_of({"sub": "u"}) is None


def test_browser_label():
    assert browser_label(CHROME) == "Chrome 131 / Windows"
    assert browser_label(EDGE) == "Edge 131 / Windows"
    assert browser_label(FIREFOX) == "Firefox 133 / Linux"
    assert browser_label(SAFARI) == "Safari 17 / macOS"
    assert browser_label("curl/8.5.0") == "其他"


def test_login_audit_records_real_client_ip_behind_traefik_and_apisix(client, add_user, session, rsa_key):
    """P02-03-11：經 Traefik→APISIX 進來時，X-Forwarded-For 右邊是叢集內代理（10.42.x）；要跳過代理記真實用戶端。"""
    user, _ = add_user("pi02")
    headers = {**_token(rsa_key, user.idp_subject, "pi02", sid="s-9"), "User-Agent": CHROME,
               "X-Forwarded-For": "6.6.6.6, 192.168.1.50, 10.42.0.4"}   # 6.6.6.6 是用戶端自己帶的，不可信
    assert client.post("/api/me/login-event", headers=headers).json() == {"recorded": True}
    [row] = _login_rows(session)
    assert row.source_ip == "192.168.1.50"


@pytest.mark.parametrize("forwarded, peer, expected", [
    ("192.168.1.50, 10.42.0.4", "10.42.0.247", "192.168.1.50"),    # Traefik 附加用戶端，APISIX 附加 Traefik
    ("192.168.1.50", "10.42.0.4", "192.168.1.50"),
    ("6.6.6.6, 192.168.1.50", "10.42.0.4", "192.168.1.50"),         # 左邊是用戶端偽造的
    ("10.42.0.3", "10.42.0.4", "10.42.0.3"),                        # 全部是叢集內位址：只能記最左邊
    ("6.6.6.6", "192.168.1.77", "192.168.1.77"),                    # 外部直接連入：不採用它自己帶的標頭
    (None, "192.168.1.77", "192.168.1.77"),
    ("203.0.113.5, 127.0.0.1", "127.0.0.1", "203.0.113.5"),
])
def test_forwarded_client_ip_trusts_only_cluster_proxies(forwarded, peer, expected):
    from app.deps import forwarded_client_ip
    assert forwarded_client_ip(forwarded, peer) == expected


def test_trusted_proxy_cidrs_are_configurable(monkeypatch):
    from app.deps import forwarded_client_ip
    monkeypatch.setenv("TRUSTED_PROXY_CIDRS", "10.244.0.0/16")
    assert forwarded_client_ip("192.168.1.50, 10.244.1.2", "10.244.0.9") == "192.168.1.50"
    assert forwarded_client_ip("192.168.1.50, 10.42.0.4", "10.244.0.9") == "10.42.0.4"
