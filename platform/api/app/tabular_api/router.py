import re
from collections.abc import Callable
from typing import Literal

import numpy as np
import pandas as pd
from fastapi import APIRouter, Body, Depends, File, Form, HTTPException, Query, Request, Response, UploadFile
from fastapi.responses import JSONResponse
from fastapi.routing import APIRoute
from pydantic import BaseModel, Field
from tabular import explore, preprocess, stats, window
from tabular.errors import TabularError

from app import scanning
from app.deps import ProjectContext, client_ip, require_project_permission
from app.permissions import Permission
from app.tabular_api import batch, service
from app.tabular_api.models import TabularDataset


class TabularRoute(APIRoute):
    """函式庫的 TabularError（可預期的輸入錯誤）一律轉成 422，body 為 {"detail": err.to_dict()}。"""

    def get_route_handler(self) -> Callable:
        handler = super().get_route_handler()

        async def route_handler(request: Request):
            try:
                return await handler(request)
            except TabularError as exc:
                return JSONResponse(status_code=422, content={"detail": exc.to_dict()})

        return route_handler




def _bare_name(filename: str) -> str:
    """名稱留白時用檔名，去掉 .csv（與多檔流程的預設名稱一致）。"""
    return re.sub(r"\.csv$", "", filename, flags=re.IGNORECASE) or filename
router = APIRouter(prefix="/api/projects/{project_id}/tabular", route_class=TabularRoute)

read_access = require_project_permission(Permission.PROJECT)
# 建立／刪除資料集、儲存 Target／Feature 與前處理步驟屬於建模準備，需 Training；預檢、讀取、統計維持 Project。
training_access = require_project_permission(Permission.TRAINING)


def _dataset(dataset_id: int, ctx: ProjectContext = Depends(read_access)) -> TabularDataset:
    return service.get_dataset(ctx, dataset_id)


def _frames(request: Request) -> service.FrameCache:
    return service.frame_cache(request.app.state)


def _read_upload(request: Request, file: UploadFile) -> tuple[bytes, str]:
    """讀入上傳檔：超過上限 413，先掃毒（app/scanning.py）再交給驗證。"""
    limit = service.max_upload_bytes(request.app.state)
    raw = file.file.read(limit + 1)
    if len(raw) > limit:
        raise service.too_large(limit)
    filename = file.filename or "data.csv"
    scanning.ensure_clean(request, filename, raw)
    return raw, filename


def _source_text(file: UploadFile | None, upload_id: str | None) -> None:
    if (file is None) == (upload_id is None):
        raise HTTPException(422, "請提供 file（單一檔案）或 upload_id（多檔上傳）其中一個")


def _big5_warnings(encodings: dict[str, str]) -> list[dict]:
    return [{"code": "big5_encoding",
             "message": f"「{name}」不是 UTF-8 編碼，已以 Big5（Excel 繁體中文預設）讀取；若中文顯示異常，請另存為「CSV UTF-8」"}
            for name, enc in encodings.items() if enc != "utf-8"]


def _staged_size(request: Request, ctx: ProjectContext, upload_id: str, files: str | None) -> int:
    """排隊用：只讀暫存的說明檔算這組的大小，不載入檔案本身。"""
    return batch.staged_size(ctx, request.app.state.store, upload_id, files)


def _batch(request: Request, ctx: ProjectContext, upload_id: str, files: str | None, source_column: bool,
           with_parts: bool = False) -> tuple[list[dict], dict]:
    loaded = batch.load(ctx, request.app.state.store, upload_id, files)
    # 合併成同一個資料集的檔案，合計大小與單一檔案同一個上限（合併後是一份檔案在處理）
    limit = service.max_upload_bytes(request.app.state)
    total = sum(len(f["raw"]) for f in loaded)
    if len(loaded) > 1 and total > limit:
        raise HTTPException(413, f"合併成同一個資料集的檔案合計不能超過 {limit // (1024 * 1024)} MB"
                                 f"（這組 {total / (1024 * 1024):.0f} MB），請分成幾個資料集建立")
    return loaded, batch.combine(loaded, source_column, with_parts=with_parts)


