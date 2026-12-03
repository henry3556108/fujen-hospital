"""Hugging Face 連線：IPv6 連不上（Errno 101 Network is unreachable）時改用 IPv4（walk B #6）。"""
import httpx

from app.llm.sources import (HF_SOURCE_HOST, IPv4FallbackTransport, HuggingFaceSource, hf_transport,
                             sources_from_env)


def _unreachable(request):
    raise httpx.ConnectError("[Errno 101] Network is unreachable", request=request)


def test_fallback_transport_retries_with_ipv4_when_connect_fails():
    seen = []

    def ipv4(request):
        seen.append(str(request.url))
        return httpx.Response(200, json={"sha": "ok"})

    client = httpx.Client(transport=IPv4FallbackTransport(httpx.MockTransport(_unreachable), httpx.MockTransport(ipv4)))
    assert client.get("https://huggingface.co/api/models/x").json() == {"sha": "ok"}
    assert seen == ["https://huggingface.co/api/models/x"]


def test_fallback_transport_does_not_retry_other_errors_or_success():
    calls = []

    def primary(request):
        calls.append("primary")
        return httpx.Response(404)

    def ipv4(request):
        calls.append("ipv4")
        return httpx.Response(200)

    client = httpx.Client(transport=IPv4FallbackTransport(httpx.MockTransport(primary), httpx.MockTransport(ipv4)))
    assert client.get("https://huggingface.co/x").status_code == 404
    assert calls == ["primary"]


def test_hf_source_meta_works_through_fallback():
    def ipv4(request):
        return httpx.Response(200, json={"sha": "a" * 40, "siblings": []})

    http = httpx.Client(transport=IPv4FallbackTransport(httpx.MockTransport(_unreachable), httpx.MockTransport(ipv4)))
    source = HuggingFaceSource("https://hub.test", http=http, retries=0)
    assert source.latest_commit("org/m", None) == "a" * 40


def _local_address(transport):
    return transport._pool._local_address


def test_ip_family_modes():
    assert isinstance(hf_transport("auto"), IPv4FallbackTransport)
    assert _local_address(hf_transport("auto").ipv4) == "0.0.0.0"
    assert _local_address(hf_transport("ipv4")) == "0.0.0.0"
    assert _local_address(hf_transport("system")) is None


def test_sources_from_env_default_is_fallback_and_env_switches():
    default = sources_from_env({"LLM_MODEL_SOURCE": "huggingface"})[HF_SOURCE_HOST]
    assert isinstance(default._http._transport, IPv4FallbackTransport)
    forced = sources_from_env({"LLM_MODEL_SOURCE": "huggingface", "HF_IP_FAMILY": "IPv4"})[HF_SOURCE_HOST]
    assert _local_address(forced._http._transport) == "0.0.0.0"
    system = sources_from_env({"LLM_MODEL_SOURCE": "huggingface", "HF_IP_FAMILY": "system"})[HF_SOURCE_HOST]
    assert _local_address(system._http._transport) is None
    unknown = sources_from_env({"LLM_MODEL_SOURCE": "huggingface", "HF_IP_FAMILY": "ipv9"})[HF_SOURCE_HOST]
    assert isinstance(unknown._http._transport, IPv4FallbackTransport)


# ── 查名稱暫時失敗（walk R11 八-1：Pod 內約一半時間 Temporary failure in name resolution）──────────────
import socket  # noqa: E402

import httpcore  # noqa: E402
import pytest  # noqa: E402

from app.llm.sources import DNS_RETRY_DELAYS, ResilientDNSBackend, dial_name  # noqa: E402


def _gai(errno):
    """模擬 httpcore 把 socket.gaierror 包成 ConnectError（raise ... from exc）。"""
    try:
        raise socket.gaierror(errno, "dns")
    except socket.gaierror as cause:
        try:
            raise httpcore.ConnectError(str(cause)) from cause
        except httpcore.ConnectError as exc:
            return exc


class _Inner(httpcore.NetworkBackend):
    def __init__(self, outcomes):
        self.outcomes, self.calls = list(outcomes), []

    def connect_tcp(self, host, port, timeout=None, local_address=None, socket_options=None):
        self.calls.append((host, port, local_address))
        outcome = self.outcomes.pop(0)
        if isinstance(outcome, BaseException):
            raise outcome
        return outcome

    def connect_unix_socket(self, path, timeout=None, socket_options=None):
        raise NotImplementedError

    def sleep(self, seconds):
        pass


def test_dial_name_uses_fqdn_only_for_public_domain_names():
    assert dial_name("huggingface.co") == "huggingface.co."
    assert dial_name("cas-bridge.xethub.hf.co") == "cas-bridge.xethub.hf.co."
    assert dial_name("huggingface.co.") == "huggingface.co."
    for unchanged in ("ollama", "localhost", "10.43.0.10", "::1", "2600:1f18::1", ""):
        assert dial_name(unchanged) == unchanged


def test_backend_dials_fqdn_and_retries_temporary_dns_failure():
    sleeps = []
    inner = _Inner([_gai(socket.EAI_AGAIN), _gai(socket.EAI_AGAIN), "stream"])
    backend = ResilientDNSBackend(inner, sleep=sleeps.append)
    assert backend.connect_tcp("huggingface.co", 443) == "stream"
    assert inner.calls == [("huggingface.co.", 443, None)] * 3
    assert sleeps == list(DNS_RETRY_DELAYS[:2])


