"""結構式資料的業務邏輯：上傳驗證、資料集存取、DataFrame 載入快取、Target／Feature 設定、前處理範本（Recipe）。"""
import hashlib
import io
import json
import os
from collections import OrderedDict
from contextlib import contextmanager
from threading import BoundedSemaphore, Lock

import pandas as pd
from fastapi import HTTPException
from sqlalchemy import delete, func, select
from tabular.errors import TabularError
from tabular.infer import infer_schema
from tabular.modeling_config import TargetFeatureConfig
from tabular.explore import column_info
from tabular.preprocess import REGISTRY, apply_pipeline, validate_steps
from tabular.schema import Schema
from tabular.validate import load_clean_csv, validate_and_load, validate_csv
from tabular.window import WindowSpec, aggregate

from app.audit import AuditCategory, record
from app.deps import ProjectContext
from app.storage import ObjectStore
from app.models import utcnow
from app.tabular_api.models import TabularColumnView, TabularDataset, TabularRecipe, TabularTargetFeature

DEFAULT_MAX_UPLOAD_MB = 200
# 大檔（推斷、預檢、建立）同一時間只處理一個：200 MB 的檔案處理時尖峰約 2.5 GB，API 記憶體上限 4 GB，
# 兩個同時跑會被系統強制重啟。小檔不排隊。
HEAVY_BYTES = 20 * 1024 * 1024
HEAVY_WAIT_SECONDS = float(os.environ.get("TABULAR_HEAVY_WAIT_SECONDS", "240"))
_heavy = BoundedSemaphore(1)


def max_upload_bytes(state) -> int:
    """app.state.tabular_max_upload_bytes > 環境變數 TABULAR_MAX_UPLOAD_MB > 200 MB。"""
    configured = getattr(state, "tabular_max_upload_bytes", None)
    if configured:
        return int(configured)
    return int(float(os.environ.get("TABULAR_MAX_UPLOAD_MB", DEFAULT_MAX_UPLOAD_MB)) * 1024 * 1024)


@contextmanager
def heavy_slot(size: int):
    """size 超過 HEAVY_BYTES 時排隊（一次一個）；等太久回 503 請使用者稍後再試。"""
    if size <= HEAVY_BYTES:
        yield
        return
    if not _heavy.acquire(timeout=HEAVY_WAIT_SECONDS):
        raise HTTPException(503, "目前有其他大型 CSV 正在處理，請過幾分鐘再試一次")
    try:
        yield
    finally:
        _heavy.release()


def too_large(limit: int) -> HTTPException:
    return HTTPException(413, f"檔案超過上限 {limit / 1024 / 1024:g} MB，請分批上傳")


def dataset_prefix(project_id: int, dataset_id: int) -> str:
    return f"projects/{project_id}/tabular/{dataset_id}/"


def dataset_out(ds: TabularDataset) -> dict:
    return {
        "id": ds.id, "project_id": ds.project_id, "name": ds.name, "original_filename": ds.original_filename,
        "object_key": ds.object_key, "original_key": ds.original_key, "schema": ds.schema,
        "total_rows": ds.total_rows, "valid_rows": ds.valid_rows, "rejected_rows": ds.rejected_rows,
        "created_by": ds.created_by, "created_at": ds.created_at.isoformat(), "sources": ds.sources or [],
    }


def _row_counts(report: dict) -> dict:
    return {"total_rows": report["total_rows"], "valid_rows": report["valid_rows"],
            "rejected_rows": report["rejected_row_count"]}


def infer(raw: bytes, missing_values: str | None) -> dict:
    """missing_values：JSON 文字陣列；省略時用預設的缺值寫法。"""
    tokens = None
    if missing_values is not None:
        try:
            tokens = json.loads(missing_values)
        except json.JSONDecodeError:
            raise TabularError('缺值寫法必須是 JSON 文字陣列，例如 ["NA", "-"]', code="invalid_missing_values") from None
    return infer_schema(io.BytesIO(raw), tokens)


