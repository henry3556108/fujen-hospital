"""/api/tools/importer：下載批次匯入程式（platform/tools/importer）。

API 映像建置時把匯入程式打包成 zip（安裝檔、相依套件、README），放在 IMPORTER_DIST_DIR（映像內 /app/importer-dist），
並寫一份 importer.json（版本、檔名、大小、SHA-256）。登入的使用者都可以下載；沒有打包檔的環境回 available=false。
"""
import json
import os
from pathlib import Path

from fastapi import APIRouter, Depends, HTTPException
from fastapi.responses import FileResponse

from app.deps import current_user
from app.models import User

router = APIRouter(prefix="/api/tools", tags=["tools"])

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