@router.post("/uploads", status_code=201)
def stage_uploads(request: Request, files: list[UploadFile] = File(...),
                  ctx: ProjectContext = Depends(training_access)) -> dict:
    """多檔上傳：一次送出所有 CSV 暫存（只送這一次），回傳 upload_id、每個檔的欄名與依欄名的分組建議。
    之後的推斷、預檢、建立都用 upload_id 指定檔案。一次最多 20 個檔、合計 500 MB。"""
    batch.check_count(len(files))
    items, total, limit = [], 0, batch.max_batch_bytes(request.app.state)
    for f in files:
        raw, filename = _read_upload(request, f)
        total += len(raw)
        batch.check_total(total, limit)
        items.append((filename, raw))
    return batch.stage(ctx, request.app.state.store, items)


@router.post("/schema/infer")
def infer_schema(request: Request, file: UploadFile | None = File(None), missing_values: str | None = Form(None),
                 upload_id: str | None = Form(None), files: str | None = Form(None),
                 source_column: bool = Form(False), ctx: ProjectContext = Depends(read_access)) -> dict:
    """上傳免寫 JSON：推斷欄位結構、每欄摘要，並以推斷結構預檢（不建立資料集、不寫稽核）。
    多檔：upload_id＋files（序號 JSON 陣列），同一組合併後一起推斷；source_column＝加「來源檔名」欄。"""
    _source_text(file, upload_id)
    if file is not None:
        raw, _ = _read_upload(request, file)
        with service.heavy_slot(len(raw)):
            return service.infer(raw, missing_values)
    with service.heavy_slot(_staged_size(request, ctx, upload_id, files)):
        loaded, merged = _batch(request, ctx, upload_id, files, source_column)
        result = service.infer(merged["raw"], missing_values)
    result["report"]["warnings"] = [*_big5_warnings(merged["encodings"]), *result["report"]["warnings"]]
    result["encoding"] = "cp950" if any(e != "utf-8" for e in merged["encodings"].values()) else "utf-8"
    result["source_column"] = merged["source_column"]
    result["files"] = [{"index": f["index"], "filename": f["filename"]} for f in loaded]
    return result


def _brief(report: dict) -> dict:
    return {"total_rows": report["total_rows"], "valid_rows": report["valid_rows"],
            "rejected_row_count": report["rejected_row_count"], "errors": report["errors"],
            "rejected": report["rejected"][:5]}


@router.post("/schema/check")
def check_schema(request: Request, file: UploadFile | None = File(None), schema_text: str = Form(..., alias="schema"),
                 upload_id: str | None = Form(None), files: str | None = Form(None),
                 source_column: bool = Form(False), id_column: str | None = Form(None),
                 ctx: ProjectContext = Depends(read_access)) -> dict:
    """以畫面上修改過的結構預檢；不建立資料集、不寫稽核。
    多檔：另回傳逐檔結果（files）；指定 id_column 時列出在不同檔案重複出現的值（只提醒，不刪）。"""
    _source_text(file, upload_id)
    if file is not None:
        raw, _ = _read_upload(request, file)
        with service.heavy_slot(len(raw)):
            return {"report": service.check(raw, schema_text)}
    with service.heavy_slot(_staged_size(request, ctx, upload_id, files)):
        loaded, merged = _batch(request, ctx, upload_id, files, source_column, with_parts=True)
        report = service.check(merged["raw"], schema_text)
        report["warnings"] = [*_big5_warnings(merged["encodings"]), *report["warnings"]]
        out = {"report": report,
               "files": [{"filename": p["filename"], "report": _brief(service.check(p["raw"], schema_text))}
                         for p in merged["parts"]]}
        if id_column:
            out["duplicates"] = batch.duplicates_across(merged["parts"], id_column)
    return out


