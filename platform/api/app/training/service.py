"""訓練、模型、推論、部署的業務邏輯。稽核與業務變更同一個交易。"""
from __future__ import annotations

import csv
import hashlib
import hmac
import io
import json
import logging
import os
import re
import secrets
import threading
from concurrent.futures import ThreadPoolExecutor
from datetime import timezone
from types import SimpleNamespace
from typing import Any

from sqlalchemy import delete, func, select
from sqlalchemy.orm import Session, object_session

from app.audit import AuditCategory, record
from app.deps import ProjectContext
from app.models import Membership, Project, User, utcnow
from app.permissions import AccountType, Permission
from app.scheduling import estimate as vram, failures, service as scheduling
from app.scheduling.backend import JobBackend, Workload
from app.scheduling.models import Job
from app.scheduling.states import TERMINAL, JobStatus
from app.storage import ObjectNotFound, ObjectStore
from app.training import bundle, config as cfg, report, snapshot, tracking
from app.training.inference import (ImageInput, InferenceBackend, InferenceError, InferenceRejected,
                                    ModelNotLoaded)
from app.training.models import (DatasetVersion, Deployment, DeploymentTitle, InferenceBatch, InferenceRecord,
                                 RunStages, TrainedModel, TrainingRun, TrainingSetting)

log = logging.getLogger(__name__)

ARTIFACTS = ("model.h5", "model.pkl", "preprocess.pkl", "metrics.json", "splits.json", "model_card.json",
             "train.log", "charts.json")
MAX_ARTIFACT_BYTES = int(os.environ.get("TRAINING_MAX_ARTIFACT_MB", "512")) * 1024 * 1024
MAX_INFERENCE_BYTES = int(os.environ.get("INFERENCE_MAX_UPLOAD_MB", "200")) * 1024 * 1024
MAX_ONLINE_ROWS = 1000
SUBSETS = ("train", "validation", "test", "all")


def memory_limits(prefix: str, defaults: dict[str, int], env=None) -> dict[str, int]:
    """Job 容器的記憶體上限（MB）。環境變數 {prefix}_{種類大寫}（例如 TRAINING_MEMORY_MB_IMAGE）可覆寫；
    讀不懂或小於 256 時用預設值。"""
    env = os.environ if env is None else env
    out = {}
    for kind, default in defaults.items():
        try:
            value = int(env.get(f"{prefix}_{kind.upper()}", default))
        except (TypeError, ValueError):
            value = default
        out[kind] = value if value >= 256 else default
    return out


# 影像訓練：DenseNet121 等預訓練骨幹加上 1,000 張以上 224×224 的影像（含資料增強複本）在 2 GB 會被
# OOMKilled，預設 8 GB；結構式資料最大 200 MB CSV，預設 4 GB。Pod 的 request 是上限的一半。
MEMORY_MB = memory_limits("TRAINING_MEMORY_MB", {"image": 8192, "tabular": 4096, "fake": 512})
FORMATS = {".dcm": "dicom", ".dicom": "dicom", ".nii": "nifti", ".nii.gz": "nifti", ".mha": "itk", ".png": "png",
           ".npy": "npy"}
_NAME = re.compile(r"^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$")


class TrainingError(Exception):
    status_code = 400


class NotFound(TrainingError):
    status_code = 404


class Conflict(TrainingError):
    status_code = 409


class Invalid(TrainingError):
    status_code = 422


class Forbidden(TrainingError):
    status_code = 403


class Unauthorized(TrainingError):
    status_code = 401


class TooLarge(TrainingError):
    status_code = 413


class Unavailable(TrainingError):
    status_code = 503


class CapacityRejected(TrainingError):
    """送出時超過 GPU 池上限（scheduling.CapacityRejected）：HTTP 422，detail＝四段訊息物件。"""
    status_code = 422

    def __init__(self, exc: "scheduling.CapacityRejected"):
        super().__init__(str(exc))
        self.payload = exc.detail()


def _iso(value) -> str | None:
    """一律輸出帶時區的 UTC 時間：SQLite 讀回來的時間沒有時區資訊，不補的話重新載入會與存檔時不同。"""
    if value is None:
        return None
    return (value if value.tzinfo else value.replace(tzinfo=timezone.utc)).isoformat()


# ---------------------------------------------------------------- 設定

def setting_out(row: TrainingSetting) -> dict[str, Any]:
    return {"id": row.id, "project_id": row.project_id, "name": row.name, "kind": row.kind, "config": row.config,
            "created_by": row.created_by, "updated_by": row.updated_by, "created_at": _iso(row.created_at),
            "updated_at": _iso(row.updated_at)}


def _check_name(name: Any) -> str:
    if not isinstance(name, str) or not name.strip() or len(name.strip()) > 128:
        raise Invalid("請輸入設定名稱（1 到 128 個字）")
    return name.strip()


def get_setting(session: Session, project_id: int, setting_id: int) -> TrainingSetting:
    row = session.get(TrainingSetting, setting_id)
    if row is None or row.project_id != project_id:
        raise NotFound(f"找不到訓練設定 {setting_id}")
    return row


def list_settings(session: Session, project_id: int) -> list[TrainingSetting]:
    return list(session.scalars(select(TrainingSetting).where(TrainingSetting.project_id == project_id)
                                .order_by(TrainingSetting.id)))


def _same_name(session: Session, project_id: int, name: str, *, exclude: int | None = None) -> None:
    other = session.scalar(select(TrainingSetting).where(TrainingSetting.project_id == project_id,
                                                         TrainingSetting.name == name))
    if other is not None and other.id != exclude:
        raise Conflict(f"訓練設定「{name}」已存在")


def _check_override(ctx: ProjectContext, normal: dict, before: Any) -> None:
    """VRAM 覆寫值（vram_override_mib）只有 Admin 能設定或修改；其他人存檔時必須維持原值。"""
    after = normal.get("vram_override_mib")
    if after != before and getattr(ctx.user, "account_type", None) != AccountType.ADMIN:
        raise Forbidden("只有 Admin 可以設定訓練設定的 VRAM 覆寫值")


def create_setting(ctx: ProjectContext, *, name: Any, config: Any, source_ip: str | None,
                   detail: dict[str, Any] | None = None, inherited_override: Any = None) -> TrainingSetting:
    name, normal = _check_name(name), cfg.normalise(config)
    _check_override(ctx, normal, inherited_override)
    _same_name(ctx.session, ctx.project.id, name)
    row = TrainingSetting(project_id=ctx.project.id, name=name, kind=normal["kind"], config=normal,
                          created_by=ctx.user.username, updated_by=ctx.user.username)
    ctx.session.add(row)
    ctx.session.flush()
    record(ctx.session, actor=ctx.user.username, category=AuditCategory.TRAINING, action="training_setting.create",
           target=f"training_setting:{row.id}", source_ip=source_ip,
           detail={"project_id": ctx.project.id, "name": name, "kind": row.kind, **(detail or {})})
    ctx.session.commit()
    return row


def copy_name(session: Session, project_id: int, base: str) -> str:
    """複製設定的名稱：「X（複本）」，已存在就依序試「X（複本 2）」「X（複本 3）」…；超過 128 字時截短原名。"""
    taken = set(session.scalars(select(TrainingSetting.name).where(TrainingSetting.project_id == project_id)))
    for i in range(1, len(taken) + 2):
        suffix = "（複本）" if i == 1 else f"（複本 {i}）"
        name = base[:128 - len(suffix)] + suffix
        if name not in taken:
            return name
    raise Conflict("找不到可用的複本名稱")  # pragma: no cover（集合有限，迴圈一定找得到）


def copy_setting(ctx: ProjectContext, setting_id: int, *, source_ip: str | None) -> TrainingSetting:
    """複製訓練設定（同專案）：自動取不重複的名稱，稽核記下來源。"""
    src = get_setting(ctx.session, ctx.project.id, setting_id)
    return create_setting(ctx, name=copy_name(ctx.session, ctx.project.id, src.name), config=src.config,
                          source_ip=source_ip, detail={"copied_from": src.id},
                          inherited_override=(src.config or {}).get("vram_override_mib"))


def update_setting(ctx: ProjectContext, setting_id: int, *, name: Any, config: Any,
                   source_ip: str | None) -> TrainingSetting:
    row = get_setting(ctx.session, ctx.project.id, setting_id)
    name, normal = _check_name(name), cfg.normalise(config)
    _check_override(ctx, normal, (row.config or {}).get("vram_override_mib"))
    _same_name(ctx.session, ctx.project.id, name, exclude=row.id)
    from app.training import stages

    locked = stages.locked_changes(ctx.session, row, normal)
    if locked:
        raise Conflict(f"「{'、'.join(locked)}」環節由匯入的檔案控制，不能在介面修改；"
                       "要修改請到「各階段處理程式碼」編輯，或按「改回用介面設定」")
    row.name, row.kind, row.config, row.updated_by = name, normal["kind"], normal, ctx.user.username
    row.updated_at = utcnow()       # 內容沒變（例如再按一次套用）也算一次修改，最後修改時間要更新
    record(ctx.session, actor=ctx.user.username, category=AuditCategory.TRAINING, action="training_setting.update",
           target=f"training_setting:{row.id}", source_ip=source_ip,
           detail={"project_id": ctx.project.id, "name": name, "kind": row.kind})
    ctx.session.commit()
    return row


def delete_setting(ctx: ProjectContext, setting_id: int, *, source_ip: str | None, store: ObjectStore | None = None
                   ) -> None:
    row = get_setting(ctx.session, ctx.project.id, setting_id)
    if store is not None:
        from app.training import stages

        stages.delete_files(ctx.session, store, row.id)       # 匯入控制的環節檔
        ctx.session.flush()
    ctx.session.delete(row)
    record(ctx.session, actor=ctx.user.username, category=AuditCategory.TRAINING, action="training_setting.delete",
           target=f"training_setting:{setting_id}", source_ip=source_ip,
           detail={"project_id": ctx.project.id, "name": row.name})
    ctx.session.commit()


# ---------------------------------------------------------------- 訓練

def run_prefix(run: TrainingRun) -> str:
    return f"projects/{run.project_id}/training/runs/{run.id}/"


def run_out(run: TrainingRun, version: DatasetVersion | None = None, model: TrainedModel | None = None) -> dict:
    out = {"id": run.id, "project_id": run.project_id, "setting_id": run.setting_id, "name": run.name,
           "kind": run.kind, "executor": run.executor, "status": run.status, "message": run.message,
           "seed": run.seed, "config": run.config, "dataset_version_id": run.dataset_version_id,
           "job_id": run.job_id, "parent_run_id": run.parent_run_id, "metrics": run.metrics,
           "artifacts": {name: {"sha256": a["sha256"], "size": a["size"]} for name, a in run.artifacts.items()},
           "tracking_run_id": run.tracking_run_id, "created_by": run.created_by,
           "created_at": _iso(run.created_at), "started_at": _iso(run.started_at),
           "finished_at": _iso(run.finished_at), "custom_source": run.source_key is not None,
           # 送出時由匯入檔控制的環節（例如 ["preprocess", "train"]）；沒有時是空清單
           "imported_stages": sorted(run.imported.stages) if run.imported is not None else [],
           "label_dataset": _label_dataset_of(run), "test_count": run.test_count, "gpu": _gpu_of(run),
           "attempt": _attempt_of(run), "failure": _failure_of(run)}
    if version is not None:
        out["dataset_version"] = snapshot.version_out(version)
    out["model_id"] = model.id if model is not None else None
    return out


def _attempt_of(run: TrainingRun) -> int:
    """第幾次送出：沿「依原版本重跑」的 parent_run_id 往回數（平台不會自動重試，每次都是使用者手動送出）。"""
    session = object_session(run)
    n, parent, seen = 1, run.parent_run_id, {run.id}
    while session is not None and parent and parent not in seen and n < 100:
        seen.add(parent)
        prev = session.get(TrainingRun, parent)
        if prev is None:
            break
        n, parent = n + 1, prev.parent_run_id
    return n


def _failure_of(run: TrainingRun) -> dict | None:
    """失敗的訓練：原因類別、為什麼、下一步（failures.py），讓畫面說明白話原因；沒有失敗時 None。
    訓練回報的訊息（最後一個例外）比工作本身的訊息完整，用它找出具體原因（例如目標欄位只有一種類別）。"""
    if run.status != JobStatus.FAILED.value:
        return None
    session = object_session(run)
    job = session.get(Job, run.job_id) if session is not None and run.job_id else None
    if job is not None and job.status == JobStatus.FAILED.value:
        out = failures.info(job, detail=run.message)
        if out is not None and not out["demo"]:
            return out
    return failures.describe(failures.classify_text(run.message)) | {"acknowledged_at": None,
                                                                     "acknowledged_by": None}


