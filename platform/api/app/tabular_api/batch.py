"""CSV 多檔上傳（第一階段）：一次選多個 CSV → 暫存一次（upload_id）→ 依欄名分組 → 每組推斷／預檢／建立資料集。

- 暫存：檔案只送一次，放在物件儲存 projects/<專案>/tabular/staging/<upload_id>/；只有上傳的本人、在同一專案能用，
  TABULAR_STAGING_TTL_HOURS（預設 2 小時）後失效，下一次有人暫存時順便清掉過期的。
- 合併：同一組的檔案欄名必須完全相同（順序可不同，依第一個檔的順序對齊；不同就拒絕）；可加「來源檔名」欄，
  事後查得到每一列來自哪個檔。合併後是一份 UTF-8 CSV，沿用單檔的推斷、預檢、建立流程。
- 單檔 API（file=）完全不變。
"""
import csv
import hashlib
import io
import json
import os
import re
import secrets
from datetime import datetime, timedelta, timezone

from fastapi import HTTPException
from tabular.errors import TabularError
from tabular.validate import read_text

from app.deps import ProjectContext
from app.storage import ObjectStore

MAX_FILES = 20
DEFAULT_MAX_BATCH_MB = 500
DEFAULT_TTL_HOURS = 2
SOURCE_COLUMN = "來源檔名"
_UPLOAD_ID = re.compile(r"^[0-9a-f]{32}$")


def max_batch_bytes(state) -> int:
    """app.state.tabular_max_batch_bytes > 環境變數 TABULAR_MAX_BATCH_MB > 500 MB。"""
    configured = getattr(state, "tabular_max_batch_bytes", None)
    if configured:
        return int(configured)
    return int(float(os.environ.get("TABULAR_MAX_BATCH_MB", DEFAULT_MAX_BATCH_MB)) * 1024 * 1024)


def ttl() -> timedelta:
    return timedelta(hours=float(os.environ.get("TABULAR_STAGING_TTL_HOURS", DEFAULT_TTL_HOURS)))


def staging_root(project_id: int) -> str:
    return f"projects/{project_id}/tabular/staging/"


def _prefix(project_id: int, upload_id: str) -> str:
    return f"{staging_root(project_id)}{upload_id}/"


def _now() -> datetime:
    return datetime.now(timezone.utc)


def check_count(n: int) -> None:
    if n == 0:
        raise HTTPException(422, "請至少選擇一個 CSV 檔案")
    if n > MAX_FILES:
        raise HTTPException(413, f"一次最多 {MAX_FILES} 個檔案（這次選了 {n} 個），請分批上傳")


def check_total(total: int, limit: int) -> None:
    if total > limit:
        raise HTTPException(413, f"檔案合計超過上限 {limit / 1024 / 1024:g} MB，請分批上傳")


def header_of(raw: bytes) -> tuple[list[str], str]:
    """（欄名, 編碼）；讀不出來時丟 TabularError。與推斷／驗證用同一套編碼判斷（UTF-8，失敗再 Big5）。"""
    text, encoding = read_text(io.BytesIO(raw))
    first = next(_rows(text), None)
    if first is None:
        raise TabularError("檔案是空的，沒有任何欄位或資料", code="empty_file")
    return [h.strip() for h in first], encoding


def _rows(text: str):
    """逐列讀（略過空白列），不把整份檔案拆成清單：大檔合併時記憶體才不會翻好幾倍。"""
    return (row for row in csv.reader(io.StringIO(text)) if any(cell.strip() for cell in row))


def group_files(files: list[dict]) -> list[dict]:
    """依欄名（不分順序）分組；讀不出欄名的檔案各自一組（帶 error）。欄名接近但不同的組互相提示，不自動合併。"""
    groups: list[dict] = []
    by_key: dict[frozenset, dict] = {}
    for f in files:
        if f.get("error") or not f.get("columns"):
            groups.append({"files": [f["index"]], "columns": [], "error": f.get("error")})
            continue
        key = frozenset(f["columns"])
        if len(key) != len(f["columns"]):          # 欄名重複的檔案不併組，推斷時會列出原因
            groups.append({"files": [f["index"]], "columns": f["columns"]})
            continue
        if key not in by_key:
            by_key[key] = {"files": [], "columns": f["columns"]}
            groups.append(by_key[key])
        by_key[key]["files"].append(f["index"])
    for i, g in enumerate(groups):
        g["similar"] = []
        if not g["columns"]:
            continue
        mine = set(g["columns"])
        for j, other in enumerate(groups):
            if i == j or not other["columns"]:
                continue
            theirs = set(other["columns"])
            diff = mine ^ theirs
            if 0 < len(diff) <= 2 and len(mine & theirs) * 2 >= max(len(mine), len(theirs)):
                g["similar"].append({"group": j, "missing": sorted(theirs - mine), "extra": sorted(mine - theirs)})
    return groups


