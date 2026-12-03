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
