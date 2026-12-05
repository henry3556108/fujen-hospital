"""/api/tools/importer：下載批次匯入程式（platform/tools/importer）。

API 映像建置時把匯入程式打包成 zip（安裝檔、相依套件、README），放在 IMPORTER_DIST_DIR（映像內 /app/importer-dist），
並寫一份 importer.json（版本、檔名、大小、SHA-256）。登入的使用者都可以下載；沒有打包檔的環境回 available=false。

/api/tools/ca-cert：院內 CA 憑證（公開檔案，不需登入）。批次匯入程式（SSL_CERT_FILE）、curl、grpcurl 連平台時
要信任這張 CA。檔案由部署時的 ConfigMap ai-platform-ca 掛在 PLATFORM_CA_CERT_FILE（預設 /etc/ai-platform/ca/ca.crt）；
沒有掛的環境回 available=false。只回檔案裡的 CERTIFICATE 區塊；檔案裡若出現私鑰，整個檔案都不提供。

/api/tools/manual：首頁「使用手冊」頁的下載清單（完整操作手冊 PDF、院內電腦啟動程式等）。需登入；
檔案放在 MANUAL_DIR（預設 /data/objects/manual，api-objects PVC 上；由管理者以 kubectl cp 放入），由 manual.json 列出可下載的檔案；
沒列在 manual.json 的檔案一律不提供。項目標 audience: "admin" 者只列給、只讓 Admin 帳號下載。
"""
import hashlib
import json
import logging
import os
import re
import ssl
from pathlib import Path

from fastapi import APIRouter, Depends, HTTPException, Response
from fastapi.responses import FileResponse

from app.deps import current_user
from app.models import User

router = APIRouter(prefix="/api/tools", tags=["tools"])
log = logging.getLogger(__name__)

MANIFEST = "importer.json"


def dist_dir() -> Path:
    return Path(os.environ.get("IMPORTER_DIST_DIR", "/app/importer-dist"))