def check(raw: bytes, schema_text: str) -> dict:
    return validate_csv(io.BytesIO(raw), Schema.from_json(schema_text))


def create_dataset(ctx: ProjectContext, store: ObjectStore, *, raw: bytes, schema_text: str, name: str,
                   filename: str, source_ip: str | None, sources: list[dict] | None = None,
                   originals: list[tuple[str, bytes]] | None = None,
                   warnings: list[dict] | None = None) -> tuple[TabularDataset, dict]:
    """sources：來源檔 [{filename, sha256}]（省略＝單檔，以 raw 計算）；originals：多檔合併時各來源檔原檔，
    另存在 sources/ 底下（original.csv 是合併後的檔）；warnings：合併前各檔的提醒（例如 Big5 編碼）。"""
    schema = Schema.from_json(schema_text)
    report, frame = validate_and_load(io.BytesIO(raw), schema)
    if warnings:
        report["warnings"] = [*warnings, *report["warnings"]]
    if sources is None:
        sources = [{"filename": filename, "sha256": hashlib.sha256(raw).hexdigest()}]
    session, project_id = ctx.session, ctx.project.id

    failure = None
    if report["errors"]:
        first = report["errors"][0]
        failure = TabularError(first["message"], code=first["code"], detail={"report": report})
    elif report["valid_rows"] == 0:
        failure = TabularError("沒有任何一列通過驗證，未建立資料集", code="no_valid_rows", detail={"report": report})
    if failure is not None:
        record(session, actor=ctx.user.username, category=AuditCategory.DATASET, action="tabular_upload",
               target=f"project:{project_id}", result="rejected", source_ip=source_ip,
               detail={"project_id": project_id, "name": name, "code": failure.code, "sources": sources,
                       **_row_counts(report)})
        session.commit()
        raise failure

    ds = TabularDataset(project_id=project_id, name=name, original_filename=filename[:256], object_key="",
                        original_key="", schema=schema.to_dict(), created_by=ctx.user.username,
                        sources=sources, **_row_counts(report))
    session.add(ds)
    session.flush()  # 取得 id；同名在此觸發 IntegrityError（409），尚未寫任何物件
    prefix = dataset_prefix(project_id, ds.id)
    ds.object_key, ds.original_key = prefix + "clean.csv", prefix + "original.csv"
    try:
        store.put(ds.original_key, raw)
        for i, (_, data) in enumerate(originals or []):
            store.put(f"{prefix}sources/{i}.csv", data)
        store.put(ds.object_key, frame.to_csv(index=False, lineterminator="\n").encode("utf-8"))
        store.put(prefix + "report.json", json.dumps(report, ensure_ascii=False).encode("utf-8"))
        record(session, actor=ctx.user.username, category=AuditCategory.DATASET, action="tabular_upload",
               target=f"tabular_dataset:{ds.id}", source_ip=source_ip,
               detail={"project_id": project_id, "name": name, "sources": sources, **_row_counts(report)})
        session.commit()
    except Exception:
        session.rollback()
        _delete_objects(store, prefix)
        raise
    return ds, report


def _delete_objects(store: ObjectStore, prefix: str) -> None:
    for key in store.list(prefix):
        store.delete(key)


def list_datasets(ctx: ProjectContext) -> list[TabularDataset]:
    return list(ctx.session.scalars(
        select(TabularDataset).where(TabularDataset.project_id == ctx.project.id).order_by(TabularDataset.id)))


def get_dataset(ctx: ProjectContext, dataset_id: int) -> TabularDataset:
    ds = ctx.session.get(TabularDataset, dataset_id)
    if ds is None or ds.project_id != ctx.project.id:
        raise HTTPException(404, f"找不到資料集 {dataset_id}")
    return ds


def get_report(store: ObjectStore, ds: TabularDataset) -> dict:
    return json.loads(store.get(dataset_prefix(ds.project_id, ds.id) + "report.json"))