@router.post("/datasets", status_code=201)
def upload_dataset(request: Request, file: UploadFile | None = File(None), schema_text: str = Form(..., alias="schema"),
                   name: str | None = Form(None), upload_id: str | None = Form(None), files: str | None = Form(None),
                   source_column: bool = Form(False), ctx: ProjectContext = Depends(training_access)) -> dict:
    _source_text(file, upload_id)
    if file is not None:
        raw, filename = _read_upload(request, file)
        with service.heavy_slot(len(raw)):
            ds, report = service.create_dataset(ctx, request.app.state.store, raw=raw, schema_text=schema_text,
                                                name=(name or "").strip() or _bare_name(filename), filename=filename,
                                                source_ip=client_ip(request))
        return {"dataset": service.dataset_out(ds), "report": report}
    with service.heavy_slot(_staged_size(request, ctx, upload_id, files)):
        loaded, merged = _batch(request, ctx, upload_id, files, source_column)
        first = loaded[0]["filename"]
        filename = first if len(loaded) == 1 else f"{first} 等 {len(loaded)} 個檔案"
        ds, report = service.create_dataset(
            ctx, request.app.state.store, raw=merged["raw"], schema_text=schema_text,
            name=(name or "").strip() or first, filename=filename, source_ip=client_ip(request),
            sources=[{"filename": f["filename"], "sha256": f["sha256"]} for f in loaded],
            originals=[(f["filename"], f["raw"]) for f in loaded] if len(loaded) > 1 else None,
            warnings=_big5_warnings(merged["encodings"]))
    return {"dataset": service.dataset_out(ds), "report": report}


@router.get("/datasets")
def list_datasets(ctx: ProjectContext = Depends(read_access)) -> list[dict]:
    return [service.dataset_out(ds) for ds in service.list_datasets(ctx)]


@router.get("/datasets/{dataset_id}")
def get_dataset(ds: TabularDataset = Depends(_dataset), frames: service.FrameCache = Depends(_frames)) -> dict:
    return {**service.dataset_out(ds), "columns": explore.column_info(frames.load(ds))}


@router.get("/datasets/{dataset_id}/report")
def get_report(request: Request, ds: TabularDataset = Depends(_dataset)) -> dict:
    return service.get_report(request.app.state.store, ds)


@router.delete("/datasets/{dataset_id}", status_code=204)
def delete_dataset(dataset_id: int, request: Request, ctx: ProjectContext = Depends(training_access),
                   frames: service.FrameCache = Depends(_frames)) -> Response:
    ds = service.get_dataset(ctx, dataset_id)
    service.delete_dataset(ctx, request.app.state.store, frames, ds, client_ip(request))
    return Response(status_code=204)


# ------------------------------------------------------------------ 欄位顯示設定（TC-B04-02）

class ColumnViewIn(BaseModel):
    hidden: list[str]


@router.get("/datasets/{dataset_id}/column-view")
def get_column_view(ds: TabularDataset = Depends(_dataset), ctx: ProjectContext = Depends(read_access)) -> dict:
    """目前使用者在這個資料集隱藏的欄位；saved=false 表示還沒存過。"""
    return service.get_column_view(ctx, ds)


@router.put("/datasets/{dataset_id}/column-view")
def put_column_view(body: ColumnViewIn, ds: TabularDataset = Depends(_dataset),
                    ctx: ProjectContext = Depends(read_access),
                    frames: service.FrameCache = Depends(_frames)) -> dict:
    return service.save_column_view(ctx, frames, ds, body.hidden)


# ------------------------------------------------------------------ 探索（TC-B04-01、02、05、08）

def _frame(ds: TabularDataset = Depends(_dataset), frames: service.FrameCache = Depends(_frames)) -> pd.DataFrame:
    return frames.load(ds)


@router.get("/datasets/{dataset_id}/describe")
def describe(df: pd.DataFrame = Depends(_frame)) -> dict:
    return explore.describe(df)


@router.get("/datasets/{dataset_id}/histogram")
def histogram(column: str, bins: int = 10, df: pd.DataFrame = Depends(_frame)) -> dict:
    return explore.histogram(df, column, bins)


@router.get("/datasets/{dataset_id}/boxplot")
def boxplot(column: str, max_outliers: int = explore.BOXPLOT_MAX_OUTLIERS, df: pd.DataFrame = Depends(_frame)) -> dict:
    """數值欄位的盒鬚圖：最小、Q1、中位數、Q3、最大（四分位數與描述性統計同一算法）、1.5×IQR 鬚線、離群值。"""
    return explore.boxplot(df, column, max_outliers)


@router.get("/datasets/{dataset_id}/value-counts")
def value_counts(column: str, limit: int = 50, df: pd.DataFrame = Depends(_frame)) -> dict:
    return explore.value_counts(df, column, limit)


@router.get("/datasets/{dataset_id}/preview")
def preview(offset: int = 0, limit: int = 50, columns: list[str] | None = Query(None),
            df: pd.DataFrame = Depends(_frame)) -> dict:
    """columns 可重複，代表目前可見（未隱藏）的欄位；省略為全部欄位。"""
    return explore.preview(df, offset, limit, columns)