def _meta_key(project_id: int, upload_id: str) -> str:
    return _prefix(project_id, upload_id) + "meta.json"


def cleanup_expired(store: ObjectStore, project_id: int) -> int:
    """刪掉這個專案過期的暫存；壞掉的 meta 也當過期。回傳刪掉幾批。"""
    root = staging_root(project_id)
    batches: dict[str, list[str]] = {}
    for key in store.list(root):
        batches.setdefault(key[len(root):].split("/", 1)[0], []).append(key)
    removed = 0
    for upload_id, keys in batches.items():
        meta_key = _meta_key(project_id, upload_id)
        try:
            created = datetime.fromisoformat(json.loads(store.get(meta_key))["created_at"])
            expired = _now() - created > ttl()
        except Exception:
            expired = True
        if expired:
            for key in keys:
                store.delete(key)
            removed += 1
    return removed


def stage(ctx: ProjectContext, store: ObjectStore, items: list[tuple[str, bytes]]) -> dict:
    """暫存一批 CSV，回傳 upload_id、每個檔的欄名／編碼／SHA-256，以及依欄名的分組建議。"""
    project_id = ctx.project.id
    cleanup_expired(store, project_id)
    upload_id = secrets.token_hex(16)
    prefix = _prefix(project_id, upload_id)
    files = []
    for i, (filename, raw) in enumerate(items):
        entry = {"index": i, "filename": filename, "size": len(raw), "sha256": hashlib.sha256(raw).hexdigest()}
        try:
            entry["columns"], entry["encoding"] = header_of(raw)
        except TabularError as exc:
            entry["columns"], entry["encoding"], entry["error"] = [], "", exc.message
        store.put(f"{prefix}{i}.csv", raw)
        files.append(entry)
    created = _now()
    meta = {"owner": ctx.user.username, "project_id": project_id, "created_at": created.isoformat(), "files": files}
    store.put(_meta_key(project_id, upload_id), json.dumps(meta, ensure_ascii=False).encode("utf-8"))
    return {"upload_id": upload_id, "expires_at": (created + ttl()).isoformat(), "files": files,
            "groups": group_files(files)}


def _parse_indices(text: str | None, count: int) -> list[int]:
    try:
        indices = json.loads(text) if text else list(range(count))
    except json.JSONDecodeError:
        indices = None
    if not isinstance(indices, list) or not indices or not all(isinstance(i, int) for i in indices):
        raise HTTPException(422, "files 必須是檔案序號的 JSON 陣列，例如 [0, 1]")
    if len(set(indices)) != len(indices) or any(i < 0 or i >= count for i in indices):
        raise HTTPException(422, "檔案序號不正確")
    return indices


def load(ctx: ProjectContext, store: ObjectStore, upload_id: str, indices_text: str | None) -> list[dict]:
    """取回暫存的檔案（本人、本專案、未過期）；回傳 [{filename, sha256, raw}]，順序依 indices。"""
    meta = _meta(ctx, store, upload_id)
    project_id = ctx.project.id
    files = meta["files"]
    out = []
    for i in _parse_indices(indices_text, len(files)):
        f = files[i]
        if f.get("error"):
            raise TabularError(f"{f['filename']}：{f['error']}", code="bad_file")
        out.append({"index": i, "filename": f["filename"], "sha256": f["sha256"],
                    "raw": store.get(f"{_prefix(project_id, upload_id)}{i}.csv")})
    return out


def staged_size(ctx: ProjectContext, store: ObjectStore, upload_id: str, indices_text: str | None) -> int:
    """這組暫存檔的大小合計（只讀說明檔）；權限與 load 相同，不符時回 0，交給 load 回錯誤。"""
    try:
        files = _meta(ctx, store, upload_id)["files"]
        return sum(int(files[i].get("size", 0)) for i in _parse_indices(indices_text, len(files)))
    except (HTTPException, TabularError):
        return 0