def _manifest() -> dict | None:
    folder = dist_dir()
    try:
        data = json.loads((folder / MANIFEST).read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    name = str(data.get("filename", ""))
    if not name or "/" in name or "\\" in name or not (folder / name).is_file():
        return None
    return data


@router.get("/importer")
def importer_info(user: User = Depends(current_user)) -> dict:
    data = _manifest()
    if data is None:
        return {"available": False}
    readme = dist_dir() / "README.md"
    return {"available": True, "version": data.get("version", ""), "filename": data["filename"],
            "size": data.get("size"), "sha256": data.get("sha256", ""),
            "readme": readme.read_text(encoding="utf-8") if readme.is_file() else ""}


@router.get("/importer/download")
def importer_download(user: User = Depends(current_user)) -> FileResponse:
    data = _manifest()
    if data is None:
        raise HTTPException(404, "這個環境沒有附批次匯入程式，請洽系統管理者")
    headers = {"X-Content-SHA256": data["sha256"]} if data.get("sha256") else None
    return FileResponse(dist_dir() / data["filename"], media_type="application/zip",
                        filename=data["filename"], headers=headers)


# ---- 院內 CA 憑證（公開）----

CA_DEFAULT_FILE = "/etc/ai-platform/ca/ca.crt"
CA_MAX_BYTES = 64 * 1024
_PEM_CERT = re.compile(rb"-----BEGIN CERTIFICATE-----\r?\n[A-Za-z0-9+/=\r\n]+?-----END CERTIFICATE-----")


def ca_file() -> Path:
    return Path(os.environ.get("PLATFORM_CA_CERT_FILE", "").strip() or CA_DEFAULT_FILE)


def _fingerprint(der: bytes) -> str:
    """SHA-256 指紋，格式同 openssl x509 -fingerprint -sha256（大寫、冒號分隔）。"""
    digest = hashlib.sha256(der).hexdigest().upper()
    return ":".join(digest[i:i + 2] for i in range(0, len(digest), 2))


def _ca() -> tuple[bytes, dict] | None:
    """讀院內 CA 憑證：回 (只含憑證的 PEM, 說明)。沒有檔案、不是憑證、或混了私鑰時回 None。"""
    path = ca_file()
    try:
        if path.stat().st_size > CA_MAX_BYTES:
            log.warning("院內 CA 憑證檔 %s 太大，不提供下載", path)
            return None
        raw = path.read_bytes()
    except OSError:
        return None
    if b"PRIVATE KEY" in raw:
        log.error("院內 CA 憑證檔 %s 含有私鑰，不提供下載；請只放公開的 CA 憑證", path)
        return None
    blocks = _PEM_CERT.findall(raw)
    if not blocks:
        return None
    certs, info = [], None
    for block in blocks:
        try:
            der = ssl.PEM_cert_to_DER_cert(block.decode("ascii"))
        except (ValueError, UnicodeDecodeError):
            return None
        certs.append(ssl.DER_cert_to_PEM_cert(der))
        if info is None:
            info = _describe(der)
    return "".join(certs).encode("ascii"), {**info, "count": len(certs)}


def _describe(der: bytes) -> dict:
    info = {"sha256": _fingerprint(der), "subject": "", "not_after": None}
    try:
        from cryptography import x509
        cert = x509.load_der_x509_certificate(der)
        info["subject"] = cert.subject.rfc4514_string()
        info["not_after"] = cert.not_valid_after_utc.isoformat()
    except Exception:          # 只是顯示用；解析不到就不顯示
        pass
    return info


@router.get("/ca-cert")
def ca_cert_info() -> dict:
    """公開：院內 CA 憑證的說明（主旨、到期日、SHA-256 指紋）。不需登入（CA 憑證本來就是公開的）。"""
    found = _ca()
    if found is None:
        return {"available": False}
    _, info = found
    return {"available": True, "filename": "ca.crt", **info}


@router.get("/ca-cert/download")
def ca_cert_download() -> Response:
    """公開：下載院內 CA 憑證（ca.crt，PEM）。"""
    found = _ca()
    if found is None:
        raise HTTPException(404, "這個環境沒有設定院內 CA 憑證，請洽系統管理者")
    pem, info = found
    return Response(pem, media_type="application/x-x509-ca-cert",
                    headers={"Content-Disposition": 'attachment; filename="ca.crt"',
                             "X-Certificate-SHA256": info["sha256"],
                             "Cache-Control": "no-cache"})


# ---- 使用手冊下載（需登入）----

MANUAL_DEFAULT_DIR = "/data/objects/manual"
MANUAL_MANIFEST = "manual.json"
_MANUAL_ID = re.compile(r"^[a-z0-9][a-z0-9-]{0,40}$")
_MANUAL_TYPES = {".pdf": "application/pdf", ".zip": "application/zip",
                 ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
                 ".md": "text/markdown; charset=utf-8"}


def manual_dir() -> Path:
    return Path(os.environ.get("MANUAL_DIR", "").strip() or MANUAL_DEFAULT_DIR)


def _manual_items(user: User) -> tuple[str, list[dict]] | None:
    """讀 manual.json：回 (版本, 這個帳號可下載的項目)。檔名只能是資料夾內的一般檔案，不能帶路徑。"""
    folder = manual_dir()
    try:
        data = json.loads((folder / MANUAL_MANIFEST).read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    if not isinstance(data, dict) or not isinstance(data.get("items"), list):
        return None
    is_admin = user.account_type == "admin"
    items = []
    for raw in data["items"]:
        if not isinstance(raw, dict):
            continue
        item_id, name = str(raw.get("id", "")), str(raw.get("filename", ""))
        ext = Path(name).suffix.lower()
        if not _MANUAL_ID.match(item_id) or not name or "/" in name or "\\" in name or name.startswith(".") \
                or ext not in _MANUAL_TYPES:
            continue
        path = folder / name
        if path.is_symlink() or not path.is_file():
            continue
        audience = "admin" if raw.get("audience") == "admin" else "all"
        if audience == "admin" and not is_admin:
            continue
        items.append({"id": item_id, "title": str(raw.get("title", name)), "description": str(raw.get("description", "")),
                      "group": str(raw.get("group", "")), "filename": name, "size": path.stat().st_size,
                      "audience": audience, "_path": path, "_type": _MANUAL_TYPES[ext]})
    return str(data.get("version", "")), items


@router.get("/manual")
def manual_info(user: User = Depends(current_user)) -> dict:
    """登入的使用者：可下載的手冊檔案清單（Admin 另外看得到管理者專用項目）。"""
    found = _manual_items(user)
    if found is None:
        return {"available": False, "items": []}
    version, items = found
    return {"available": True, "version": version,
            "items": [{k: v for k, v in i.items() if not k.startswith("_")} for i in items]}


@router.get("/manual/{item_id}/download")
def manual_download(item_id: str, user: User = Depends(current_user)) -> FileResponse:
    found = _manual_items(user)
    item = next((i for i in (found[1] if found else []) if i["id"] == item_id), None)
    if item is None:
        raise HTTPException(404, "找不到這個檔案，或你的帳號不能下載")
    return FileResponse(item["_path"], media_type=item["_type"], filename=item["filename"])