@router.get("/datasets/{dataset_id}/correlation")
def correlation(columns: list[str] | None = Query(None), method: str = "pearson",
                df: pd.DataFrame = Depends(_frame)) -> dict:
    return explore.correlation(df, columns, method)


@router.get("/datasets/{dataset_id}/scatter")
def scatter(x: str, y: str, limit: int = Query(5000, ge=1, le=20000), df: pd.DataFrame = Depends(_frame)) -> dict:
    return explore.scatter(df, x, y, limit)


class StatsFieldsIn(BaseModel):
    steps: list[dict] = []


# 「先套用前處理步驟」：在資料副本上套用步驟（例如「轉為數值」、One-Hot）後再計算；不改動資料集

class CorrelationIn(BaseModel):
    columns: list[str] | None = None
    method: str = "pearson"
    steps: list[dict] = []


class ScatterIn(BaseModel):
    x: str
    y: str
    limit: int = Field(default=5000, ge=1, le=20000)
    steps: list[dict] = []


@router.post("/datasets/{dataset_id}/correlation")
def correlation_with_steps(body: CorrelationIn, df: pd.DataFrame = Depends(_frame)) -> dict:
    out = preprocess.apply_pipeline(df, body.steps) if body.steps else df
    return explore.correlation(out, body.columns, body.method)


@router.post("/datasets/{dataset_id}/scatter")
def scatter_with_steps(body: ScatterIn, df: pd.DataFrame = Depends(_frame)) -> dict:
    out = preprocess.apply_pipeline(df, body.steps) if body.steps else df
    return explore.scatter(out, body.x, body.y, body.limit)


# ------------------------------------------------------------------ 時間區間彙總（長格式 → 寬格式）

class WindowAggregateIn(BaseModel):
    """anchor：一列一位病人／一次就診，含起點時間（例如入院時間）；events：長格式量測。spec 見 tabular.window。"""
    anchor_dataset_id: int
    event_dataset_id: int
    spec: dict
    name: str | None = None
    limit: int = 20


@router.get("/window-aggregate/catalogue")
def window_catalogue(ctx: ProjectContext = Depends(read_access)) -> dict:
    return {"aggregations": [{"id": k, "label": v} for k, v in window.AGGREGATIONS.items()],
            "max_windows": window.MAX_WINDOWS, "max_items": window.MAX_ITEMS, "max_features": window.MAX_FEATURES}


@router.post("/window-aggregate/preview")
def window_preview(body: WindowAggregateIn, ctx: ProjectContext = Depends(read_access),
                   frames: service.FrameCache = Depends(_frames)) -> dict:
    """試算：不建立資料集、不寫稽核。回傳前 limit 列與彙總報告。"""
    out, report, *_ = service.window_aggregate(ctx, frames, body.anchor_dataset_id, body.event_dataset_id, body.spec)
    return {"row_count": int(len(out)), "columns": explore.column_info(out),
            "preview": explore.preview(out, 0, max(1, min(body.limit, 200)), None), "report": report}


@router.post("/window-aggregate", status_code=201)
def window_create(body: WindowAggregateIn, request: Request, ctx: ProjectContext = Depends(training_access),
                  frames: service.FrameCache = Depends(_frames)) -> dict:
    name = (body.name or "").strip()
    if not name:
        raise TabularError("請輸入新資料集的名稱", code="name_required")
    ds, report, derivation = service.create_window_dataset(
        ctx, request.app.state.store, frames, anchor_id=body.anchor_dataset_id, event_id=body.event_dataset_id,
        spec_data=body.spec, name=name, source_ip=client_ip(request))
    return {"dataset": service.dataset_out(ds), "report": report, "derivation": derivation}


@router.get("/datasets/{dataset_id}/derivation")
def get_derivation(request: Request, ds: TabularDataset = Depends(_dataset)) -> dict:
    """衍生資料集的來源與設定；一般上傳的資料集回傳 {"derivation": null}。"""
    return {"derivation": service.get_derivation(request.app.state.store, ds)}


# ------------------------------------------------------------------ 前處理（TC-B04-04、06）