def test_backend_gives_up_after_all_retries():
    sleeps = []
    inner = _Inner([_gai(socket.EAI_AGAIN)] * (len(DNS_RETRY_DELAYS) + 1))
    with pytest.raises(httpcore.ConnectError):
        ResilientDNSBackend(inner, sleep=sleeps.append).connect_tcp("huggingface.co", 443)
    assert len(inner.calls) == len(DNS_RETRY_DELAYS) + 1 and sleeps == list(DNS_RETRY_DELAYS)


def test_backend_falls_back_to_plain_name_when_fqdn_is_unknown():
    """院內鏡像站名稱靠搜尋網域補全（例：hf-mirror.corp）：FQDN 查無此名稱時改用原名稱。"""
    inner = _Inner([_gai(socket.EAI_NONAME), "stream"])
    assert ResilientDNSBackend(inner, sleep=lambda s: None).connect_tcp("hf-mirror.corp", 443) == "stream"
    assert [c[0] for c in inner.calls] == ["hf-mirror.corp.", "hf-mirror.corp"]


def test_backend_does_not_retry_non_dns_errors():
    inner = _Inner([httpcore.ConnectError("[Errno 101] Network is unreachable"), "stream"])
    with pytest.raises(httpcore.ConnectError):
        ResilientDNSBackend(inner, sleep=lambda s: None).connect_tcp("huggingface.co", 443)
    assert len(inner.calls) == 1


def test_all_hf_transports_use_resilient_dns_backend():
    for transport in (hf_transport("auto").primary, hf_transport("auto").ipv4, hf_transport("ipv4"),
                      hf_transport("system")):
        assert isinstance(transport._pool._network_backend, ResilientDNSBackend)


def test_fallback_transport_skips_ipv4_retry_when_name_lookup_failed():
    """查不到位址時改走 IPv4 也是查同一個 DNS：不再多等一輪，直接交給來源的重試。"""
    calls = []

    def primary(request):
        calls.append("primary")
        raise httpx.ConnectError("[Errno -3] Temporary failure in name resolution", request=request) \
            from _gai(socket.EAI_AGAIN)

    def ipv4(request):
        calls.append("ipv4")
        return httpx.Response(200)

    client = httpx.Client(transport=IPv4FallbackTransport(httpx.MockTransport(primary), httpx.MockTransport(ipv4)))
    with pytest.raises(httpx.ConnectError):
        client.get("https://huggingface.co/x")
    assert calls == ["primary"]


def test_real_request_keeps_host_header_and_sni_without_trailing_dot():
    """結尾加點只用在查 DNS：送出的 Host 標頭與 TLS SNI 仍是 huggingface.co。"""
    seen = {}

    class _Stream(httpcore.NetworkStream):
        def read(self, max_bytes, timeout=None):
            return b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok"

        def write(self, buffer, timeout=None):
            seen.setdefault("request", b"")
            seen["request"] += buffer

        def close(self):
            pass

        def start_tls(self, ssl_context, server_hostname=None, timeout=None):
            seen["sni"] = server_hostname
            return self

        def get_extra_info(self, info):
            return None

    inner = _Inner([_Stream()])
    transport = httpx.HTTPTransport()
    transport._pool._network_backend = ResilientDNSBackend(inner, sleep=lambda s: None)
    response = httpx.Client(transport=transport).get("https://huggingface.co/api/models/x")
    assert response.text == "ok"
    assert inner.calls[0][0] == "huggingface.co."
    assert seen["sni"] == "huggingface.co"
    assert b"Host: huggingface.co\r\n" in seen["request"]


def _addr(*ips):
    return [(socket.AF_INET, socket.SOCK_STREAM, 6, "", (ip, 443)) for ip in ips]


def test_ipv4_only_connection_looks_up_a_records_and_retries():
    """IPv4 備援：只查 A 紀錄（A 暫時失敗、AAAA 查得到時，系統預設查法只回 IPv6 位址，綁 0.0.0.0 連不出去）。"""
    lookups, sleeps = [], []

    def getaddrinfo(name, port, family, kind):
        lookups.append((name, family))
        if len(lookups) == 1:
            raise socket.gaierror(socket.EAI_AGAIN, "Temporary failure in name resolution")
        return _addr("3.169.137.5", "3.169.137.5", "3.169.137.19")

    inner = _Inner([httpcore.ConnectError("refused"), "stream"])
    backend = ResilientDNSBackend(inner, sleep=sleeps.append, getaddrinfo=getaddrinfo)
    assert backend.connect_tcp("huggingface.co", 443, local_address="0.0.0.0") == "stream"
    assert lookups == [("huggingface.co.", socket.AF_INET)] * 2 and sleeps == [DNS_RETRY_DELAYS[0]]
    assert [c[0] for c in inner.calls] == ["3.169.137.5", "3.169.137.19"]   # 重複位址只連一次，逐一試


def test_ipv4_only_connection_raises_last_connect_error():
    inner = _Inner([httpcore.ConnectError("a"), httpcore.ConnectError("b")])
    backend = ResilientDNSBackend(inner, sleep=lambda s: None, getaddrinfo=lambda *a: _addr("192.0.2.1", "192.0.2.2"))
    with pytest.raises(httpcore.ConnectError, match="b"):
        backend.connect_tcp("huggingface.co", 443, local_address="0.0.0.0")