def _gpu_of(run: TrainingRun) -> dict | None:
    """訓練工作的號碼牌與 VRAM（docs/specs/gpu-ticket-vram.md 9.4）；還沒送進佇列時 None。"""
    session = object_session(run)
    job = session.get(Job, run.job_id) if session is not None and run.job_id else None
    if job is None:
        return None
    message = " ".join(m for m in (run.message, job.message) if m)
    return {"ticket_no": job.ticket_no, "queue": job.queue, "gpu_count": job.gpu_count or 0,
            "vram_mib": job.vram_mib or 0, "vram_source": job.vram_source or "",
            "vram_source_label": vram.SOURCE_LABELS.get(job.vram_source or "", ""),
            "peak_vram_mib": job.peak_vram_mib, "gpu_blocks": job.gpu_blocks or "",
            "suggested_vram_mib": scheduling.suggested_vram(job, message) if run.status == JobStatus.FAILED.value
            else None}


def gpu_args(config: dict | None, *, gpu_count: int | None = None, vram_mib: int | None = None) -> dict:
    """送出訓練時給 scheduling.submit_job 的 GPU 參數：使用者指定值、estimate_key（範本、骨幹、影像大小、batch，
    取自訓練設定）、管理員覆寫值。"""
    config = config or {}
    return {"gpu_count": gpu_count, "vram_mib": vram_mib, "estimate": vram.key_from_config(config),
            "vram_override_mib": config.get("vram_override_mib")}


def _label_dataset_of(run: TrainingRun) -> dict | None:
    """{id, name, version}；資料集已刪除時 name 為 None，版本號仍保留。"""
    if run.label_dataset_id is None:
        return None
    from app.labeling.models import LabelDataset

    session = object_session(run)
    ds = session.get(LabelDataset, run.label_dataset_id) if session is not None else None
    return {"id": run.label_dataset_id, "name": ds.name if ds is not None else None,
            "version": run.label_dataset_version}


def _label_dataset_version(ctx: ProjectContext, setting: TrainingSetting) -> tuple[dict, Any]:
    """設定帶標註資料集時：對資料集建版（內容相同就沿用最新版），回傳（凍結用的設定, 版本）。"""
    source = setting.config.get("source") or {}
    dataset_id = source.get("label_dataset_id")
    if dataset_id is None:
        return setting.config, None
    from app import admin_service
    from app.labeling import datasets as label_datasets
    from app.labeling.payloads import InvalidPayload

    try:
        ds = label_datasets.get_dataset(ctx.session, ctx.project.id, dataset_id)
    except admin_service.NotFound:
        raise NotFound(f"找不到標註資料集 {dataset_id}") from None
    if setting.kind != f"image_{ds.task}":
        raise Invalid(f"標註資料集「{ds.name}」的任務與訓練種類不符")
    try:
        version, _ = label_datasets.ensure_version(ctx.session, ds, actor=ctx.user.username, commit=False)
    except InvalidPayload as exc:
        raise Invalid(str(exc)) from exc
    config = json.loads(json.dumps(setting.config))
    config["source"]["label_source"] = {"provider": "annotations", "label_dataset_version_id": version.id}
    return config, version


_UNSET = object()


def get_tracker(state) -> tracking.Tracker | None:
    """app.state.tracker 有設定就用它（測試）；否則第一次使用時依 MLFLOW_TRACKING_URI 建立，未設定則不記錄。"""
    current = getattr(state, "tracker", _UNSET)
    if current is _UNSET:
        current = state.tracker = tracking.tracker_from_env(os.environ)
    return current


def _token_hash(token: str) -> str:
    return hashlib.sha256(token.encode()).hexdigest()


def job_image(state, *, gpu: bool) -> str:
    """Job 映像。Keras 影像工作（訓練、批次推論）用 GPU 映像 TRAINING_GPU_IMAGE（NGC TensorFlow＋PyTorch），
    沒設定就用 TRAINING_IMAGE；結構式與假訓練一律用 TRAINING_IMAGE，scikit-learn 版本才會與推論服務一致。"""
    cpu = getattr(state, "training_image", None) or os.environ.get("TRAINING_IMAGE", "platform-trainer:dev")
    if not gpu:
        return cpu
    return getattr(state, "training_gpu_image", None) or os.environ.get("TRAINING_GPU_IMAGE") or cpu


IMPORTED_CODE_TIMEOUT = int(os.environ.get("TRAINING_IMPORTED_CODE_TIMEOUT_SECONDS", str(6 * 3600)))


def _workload(state, run: TrainingRun, token: str, *, timeout: int | None = None) -> Workload:
    image = job_image(state, gpu=run.executor != "fake" and run.kind in cfg.IMAGE_KINDS)
    base = (getattr(state, "job_io_url", None) or os.environ.get("JOB_IO_BASE_URL", "http://api:8000")).rstrip("/")
    size = "fake" if run.executor == "fake" else ("image" if run.kind in cfg.IMAGE_KINDS else "tabular")
    # 容器只拿到這三個值加上執行緒數；token 只對這一次訓練的資料包與產出有效，不是平台憑證
    env = {"RUN_ID": str(run.id), "JOB_IO_URL": f"{base}/api/job-io/runs/{run.id}", "JOB_IO_TOKEN": token,
           "TRAIN_THREADS": "1"}
    if timeout:
        env["JOB_TIMEOUT_SECONDS"] = str(timeout)     # runner 在時限到時停止使用者程式（匯入的環節程式）
    # 實際 CPU／記憶體由「工作資源設定」決定（scheduling/resources.py）；fake 執行器（測試用）不套用
    return Workload(image=image, command=("python", "-m", "trainer.runner"), env=env, memory_mb=MEMORY_MB[size],
                    cpu_request="250m", expected_seconds=60, training_id=run.id,
                    profile=None if size == "fake" else f"training-{size}")


def _start(ctx: ProjectContext, state, backend: JobBackend, *, run: TrainingRun, version: DatasetVersion,
           action: str, source_ip: str | None, detail: dict[str, Any], timeout: int | None = None,
           gpu: dict | None = None) -> TrainingRun:
    session = ctx.session
    session.add(run)
    session.flush()
    token = secrets.token_urlsafe(32)
    run.io_token_hash = _token_hash(token)
    tracker = get_tracker(state)
    if tracker is not None:
        try:
            run.tracking_run_id = tracker.start_run(
                experiment=f"project-{run.project_id}", name=f"run-{run.id}-{run.kind}",
                params=tracking.params_of(run.config),
                tags={"platform.run_id": str(run.id), "platform.project_id": str(run.project_id),
                      "platform.user": run.created_by, "platform.dataset_hash": version.content_hash,
                      "platform.executor": run.executor})
        except tracking.TrackingError as exc:
            run.message = f"訓練紀錄未寫入 MLflow：{exc}"
    record(session, actor=ctx.user.username, category=AuditCategory.TRAINING, action=action,
           target=f"training_run:{run.id}", source_ip=source_ip,
           detail={"project_id": run.project_id, "kind": run.kind, "executor": run.executor, "seed": run.seed,
                   "dataset_version_id": version.id, "dataset_hash": version.content_hash, **detail})

    def link(job: Job) -> None:
        run.job_id = job.id

    try:
        scheduling.submit_job(session, backend, project=ctx.project, actor=ctx.user.username, kind="training",
                              source_ip=source_ip, workload=_workload(state, run, token, timeout=timeout),
                              on_created=link, **(gpu or gpu_args(run.config)))
    except scheduling.CapacityRejected as exc:      # 已寫稽核 job.reject、已通知送出者
        session.rollback()
        raise CapacityRejected(exc) from exc
    except scheduling.SchedulingError as exc:
        session.rollback()
        error = Unavailable if exc.status_code == 503 else Conflict
        raise error(str(exc)) from exc
    return run


def _executor(value: Any) -> str:
    executor = value or "template"
    if executor not in cfg.EXECUTORS:
        raise Invalid(f"executor 必須是：{'、'.join(cfg.EXECUTORS)}")
    return executor


def _translate(exc: Exception) -> TrainingError:
    if isinstance(exc, cfg.ConfigError):
        return Invalid(str(exc))
    if isinstance(exc, bundle.SourceError):
        return Invalid(str(exc))
    return Conflict(str(exc))


APPLY_HINT = "資料集的 Target／Feature 或前處理可能已修改；請在訓練設定按「套用資料集設定」，或重新選擇欄位。"


def check_tabular(store: ObjectStore, project_id: int, manifest: dict[str, Any], setting: dict[str, Any]) -> None:
    """送出前先用凍結的資料檢查結構式設定，避免排隊後才失敗：欄位存在、目標欄位可訓練、特徵不是識別碼。
    文字／類別特徵不用先編碼（範本會在 scikit-learn Pipeline 內自動 One-Hot）。"""
    from tabular.schema import Schema
    from tabular.validate import load_clean_csv

    files = manifest["items"][0]["files"]
    schema = Schema.from_dict(json.loads(store.get(snapshot.blob_key(project_id, files["schema"]["blob"]))))
    frame = load_clean_csv(io.BytesIO(store.get(snapshot.blob_key(project_id, files["csv"]["blob"]))), schema)
    check_tabular_frame(frame, setting)