def delete_dataset(ctx: ProjectContext, store: ObjectStore, frames: "FrameCache", ds: TabularDataset,
                   source_ip: str | None) -> None:
    session = ctx.session
    session.execute(delete(TabularTargetFeature).where(TabularTargetFeature.dataset_id == ds.id))
    session.execute(delete(TabularColumnView).where(TabularColumnView.dataset_id == ds.id))
    session.delete(ds)
    record(session, actor=ctx.user.username, category=AuditCategory.DATASET, action="tabular_delete",
           target=f"tabular_dataset:{ds.id}", source_ip=source_ip,
           detail={"project_id": ds.project_id, "name": ds.name, "total_rows": ds.total_rows,
                   "valid_rows": ds.valid_rows, "rejected_rows": ds.rejected_rows})
    session.commit()
    frames.evict(ds.object_key)
    _delete_objects(store, dataset_prefix(ds.project_id, ds.id))


def save_target_feature(ctx: ProjectContext, frames: "FrameCache", ds: TabularDataset, data: dict,
                        source_ip: str | None) -> TabularTargetFeature:
    """正規化設定、套用前處理步驟後確認 target／features 都存在，再覆寫這個資料集的設定。"""
    config = TargetFeatureConfig.from_dict(data)
    config.validate_against(apply_pipeline(frames.load(ds), config.steps).columns)
    session = ctx.session
    row = session.scalar(select(TabularTargetFeature).where(TabularTargetFeature.dataset_id == ds.id))
    if row is None:
        row = TabularTargetFeature(dataset_id=ds.id, config={}, updated_by="")
        session.add(row)
    row.config, row.updated_by = config.to_dict(), ctx.user.username
    # 設定和上次相同時 onupdate 不會觸發；每次按「儲存」都算一次儲存（也寫了稽核），「最後儲存」時間要跟著更新
    row.updated_at = utcnow()
    record(session, actor=ctx.user.username, category=AuditCategory.TRAINING, action="target_feature_save",
           target=f"tabular_dataset:{ds.id}", source_ip=source_ip,
           detail={"project_id": ds.project_id, "target": config.target, "features": config.features,
                   "steps": [s["id"] for s in config.steps], "total_rows": ds.total_rows,
                   "valid_rows": ds.valid_rows, "rejected_rows": ds.rejected_rows})
    session.commit()
    return row


def get_target_feature(ctx: ProjectContext, ds: TabularDataset) -> TabularTargetFeature:
    row = ctx.session.scalar(select(TabularTargetFeature).where(TabularTargetFeature.dataset_id == ds.id))
    if row is None:
        raise HTTPException(404, f"資料集 {ds.id} 尚未設定 Target 與 Feature")
    return row


def target_feature_out(row: TabularTargetFeature) -> dict:
    return {"dataset_id": row.dataset_id, "config": row.config, "updated_by": row.updated_by,
            "updated_at": row.updated_at.isoformat()}


class FrameCache:
    """以資料集結構定義重新載入乾淨檔（型別與上傳時一致）。資料集不可修改，所以以 object_key 為鍵快取。"""

    def __init__(self, store: ObjectStore, size: int = 8):
        self.store, self.size = store, size
        self._items: OrderedDict[str, pd.DataFrame] = OrderedDict()
        self._lock = Lock()

    def load(self, ds: TabularDataset) -> pd.DataFrame:
        with self._lock:
            if ds.object_key in self._items:
                self._items.move_to_end(ds.object_key)
                return self._items[ds.object_key]
        frame = load_clean_csv(io.BytesIO(self.store.get(ds.object_key)), Schema.from_dict(ds.schema))
        with self._lock:
            self._items[ds.object_key] = frame
            while len(self._items) > self.size:
                self._items.popitem(last=False)
        return frame

    def evict(self, key: str) -> None:
        with self._lock:
            self._items.pop(key, None)

    def evict_prefix(self, prefix: str) -> None:
        with self._lock:
            for key in [k for k in self._items if k.startswith(prefix)]:
                del self._items[key]