class PipelinePreviewIn(BaseModel):
    steps: list[dict] = []
    offset: int = 0
    limit: int = 50
    columns: list[str] | None = None
    # 四-9：資料清洗頁「有缺值的病人怎麼處理」選「補值」時，預覽也照訓練的方式補上 Feature 欄位的缺值
    missing: Literal["impute", "drop"] | None = None
    features: list[str] | None = None
    # 隨機抽樣檢查：從處理後的資料隨機抽幾列看（不改資料）；同樣的種子抽到同樣的列
    sample: int | None = Field(default=None, ge=1, le=explore.PREVIEW_MAX_LIMIT)
    sample_seed: int = Field(default=42, ge=0, le=2**31 - 1)


def preview_missing(out: pd.DataFrame, missing: str | None, features: list[str] | None) -> tuple[pd.DataFrame, dict | None]:
    """依「有缺值的病人怎麼處理」處理預覽資料（與訓練相同：數字補中位數、文字補最常見的值；或不使用有缺值的列）。
    預覽用整份資料計算補值；訓練時以訓練集計算，數值可能略有不同。回傳處理後的資料與摘要（沒選時為 None）。"""
    if missing is None:
        return out, None
    columns = [c for c in (features or []) if c in out.columns]
    if missing == "drop":
        gaps = out[columns].isna().any(axis=1) if columns else pd.Series(False, index=out.index)
        return out[~gaps].reset_index(drop=True), {"missing": "drop", "dropped_rows": int(gaps.sum()), "filled": []}
    out = out.copy()
    filled = []
    for column in columns:
        count = int(out[column].isna().sum())
        if not count:
            continue
        series = out[column]
        if pd.api.types.is_numeric_dtype(series) and not pd.api.types.is_bool_dtype(series):
            method, value = "median", series.median()
        else:
            modes = series.mode(dropna=True)
            method, value = "most_frequent", (modes.iloc[0] if len(modes) else None)
        if value is None or (isinstance(value, float) and pd.isna(value)):
            continue                                    # 整欄都是缺值：訓練時同樣補不了，維持缺值
        out[column] = series.fillna(value)
        filled.append({"column": column, "count": count, "method": method,
                       "value": value.item() if hasattr(value, "item") else value})
    return out, {"missing": "impute", "dropped_rows": 0, "filled": filled}


@router.get("/preprocessing/catalogue")
def preprocessing_catalogue(ctx: ProjectContext = Depends(read_access)) -> list[dict]:
    return preprocess.catalogue()


@router.post("/datasets/{dataset_id}/preprocess/preview")
def pipeline_preview(body: PipelinePreviewIn, df: pd.DataFrame = Depends(_frame)) -> dict:
    """在資料副本上套用步驟後預覽；不改動已儲存的資料集。"""
    out = preprocess.apply_pipeline(df, body.steps)
    out, handled = preview_missing(out, body.missing, body.features)
    if body.sample:
        picked = sorted(np.random.RandomState(body.sample_seed).choice(len(out), min(body.sample, len(out)),
                                                                       replace=False).tolist()) if len(out) else []
        shown = explore.preview(out.iloc[picked].reset_index(drop=True), 0, max(1, len(picked)), body.columns)
        shown |= {"total_rows": int(len(out)), "row_numbers": [i + 1 for i in picked], "sample_seed": body.sample_seed}
    else:
        shown = explore.preview(out, body.offset, body.limit, body.columns)
    return {"row_count": int(len(out)), "columns": explore.column_info(out), "preview": shown, "missing": handled}


# ------------------------------------------------------------------ Target／Feature 設定（TC-B04-03）

@router.put("/datasets/{dataset_id}/target-feature")
def save_target_feature(dataset_id: int, request: Request, body: dict = Body(...),
                        ctx: ProjectContext = Depends(training_access),
                        frames: service.FrameCache = Depends(_frames)) -> dict:
    """body 為 TargetFeatureConfig：{target, features, steps?}；回傳正規化後（補上預設參數）的設定。"""
    ds = service.get_dataset(ctx, dataset_id)
    row = service.save_target_feature(ctx, frames, ds, body, client_ip(request))
    return service.target_feature_out(row)


@router.get("/datasets/{dataset_id}/target-feature")
def get_target_feature(ds: TabularDataset = Depends(_dataset), ctx: ProjectContext = Depends(read_access)) -> dict:
    return service.target_feature_out(service.get_target_feature(ctx, ds))


# ------------------------------------------------------------------ 醫學統計（TC-B04-07、08）
# steps 選填：先在資料副本上套用前處理（例如以 onehot 編碼類別欄位）再建模。