def check_tabular_frame(frame, setting: dict[str, Any]) -> None:
    """check_tabular 的欄位檢查（資料表已載入）。流程程式碼套用時也用它檢查合併後的設定。"""
    import pandas as pd
    from tabular.errors import TabularError
    from tabular.fitted import fit_pipeline

    spec = setting["tabular"]
    try:
        _, out = fit_pipeline(frame, spec.get("steps") or [])
    except TabularError as exc:
        raise Invalid(f"前處理步驟無法套用在資料集上：{exc}。{APPLY_HINT}") from exc
    missing = [c for c in [spec["target"], *spec["features"]] if c not in out.columns]
    encoded = {c for s in spec.get("steps") or [] if s.get("id") == "onehot" for c in s.get("columns") or []}
    converted = [c for c in missing if c in encoded and c != spec["target"]]
    if converted:
        parts = []
        for c in converted:
            made = [o for o in out.columns if str(o).startswith(f"{c}_") and o not in frame.columns]
            parts.append(f"「{c}」已轉成 {'、'.join(map(str, made))}（One-Hot）")
        raise Invalid(f"{'；'.join(parts)}，請取消勾選原本的欄位，改用轉換後的欄位（在訓練設定勾選「{converted[0]}」那一項即可）。")
    if missing:
        raise Invalid(f"訓練設定與資料集不一致：前處理後找不到欄位「{'、'.join(missing)}」。{APPLY_HINT}")
    ids = [c for c in spec["features"]
           if not pd.api.types.is_numeric_dtype(out[c]) and not pd.api.types.is_bool_dtype(out[c])
           and out[c].nunique() > max(20, len(out) // 2)]
    if ids:
        raise Invalid(f"特徵欄位「{'、'.join(ids)}」幾乎每一列都不同（像病歷號或自由文字），不能當作特徵，"
                      "請在訓練設定取消勾選。")
    group = (setting.get("validation") or {}).get("group_column")
    if group is not None and group not in frame.columns:
        raise Invalid(f"分組切分的欄位「{group}」不在資料集裡（分組欄位要用原始資料的欄位，例如病歷號）")
    split_column = (setting.get("validation") or {}).get("split_column")
    if split_column is not None:
        if split_column not in frame.columns:
            raise Invalid(f"切分欄位「{split_column}」不在資料集裡（要用原始資料的欄位，例如 split）")
        allowed = {"train", "training", "訓練", "訓練集", "validation", "valid", "val", "驗證", "驗證集",
                   "test", "testing", "測試", "測試集"}
        values = [str(v).strip().lower() for v in frame[split_column].dropna()]
        bad = sorted({v for v in values if v not in allowed})
        if bad or len(values) != len(frame):
            shown = "、".join(bad[:5]) or "空白"
            raise Invalid(f"切分欄位「{split_column}」有無法辨識的值：{shown}；每一列要填 train（訓練）、"
                          "validation（驗證）或 test（測試）")
        if "train" not in values and "training" not in values and "訓練" not in values and "訓練集" not in values:
            raise Invalid(f"切分欄位「{split_column}」沒有標成 train（訓練）的列，無法訓練")
    target = out[spec["target"]].dropna()
    if setting["kind"] == "tabular_classification" and target.astype(str).nunique() < 2:
        raise Invalid(f"目標欄位「{spec['target']}」只有一種類別，無法訓練分類模型")
    if setting["kind"] == "tabular_regression" and not pd.api.types.is_numeric_dtype(target):
        raise Invalid(f"目標欄位「{spec['target']}」不是數值，無法訓練迴歸模型；請改用「結構式分類」")


PREPARING = "preparing"       # 已送出、正在凍結資料（例如從影像節點打包 DICOM），還沒進排程佇列
PREPARING_MESSAGE = "準備資料中：正在從影像節點打包訓練影像，資料量大時需要幾分鐘"
PREPARE_WAIT_SECONDS = float(os.environ.get("TRAINING_PREPARE_WAIT_SECONDS", "10"))
PREPARE_STALE_SECONDS = float(os.environ.get("TRAINING_PREPARE_STALE_SECONDS", "3600"))


class _Prep:
    """一次資料凍結（背景執行緒）。等待中的訓練在完成時接著送出；同一份資料同時送出只打包一次。"""

    def __init__(self) -> None:
        self.lock, self.done = threading.Lock(), threading.Event()
        self.version_id: int | None = None
        self.manifest: dict | None = None
        self.error: BaseException | None = None
        self.waiting: list[tuple[int, dict, JobBackend]] = []


_PREPS: dict[str, _Prep] = {}
_PREPS_LOCK = threading.Lock()
_PREP_POOL = ThreadPoolExecutor(max_workers=int(os.environ.get("TRAINING_PREPARE_WORKERS", "2")),
                                thread_name_prefix="training-prepare")


def _prepare_pool(state):
    return getattr(state, "training_prepare_pool", None) or _PREP_POOL


def _prepare_wait(state) -> float:
    value = getattr(state, "training_prepare_wait", None)
    return PREPARE_WAIT_SECONDS if value is None else float(value)


def _prep_key(state, project_id: int, frozen_config: dict) -> str:
    body = {"kind": frozen_config.get("kind"), "source": frozen_config.get("source"),
            "labels": (frozen_config.get("image") or {}).get("labels")}
    digest = hashlib.sha256(json.dumps(body, sort_keys=True, ensure_ascii=False, default=str).encode()).hexdigest()
    return f"{id(state)}:{project_id}:{digest}"


def _prepare(state, project_id: int, frozen_config: dict, actor: str) -> _Prep:
    """開始（或加入進行中的）資料凍結。呼叫前要先 commit，背景的 session 才看得到標註資料集版本等。"""
    key = _prep_key(state, project_id, frozen_config)
    with _PREPS_LOCK:
        prep = _PREPS.get(key)
        if prep is not None:
            return prep
        prep = _PREPS[key] = _Prep()
    _prepare_pool(state).submit(_prepare_worker, state, key, prep, project_id, json.loads(json.dumps(frozen_config)),
                                actor)
    return prep


def _prepare_worker(state, key: str, prep: _Prep, project_id: int, frozen_config: dict, actor: str) -> None:
    version_id = manifest = error = None
    try:
        with state.sessionmaker() as session:
            version, manifest = snapshot.freeze(session, state.store, orthanc=getattr(state, "orthanc", None),
                                                state=state, project_id=project_id, setting=frozen_config,
                                                actor=actor)
            version_id = version.id
            session.commit()
    except BaseException as exc:  # noqa: BLE001  錯誤交給送出的請求或等待中的訓練處理
        error = exc
        if not isinstance(exc, (cfg.ConfigError, snapshot.SnapshotError)):
            log.warning("凍結訓練資料失敗（專案 %s）：%s", project_id, exc, exc_info=True)
    with _PREPS_LOCK:
        if _PREPS.get(key) is prep:
            del _PREPS[key]
    with prep.lock:
        prep.version_id, prep.manifest, prep.error = version_id, manifest, error
        prep.done.set()
        waiting = list(prep.waiting)
    for run_id, plan, backend in waiting:
        _continue_prepared(state, backend, run_id, plan, prep)


def _prep_error(exc: BaseException) -> TrainingError:
    if isinstance(exc, (cfg.ConfigError, snapshot.SnapshotError)):
        return _translate(exc)
    return Unavailable(f"準備訓練資料失敗：{exc}")


def _launch(ctx, state, backend: JobBackend, plan: dict, version: DatasetVersion, manifest: dict, *,
            source_ip: str | None, run: TrainingRun | None = None, action: str = "training.submit") -> TrainingRun:
    """資料凍結完成後：檢查、建立（或接續準備中的）訓練、送進排程佇列。"""
    session = ctx.session
    if plan["check_tabular"]:
        check_tabular(state.store, plan["project_id"], manifest, plan["setting_config"])
    executor = plan["executor"]
    config = cfg.job_config(plan["setting_config"], executor=executor, label_names=manifest["label_names"])
    if run is None:
        run = TrainingRun(project_id=plan["project_id"], setting_id=plan["setting_id"], name=plan["name"],
                          kind=plan["kind"], created_by=plan["actor"])
    run.dataset_version_id, run.executor, run.config, run.seed = version.id, executor, config, config["seed"]
    run.status, run.message = JobStatus.QUEUED.value, ""
    detail: dict[str, Any] = {"setting_id": plan["setting_id"], "items": version.item_count}
    if plan["label"] is not None:
        run.label_dataset_id, run.label_dataset_version = plan["label"]
        detail |= {"label_dataset_id": plan["label"][0], "label_dataset_version": plan["label"][1]}
    used = plan["used"]
    if used:
        session.add(run)
        session.flush()
        if session.scalar(select(RunStages).where(RunStages.run_id == run.id)) is None:
            session.add(RunStages(run_id=run.id, project_id=run.project_id, stages=used))
        detail["stages"] = {name: entry["sha256"] for name, entry in used.items()}
    if executor == "source":
        session.add(run)
        session.flush()
        run.source_key = run_prefix(run) + "source.zip"
        state.store.put(run.source_key, plan["source"])
        detail["source_sha256"] = hashlib.sha256(plan["source"]).hexdigest()
    try:
        out = _start(ctx, state, backend, run=run, version=version, action=action, source_ip=source_ip,
                     detail=detail, timeout=IMPORTED_CODE_TIMEOUT if executor == "source" else None,
                     gpu=plan.get("gpu"))
    except TrainingError:
        if run.source_key:
            state.store.delete(run.source_key)
        raise
    session.expire(out, ["imported"])
    return out


def _fail_preparing(session: Session, run_id: int, message: str) -> None:
    run = session.get(TrainingRun, run_id, with_for_update=True)
    if run is None or run.status != PREPARING:
        return
    run.status, run.message = JobStatus.FAILED.value, message[:1000]
    run.finished_at, run.io_closed = utcnow(), True
    record(session, actor=run.created_by, category=AuditCategory.TRAINING, action="training.finish",
           target=f"training_run:{run.id}", result="failed",
           detail={"project_id": run.project_id, "status": run.status, "message": run.message})
    session.commit()


def _continue_prepared(state, backend: JobBackend, run_id: int, plan: dict, prep: _Prep) -> None:
    """背景：資料凍結完成後，把準備中的訓練送進排程佇列；失敗時把訓練記為失敗並寫明原因。"""
    try:
        with state.sessionmaker() as session:
            run = session.get(TrainingRun, run_id, with_for_update=True)
            if run is None or run.status != PREPARING:       # 準備中被取消或刪除
                session.commit()
                return
            if prep.error is not None:
                session.rollback()
                _fail_preparing(session, run_id, str(_prep_error(prep.error)))
                return
            project = session.get(Project, run.project_id)
            user = session.scalar(select(User).where(User.username == plan["actor"]))
            ctx = SimpleNamespace(session=session, project=project,
                                  user=user if user is not None else SimpleNamespace(username=plan["actor"]))
            version = session.get(DatasetVersion, prep.version_id)
            try:
                _launch(ctx, state, backend, plan, version, prep.manifest, source_ip=plan["source_ip"], run=run,
                        action="training.prepared")
                session.commit()
            except TrainingError as exc:
                session.rollback()
                _fail_preparing(session, run_id, str(exc))
    except Exception as exc:  # noqa: BLE001  背景執行緒：任何錯誤都要寫回訓練，否則會一直停在準備中
        log.warning("送出準備完成的訓練 %s 失敗：%s", run_id, exc, exc_info=True)
        try:
            with state.sessionmaker() as session:
                _fail_preparing(session, run_id, f"送出訓練失敗：{exc}")
        except Exception:  # noqa: BLE001
            log.warning("無法把訓練 %s 記為失敗", run_id, exc_info=True)


def submit_run(ctx: ProjectContext, state, backend: JobBackend, *, setting: TrainingSetting, executor: Any,
               source_ip: str | None, gpu_count: int | None = None, vram_mib: int | None = None) -> TrainingRun:
    """送出訓練。身分、權限與專案邊界已由呼叫端（路由的相依）在請求內驗證；這裡在請求內完成設定檢查，
    資料凍結（影像要從影像節點打包，可能很久）交給背景執行緒：TRAINING_PREPARE_WAIT_SECONDS 秒內完成就直接
    送進佇列（錯誤照常回 4xx）；沒完成就先建立「準備資料中」的訓練並回應，凍結完成後在背景送出。"""
    executor = _executor(executor)
    scheduling.ensure_defaults(ctx.session)
    try:
        frozen_config, label_version = _label_dataset_version(ctx, setting)
    except TrainingError:
        ctx.session.rollback()
        raise
    # 流程程式碼：匯入控制的環節。整份設定要通過檢核；有改過程式的環節時組成原始碼 zip，以 executor=source 執行
    from app.training import stages

    problem = stages.setting_problem(ctx.session, state, setting)
    if problem:
        ctx.session.rollback()
        raise Conflict(f"匯入控制的環節需要處理，處理完才能送出訓練：{problem}")
    # GPU 需求先檢查（超過池上限直接回 422，不必等凍結資料）；送進佇列時 submit_job 會再檢查一次
    gpu = gpu_args(setting.config, gpu_count=gpu_count, vram_mib=vram_mib)
    try:
        scheduling.check_submission(ctx.session, backend, project=ctx.project, actor=ctx.user.username,
                                    kind="training", source_ip=source_ip, **gpu)
    except scheduling.CapacityRejected as exc:
        raise CapacityRejected(exc) from exc
    except scheduling.SchedulingError as exc:
        ctx.session.rollback()
        raise _scheduling_error(exc) from exc
    custom = stages.custom_stages(ctx.session, setting.id)
    source, used = stages.compose_source(ctx.session, state.store, setting)
    if source is not None and executor == "template":
        executor = "source"
    plan = {"project_id": ctx.project.id, "setting_id": setting.id, "name": setting.name, "kind": setting.kind,
            "setting_config": json.loads(json.dumps(setting.config)), "executor": executor, "source": source,
            "used": used, "actor": ctx.user.username, "source_ip": source_ip,
            # 標註或前處理用了自訂程式時，欄位可能由程式產生，留到訓練時檢查
            "check_tabular": setting.kind in cfg.TABULAR_KINDS and not (custom.get("labels") or custom.get("preprocess")),
            "label": ((label_version.dataset_id, label_version.version) if label_version is not None else None),
            "gpu": gpu}
    ctx.session.commit()
    prep = _prepare(state, ctx.project.id, frozen_config, ctx.user.username)
    prep.done.wait(_prepare_wait(state))
    with prep.lock:
        if not prep.done.is_set():
            run = TrainingRun(project_id=ctx.project.id, setting_id=setting.id, name=setting.name, kind=setting.kind,
                              executor=executor, config=cfg.job_config(setting.config, executor=executor),
                              seed=int(setting.config.get("seed") or 0), status=PREPARING,
                              message=PREPARING_MESSAGE, created_by=ctx.user.username)
            if label_version is not None:
                run.label_dataset_id, run.label_dataset_version = plan["label"]
            ctx.session.add(run)
            ctx.session.flush()
            record(ctx.session, actor=ctx.user.username, category=AuditCategory.TRAINING, action="training.submit",
                   target=f"training_run:{run.id}", source_ip=source_ip,
                   detail={"project_id": run.project_id, "kind": run.kind, "executor": executor,
                           "setting_id": setting.id, "status": PREPARING, "label_dataset": plan["label"]})
            ctx.session.commit()
            prep.waiting.append((run.id, plan, backend))
            return run
    if prep.error is not None:
        raise _prep_error(prep.error) from prep.error
    version = ctx.session.get(DatasetVersion, prep.version_id)
    try:
        return _launch(ctx, state, backend, plan, version, prep.manifest, source_ip=source_ip)
    except TrainingError:
        ctx.session.rollback()
        raise


def _rerun_gpu(ctx: ProjectContext, run: TrainingRun, gpu_count: int | None, vram_mib: int | None) -> dict:
    """重跑的 GPU 參數：沒指定區塊數時沿用原訓練的；管理員覆寫值取自原訓練設定（設定已刪除則無）。"""
    parent = ctx.session.get(Job, run.job_id) if run.job_id else None
    if gpu_count is None and parent is not None and parent.gpu_count:
        gpu_count = parent.gpu_count
    setting = ctx.session.get(TrainingSetting, run.setting_id) if run.setting_id else None
    out = gpu_args(run.config, gpu_count=gpu_count, vram_mib=vram_mib)
    out["vram_override_mib"] = (setting.config or {}).get("vram_override_mib") if setting is not None else None
    return out


def rerun(ctx: ProjectContext, state, backend: JobBackend, *, run: TrainingRun,
          source_ip: str | None, gpu_count: int | None = None, vram_mib: int | None = None) -> TrainingRun:
    """重現：同一個資料版本、同一份設定、同一個亂數種子。"""
    if run.dataset_version_id is None:
        raise Conflict(f"訓練 {run.id} 沒有凍結的資料版本（準備資料中或準備失敗），請重新送出訓練")
    scheduling.ensure_defaults(ctx.session)
    version = ctx.session.get(DatasetVersion, run.dataset_version_id)
    clone = TrainingRun(project_id=run.project_id, setting_id=run.setting_id, dataset_version_id=version.id,
                        parent_run_id=run.id, name=run.name, kind=run.kind, executor=run.executor,
                        config=json.loads(json.dumps(run.config)), seed=run.seed, source_key=run.source_key,
                        label_dataset_id=run.label_dataset_id, label_dataset_version=run.label_dataset_version,
                        created_by=ctx.user.username)
    return _start(ctx, state, backend, run=clone, version=version, action="training.rerun", source_ip=source_ip,
                  detail={"parent_run_id": run.id}, gpu=_rerun_gpu(ctx, run, gpu_count, vram_mib))


def run_with_source(ctx: ProjectContext, state, backend: JobBackend, *, run: TrainingRun, data: bytes,
                    source_ip: str | None) -> TrainingRun:
    """以使用者修改後的原始碼執行。資料沿用原訓練凍結的版本；zip 內若有 config.json 則採用（種類不可改）。"""
    if run.dataset_version_id is None:
        raise Conflict(f"訓練 {run.id} 沒有凍結的資料版本（準備資料中或準備失敗），請重新送出訓練")
    scheduling.ensure_defaults(ctx.session)
    try:
        files = bundle.read_source(data)
        config = json.loads(json.dumps(run.config))
        edited = bundle.source_config(files)
        if edited is not None:
            if edited.get("kind") != run.kind:
                raise bundle.SourceError(f"config.json 的訓練種類必須維持 {run.kind}")
            edited.pop("executor", None)
            source = ctx.session.get(DatasetVersion, run.dataset_version_id).source
            normal = cfg.normalise({**edited, "source": source})
            config = cfg.job_config(normal, executor="source",
                                    label_names=(run.config.get("image") or {}).get("labels"))
    except (bundle.SourceError, cfg.ConfigError) as exc:
        raise _translate(exc) from exc
    config["executor"] = "source"
    version = ctx.session.get(DatasetVersion, run.dataset_version_id)
    child = TrainingRun(project_id=run.project_id, setting_id=run.setting_id, dataset_version_id=version.id,
                        parent_run_id=run.id, name=f"{run.name}（修改後的原始碼）"[:128], kind=run.kind,
                        executor="source", config=config, seed=config["seed"], created_by=ctx.user.username,
                        label_dataset_id=run.label_dataset_id, label_dataset_version=run.label_dataset_version)
    ctx.session.add(child)
    ctx.session.flush()
    child.source_key = run_prefix(child) + "source.zip"
    state.store.put(child.source_key, data)
    digest = hashlib.sha256(data).hexdigest()
    try:
        return _start(ctx, state, backend, run=child, version=version, action="training.run_source",
                      source_ip=source_ip, detail={"parent_run_id": run.id, "source_sha256": digest,
                                                   "files": sorted(files)},
                      gpu=_rerun_gpu(ctx, run, None, None) | {"estimate": vram.key_from_config(config)})
    except TrainingError:
        state.store.delete(child.source_key)
        raise


def get_run(session: Session, project_id: int, run_id: int) -> TrainingRun:
    run = session.get(TrainingRun, run_id)
    if run is None or run.project_id != project_id:
        raise NotFound(f"找不到訓練 {run_id}")
    return run


def _artifact(store: ObjectStore, run: TrainingRun, name: str) -> bytes | None:
    entry = run.artifacts.get(name)
    if entry is None:
        return None
    try:
        return store.get(entry["key"])
    except ObjectNotFound:
        return None


def _json_artifact(store: ObjectStore, run: TrainingRun, name: str) -> dict | None:
    data = _artifact(store, run, name)
    try:
        value = json.loads(data) if data is not None else None
    except ValueError:
        return None
    return value if isinstance(value, dict) else None


def _finalise(session: Session, state, run: TrainingRun) -> None:
    """Job 成功後登記模型。沒有模型或模型卡就算失敗：成功的訓練一定有可下載的模型。"""
    store: ObjectStore = state.store
    fmt = cfg.MODEL_FORMAT[run.kind]
    card = _json_artifact(store, run, "model_card.json")
    entry = run.artifacts.get(f"model.{fmt}")
    if run.reported != "succeeded" or entry is None or card is None:
        run.status = JobStatus.FAILED.value
        run.message = run.message or "工作結束，但沒有上傳模型或模型卡"
        return
    run.status = JobStatus.SUCCEEDED.value
    run.metrics = card.get("metrics") or _json_artifact(store, run, "metrics.json") or {}
    splits = _json_artifact(store, run, "splits.json") or {}
    if isinstance(splits.get("test"), list):        # 測試集筆數：畫面在少於 30 筆時提醒僅供參考
        run.test_count = len(splits["test"])
    version = session.get(DatasetVersion, run.dataset_version_id)
    card = {**card, "dataset_version_id": version.id, "dataset_content_hash": version.content_hash,
            "run_id": run.id, "executor": run.executor}
    session.add(TrainedModel(project_id=run.project_id, run_id=run.id, name=f"{run.name}-run{run.id}"[:128],
                             kind=run.kind, format=fmt, object_key=entry["key"], sha256=entry["sha256"],
                             size=entry["size"], card=card, created_by=run.created_by))


def _aware(value):
    return value if value is None or value.tzinfo else value.replace(tzinfo=timezone.utc)


def sync_run(session: Session, state, backend: JobBackend, run: TrainingRun) -> None:
    if run.status in {s.value for s in TERMINAL}:
        return
    # 多副本 API、背景同步、使用者開頁面可能同時同步同一筆：鎖住這一列到 commit，結束只處理一次（模型只登記一次）
    session.refresh(run, with_for_update=True)
    if run.status in {s.value for s in TERMINAL}:
        return
    if run.status == PREPARING:
        created = _aware(run.created_at)
        if created is not None and (utcnow() - created).total_seconds() > PREPARE_STALE_SECONDS:
            run.status, run.message = JobStatus.FAILED.value, "準備資料沒有完成（服務可能重新啟動過），請重新送出訓練"
            run.finished_at, run.io_closed = utcnow(), True
            record(session, actor=run.created_by, category=AuditCategory.TRAINING, action="training.finish",
                   target=f"training_run:{run.id}", result="failed",
                   detail={"project_id": run.project_id, "status": run.status, "message": run.message})
        return
    job = session.get(Job, run.job_id) if run.job_id else None
    if job is None:
        run.status, run.message = JobStatus.FAILED.value, "排程工作不存在"
    else:
        scheduling.sync_job(backend, job)
        if run.reported == "failed" and run.message:
            _report_to_job(job, run.message)
        run.started_at = job.started_at
        if job.status == JobStatus.SUCCEEDED.value:
            _finalise(session, state, run)
        else:
            run.status = job.status
            if job.status == JobStatus.FAILED.value:
                run.message = run.message or job.message or "訓練工作失敗"
    if run.status in {s.value for s in TERMINAL}:
        run.finished_at = (job.finished_at if job else None) or utcnow()
        run.io_closed = True
        record(session, actor=run.created_by, category=AuditCategory.TRAINING, action="training.finish",
               target=f"training_run:{run.id}", result="success" if run.status == "succeeded" else run.status,
               detail={"project_id": run.project_id, "status": run.status, "message": run.message})
        _track_finish(state, run)


def _track_finish(state, run: TrainingRun) -> None:
    tracker = get_tracker(state)
    if tracker is None or not run.tracking_run_id:
        return
    status = {"succeeded": "FINISHED", "failed": "FAILED", "cancelled": "KILLED"}[run.status]
    model = run.artifacts.get(f"model.{cfg.MODEL_FORMAT[run.kind]}") or {}
    try:
        tracker.finish_run(run.tracking_run_id, status=status, metrics=tracking.metrics_of(run.metrics),
                           tags={"platform.status": run.status, "platform.model_sha256": model.get("sha256", "")})
    except tracking.TrackingError as exc:
        run.message = (run.message + "；" if run.message else "") + f"訓練結果未寫入 MLflow：{exc}"


def _model_of(session: Session, run: TrainingRun) -> TrainedModel | None:
    return session.scalar(select(TrainedModel).where(TrainedModel.run_id == run.id))


def refresh_run(session: Session, state, backend: JobBackend, project_id: int, run_id: int) -> dict:
    run = get_run(session, project_id, run_id)
    sync_run(session, state, backend, run)
    session.commit()
    version = session.get(DatasetVersion, run.dataset_version_id) if run.dataset_version_id else None
    return run_out(run, version, _model_of(session, run))


ACTIVE_STATUSES = (PREPARING, JobStatus.QUEUED.value, JobStatus.RUNNING.value)


def sync_active_runs(session: Session, state, backend: JobBackend) -> dict[str, int]:
    """背景同步：所有準備中／等待中／執行中的訓練各同步一次、各自 commit。多副本 API 同時跑時，
    別人正在處理的那一筆跳過（SKIP LOCKED），下一輪再看。回傳 {checked, changed, errors}。"""
    ids = session.scalars(select(TrainingRun.id).where(TrainingRun.status.in_(ACTIVE_STATUSES))
                          .order_by(TrainingRun.id)).all()
    session.rollback()
    out = {"checked": 0, "changed": 0, "errors": 0}
    for run_id in ids:
        try:
            run = session.scalar(select(TrainingRun).where(TrainingRun.id == run_id,
                                                           TrainingRun.status.in_(ACTIVE_STATUSES))
                                 .with_for_update(skip_locked=True))
            if run is None:
                session.rollback()
                continue
            before = run.status
            sync_run(session, state, backend, run)
            session.commit()
        except Exception as exc:  # noqa: BLE001  一筆失敗不影響其他筆，下一輪再試
            session.rollback()
            out["errors"] += 1
            log.warning("同步訓練 %s 狀態失敗（下一輪再試）：%s", run_id, exc)
            continue
        out["checked"] += 1
        if run.status != before:
            out["changed"] += 1
            log.info("訓練 %s 狀態 %s → %s：%s", run_id, before, run.status, run.message)
    return out


def list_runs(session: Session, state, backend: JobBackend, project_id: int) -> list[dict]:
    runs = session.scalars(select(TrainingRun).where(TrainingRun.project_id == project_id)
                           .order_by(TrainingRun.id)).all()
    for run in runs:
        sync_run(session, state, backend, run)
    session.commit()
    return [run_out(r, model=_model_of(session, r)) for r in runs]


def page_runs(session: Session, state, backend: JobBackend, project_id: int, *, limit: int, offset: int = 0,
              created_by: str | None = None) -> tuple[int, list[dict]]:
    """訓練紀錄分頁：依編號由新到舊；created_by 只列這位使用者送出的。只同步這一頁的狀態。"""
    where = [TrainingRun.project_id == project_id]
    if created_by is not None:
        where.append(TrainingRun.created_by == created_by)
    total = session.scalar(select(func.count()).select_from(TrainingRun).where(*where)) or 0
    runs = session.scalars(select(TrainingRun).where(*where).order_by(TrainingRun.id.desc())
                           .limit(limit).offset(offset)).all()
    for run in runs:
        sync_run(session, state, backend, run)
    session.commit()
    return total, [run_out(r, model=_model_of(session, r)) for r in runs]


def cancel_run(ctx: ProjectContext, state, backend: JobBackend, run_id: int, *, source_ip: str | None) -> dict:
    run = get_run(ctx.session, ctx.project.id, run_id)
    sync_run(ctx.session, state, backend, run)
    if run.status in {s.value for s in TERMINAL}:
        ctx.session.commit()
        raise Conflict(f"訓練 {run_id} 已結束（{run.status}），無法取消")
    if run.status == PREPARING:       # 還沒進佇列：直接記為取消，背景準備完成時看到狀態已變就不送出
        run.status, run.io_closed, run.finished_at = JobStatus.CANCELLED.value, True, utcnow()
        run.message = f"由 {ctx.user.username} 取消（準備資料中）"
        record(ctx.session, actor=ctx.user.username, category=AuditCategory.TRAINING, action="training.cancel",
               target=f"training_run:{run.id}", source_ip=source_ip, detail={"project_id": run.project_id})
        ctx.session.commit()
        return run_out(run)
    try:
        scheduling.cancel_job(ctx.session, backend, project_id=ctx.project.id, job_id=run.job_id,
                              actor=ctx.user.username, source_ip=source_ip)
    except scheduling.SchedulingError as exc:
        raise (Unavailable if exc.status_code == 503 else Conflict)(str(exc)) from exc
    run.status, run.io_closed, run.finished_at = JobStatus.CANCELLED.value, True, utcnow()
    run.message = f"由 {ctx.user.username} 取消"
    _track_finish(state, run)
    ctx.session.commit()
    return run_out(run)


def _scheduling_error(exc: scheduling.SchedulingError) -> TrainingError:
    error = {503: Unavailable, 403: Forbidden, 404: NotFound}.get(exc.status_code, Conflict)
    return error(str(exc))


def _queue_action(ctx: ProjectContext, state, backend: JobBackend, run_id: int, action, *,
                  source_ip: str | None) -> dict:
    run = get_run(ctx.session, ctx.project.id, run_id)
    sync_run(ctx.session, state, backend, run)
    if run.status == PREPARING:
        ctx.session.commit()
        raise Conflict(f"訓練 {run_id} 正在準備資料，還沒進入佇列")
    job = ctx.session.get(Job, run.job_id) if run.job_id else None
    if run.status in {s.value for s in TERMINAL} or job is None:
        ctx.session.commit()
        raise Conflict(f"訓練 {run_id} 已結束（{run.status}）")
    try:
        scheduling.check_owner(job, ctx.user)
        action(ctx.session, backend, job, actor=ctx.user.username, source_ip=source_ip)
    except scheduling.SchedulingError as exc:
        ctx.session.rollback()
        raise _scheduling_error(exc) from exc
    run.status = job.status
    ctx.session.commit()
    return run_out(run)


def hold_run(ctx: ProjectContext, state, backend: JobBackend, run_id: int, *, source_ip: str | None) -> dict:
    """暫存排隊中的訓練：移出佇列、保留完整的工作定義（資料版本、設定、工作憑證都不變），稍後恢復排隊。
    已開始訓練的不能暫存（不支援中途保存進度）。"""
    run = get_run(ctx.session, ctx.project.id, run_id)
    sync_run(ctx.session, state, backend, run)
    if run.status == JobStatus.RUNNING.value:
        ctx.session.commit()
        raise Conflict(f"訓練 {run_id} 已開始訓練，無法暫存（訓練中無法中途保存進度，只能取消）")
    return _queue_action(ctx, state, backend, run_id, scheduling.mark_held, source_ip=source_ip)


def resume_run(ctx: ProjectContext, state, backend: JobBackend, run_id: int, *, source_ip: str | None) -> dict:
    """恢復排隊：以暫存的定義重新送出，排到佇列最後。"""
    return _queue_action(ctx, state, backend, run_id, scheduling.mark_resumed, source_ip=source_ip)


def save_run_as_setting(ctx: ProjectContext, run_id: int, *, name: Any, source_ip: str | None) -> TrainingSetting:
    """把訓練用的設定另存成新的訓練設定：Job 設定去掉執行方式，加回資料版本記下的資料來源。
    資料來源指向目前的資料（不是當時凍結的版本），之後送出會重新凍結。"""
    run = get_run(ctx.session, ctx.project.id, run_id)
    if run.dataset_version_id is None:
        raise Conflict(f"訓練 {run_id} 還在準備資料（或準備失敗），沒有可另存的資料來源")
    version = ctx.session.get(DatasetVersion, run.dataset_version_id)
    config = {k: v for k, v in run.config.items() if k != "executor"}
    try:
        normal = cfg.normalise({**config, "source": version.source})
    except cfg.ConfigError as exc:
        raise Invalid(f"訓練 {run_id} 的設定無法另存：{exc}") from exc
    return create_setting(ctx, name=name, config=normal, source_ip=source_ip, detail={"from_run_id": run.id})


def run_log(store: ObjectStore, run: TrainingRun) -> str:
    data = _artifact(store, run, "train.log")
    return data.decode("utf-8", "replace") if data is not None else ""


def run_charts(store: ObjectStore, run: TrainingRun) -> dict[str, Any]:
    """結果圖表資料（範本另外寫的 charts.json；影像分割是預測與標註並排圖）；偵測、fake-trainer、舊訓練沒有時為 None。"""
    done = run.status == JobStatus.SUCCEEDED.value
    charts = _json_artifact(store, run, "charts.json") if done else None
    return {"run_id": run.id, "kind": run.kind, "charts": charts,
            "split_groups": split_groups(_json_artifact(store, run, "splits.json")) if done else None}


def split_groups(splits: dict | None) -> dict[str, int] | None:
    """影像訓練以病例／研究為單位切分（splits.json 的 groups）：回傳各組的病例／研究數，畫面據此說明「三組沒有重疊」。
    結構式訓練（以列切分，沒有 groups）回 None。"""
    groups = (splits or {}).get("groups")
    if not isinstance(groups, dict):
        return None
    return {name: len(groups.get(name) or []) for name in ("train", "validation", "test")}


def run_report(ctx: ProjectContext, state, backend: JobBackend, run: TrainingRun, *,
               source_ip: str | None) -> bytes:
    """可列印的 HTML 報表。只有完成的訓練才有；下載寫 training 稽核。"""
    sync_run(ctx.session, state, backend, run)
    if run.status in (PREPARING, JobStatus.QUEUED.value, JobStatus.RUNNING.value, JobStatus.HELD.value):
        ctx.session.commit()
        raise Conflict(f"訓練 {run.id} 尚未完成，完成後才能下載報表")
    if run.status != JobStatus.SUCCEEDED.value:
        ctx.session.commit()
        raise Conflict(f"訓練 {run.id} 沒有成功完成（{run.status}），沒有可下載的報表")
    model = _model_of(ctx.session, run)
    title = model_titles(ctx.session, run.project_id, ctx.user.username).get(model.id) if model else None
    html = report.build(run=run_out(run), charts=run_charts(state.store, run)["charts"],
                        generated_by=ctx.user.username, title=title, model_name=model.name if model else None)
    data = html.encode("utf-8")
    record(ctx.session, actor=ctx.user.username, category=AuditCategory.TRAINING, action="training.report",
           target=f"training_run:{run.id}", source_ip=source_ip,
           detail={"project_id": run.project_id, "sha256": hashlib.sha256(data).hexdigest()})
    ctx.session.commit()
    return data


def get_version(session: Session, project_id: int, version_id: int) -> DatasetVersion:
    version = session.get(DatasetVersion, version_id)
    if version is None or version.project_id != project_id:
        raise NotFound(f"找不到資料版本 {version_id}")
    return version


def export_source(ctx: ProjectContext, state, run: TrainingRun, *, source_ip: str | None) -> bytes:
    config = {k: v for k, v in run.config.items() if k != "executor"}
    if run.source_key:
        # 這次訓練用的就是使用者的版本；另加這次的 config.json（原有的改名為 config.original.json）
        data = bundle.with_run_config(state.store.get(run.source_key), config)
    else:
        data = bundle.export_source(run.kind, config)
    record(ctx.session, actor=ctx.user.username, category=AuditCategory.TRAINING, action="training.export_source",
           target=f"training_run:{run.id}", source_ip=source_ip,
           detail={"project_id": run.project_id, "sha256": hashlib.sha256(data).hexdigest()})
    ctx.session.commit()
    return data


# ---------------------------------------------------------------- 工作 I/O（Job 容器）

def io_run(session: Session, run_id: int, token: str | None) -> TrainingRun:
    """驗證 run token。不存在的訓練與錯誤的 token 回同樣的 401，不透露訓練是否存在。"""
    run = session.get(TrainingRun, run_id)
    expected = run.io_token_hash if run is not None else "0" * 64
    ok = bool(token) and hmac.compare_digest(_token_hash(token or ""), expected)
    if run is None or not ok or not run.io_token_hash:
        raise Unauthorized("工作憑證無效")
    if run.io_closed or run.status in {s.value for s in TERMINAL}:
        raise Unauthorized("工作憑證已失效（訓練已結束）")
    return run


def io_bundle(session: Session, store: ObjectStore, run: TrainingRun) -> bytes:
    version = session.get(DatasetVersion, run.dataset_version_id)
    source = store.get(run.source_key) if run.source_key else None
    return bundle.build_bundle(store, project_id=run.project_id, config=run.config,
                               manifest=snapshot.load_manifest(store, version), source=source)


def io_artifact(session: Session, store: ObjectStore, run: TrainingRun, name: str, data: bytes) -> dict:
    if name not in ARTIFACTS:
        raise Invalid(f"不接受的產出檔名：{name}（可用：{'、'.join(ARTIFACTS)}）")
    if len(data) > MAX_ARTIFACT_BYTES:
        raise TooLarge(f"產出檔超過上限 {MAX_ARTIFACT_BYTES // 1024 // 1024} MB")
    key = run_prefix(run) + name
    store.put(key, data)
    entry = {"key": key, "sha256": hashlib.sha256(data).hexdigest(), "size": len(data)}
    run.artifacts = {**run.artifacts, name: entry}
    session.commit()
    return {"name": name, "sha256": entry["sha256"], "size": entry["size"]}


def io_complete(session: Session, run: TrainingRun, *, status: str, message: str) -> None:
    if status not in ("succeeded", "failed"):
        raise Invalid("status 必須是 succeeded 或 failed")
    run.reported, run.io_closed = status, True
    if message:
        run.message = message[:1024]
    if status == "failed" and message:
        _report_to_job(session.get(Job, run.job_id) if run.job_id else None, message)
    session.commit()


def _report_to_job(job: Job | None, message: str) -> None:
    """runner 回報的失敗原因也寫進排程工作（jobs.message）：工作 API（job_out）才拿得到 VRAM_OOM 的建議值。
    之後叢集回報的「工作失敗：BackoffLimitExceeded」不會蓋掉（scheduling.sync_job 保留 OOM 訊息）。"""
    if job is not None and message and any(m in message for m in scheduling.OOM_MARKERS) \
            and job.message != message[:512]:
        job.message = message[:512]


# ---------------------------------------------------------------- 模型

def model_out(model: TrainedModel) -> dict[str, Any]:
    return {"id": model.id, "project_id": model.project_id, "run_id": model.run_id, "name": model.name,
            "kind": model.kind, "format": model.format, "sha256": model.sha256, "size": model.size,
            "filename": f"{_slug(model.name)}.{model.format}", "card": model.card, "created_by": model.created_by,
            "created_at": _iso(model.created_at)}


def _slug(name: str) -> str:
    return re.sub(r"[^\w.-]+", "-", name).strip("-") or "model"


def ensure_deployable(model: TrainedModel) -> None:
    """使用者程式產生、引用了平台不允許類別的模型（runner 在訓練結束時檢查，寫在模型卡）：只能下載，
    不能在平台推論或部署。平台範本的模型卡沒有 deployable，一律可以。"""
    card = model.card or {}
    if card.get("deployable") is False:
        raise Conflict(card.get("deploy_blocked") or "這個模型使用自訂程式，不能在平台推論或部署，只能下載在平台外使用")


def get_model(session: Session, project_id: int, model_id: int) -> TrainedModel:
    model = session.get(TrainedModel, model_id)
    if model is None or model.project_id != project_id:
        raise NotFound(f"找不到模型 {model_id}")
    return model


def list_models(session: Session, project_id: int) -> list[TrainedModel]:
    return list(session.scalars(select(TrainedModel).where(TrainedModel.project_id == project_id)
                                .order_by(TrainedModel.id)))


def download_model(ctx: ProjectContext, store: ObjectStore, model: TrainedModel, *,
                   source_ip: str | None) -> bytes:
    try:
        data = store.get(model.object_key)
    except ObjectNotFound:
        raise NotFound(f"模型 {model.id} 的檔案已不存在") from None
    if hashlib.sha256(data).hexdigest() != model.sha256:
        raise Conflict(f"模型 {model.id} 的檔案與登記的雜湊不符，請重新訓練")
    record(ctx.session, actor=ctx.user.username, category=AuditCategory.TRAINING, action="model.download",
           target=f"model:{model.id}", source_ip=source_ip,
           detail={"project_id": model.project_id, "sha256": model.sha256, "format": model.format})
    ctx.session.commit()
    return data


_BUSY_INFERENCE = ("queued", "running", "held")
_ACTIVE_RUN = {"preparing": "準備資料中", "queued": "等待中", "running": "執行中", "held": "已暫存"}


def _check_model_deletable(session: Session, model: TrainedModel, *, via_run: bool = False) -> None:
    """部署中（有線上端點）或還有批次推論沒結束的模型不能刪（409）。"""
    what = f"訓練 #{model.run_id} 產生的模型「{model.name}」" if via_run else f"模型「{model.name}」"
    deployments = session.scalars(select(Deployment.name).where(Deployment.model_id == model.id)
                                  .order_by(Deployment.id)).all()
    if deployments:
        raise Conflict(f"{what}部署中（{'、'.join(deployments)}），請先到「模型部署」停止部署再刪除")
    busy = session.scalar(select(func.count()).select_from(InferenceRecord).where(
        InferenceRecord.model_id == model.id, InferenceRecord.status.in_(_BUSY_INFERENCE))) or 0
    if busy:
        raise Conflict(f"{what}還有 {busy} 筆批次推論在排隊或執行，請等完成或取消後再刪除")


def _drop_model_rows(session: Session, model: TrainedModel) -> list[int]:
    """刪掉模型與它的推論紀錄（含批次排程資訊），不依賴資料庫的 ON DELETE CASCADE。只 flush；回傳推論紀錄編號。"""
    records = session.scalars(select(InferenceRecord).where(InferenceRecord.model_id == model.id)
                              .order_by(InferenceRecord.id)).all()
    record_ids = [r.id for r in records]
    if record_ids:
        session.execute(delete(InferenceBatch).where(InferenceBatch.record_id.in_(record_ids))
                        .execution_options(synchronize_session=False))
    for row in records:
        session.delete(row)
    session.flush()
    session.delete(model)
    session.flush()
    return record_ids


def _delete_keys(store, keys: list[str], what: str) -> int:
    """commit 之後盡力刪物件儲存的檔案；回傳失敗數。留下的是看不到的孤兒檔，刪除專案時整個專案前綴會清掉。"""
    failed = 0
    for key in keys:
        try:
            store.delete(key)
        except Exception:
            log.warning("刪除%s的檔案 %s 失敗", what, key, exc_info=True)
            failed += 1
    return failed


def _after_model_delete(ctx: ProjectContext, state, project_id: int, model_id: int, record_ids: list[int]) -> int:
    """commit 之後：刪推論結果檔、從推論服務卸下（失敗寫進待清理清單重試）。回傳結果檔刪除失敗數。"""
    from app import project_cleanup

    store = getattr(state, "store", None)
    failed = 0
    if store is not None:
        for rid in record_ids:
            try:
                keys = store.list(f"projects/{project_id}/inference/{rid}/")
            except Exception:
                log.warning("列出推論結果檔失敗（紀錄 %s）", rid, exc_info=True)
                failed += 1
                continue
            failed += _delete_keys(store, keys, f"模型 {model_id} 推論結果")
    backend = project_cleanup.inference_backend(state)
    if backend is not None:
        try:
            backend.unload(model_id)    # 沒有載入過的模型也回成功
        except Exception:
            log.warning("從推論服務卸下模型 %s 失敗，寫進待清理清單", model_id, exc_info=True)
            ctx.session.add(project_cleanup.StorageCleanupTask(kind=project_cleanup.INFERENCE_MODEL,
                                                              ref=str(model_id), project_id=project_id))
            ctx.session.commit()
    return failed


def delete_model(ctx: ProjectContext, state, model: TrainedModel, *, source_ip: str | None) -> dict[str, Any]:
    """從模型清單刪除模型（清理測試用的舊模型）。呼叫端已驗證 Training 權限與模型屬於這個專案。

    - 部署中或批次推論未結束的模型不能刪（409）。
    - 一併刪除：這個模型的推論服務歷史紀錄與結果檔（物件儲存 projects/{專案}/inference/{紀錄}/）。
    - 保留：產生這個模型的訓練紀錄、訓練產物（模型檔是訓練產物的一部分，與訓練紀錄共用同一個物件）與 MLflow 紀錄；
      訓練紀錄仍可在「建模管理」查看。要連檔案一起刪，改刪訓練紀錄（delete_run）。
    - 推論服務記憶體裡載入過的模型盡力卸下；失敗時寫進待清理清單，之後的清理會重試。
    """
    _check_model_deletable(ctx.session, model)
    project_id, model_id = model.project_id, model.id
    detail = {"project_id": project_id, "name": model.name, "kind": model.kind, "run_id": model.run_id,
              "sha256": model.sha256}
    record_ids = _drop_model_rows(ctx.session, model)
    record(ctx.session, actor=ctx.user.username, category=AuditCategory.TRAINING, action="model.delete",
           target=f"model:{model_id}", source_ip=source_ip, detail=detail | {"inference_records": len(record_ids)})
    ctx.session.commit()
    failed = _after_model_delete(ctx, state, project_id, model_id, record_ids)
    return {"id": model_id, "inference_records": len(record_ids), "result_files_failed": failed}


def delete_run(ctx: ProjectContext, state, backend: JobBackend, run_id: int, *, source_ip: str | None
               ) -> dict[str, Any]:
    """刪除訓練紀錄（清理失敗或測試用的訓練）。呼叫端已驗證 Training 權限；這裡驗證訓練屬於這個專案。

    - 等待中、執行中、已暫存（排程狀態不是已完成／失敗／已取消）的訓練不能刪（409）：要先按「取消」。
    - 產生的模型部署中或批次推論未結束時不能刪（409），規則與刪除模型相同。
    - 一併刪除：產生的模型（含推論紀錄與結果檔）、匯入環節紀錄，以及物件儲存中這次訓練的檔案
      （projects/{專案}/training/runs/{編號}/：產出的模型檔、指標、日誌、原始碼）。被其他訓練共用的原始碼
      （依原版本重跑會沿用同一份原始碼）不刪。
    - 保留：資料版本（其他訓練可能共用）、排程工作紀錄（運算資源用量統計）、MLflow 紀錄（實驗追蹤的歷史；
      平台的追蹤介面沒有刪除功能，避免刪錯其他紀錄）。
    - 檔案在 commit 之後才刪；刪除失敗只留下看不到的孤兒檔，不影響刪除結果。
    """
    run = get_run(ctx.session, ctx.project.id, run_id)
    sync_run(ctx.session, state, backend, run)
    ctx.session.commit()
    if run.status in _ACTIVE_RUN:
        raise Conflict(f"訓練 #{run.id} {_ACTIVE_RUN[run.status]}，請先按「取消」停止這次訓練再刪除")
    model = _model_of(ctx.session, run)
    if model is not None:
        _check_model_deletable(ctx.session, model, via_run=True)
    project_id = run.project_id
    prefix = run_prefix(run)
    shared = set(ctx.session.scalars(select(TrainingRun.source_key).where(
        TrainingRun.id != run.id, TrainingRun.source_key.is_not(None))))
    detail = {"project_id": project_id, "name": run.name, "kind": run.kind, "status": run.status,
              "created_by": run.created_by, "dataset_version_id": run.dataset_version_id,
              "tracking_run_id": run.tracking_run_id}
    model_id, record_ids = None, []
    if model is not None:
        model_id = model.id
        detail |= {"model_id": model_id, "model_name": model.name, "model_sha256": model.sha256}
        record_ids = _drop_model_rows(ctx.session, model)
        detail["inference_records"] = len(record_ids)
    stages = ctx.session.scalar(select(RunStages).where(RunStages.run_id == run.id))
    if stages is not None:
        ctx.session.delete(stages)
        ctx.session.flush()
    ctx.session.delete(run)
    record(ctx.session, actor=ctx.user.username, category=AuditCategory.TRAINING, action="training.delete",
           target=f"training_run:{run_id}", source_ip=source_ip, detail=detail)
    ctx.session.commit()

    failed = 0
    if model_id is not None:
        failed += _after_model_delete(ctx, state, project_id, model_id, record_ids)
    store = getattr(state, "store", None)
    files = 0
    if store is not None:
        try:
            keys = [k for k in store.list(prefix) if k not in shared]
        except Exception:
            log.warning("列出訓練 %s 的檔案失敗", run_id, exc_info=True)
            keys, failed = [], failed + 1
        files = len(keys)
        failed += _delete_keys(store, keys, f"訓練 {run_id}")
    return {"id": run_id, "model_id": model_id, "files": files, "files_failed": failed}


# ---------------------------------------------------------------- 推論

def _load(backend: InferenceBackend, session: Session, store: ObjectStore, model: TrainedModel) -> None:
    run = session.get(TrainingRun, model.run_id)
    schema = None
    if model.kind in cfg.TABULAR_KINDS:
        manifest = snapshot.load_manifest(store, session.get(DatasetVersion, run.dataset_version_id))
        ref = manifest["items"][0]["files"]["schema"]
        schema = json.loads(store.get(snapshot.blob_key(model.project_id, ref["blob"])))
    backend.load(model.id, model=store.get(model.object_key), card=model.card,
                 preprocess=_artifact(store, run, "preprocess.pkl"), schema=schema)


def _predict(backend: InferenceBackend, session: Session, store: ObjectStore, model: TrainedModel, call):
    """推論服務重啟後會忘記模型：查無模型時重新推送一次再重試。"""
    try:
        return call()
    except ModelNotLoaded:
        _load(backend, session, store, model)
        return call()


def _prediction_column(columns: list[str]) -> str:
    name, n = "prediction", 1
    while name in columns:
        n += 1
        name = f"prediction_{n}"
    return name


def _read_csv(data: bytes) -> tuple[list[str], list[list[str]]]:
    try:
        rows = list(csv.reader(io.StringIO(data.decode("utf-8-sig"))))
    except (UnicodeDecodeError, csv.Error) as exc:
        raise Invalid(f"CSV 無法解析：{exc}") from None
    if not rows or not rows[0]:
        raise Invalid("CSV 沒有標頭列")
    header = rows[0]
    body = [r for r in rows[1:] if r]
    if any(len(r) != len(header) for r in body):
        raise Invalid("CSV 有資料列的欄位數與標頭不同")
    return header, body


def _write_csv(header: list[str], rows: list[list[Any]]) -> bytes:
    out = io.StringIO()
    writer = csv.writer(out, lineterminator="\n")
    writer.writerow(header)
    writer.writerows(rows)
    return out.getvalue().encode("utf-8")


def positive_label(model: TrainedModel) -> str | None:
    """二元分類的陽性類別：訓練資料的類別排序後的第二個（scikit-learn 的 classes_[1]；0／1 時是「1」），
    與 ROC、敏感度、metrics.json 的 labels.positive 相同。不是二元分類時為 None。"""
    classes = (model.card or {}).get("classes") or []
    return str(classes[1]) if model.kind == "tabular_classification" and len(classes) == 2 else None


def _same_label(a: Any, b: str) -> bool:
    if str(a) == b:
        return True
    try:
        return float(a) == float(b)
    except (TypeError, ValueError):
        return False


def chance_phrase(target: str | None, positive: str, labels: dict | None = None) -> str:
    """二元分類的機率怎麼稱呼。訓練時設了陽性類別的顯示名稱（例如 1 →「兩年內死亡」）就說「兩年內死亡機率」；
    只設了 Target 的顯示名稱就說「兩年內死亡＝1 的機率」；都沒設時與先前相同「death_within_24m＝1 的機率」。"""
    labels = labels or {}
    shown = plain_label(positive)
    classes = labels.get("classes") or {}
    named = classes.get(shown) or classes.get(str(positive))
    if named:
        return f"{named}機率"
    return f"{labels.get('target') or target or '結果'}＝{shown} 的機率"


def plain_label(value: Any) -> str:
    """整數類別在舊模型存成「1.0」（前處理把整數 Target 轉成小數）：說明文字寫成「1」。"""
    text = str(value)
    return re.sub(r"^(-?\d+)\.0+$", r"\1", text)


def factors_text(factors: list[dict] | None, prediction: Any, *, target: str | None, positive: str | None,
                 classify: bool, labels: dict | None = None) -> str:
    """每位病人的主要因素（推論服務以 SHAP 算出）寫成一句白話，例如
    「age 72 → 提高 diagnosis＝1 的機率；smoker＝current → 提高 diagnosis＝1 的機率」。
    類別欄（前處理 One-Hot 併回原本欄位的因素，category＝True）寫成「欄位＝值」；訓練時設了欄位的顯示名稱
    （labels.columns）就用中文名稱，例如「腫瘤數目＝multinodular」。
    二元分類說陽性的機率，多類別說預測的那一類，迴歸說預測值。沒有解釋（舊模型、無法預測）時是空字串。"""
    if not factors or prediction is None:
        return ""
    labels = labels or {}
    columns, classes = labels.get("columns") or {}, labels.get("classes") or {}
    what = labels.get("target") or target or "結果"
    parts = []
    for f in factors:
        up = f.get("direction") == "up"
        value = f.get("value")
        name = columns.get(str(f.get("feature")), f.get("feature"))
        joint = "＝" if f.get("category") else " "
        shown = f"{name}{joint}{value}" if value is not None else f"{name} 缺值"
        if f.get("missing") and value is not None:
            shown = f"{name} 缺值（以 {value} 計算）"
        if positive is not None:
            effect = f"{'提高' if up else '降低'} {chance_phrase(target, positive, labels)}"
        elif classify:
            effect = f"{'支持' if up else '不利於'}預測為「{classes.get(str(prediction), prediction)}」"
        else:
            effect = f"使預測的 {what} {'升高' if up else '降低'}"
        parts.append(f"{shown} → {effect}")
    return "；".join(parts)


def _tabular_result(header: list[str], rows: list[list[str]], answer: dict[str, Any], *,
                    target: str | None = None, positive: str | None = None,
                    classify: bool = True, labels: dict | None = None) -> tuple[bytes, dict]:
    """在原始資料後面加預測欄。分類模型另加「預測類別的機率」欄（0～1，`prediction_probability`，意義不變）；
    二元分類（positive 不是 None）再加「陽性類別的機率」欄 `prediction_positive_probability`，放在 `prediction`
    前面，最後三欄維持 `prediction, prediction_probability, prediction_note`（驗收測試與外部程式依賴）。
    陽性的機率由預測類別與其機率換算：預測為陽性時是 p，否則 1 − p（二元分類兩類機率相加為 1）。
    說明欄寫成中文：二元分類「diagnosis＝1 的機率 6%」，多類別「預測為「b」的機率 70%」；無法預測時寫原因。
    迴歸沒有機率欄。推論服務有回傳每位病人的主要因素（SHAP）時，另加「主要因素」欄 `prediction_factors`，
    同樣放在 `prediction` 前面；舊模型沒有這一欄。"""
    predictions, notes = answer.get("predictions", []), answer.get("notes") or [None] * len(rows)
    if len(predictions) != len(rows):
        raise InferenceError(f"推論服務回傳 {len(predictions)} 筆，輸入是 {len(rows)} 筆")
    probabilities = answer.get("probabilities") or [None] * len(rows)
    with_probability = any(p is not None for p in probabilities)
    binary = with_probability and positive is not None
    explanations = answer.get("explanations")
    with_factors = isinstance(explanations, list) and len(explanations) == len(rows)
    column = _prediction_column(header)
    out_header = (header + ([f"{column}_positive_probability"] if binary else [])
                  + ([f"{column}_factors"] if with_factors else []) + [column]
                  + ([f"{column}_probability"] if with_probability else []) + [f"{column}_note"])
    out_rows = []
    for index, (row, p, prob, note) in enumerate(zip(rows, predictions, probabilities, notes)):
        factors = [factors_text(explanations[index], p, target=target, positive=positive if binary else None,
                                classify=classify, labels=labels)] if with_factors else []
        chance = None
        if p is not None and prob is not None and binary:
            chance = prob if _same_label(p, positive) else round(1 - prob, 4)
            note = f"{chance_phrase(target, positive, labels)} {chance:.0%}" + (f"（{note}）" if note else "")
        elif p is not None and prob is not None:   # 補過缺值的列：機率後面附上補了什麼
            note = f"預測為「{p}」的機率 {prob:.0%}" + (f"（{note}）" if note else "")
        out_rows.append(row + (["" if chance is None else chance] if binary else []) + factors + ["" if p is None else p]
                        + (["" if prob is None else prob] if with_probability else []) + [note or ""])
    unpredicted = sum(1 for p in predictions if p is None)
    extra = {"prediction_column": column, "unpredicted": unpredicted}
    if binary:
        extra["positive_label"] = positive
    return _write_csv(out_header, out_rows), extra


def _record(session: Session, *, model: TrainedModel, mode: str, user: str, status: str, count: int,
            input_: dict, message: str = "", deployment: Deployment | None = None,
            source_ip: str | None, action: str) -> InferenceRecord:
    row = InferenceRecord(project_id=model.project_id, model_id=model.id, mode=mode, status=status, user=user,
                          count=count, input=input_, message=message[:1024],
                          deployment_id=deployment.id if deployment else None)
    session.add(row)
    session.flush()
    record(session, actor=user, category=AuditCategory.INFERENCE, action=action, target=f"inference:{row.id}",
           result="success" if status == "succeeded" else "failure", source_ip=source_ip,
           detail={"project_id": model.project_id, "model_id": model.id, "mode": mode, "count": count,
                   "deployment": deployment.name if deployment else None, **({"message": message} if message else {})})
    return row


def _store_result(store: ObjectStore, row: InferenceRecord, data: bytes, fmt: str) -> None:
    row.result_key = f"projects/{row.project_id}/inference/{row.id}/result.{fmt}"
    row.result_format = fmt
    store.put(row.result_key, data)


def _run_inference(session: Session, state, backend: InferenceBackend, *, model: TrainedModel, mode: str,
                   user: str, input_: dict, source_ip: str | None, action: str, tabular: bytes | None = None,
                   images: list[ImageInput] | None = None, deployment: Deployment | None = None) -> InferenceRecord:
    store: ObjectStore = state.store
    try:
        if tabular is not None:
            header, rows = _read_csv(tabular)
            answer = _predict(backend, session, store, model, lambda: backend.predict_tabular(model.id, tabular))
            data, extra = _tabular_result(header, rows, answer, target=(model.card or {}).get("target"),
                                          positive=positive_label(model),
                                          classify=model.kind == "tabular_classification",
                                          labels=(model.card or {}).get("labels"))
            fmt, count = "csv", len(rows)
        else:
            answer = _predict(backend, session, store, model, lambda: backend.predict_images(model.id, images))
            results = answer.get("results", [])
            body = {"model_id": model.id, "kind": model.kind, "label_names": model.card.get("label_names", []),
                    "results": results, "blocked": input_.get("blocked", [])}
            data, fmt, count, extra = json.dumps(body, ensure_ascii=False).encode("utf-8"), "json", len(results), {}
    except (InferenceError, TrainingError) as exc:
        session.rollback()
        _record(session, model=model, mode=mode, user=user, status="failed", count=0, input_=input_,
                message=str(exc), deployment=deployment, source_ip=source_ip, action=action)
        session.commit()
        if isinstance(exc, TrainingError):
            raise
        raise _inference_error(exc) from exc
    row = _record(session, model=model, mode=mode, user=user, status="succeeded", count=count,
                  input_={**input_, **extra}, deployment=deployment, source_ip=source_ip, action=action)
    _store_result(store, row, data, fmt)
    session.commit()
    return row


class BadGateway(TrainingError):
    status_code = 502


def _inference_error(exc: InferenceError) -> TrainingError:
    if isinstance(exc, InferenceRejected):
        return Invalid(str(exc))
    return (Unavailable if exc.status_code == 503 else BadGateway)(str(exc))


def inference_backend(state) -> InferenceBackend:
    backend = getattr(state, "inference_backend", None)
    if backend is None:
        from app.training.inference import inference_from_env

        backend = inference_from_env(os.environ)
        if backend is None:
            raise Unavailable("推論服務尚未設定（INFERENCE_URL）")
        state.inference_backend = backend
    return backend


def _splits(store: ObjectStore, session: Session, model: TrainedModel) -> dict[str, Any]:
    splits = _json_artifact(store, session.get(TrainingRun, model.run_id), "splits.json")
    if splits is None:
        raise Conflict("這次訓練沒有留下切分紀錄，無法依切分做批次推論")
    return splits


def image_format(name: str, data: bytes) -> str:
    lower = name.lower()
    for suffix, fmt in sorted(FORMATS.items(), key=lambda kv: -len(kv[0])):
        if lower.endswith(suffix):
            return fmt
    if data[128:132] == b"DICM":
        return "dicom"
    raise Invalid(f"無法判斷「{name}」的影像格式（支援 .dcm、.nii、.nii.gz、.mha、.png、.npy）")


def upload_inference(ctx: ProjectContext, state, *, model: TrainedModel, files: list[tuple[str, bytes]],
                     source_ip: str | None, blocked: list[dict] | None = None,
                     source: str | None = None) -> InferenceRecord:
    if not files:
        raise Invalid("請上傳至少一個檔案")
    if sum(len(d) for _, d in files) > MAX_INFERENCE_BYTES:
        raise TooLarge(f"上傳檔案超過上限 {MAX_INFERENCE_BYTES // 1024 // 1024} MB")
    ensure_deployable(model)
    backend = inference_backend(state)
    input_ = {"files": [{"name": n, "size": len(d), "sha256": hashlib.sha256(d).hexdigest()} for n, d in files]}
    if blocked:
        input_["blocked"] = blocked          # 掃毒攔下的檔案：不推論，留在紀錄與結果裡
    if source:
        input_["source"] = source            # try＝網頁的單人試用；mode 仍是 upload，稽核不變
    common = dict(model=model, mode="upload", user=ctx.user.username, input_=input_, source_ip=source_ip,
                  action="inference.upload")
    if model.kind in cfg.TABULAR_KINDS:
        if len(files) != 1:
            raise Invalid("結構式模型一次只能上傳一個 CSV")
        return _run_inference(ctx.session, state, backend, tabular=files[0][1], **common)
    images = [ImageInput(name=n, data=d, format=image_format(n, d)) for n, d in files]
    return _run_inference(ctx.session, state, backend, images=images, **common)


def record_out(row: InferenceRecord) -> dict[str, Any]:
    batch = row.batch if row.mode == "batch" else None      # 批次推論的排程資訊；其他方式為 null
    return {"id": row.id, "project_id": row.project_id, "model_id": row.model_id,
            "deployment_id": row.deployment_id, "mode": row.mode, "status": row.status, "user": row.user,
            "count": row.count, "input": row.input, "message": row.message, "result_format": row.result_format,
            "has_result": bool(row.result_key), "created_at": _iso(row.created_at),
            "job_id": batch.job_id if batch else None, "started_at": _iso(batch.started_at) if batch else None,
            "finished_at": _iso(batch.finished_at) if batch else None,
            # 失敗的推論：原因類別、為什麼、下一步（failures.py；2026-12-18）
            "failure": failures.describe(failures.classify_text(row.message)) if row.status == "failed" else None}


def list_records(session: Session, model: TrainedModel) -> list[InferenceRecord]:
    return list(session.scalars(select(InferenceRecord).where(InferenceRecord.model_id == model.id)
                                .order_by(InferenceRecord.id.desc())))


def deployment_records(session: Session, deployment: Deployment) -> list[InferenceRecord]:
    """經這個部署端點的推論紀錄（程式呼叫與網頁的線上推論測試），新的在前。"""
    return list(session.scalars(select(InferenceRecord).where(InferenceRecord.deployment_id == deployment.id)
                                .order_by(InferenceRecord.id.desc())))


def get_record(session: Session, project_id: int, record_id: int) -> InferenceRecord:
    row = session.get(InferenceRecord, record_id)
    if row is None or row.project_id != project_id:
        raise NotFound(f"找不到推論紀錄 {record_id}")
    return row


def result_bytes(store: ObjectStore, row: InferenceRecord) -> bytes:
    if row.status in ("queued", "running", "held"):
        label = {"queued": "排隊中", "running": "執行中", "held": "已暫存"}[row.status]
        raise Conflict(f"推論 {row.id} 尚未完成（{label}），請稍後再下載")
    if not row.result_key:
        raise NotFound(f"推論紀錄 {row.id} 沒有結果（{row.message or row.status}）")
    try:
        return store.get(row.result_key)
    except ObjectNotFound:
        raise NotFound(f"推論紀錄 {row.id} 的結果檔已不存在") from None


def result_view(store: ObjectStore, row: InferenceRecord) -> dict[str, Any]:
    out = record_out(row)
    if not row.result_key:
        return out | {"result": None}
    data = result_bytes(store, row)
    if row.result_format == "csv":
        header, rows = _read_csv(data)
        return out | {"result": {"columns": header, "rows": rows,
                                 "prediction_column": row.input.get("prediction_column"),
                                 "positive_label": row.input.get("positive_label")}}
    return out | {"result": json.loads(data)}


# ---------------------------------------------------------------- 線上部署

def _title(session: Session, row: Deployment) -> str:
    title = session.scalar(select(DeploymentTitle.title).where(DeploymentTitle.deployment_id == row.id))
    if title:
        return title
    model = session.get(TrainedModel, row.model_id)
    return model.name if model else row.name


def without_platform_access(session: Session, project_id: int, users: list[str]) -> list[str]:
    """授權帳號中不是本專案成員、或沒有 Prediction 權限的人：登入後在「推論服務管理」看不到這個模型，
    只能用程式呼叫線上端點。"""
    if not users:
        return []
    rows = session.execute(select(User.username, Membership.permissions)
                           .join(Membership, Membership.user_id == User.id)
                           .where(Membership.project_id == project_id, User.username.in_(users))).all()
    able = {name for name, perms in rows if Permission.PREDICTION.value in (perms or [])}
    return [u for u in users if u not in able]


def deployment_out(row: Deployment, session: Session | None = None) -> dict[str, Any]:
    out = {"id": row.id, "project_id": row.project_id, "model_id": row.model_id, "name": row.name,
           "allowed_users": row.allowed_users, "open_to_all": bool(row.open_to_all),
           "endpoint": f"/api/inference/{row.name}/predict",
           "created_by": row.created_by, "created_at": _iso(row.created_at)}
    if session is not None:
        model = session.get(TrainedModel, row.model_id)
        # 模型名稱與種類：清單顯示用，網頁的試呼叫依種類決定送 JSON rows 或上傳影像
        out["model_name"] = model.name if model else None
        out["model_kind"] = model.kind if model else None
        out["title"] = _title(session, row)
        out["cannot_use_in_platform"] = ([] if row.open_to_all else
                                         without_platform_access(session, row.project_id, list(row.allowed_users)))
        from app.training import flow_stages

        out["stage_lock"] = flow_stages.lock_out(session, row.id)      # 由匯入的 deploy.json 控制時
    return out


def model_titles(session: Session, project_id: int, username: str | None = None) -> dict[int, str]:
    """模型編號 → 顯示名稱（分享時取的名稱）。一個模型分享多次時：優先用分享給這位使用者的最新一次，
    否則用最新一次分享。沒有分享過的模型不在結果中（畫面改用模型名稱）。"""
    rows = session.execute(select(Deployment.model_id, Deployment.allowed_users, Deployment.open_to_all,
                                  DeploymentTitle.title)
                           .join(DeploymentTitle, DeploymentTitle.deployment_id == Deployment.id)
                           .where(Deployment.project_id == project_id).order_by(Deployment.id)).all()
    newest: dict[int, str] = {}
    mine: dict[int, str] = {}
    for model_id, users, open_to_all, title in rows:
        newest[model_id] = title
        if username and (open_to_all or username in (users or [])):
            mine[model_id] = title
    return newest | mine


def shared_with(session: Session, project_id: int, username: str) -> dict[int, str]:
    """分享給這位使用者的模型（模型編號 → 分享者）：部署的授權帳號包含他。"""
    out: dict[int, str] = {}
    for row in list_deployments(session, project_id):
        if allows(row, username) and row.created_by != username:
            out.setdefault(row.model_id, row.created_by)
    return out


def _auto_name(session: Session, model: TrainedModel) -> str:
    base = f"model-{model.id}"
    taken = set(session.scalars(select(Deployment.name).where(Deployment.name.like(f"{base}%"))))
    if base not in taken:
        return base
    n = 2
    while f"{base}-{n}" in taken:
        n += 1
    return f"{base}-{n}"


def allows(deployment: Deployment, username: str) -> bool:
    """這個帳號能不能呼叫部署：開放給所有帳號，或在授權帳號清單內。"""
    return bool(deployment.open_to_all) or username in (deployment.allowed_users or [])


def _open_to_all(value: Any) -> bool:
    if not isinstance(value, bool):
        raise Invalid("open_to_all 必須是 true 或 false")
    return value


def _users(session: Session, names: Any) -> list[str]:
    if not isinstance(names, list) or not all(isinstance(n, str) and n for n in names):
        raise Invalid("allowed_users 必須是帳號名稱的清單")
    names = sorted(set(names))
    known = set(session.scalars(select(User.username).where(User.username.in_(names)))) if names else set()
    missing = [n for n in names if n not in known]
    if missing:
        raise Invalid(f"帳號不存在：{'、'.join(missing)}")
    return names


def get_deployment(session: Session, project_id: int, deployment_id: int) -> Deployment:
    row = session.get(Deployment, deployment_id)
    if row is None or row.project_id != project_id:
        raise NotFound(f"找不到部署 {deployment_id}")
    return row


def list_deployments(session: Session, project_id: int) -> list[Deployment]:
    return list(session.scalars(select(Deployment).where(Deployment.project_id == project_id)
                                .order_by(Deployment.id)))


def create_deployment(ctx: ProjectContext, state, *, model: TrainedModel, name: Any, allowed_users: Any,
                      source_ip: str | None, title: Any = None, open_to_all: Any = False) -> Deployment:
    """name 是網址上的技術名稱（小寫英數字與 -）；沒給時自動產生 model-{模型編號}。
    title 是給人看的顯示名稱（可用中文），沒給時用模型名稱。
    open_to_all：開放給所有帳號（含之後新增的帳號），這時 allowed_users 仍保留（取消開放後照清單授權）。"""
    if name is None or name == "":
        name = _auto_name(ctx.session, model)
    if not isinstance(name, str) or not _NAME.match(name):
        raise Invalid("部署名稱只能用小寫英數字與連字號，開頭結尾必須是英數字，最多 63 字")
    if title is not None and (not isinstance(title, str) or len(title.strip()) > 128):
        raise Invalid("顯示名稱最多 128 字")
    ensure_deployable(model)
    title = (title or "").strip() or model.name
    users = _users(ctx.session, allowed_users)
    everyone = _open_to_all(open_to_all)
    if ctx.session.scalar(select(Deployment).where(Deployment.name == name)):
        raise Conflict(f"部署名稱「{name}」已被使用")
    try:
        _load(inference_backend(state), ctx.session, state.store, model)
    except InferenceError as exc:
        raise _inference_error(exc) from exc
    row = Deployment(project_id=ctx.project.id, model_id=model.id, name=name, allowed_users=users,
                     open_to_all=everyone, created_by=ctx.user.username)
    ctx.session.add(row)
    ctx.session.flush()
    ctx.session.add(DeploymentTitle(deployment_id=row.id, project_id=ctx.project.id, title=title[:128]))
    record(ctx.session, actor=ctx.user.username, category=AuditCategory.INFERENCE, action="deployment.create",
           target=f"deployment:{row.id}", source_ip=source_ip,
           detail={"project_id": ctx.project.id, "model_id": model.id, "name": name, "allowed_users": users,
                   "open_to_all": everyone})
    ctx.session.commit()
    return row


def set_access(ctx: ProjectContext, deployment: Deployment, *, allowed_users: Any,
               source_ip: str | None, open_to_all: Any = None) -> Deployment:
    """改授權帳號；open_to_all 為 None 時不改「開放給所有帳號」。"""
    from app.training import flow_stages

    if flow_stages.deployment_lock(ctx.session, deployment.id) is not None:
        raise Conflict("這個部署由匯入的 deploy.json 控制，可呼叫的帳號不能在這裡修改；"
                       "請到建模管理該訓練設定的「各階段處理程式碼」修改部署階段，或改回用介面設定")
    users = _users(ctx.session, allowed_users)
    everyone = bool(deployment.open_to_all) if open_to_all is None else _open_to_all(open_to_all)
    before, before_all = list(deployment.allowed_users), bool(deployment.open_to_all)
    deployment.allowed_users = users
    deployment.open_to_all = everyone
    record(ctx.session, actor=ctx.user.username, category=AuditCategory.INFERENCE, action="deployment.access",
           target=f"deployment:{deployment.id}", source_ip=source_ip,
           detail={"project_id": deployment.project_id, "name": deployment.name, "before": before, "after": users,
                   "open_to_all_before": before_all, "open_to_all_after": everyone})
    ctx.session.commit()
    return deployment


def delete_deployment(ctx: ProjectContext, state, deployment: Deployment, *, source_ip: str | None) -> None:
    from app.training import flow_stages

    flow_stages.drop_deployment_locks(ctx.session, state.store, deployment)
    for title in ctx.session.scalars(select(DeploymentTitle).where(DeploymentTitle.deployment_id == deployment.id)):
        ctx.session.delete(title)
    ctx.session.flush()
    ctx.session.delete(deployment)
    record(ctx.session, actor=ctx.user.username, category=AuditCategory.INFERENCE, action="deployment.delete",
           target=f"deployment:{deployment.id}", source_ip=source_ip,
           detail={"project_id": deployment.project_id, "name": deployment.name})
    ctx.session.commit()


def rows_to_csv(model: TrainedModel, rows: Any) -> bytes:
    if not isinstance(rows, list) or not rows or not all(isinstance(r, dict) for r in rows):
        raise Invalid("rows 必須是非空的物件清單，每個物件是一筆資料（欄位名稱 → 值）")
    if len(rows) > MAX_ONLINE_ROWS:
        raise Invalid(f"一次最多 {MAX_ONLINE_ROWS} 筆")
    header: list[str] = []
    for row in rows:
        for key in row:
            if key not in header:
                header.append(str(key))
    return _write_csv(header, [["" if row.get(k) is None else row.get(k) for k in header] for row in rows])


def authorised_deployment(session: Session, *, name: str, user: User, source_ip: str | None) -> Deployment:
    deployment = session.scalar(select(Deployment).where(Deployment.name == name))
    if deployment is None or not allows(deployment, user.username):
        # 不存在與未授權回同樣的 403，不透露部署是否存在；拒絕也留稽核
        record(session, actor=user.username, category=AuditCategory.INFERENCE, action="inference.online",
               target=f"deployment:{name}"[:128], result="denied", source_ip=source_ip,
               detail={"deployment": name[:128], "reason": "not_authorized"})
        session.commit()
        raise Forbidden("你沒有呼叫這個推論服務的授權")
    return deployment


def online_predict(session: Session, state, *, name: str, user: User, rows: Any = None,
                   files: list[tuple[str, bytes]] | None = None, source_ip: str | None,
                   blocked: list[dict] | None = None, mode: str = "online") -> dict[str, Any]:
    """mode：推論紀錄的方式。REST 為 online（程式呼叫），gRPC 為 grpc（程式呼叫（gRPC））；其餘處理完全相同。"""
    deployment = authorised_deployment(session, name=name, user=user, source_ip=source_ip)
    model = session.get(TrainedModel, deployment.model_id)
    backend = inference_backend(state)
    common = dict(model=model, mode=mode, user=user.username, source_ip=source_ip, action="inference.online",
                  deployment=deployment)
    if model.kind in cfg.TABULAR_KINDS:
        data = rows_to_csv(model, rows)
        row = _run_inference(session, state, backend, tabular=data, input_={"rows": len(rows)}, **common)
        header, body = _read_csv(result_bytes(state.store, row))
        column = row.input["prediction_column"]
        index, note = header.index(column), header.index(f"{column}_note")
        prob = header.index(f"{column}_probability") if f"{column}_probability" in header else None
        out = {"inference_id": row.id, "deployment": name, "model_id": model.id,
               "predictions": [r[index] if r[index] != "" else None for r in body],
               "notes": [r[note] or None for r in body]}
        if prob is not None:
            out["probabilities"] = [float(r[prob]) if r[prob] != "" else None for r in body]
        if f"{column}_factors" in header:      # 每位病人的主要因素（白話）；舊模型沒有
            at = header.index(f"{column}_factors")
            out["factors"] = [r[at] or None for r in body]
        positive = f"{column}_positive_probability"
        if row.input.get("positive_label") is not None and positive in header:   # 二元分類：陽性類別的機率
            at = header.index(positive)
            out["positive_label"] = row.input["positive_label"]
            out["positive_probabilities"] = [float(r[at]) if r[at] != "" else None for r in body]
        return out
    if not files:
        raise Invalid("請上傳至少一個影像檔")
    if sum(len(d) for _, d in files) > MAX_INFERENCE_BYTES:
        raise TooLarge(f"上傳檔案超過上限 {MAX_INFERENCE_BYTES // 1024 // 1024} MB")
    images = [ImageInput(name=n, data=d, format=image_format(n, d)) for n, d in files]
    input_ = {"files": [{"name": n, "size": len(d)} for n, d in files]} | ({"blocked": blocked} if blocked else {})
    row = _run_inference(session, state, backend, images=images, input_=input_, **common)
    body = json.loads(result_bytes(state.store, row))
    return {"inference_id": row.id, "deployment": name, "model_id": model.id, "results": body["results"],
            "blocked": body.get("blocked", [])}


def project_of(session: Session, project_id: int) -> Project | None:
    return session.get(Project, project_id)