def frame_cache(state) -> FrameCache:
    """每個 app 一份快取；換了 store（測試）就重建。"""
    cache = getattr(state, "tabular_frames", None)
    if cache is None or cache.store is not state.store:
        cache = state.tabular_frames = FrameCache(state.store)
    return cache


# ------------------------------------------------------------------ 欄位顯示設定（TC-B04-02）

def _column_view_row(ctx: ProjectContext, ds: TabularDataset) -> TabularColumnView | None:
    return ctx.session.scalar(select(TabularColumnView).where(TabularColumnView.dataset_id == ds.id,
                                                              TabularColumnView.username == ctx.user.username))


def get_column_view(ctx: ProjectContext, ds: TabularDataset) -> dict:
    row = _column_view_row(ctx, ds)
    return {"hidden": list(row.hidden) if row else [], "saved": row is not None}


def save_column_view(ctx: ProjectContext, frames: "FrameCache", ds: TabularDataset, hidden: list[str]) -> dict:
    """覆寫目前使用者在這個資料集的隱藏欄位。個人檢視偏好，不改變資料，不寫稽核。"""
    if len(set(hidden)) != len(hidden):
        raise HTTPException(422, "隱藏欄位有重複的名稱")
    columns = set(frames.load(ds).columns)
    unknown = [c for c in hidden if c not in columns]
    if unknown:
        raise HTTPException(422, f"資料集沒有這些欄位：{'、'.join(unknown)}")
    row = _column_view_row(ctx, ds)
    if row is None:
        row = TabularColumnView(dataset_id=ds.id, username=ctx.user.username, hidden=[])
        ctx.session.add(row)
    row.hidden = list(hidden)
    ctx.session.commit()
    return {"hidden": list(row.hidden), "saved": True}


# ------------------------------------------------------------------ 前處理範本（Recipe）

RECIPE_NAME_MAX = 128


def required_columns(df: pd.DataFrame, steps: list[dict]) -> list[str]:
    """步驟用到、而且是資料本來就有的欄位（依步驟順序、不重複）。前面步驟產生的欄位（例如 One-Hot 的新欄位、
    重新命名後的名稱）不算，因為套用時會由前面的步驟產生。順便在這份資料上實際套用一次，失敗就丟 TabularError。"""
    original = set(df.columns)
    produced: set[str] = set()
    needed: list[str] = []
    out = df
    for spec in validate_steps(steps):
        refs = list(spec.get("columns") or [])
        if spec["id"] == "rename_columns":
            refs += list((spec.get("params") or {}).get("mapping") or {})
        for c in refs:
            if c not in produced and c in original and c not in needed:
                needed.append(c)
        before = set(out.columns)
        out = apply_pipeline(out, [spec])
        produced |= set(out.columns) - before
    return needed


def recipe_out(row: TabularRecipe, *, versions: int | None = None) -> dict:
    out = {"id": row.id, "name": row.name, "version": row.version, "description": row.description,
           "steps": row.steps, "step_names": [REGISTRY[s["id"]].name_zh if s["id"] in REGISTRY else s["id"]
                                              for s in row.steps],
           "required_columns": row.required_columns, "source_dataset_id": row.source_dataset_id,
           "source_dataset_name": row.source_dataset_name, "created_by": row.created_by,
           "created_at": row.created_at.isoformat()}
    if versions is not None:
        out["versions"] = versions
    return out


def list_recipes(ctx: ProjectContext) -> list[dict]:
    """每個範本名稱一列：最新版本的內容與版本數。"""
    rows = ctx.session.scalars(select(TabularRecipe).where(TabularRecipe.project_id == ctx.project.id)
                               .order_by(TabularRecipe.name, TabularRecipe.version)).all()
    latest: dict[str, TabularRecipe] = {}
    counts: dict[str, int] = {}
    for row in rows:
        latest[row.name] = row
        counts[row.name] = counts.get(row.name, 0) + 1
    return [recipe_out(row, versions=counts[name]) for name, row in sorted(latest.items())]


