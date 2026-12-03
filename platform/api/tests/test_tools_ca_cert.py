"""/api/tools/ca-cert：院內 CA 憑證公開下載（不需登入），附 SHA-256 指紋；只回憑證，混了私鑰就不提供。"""
import datetime
import hashlib

import pytest
from cryptography import x509
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.x509.oid import NameOID


def _ca_pem() -> tuple[bytes, bytes, str]:
    key = ec.generate_private_key(ec.SECP256R1())
    name = x509.Name([x509.NameAttribute(NameOID.ORGANIZATION_NAME, "Test Org"),
                      x509.NameAttribute(NameOID.COMMON_NAME, "Test Internal CA")])
    now = datetime.datetime.now(datetime.timezone.utc)
    cert = (x509.CertificateBuilder().subject_name(name).issuer_name(name).public_key(key.public_key())
            .serial_number(1).not_valid_before(now).not_valid_after(now + datetime.timedelta(days=365))
            .add_extension(x509.BasicConstraints(ca=True, path_length=None), critical=True)
            .sign(key, hashes.SHA256()))
    pem = cert.public_bytes(serialization.Encoding.PEM)
    key_pem = key.private_bytes(serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8,
                                serialization.NoEncryption())
    digest = hashlib.sha256(cert.public_bytes(serialization.Encoding.DER)).hexdigest().upper()
    return pem, key_pem, ":".join(digest[i:i + 2] for i in range(0, 64, 2))


@pytest.fixture
def ca(tmp_path, monkeypatch):
    pem, key_pem, fp = _ca_pem()
    path = tmp_path / "ca.crt"
    monkeypatch.setenv("PLATFORM_CA_CERT_FILE", str(path))
    return path, pem, key_pem, fp


def test_info_and_download_without_login(client, ca):
    path, pem, _, fp = ca
    path.write_bytes("# 院內 CA\n".encode() + pem)          # 檔案裡其他文字不會被送出
    info = client.get("/api/tools/ca-cert").json()
    assert info["available"] is True and info["filename"] == "ca.crt" and info["count"] == 1
    assert info["sha256"] == fp
    assert "CN=Test Internal CA" in info["subject"] and info["not_after"]
    r = client.get("/api/tools/ca-cert/download")
    assert r.status_code == 200
    assert r.content == pem
    assert r.headers["content-type"].startswith("application/x-x509-ca-cert")
    assert 'filename="ca.crt"' in r.headers["content-disposition"]
    assert r.headers["x-certificate-sha256"] == fp


def test_missing_file_is_safe_default(client, ca):
    assert client.get("/api/tools/ca-cert").json() == {"available": False}
    r = client.get("/api/tools/ca-cert/download")
    assert r.status_code == 404 and "沒有設定院內 CA 憑證" in r.json()["detail"]


def test_default_path_when_env_unset(client, monkeypatch):
    monkeypatch.delenv("PLATFORM_CA_CERT_FILE", raising=False)
    from app.routers import tools
    assert str(tools.ca_file()) == "/etc/ai-platform/ca/ca.crt"
    assert client.get("/api/tools/ca-cert").json() == {"available": False}


def test_never_serves_private_key(client, ca):
    path, pem, key_pem, _ = ca
    path.write_bytes(pem + key_pem)
    assert client.get("/api/tools/ca-cert").json() == {"available": False}
    r = client.get("/api/tools/ca-cert/download")
    assert r.status_code == 404 and b"PRIVATE" not in r.content


def test_not_a_certificate(client, ca):
    path, *_ = ca
    path.write_bytes(b"hello")
    assert client.get("/api/tools/ca-cert").json() == {"available": False}
    path.write_bytes(b"-----BEGIN CERTIFICATE-----\nnot base64 !!\n-----END CERTIFICATE-----\n")
    assert client.get("/api/tools/ca-cert/download").status_code == 404


def test_chain_with_two_certificates(client, ca):
    path, pem, _, fp = ca
    other, _, _ = _ca_pem()
    path.write_bytes(pem + other)
    info = client.get("/api/tools/ca-cert").json()
    assert info["count"] == 2 and info["sha256"] == fp      # 指紋是第一張
    assert client.get("/api/tools/ca-cert/download").content == pem + other