@router.post("/datasets/{dataset_id}/stats/fields")
def stats_fields(body: StatsFieldsIn, df: pd.DataFrame = Depends(_frame)) -> dict:
    """統計分頁用：每欄（套用前處理步驟後）的種類，讓畫面只讓使用者選得到合法的欄位。"""
    out = preprocess.apply_pipeline(df, body.steps) if body.steps else df
    return {"fields": stats.field_kinds(out), "max_groups": stats.MAX_GROUPS}


class RegressionIn(BaseModel):
    target: str
    features: list[str]
    steps: list[dict] = []


class KaplanMeierIn(BaseModel):
    duration: str
    event: str
    group: str | None = None
    steps: list[dict] = []


class CoxIn(BaseModel):
    duration: str
    event: str
    covariates: list[str]
    steps: list[dict] = []


@router.post("/datasets/{dataset_id}/stats/logistic")
def stats_logistic(body: RegressionIn, df: pd.DataFrame = Depends(_frame)) -> dict:
    return stats.logistic(preprocess.apply_pipeline(df, body.steps), body.target, body.features)


@router.post("/datasets/{dataset_id}/stats/linear")
def stats_linear(body: RegressionIn, df: pd.DataFrame = Depends(_frame)) -> dict:
    return stats.linear(preprocess.apply_pipeline(df, body.steps), body.target, body.features)


@router.post("/datasets/{dataset_id}/stats/kaplan-meier")
def stats_kaplan_meier(body: KaplanMeierIn, df: pd.DataFrame = Depends(_frame)) -> dict:
    return stats.kaplan_meier(preprocess.apply_pipeline(df, body.steps), body.duration, body.event, body.group)


@router.post("/datasets/{dataset_id}/stats/cox")
def stats_cox(body: CoxIn, df: pd.DataFrame = Depends(_frame)) -> dict:
    return stats.cox(preprocess.apply_pipeline(df, body.steps), body.duration, body.event, body.covariates)


# ------------------------------------------------------------------ 前處理範本（Recipe）
# 列出、查看：Project；存成範本、刪除、套用（建模準備，與儲存前處理步驟相同）：Training。

class RecipeIn(BaseModel):
    name: str
    steps: list[dict]
    dataset_id: int
    description: str = ""


class RecipeApplyIn(BaseModel):
    dataset_id: int


@router.get("/recipes")
def list_recipes(name: str | None = None, ctx: ProjectContext = Depends(read_access)) -> list[dict]:
    """沒有 name：每個範本一列（最新版本與版本數）；有 name：這個範本的所有版本（新到舊）。"""
    return service.recipe_versions(ctx, name) if name is not None else service.list_recipes(ctx)


@router.get("/recipes/{recipe_id}")
def get_recipe(recipe_id: int, ctx: ProjectContext = Depends(read_access)) -> dict:
    return service.recipe_out(service.get_recipe(ctx, recipe_id))


@router.post("/recipes", status_code=201)
def save_recipe(body: RecipeIn, request: Request, ctx: ProjectContext = Depends(training_access),
                frames: service.FrameCache = Depends(_frames)) -> dict:
    """存成範本；同名已存在時存成新版本。"""
    ds = service.get_dataset(ctx, body.dataset_id)
    row = service.save_recipe(ctx, frames, name=body.name, steps=body.steps, dataset=ds,
                              description=body.description, source_ip=client_ip(request))
    return service.recipe_out(row)


@router.delete("/recipes/{recipe_id}")
def delete_recipe(recipe_id: int, request: Request, all_versions: bool = False,
                  ctx: ProjectContext = Depends(training_access)) -> dict:
    row = service.get_recipe(ctx, recipe_id)
    return {"deleted": service.delete_recipe(ctx, row, all_versions=all_versions, source_ip=client_ip(request))}


@router.post("/recipes/{recipe_id}/apply")
def apply_recipe(recipe_id: int, body: RecipeApplyIn, request: Request, ctx: ProjectContext = Depends(training_access),
                 frames: service.FrameCache = Depends(_frames)) -> dict:
    row = service.get_recipe(ctx, recipe_id)
    ds = service.get_dataset(ctx, body.dataset_id)
    return service.apply_recipe(ctx, frames, row, ds, client_ip(request))