def recipe_versions(ctx: ProjectContext, name: str) -> list[dict]:
    rows = ctx.session.scalars(select(TabularRecipe).where(TabularRecipe.project_id == ctx.project.id,
                                                           TabularRecipe.name == name)
                               .order_by(TabularRecipe.version.desc())).all()
    if not rows:
        raise HTTPException(404, f"找不到前處理範本「{name}」")
    return [recipe_out(row) for row in rows]


def get_recipe(ctx: ProjectContext, recipe_id: int) -> TabularRecipe:
    row = ctx.session.get(TabularRecipe, recipe_id)
    if row is None or row.project_id != ctx.project.id:
        raise HTTPException(404, f"找不到前處理範本 {recipe_id}")
    return row


def save_recipe(ctx: ProjectContext, frames: "FrameCache", *, name: str, steps: list, dataset: TabularDataset,
                description: str, source_ip: str | None) -> TabularRecipe:
    """存成範本：同名已存在時是新版本。步驟先在來源資料集上實際套用一次（失敗時 422），並記下需要的原始欄位。"""
    name = (name or "").strip()
    if not name:
        raise TabularError("請輸入範本名稱", code="invalid_argument")
    if len(name) > RECIPE_NAME_MAX:
        raise TabularError(f"範本名稱最多 {RECIPE_NAME_MAX} 個字", code="invalid_argument")
    normalised = validate_steps(steps)
    if not normalised:
        raise TabularError("範本至少要有一個前處理步驟", code="invalid_steps")
    needed = required_columns(frames.load(dataset), normalised)
    session = ctx.session
    version = (session.scalar(select(func.max(TabularRecipe.version)).where(
        TabularRecipe.project_id == ctx.project.id, TabularRecipe.name == name)) or 0) + 1
    row = TabularRecipe(project_id=ctx.project.id, name=name, version=version, description=(description or "")[:1000],
                        steps=json.loads(json.dumps(normalised)), required_columns=needed,
                        source_dataset_id=dataset.id, source_dataset_name=dataset.name,
                        created_by=ctx.user.username)
    session.add(row)
    session.flush()
    record(session, actor=ctx.user.username, category=AuditCategory.TRAINING, action="recipe_save",
           target=f"tabular_recipe:{row.id}", source_ip=source_ip,
           detail={"project_id": ctx.project.id, "name": name, "version": version,
                   "steps": [s["id"] for s in normalised], "required_columns": needed,
                   "source_dataset_id": dataset.id})
    session.commit()
    return row


def delete_recipe(ctx: ProjectContext, row: TabularRecipe, *, all_versions: bool, source_ip: str | None) -> int:
    """刪除這個版本，或（all_versions）這個名稱的所有版本；回傳刪了幾個版本。"""
    session = ctx.session
    rows = session.scalars(select(TabularRecipe).where(TabularRecipe.project_id == row.project_id,
                                                       TabularRecipe.name == row.name)).all() if all_versions else [row]
    versions = sorted(r.version for r in rows)
    for r in rows:
        session.delete(r)
    record(session, actor=ctx.user.username, category=AuditCategory.TRAINING, action="recipe_delete",
           target=f"tabular_recipe:{row.id}", source_ip=source_ip,
           detail={"project_id": row.project_id, "name": row.name, "versions": versions})
    session.commit()
    return len(versions)


