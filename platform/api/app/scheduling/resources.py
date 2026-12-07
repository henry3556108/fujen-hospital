"""工作資源設定（招標一-2、九-x：容器資源自動化管理）：平台送進 Kueue 的每種工作要多少 CPU、記憶體。

Admin 在「GPU／CPU 伺服器管理 → 工作資源設定」調整，存在 job_resource_profiles；沒設定時用這裡的預設值
（記憶體預設沿用環境變數 TRAINING_MEMORY_MB_*、INFERENCE_BATCH_MEMORY_MB_*）。submit_job 送出時套用，
只影響之後新送出的工作，已在排隊或執行的不變。

Kueue 依 Pod 的 requests 計入佇列配額：CPU 需求（request）超過佇列配額的工作永遠排不進去，所以儲存時檢查。
"""
from __future__ import annotations

import math
from dataclasses import dataclass

from sqlalchemy import select
from sqlalchemy.orm import Session

from app.audit import AuditCategory, record
from app.models import utcnow
from app.scheduling.models import GpuGroup, JobResourceProfile

CPU_MIN_M = 100                   # 0.1 核
CPU_MAX_M = 64_000                # 讀不到佇列配額時的上限
MEMORY_MIN_MB = 256
MEMORY_MAX_MB = 256 * 1024


@dataclass(frozen=True)
class ProfileDef:
    key: str
    label: str
    description: str
    queue: str                     # cpu-data，或 "gpu"（專案綁定的 GPU 群組佇列）
    cpu_request_m: int
    cpu_limit_m: int | None
    memory_mb: int


def _defaults() -> dict[str, ProfileDef]:
    # 延後匯入：training 模組也會匯入 scheduling
    from app.training.batch import MEMORY_MB as BATCH_MB
    from app.training.service import MEMORY_MB as TRAIN_MB

    rows = [
        ProfileDef("training-image", "影像訓練", "影像分類、物件偵測、分割的 No-code 訓練", "gpu", 250, None,
                   TRAIN_MB["image"]),
        ProfileDef("training-tabular", "結構式資料訓練", "CSV 分類、迴歸模型訓練", "gpu", 250, None, TRAIN_MB["tabular"]),
        ProfileDef("inference-image", "影像批次推論", "從資料集批次預測（影像模型）", "gpu", 250, None, BATCH_MB["image"]),
        ProfileDef("inference-tabular", "結構式資料批次推論", "從資料集批次預測（CSV 模型），不占 GPU", "cpu-data", 250, None,
                   BATCH_MB["tabular"]),
        ProfileDef("data-cleaning", "資料清洗（CPU）", "資料清洗類 CPU 工作（含「測試工作」送出的資料清洗）", "cpu-data", 100,
                   None, 512),
    ]
    return {r.key: r for r in rows}


@dataclass(frozen=True)
class Resources:
    cpu_request: str
    cpu_limit: str | None
    memory_mb: int
    threads: int


def _cpu(m: int) -> str:
    return f"{m}m"


def resolve(session: Session, key: str) -> Resources:
    """送出工作時用：資料庫有設定就用，沒有用預設。threads＝容器可用的整數核數（給 TRAIN_THREADS）。"""
    base = _defaults()[key]
    row = session.get(JobResourceProfile, key)
    req = row.cpu_request_m if row else base.cpu_request_m
    lim = row.cpu_limit_m if row else base.cpu_limit_m
    mem = row.memory_mb if row else base.memory_mb
    threads = max(1, math.floor((lim or req) / 1000))
    return Resources(cpu_request=_cpu(req), cpu_limit=_cpu(lim) if lim else None, memory_mb=mem, threads=threads)


def _queues(session: Session, d: ProfileDef) -> list[str]:
    if d.queue != "gpu":
        return [d.queue]
    return sorted({g.pool for g in session.scalars(select(GpuGroup))})


