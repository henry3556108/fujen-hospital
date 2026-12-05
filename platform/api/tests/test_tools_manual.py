"""/api/tools/manual：首頁「使用手冊」頁的下載清單。需登入；只提供 manual.json 列出的檔案；admin 專用項目只給 Admin。"""
import json

from app.permissions import AccountType


def _folder(tmp_path, monkeypatch, items, files=None):
    folder = tmp_path / "manual"
    folder.mkdir()
    for name, data in (files or {}).items():
        (folder / name).write_bytes(data)
    (folder / "manual.json").write_text(json.dumps({"version": "20261206", "items": items}), encoding="utf-8")
    monkeypatch.setenv("MANUAL_DIR", str(folder))
    return folder


ITEMS = [
    {"id": "upper", "title": "操作手冊上冊", "filename": "upper.pdf", "group": "操作手冊"},
    {"id": "launcher-win", "title": "Windows 啟動程式", "filename": "win.zip"},
    {"id": "ops", "title": "部署說明", "filename": "ops.md", "audience": "admin"},
]
FILES = {"upper.pdf": b"%PDF-1.7 x", "win.zip": b"PK\x05\x06" + b"\0" * 18, "ops.md": "# 部署".encode()}


def test_user_sees_and_downloads_public_items(client, add_user, tmp_path, monkeypatch):
    _folder(tmp_path, monkeypatch, ITEMS, FILES)
    _, h = add_user("someone")
    info = client.get("/api/tools/manual", headers=h).json()
    assert info["available"] is True and info["version"] == "20261206"
    assert [i["id"] for i in info["items"]] == ["upper", "launcher-win"]
    assert info["items"][0] == {"id": "upper", "title": "操作手冊上冊", "description": "", "group": "操作手冊",
                                "filename": "upper.pdf", "size": len(FILES["upper.pdf"]), "audience": "all"}
    r = client.get("/api/tools/manual/upper/download", headers=h)
    assert r.status_code == 200 and r.content == FILES["upper.pdf"]
    assert r.headers["content-type"] == "application/pdf"
    assert client.get("/api/tools/manual/ops/download", headers=h).status_code == 404


def test_admin_sees_admin_items(client, add_user, tmp_path, monkeypatch):
    _folder(tmp_path, monkeypatch, ITEMS, FILES)
    _, h = add_user("boss", AccountType.ADMIN)
    assert [i["id"] for i in client.get("/api/tools/manual", headers=h).json()["items"]] == ["upper", "launcher-win", "ops"]
    r = client.get("/api/tools/manual/ops/download", headers=h)
    assert r.status_code == 200 and r.content == FILES["ops.md"]


def test_requires_login(client, tmp_path, monkeypatch):
    _folder(tmp_path, monkeypatch, ITEMS, FILES)
    assert client.get("/api/tools/manual").status_code == 401
    assert client.get("/api/tools/manual/upper/download").status_code == 401


def test_missing_folder_is_safe_default(client, add_user, tmp_path, monkeypatch):
    monkeypatch.setenv("MANUAL_DIR", str(tmp_path / "missing"))
    _, h = add_user("someone")
    assert client.get("/api/tools/manual", headers=h).json() == {"available": False, "items": []}
    assert client.get("/api/tools/manual/upper/download", headers=h).status_code == 404


def test_only_listed_plain_files_inside_folder(client, add_user, tmp_path, monkeypatch):
    (tmp_path / "secret.pdf").write_bytes(b"secret")
    folder = _folder(tmp_path, monkeypatch, [
        {"id": "escape", "filename": "../secret.pdf"},
        {"id": "link", "filename": "link.pdf"},
        {"id": "script", "filename": "run.sh"},
        {"id": "Bad_ID", "filename": "upper.pdf"},
        {"id": "gone", "filename": "missing.pdf"},
    ], {"upper.pdf": b"%PDF", "run.sh": b"#!/bin/sh"})
    (folder / "link.pdf").symlink_to(tmp_path / "secret.pdf")
    _, h = add_user("someone")
    assert client.get("/api/tools/manual", headers=h).json()["items"] == []
    for item in ("escape", "link", "script", "Bad_ID", "gone", "manual"):
        assert client.get(f"/api/tools/manual/{item}/download", headers=h).status_code == 404