def _meta(ctx: ProjectContext, store: ObjectStore, upload_id: str) -> dict:
    if not _UPLOAD_ID.match(upload_id or ""):
        raise HTTPException(404, "找不到這批上傳的檔案，請重新選擇檔案")
    project_id = ctx.project.id
    try:
        meta = json.loads(store.get(_meta_key(project_id, upload_id)))
    except Exception:
        raise HTTPException(404, "找不到這批上傳的檔案，請重新選擇檔案") from None
    if meta.get("owner") != ctx.user.username or meta.get("project_id") != project_id:
        raise HTTPException(404, "找不到這批上傳的檔案，請重新選擇檔案")
    if _now() - datetime.fromisoformat(meta["created_at"]) > ttl():
        raise HTTPException(410, "這批上傳的檔案已逾時，請重新選擇檔案")
    return meta


def source_column_name(columns: list[str]) -> str:
    name, n = SOURCE_COLUMN, 2
    while name in columns:
        name, n = f"{SOURCE_COLUMN}_{n}", n + 1
    return name


def combine(files: list[dict], add_source: bool, with_parts: bool = False) -> dict:
    """把同一組的檔案合併成一份 UTF-8 CSV。欄名須與第一個檔完全相同（順序可不同）。

    回傳 {raw, parts: [{filename, raw}], columns, source_column, encodings}；parts 是各檔對齊後的 CSV（逐檔預檢用，
    with_parts=False 時是空清單，省記憶體）。
    先只讀每個檔的標題列比對，再逐檔逐列寫出，不同時保留所有列。
    """
    headers, encodings = [], {}
    for f in files:
        header, encoding = header_of(f["raw"])
        headers.append(header)
        encodings[f["filename"]] = encoding
    columns = headers[0]
    for f, header in zip(files[1:], headers[1:]):
        if set(header) != set(columns) or len(header) != len(columns):
            missing = [c for c in columns if c not in header]
            extra = [c for c in header if c not in columns]
            parts = ([f"少了 {'、'.join(missing)}"] if missing else []) + ([f"多了 {'、'.join(extra)}"] if extra else [])
            raise TabularError(
                f"「{f['filename']}」的欄位與「{files[0]['filename']}」不同（{'；'.join(parts) or '欄名重複'}），"
                "不能合併成一個資料集，請改成分別建立",
                code="header_mismatch", detail={"filename": f["filename"], "missing": missing, "extra": extra})
    source = source_column_name(columns) if add_source else None
    out_header = columns + ([source] if source else [])
    merged = io.StringIO()
    merged_writer = csv.writer(merged, lineterminator="\n")
    merged_writer.writerow(out_header)
    parts = []
    for f, header in zip(files, headers):
        order = [header.index(c) for c in columns]
        part = io.StringIO() if with_parts else None
        part_writer = csv.writer(part, lineterminator="\n") if part is not None else None
        if part_writer is not None:
            part_writer.writerow(out_header)
        text, _ = read_text(io.BytesIO(f["raw"]))
        rows = _rows(text)
        next(rows, None)  # 標題列
        for row in rows:
            # 欄位數不符的列原樣保留（多一格來源檔名也仍然不符），驗證時照常拒絕並列出原因
            aligned = [row[k] for k in order] if len(row) == len(header) else list(row)
            if source:
                aligned.append(f["filename"])
            merged_writer.writerow(aligned)
            if part_writer is not None:
                part_writer.writerow(aligned)
        del text, rows
        if part is not None:
            parts.append({"filename": f["filename"], "raw": part.getvalue().encode("utf-8")})
            part.close()
    raw = merged.getvalue().encode("utf-8")
    merged.close()
    return {"raw": raw, "parts": parts, "columns": out_header, "source_column": source, "encodings": encodings}


def duplicates_across(parts: list[dict], column: str) -> dict:
    """識別欄在不同檔案中重複出現的值（只提醒，不刪）。"""
    seen: dict[str, set[str]] = {}
    for p in parts:
        rows = _rows(p["raw"].decode("utf-8"))
        first = next(rows, None)
        if first is None or column not in first:
            continue
        k = first.index(column)
        for row in rows:
            if len(row) > k and row[k].strip():
                seen.setdefault(row[k].strip(), set()).add(p["filename"])
    dup = {v: sorted(fs) for v, fs in seen.items() if len(fs) > 1}
    return {"column": column, "count": len(dup),
            "examples": [{"value": v, "files": fs} for v, fs in list(dup.items())[:5]]}