def _quotas(usage: dict, queues: list[str]) -> list[dict]:
    out = []
    for q in queues:
        u = usage.get(q) or {}
        cpu = (u.get("cpu") or {}).get("quota")
        mem = (u.get("memory") or {}).get("quota")
        out.append({"queue": q, "cpu_quota": cpu if cpu else None,
                    "memory_quota_mb": int(mem // (1024 * 1024)) if mem else None})
    return out


def _out(d: ProfileDef, row: JobResourceProfile | None, queues: list[dict]) -> dict:
    req = row.cpu_request_m if row else d.cpu_request_m
    lim = row.cpu_limit_m if row else d.cpu_limit_m
    return {
        "key": d.key, "label": d.label, "description": d.description,
        "queue_kind": "gpu" if d.queue == "gpu" else "cpu", "queues": queues,
        "cpu_request": req / 1000, "cpu_limit": lim / 1000 if lim else None,
        "memory_mb": row.memory_mb if row else d.memory_mb,
        "default": {"cpu_request": d.cpu_request_m / 1000,
                    "cpu_limit": d.cpu_limit_m / 1000 if d.cpu_limit_m else None, "memory_mb": d.memory_mb},
        "customized": row is not None,
        "updated_by": row.updated_by if row else "", "updated_at": row.updated_at if row else None,
    }


def _usage(backend) -> dict:
    if backend is None:
        return {}
    try:
        return backend.queue_usage() or {}
    except Exception:  # noqa: BLE001 —— 配額只是顯示與檢查用，讀不到就不檢查上限（仍有絕對上限）
        return {}


def list_profiles(session: Session, backend) -> list[dict]:
    usage = _usage(backend)
    rows = {r.key: r for r in session.scalars(select(JobResourceProfile))}
    return [_out(d, rows.get(d.key), _quotas(usage, _queues(session, d))) for d in _defaults().values()]


class ProfileError(Exception):
    status_code = 422


class ProfileNotFound(ProfileError):
    status_code = 404


def _check(d: ProfileDef, quotas: list[dict], req: int, lim: int | None, mem: int) -> None:
    if req < CPU_MIN_M:
        raise ProfileError("CPU 需求最少 0.1 核")
    if lim is not None and lim < req:
        raise ProfileError("CPU 上限不能小於 CPU 需求")
    if mem < MEMORY_MIN_MB:
        raise ProfileError(f"記憶體上限最少 {MEMORY_MIN_MB} MB")
    if req > CPU_MAX_M or (lim or 0) > CPU_MAX_M or mem > MEMORY_MAX_MB:
        raise ProfileError("數值過大：CPU 最多 64 核、記憶體最多 256 GB")
    for q in quotas:
        if q["cpu_quota"] is not None and req / 1000 > q["cpu_quota"] + 1e-9:
            raise ProfileError(f"CPU 需求 {req / 1000:g} 核超過佇列 {q['queue']} 的配額 {q['cpu_quota']:g} 核，"
                               "這種工作會永遠排不進去")
        if q["memory_quota_mb"] is not None and mem > q["memory_quota_mb"]:
            raise ProfileError(f"記憶體上限 {mem} MB 超過佇列 {q['queue']} 的配額 {q['memory_quota_mb']} MB，"
                               "這種工作會永遠排不進去")


def save_profile(session: Session, backend, *, key: str, cpu_request: float, cpu_limit: float | None,
                 memory_mb: int, actor: str, source_ip: str | None) -> dict:
    defs = _defaults()
    if key not in defs:
        raise ProfileNotFound(f"沒有工作種類 {key}")
    d = defs[key]
    req = int(round(cpu_request * 1000))
    lim = int(round(cpu_limit * 1000)) if cpu_limit else None
    quotas = _quotas(_usage(backend), _queues(session, d))
    _check(d, quotas, req, lim, memory_mb)
    row = session.get(JobResourceProfile, key)
    before = _out(d, row, quotas)
    if row is None:
        row = JobResourceProfile(key=key, cpu_request_m=req, cpu_limit_m=lim, memory_mb=memory_mb)
        session.add(row)
    row.cpu_request_m, row.cpu_limit_m, row.memory_mb, row.updated_by = req, lim, memory_mb, actor
    row.updated_at = utcnow()
    after = _out(d, row, quotas)
    fields = ("cpu_request", "cpu_limit", "memory_mb")
    record(session, actor=actor, category=AuditCategory.PROJECT, action="cluster.job_resources.update",
           target=f"job-resources:{key}", source_ip=source_ip,
           detail={"before": {k: before[k] for k in fields}, "after": {k: after[k] for k in fields}})
    session.commit()
    return after


def reset_profile(session: Session, backend, *, key: str, actor: str, source_ip: str | None) -> dict:
    defs = _defaults()
    if key not in defs:
        raise ProfileNotFound(f"沒有工作種類 {key}")
    d = defs[key]
    quotas = _quotas(_usage(backend), _queues(session, d))
    row = session.get(JobResourceProfile, key)
    if row is not None:
        before = _out(d, row, quotas)
        session.delete(row)
        record(session, actor=actor, category=AuditCategory.PROJECT, action="cluster.job_resources.reset",
               target=f"job-resources:{key}", source_ip=source_ip,
               detail={"before": {k: before[k] for k in ("cpu_request", "cpu_limit", "memory_mb")}})
        session.commit()
    return _out(d, None, quotas)