def apply_recipe(ctx: ProjectContext, frames: "FrameCache", row: TabularRecipe, dataset: TabularDataset,
                 source_ip: str | None) -> dict:
    """把範本套用到資料集：先檢查需要的欄位都在（缺少時 422 並列出缺哪些），再實際套用一次確認可行。
    回傳步驟與套用後的欄位，由網頁放進前處理設定；儲存仍走原本的 Target／Feature 設定（不自動覆寫）。"""
    df = frames.load(dataset)
    missing = [c for c in row.required_columns if c not in df.columns]
    if missing:
        record(ctx.session, actor=ctx.user.username, category=AuditCategory.TRAINING, action="recipe_apply",
               target=f"tabular_dataset:{dataset.id}", result="failure", source_ip=source_ip,
               detail={"project_id": dataset.project_id, "recipe_id": row.id, "name": row.name,
                       "version": row.version, "missing_columns": missing})
        ctx.session.commit()
        raise TabularError(f"資料集「{dataset.name}」缺少範本「{row.name}」（第 {row.version} 版）需要的欄位："
                           f"{'、'.join(missing)}", code="recipe_columns_missing", detail={"columns": missing})
    out = apply_pipeline(df, row.steps)
    record(ctx.session, actor=ctx.user.username, category=AuditCategory.TRAINING, action="recipe_apply",
           target=f"tabular_dataset:{dataset.id}", source_ip=source_ip,
           detail={"project_id": dataset.project_id, "recipe_id": row.id, "name": row.name, "version": row.version})
    ctx.session.commit()
    return {"recipe": recipe_out(row), "dataset_id": dataset.id, "steps": row.steps, "row_count": int(len(out)),
            "columns": column_info(out)}


# ------------------------------------------------------------------ 時間區間彙總（長格式 → 一列一位病人／一次就診）

WINDOW_FILENAME = "window_aggregate.csv"


def window_aggregate(ctx: ProjectContext, frames: FrameCache, anchor_id: int, event_id: int,
                     spec_data: dict) -> tuple[pd.DataFrame, dict, WindowSpec, TabularDataset, TabularDataset]:
    """以起點資料集（例如就診，含入院時間）為一列，彙總量測資料集（長格式）在各時間區間的統計量。"""
    spec = WindowSpec.from_dict(spec_data)
    anchor_ds, event_ds = get_dataset(ctx, anchor_id), get_dataset(ctx, event_id)
    out, report = aggregate(frames.load(anchor_ds), frames.load(event_ds), spec)
    return out, report, spec, anchor_ds, event_ds


def create_window_dataset(ctx: ProjectContext, store: ObjectStore, frames: FrameCache, *, anchor_id: int,
                          event_id: int, spec_data: dict, name: str,
                          source_ip: str | None) -> tuple[TabularDataset, dict, dict]:
    """產生衍生資料集：結構由結果推斷（不套臨床範圍，彙總值一律保留），來源與設定另存 derivation.json。"""
    out, agg_report, spec, anchor_ds, event_ds = window_aggregate(ctx, frames, anchor_id, event_id, spec_data)
    raw = out.to_csv(index=False, lineterminator="\n").encode("utf-8")
    inferred = infer_schema(io.BytesIO(raw))["schema"]
    for column in inferred["columns"]:
        column.pop("min", None)
        column.pop("max", None)
    ds, report = create_dataset(ctx, store, raw=raw, schema_text=json.dumps(inferred, ensure_ascii=False),
                                name=name, filename=WINDOW_FILENAME, source_ip=source_ip)
    derivation = {"kind": "window_aggregate", "anchor_dataset": {"id": anchor_ds.id, "name": anchor_ds.name},
                  "event_dataset": {"id": event_ds.id, "name": event_ds.name}, "spec": spec.to_dict(),
                  "report": agg_report}
    store.put(dataset_prefix(ds.project_id, ds.id) + "derivation.json",
              json.dumps(derivation, ensure_ascii=False).encode("utf-8"))
    record(ctx.session, actor=ctx.user.username, category=AuditCategory.DATASET, action="tabular_window_aggregate",
           target=f"tabular_dataset:{ds.id}", source_ip=source_ip,
           detail={"project_id": ds.project_id, "name": name, "anchor_dataset_id": anchor_ds.id,
                   "event_dataset_id": event_ds.id, "features": len(agg_report["features"]),
                   "spec": spec.to_dict()})
    ctx.session.commit()
    return ds, report, derivation


def get_derivation(store: ObjectStore, ds: TabularDataset) -> dict | None:
    key = dataset_prefix(ds.project_id, ds.id) + "derivation.json"
    if key not in set(store.list(dataset_prefix(ds.project_id, ds.id))):
        return None
    return json.loads(store.get(key))
