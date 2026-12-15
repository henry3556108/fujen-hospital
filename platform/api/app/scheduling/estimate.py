"""VRAM 需求（docs/specs/gpu-ticket-vram.md 第 4 節、9.6）。不試跑，依序：

1. Admin 覆寫（訓練設定的 vram_override_mib）
2. 使用者指定（送出時的 vram_mib）
3. 歷史：同 estimate_key、成功、最近 10 件中至少 3 件有最高用量 → P95 × 1.15
4. 對照表：同 key、同 GPU 型號 → (實測 + CUDA context 600 MiB) × 1.15
5. 範本預設：影像範本 8192、表格範本 2048、測試工作「訓練（GPU）」4096

estimate_key＝{template, backbone, image_size, batch_size}；送出時記在 jobs.estimate_key，供歷史校正。
對照表初始資料在 vram_benchmarks.json（階段 0 的 T0-6 實測），第一次用到時載入資料庫（source=stage0）。
"""
from __future__ import annotations

import json
import logging
import math
import os
import threading
import weakref
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from sqlalchemy import case, select
from sqlalchemy.orm import Session

from app.scheduling.models import Job, VramBenchmark
from app.scheduling.states import JobStatus

log = logging.getLogger(__name__)

BENCHMARK_FILE = Path(__file__).with_name("vram_benchmarks.json")
DEFAULT_GPU_PRODUCT = "NVIDIA RTX PRO 6000 Blackwell"
CUDA_CONTEXT_MIB = 600
FACTOR = 1.15
HISTORY_WINDOW = 10
HISTORY_MIN = 3
HISTORY_SCAN = 500          # 往回找同 key 的成功工作，最多看這麼多件

# 範本預設（MiB）
IMAGE_TEMPLATES = ("image_classification", "image_segmentation", "image_detection")
TABULAR_TEMPLATES = ("tabular_classification", "tabular_regression")
DEFAULT_IMAGE_MIB = 8192
DEFAULT_TABULAR_MIB = 2048
DEFAULT_TEST_MIB = 4096
TEST_TEMPLATE = "test"       # 測試工作頁的「訓練（GPU）」

SOURCES = ("admin", "user", "history", "benchmark", "default")
SOURCE_LABELS = {"admin": "管理員指定", "user": "使用者指定", "history": "依歷史紀錄",
                 "benchmark": "依實測對照表", "default": "範本預設值"}

MIN_VRAM_MIB = 256
MAX_VRAM_MIB = 1024 * 1024


@dataclass(frozen=True)
class Estimate:
    vram_mib: int
    source: str
    detail: str

    @property
    def source_label(self) -> str:
        return SOURCE_LABELS.get(self.source, self.source)


def gpu_product(env=None) -> str:
    env = os.environ if env is None else env
    return (env.get("GPU_PRODUCT") or "").strip() or DEFAULT_GPU_PRODUCT


def gb(mib: int | float) -> str:
    """MiB → 「30.0 GB」（1 GB＝1024 MiB，小數一位）。"""
    return f"{mib / 1024:.1f} GB"


def ceil_gb_mib(mib: float) -> int:
    """進位到整數 GB，回 MiB。"""
    return int(math.ceil(mib / 1024)) * 1024


def suggested_mib(peak: int | None, declared: int | None) -> int:
    """記憶體不足或超用時的建議值：max(最高用量, 宣告) × 1.15，進位到 GB。"""
    return ceil_gb_mib(max(int(peak or 0), int(declared or 0)) * FACTOR)


def _int(value: Any) -> int | None:
    try:
        return None if value in (None, "") else int(value)
    except (TypeError, ValueError):
        return None


def make_key(template: str | None, backbone: str | None = None, image_size: Any = None,
             batch_size: Any = None) -> dict | None:
    if not template:
        return None
    return {"template": str(template), "backbone": str(backbone or ""), "image_size": _int(image_size) or 0,
            "batch_size": _int(batch_size) or 0}


def key_from_config(config: dict | None) -> dict | None:
    """訓練設定（正規化後）→ estimate_key。影像：骨幹、Resize 高度、batch；結構式：演算法。"""
    if not isinstance(config, dict) or not config.get("kind"):
        return None
    hyper = config.get("hyperparameters") or {}
    resize = (config.get("image") or {}).get("resize") or []
    size = int(resize[0]) if resize and isinstance(resize[0], (int, float)) else 0   # Resize 高度（與網頁送的相同）
    backbone = hyper.get("backbone") or (config.get("tabular") or {}).get("algorithm") or ""
    return make_key(config["kind"], backbone, size, hyper.get("batch_size"))


# ---------------------------------------------------------------- 對照表

_loaded_lock = threading.Lock()
_loaded: "weakref.WeakSet" = weakref.WeakSet()     # 已同步過的資料庫（engine）


def load_benchmarks(session: Session, path: Path = BENCHMARK_FILE, *, force: bool = False) -> int:
    """把 vram_benchmarks.json 同步進資料表（source=stage0；同 key 更新數值）。每個資料庫每個程序只做一次，
    會 commit：只在沒有其他未 commit 變更時呼叫（scheduling.service.ensure_defaults，送出流程的一開始）。
    檔案不存在或格式錯誤時寫 log、不擋送出。回傳新增＋更新的筆數。"""
    bind = session.get_bind()
    with _loaded_lock:
        if bind in _loaded and not force:
            return 0
        _loaded.add(bind)
    try:
        entries = json.loads(path.read_text(encoding="utf-8")) if path.exists() else []
    except (OSError, ValueError):
        log.warning("無法讀取 VRAM 對照表 %s", path, exc_info=True)
        return 0
    if not isinstance(entries, list) or not entries:
        return 0
    try:
        changed = _sync_benchmarks(session, entries)
        session.commit()
        return changed
    except Exception:  # noqa: BLE001  載入失敗：下次再試
        session.rollback()
        log.warning("載入 VRAM 對照表失敗", exc_info=True)
        with _loaded_lock:
            _loaded.discard(bind)
        return 0


def _sync_benchmarks(session: Session, entries: list) -> int:
    rows = {(r.template, r.backbone, r.image_size, r.batch_size, r.gpu_product): r
            for r in session.scalars(select(VramBenchmark).where(VramBenchmark.source == "stage0"))}
    changed = 0
    for e in entries:
        if not isinstance(e, dict) or not e.get("template") or _int(e.get("peak_mib")) is None:
            continue
        product = str(e.get("gpu_product") or DEFAULT_GPU_PRODUCT)
        k = (str(e["template"]), str(e.get("backbone") or ""), _int(e.get("image_size")) or 0,
             _int(e.get("batch_size")) or 0, product)
        peak = _int(e["peak_mib"])
        row = rows.get(k)
        if row is None:
            row = rows[k] = VramBenchmark(template=k[0], backbone=k[1], image_size=k[2], batch_size=k[3],
                                          gpu_product=product, peak_mib=peak, source="stage0")
            session.add(row)
            changed += 1
        elif row.peak_mib != peak:
            row.peak_mib = peak
            changed += 1
    return changed


def benchmark_for(session: Session, key: dict, product: str) -> VramBenchmark | None:
    q = (select(VramBenchmark).where(VramBenchmark.template == key["template"],
                                     VramBenchmark.backbone == key["backbone"],
                                     VramBenchmark.image_size == key["image_size"],
                                     VramBenchmark.batch_size == key["batch_size"],
                                     VramBenchmark.gpu_product == product)
         # admin 優先於 stage0：明確寫出優先序，不靠字串排序（"stage0" > "admin"，desc 會反過來）
         .order_by(case((VramBenchmark.source == "admin", 0), else_=1), VramBenchmark.measured_at.desc(),
                   VramBenchmark.id.desc()))
    return session.scalars(q).first()


# ---------------------------------------------------------------- 歷史

def _p95(values: list[int]) -> float:
    ordered = sorted(values)
    if len(ordered) == 1:
        return float(ordered[0])
    pos = 0.95 * (len(ordered) - 1)
    lo, hi = math.floor(pos), math.ceil(pos)
    return ordered[lo] + (ordered[hi] - ordered[lo]) * (pos - lo)


def history_for(session: Session, key: dict) -> tuple[float, int, int] | None:
    """(P95, 有最高用量的件數, 看的件數)；不足 3 件回 None。"""
    recent = []
    q = (select(Job).where(Job.status == JobStatus.SUCCEEDED.value, Job.estimate_key.is_not(None))
         .order_by(Job.id.desc()).limit(HISTORY_SCAN))
    for job in session.scalars(q):
        if job.estimate_key == key:
            recent.append(job)
            if len(recent) >= HISTORY_WINDOW:
                break
    peaks = [j.peak_vram_mib for j in recent if j.peak_vram_mib]
    if len(peaks) < HISTORY_MIN:
        return None
    return _p95(peaks), len(peaks), len(recent)


# ---------------------------------------------------------------- 預設

def default_for(kind: str, template: str | None) -> tuple[int, str]:
    if template in TABULAR_TEMPLATES:
        return DEFAULT_TABULAR_MIB, "結構式範本預設"
    if template in IMAGE_TEMPLATES:
        return DEFAULT_IMAGE_MIB, "影像範本預設"
    if kind == "training" and template in (None, TEST_TEMPLATE):
        return DEFAULT_TEST_MIB, "測試工作「訓練（GPU）」預設"
    return DEFAULT_IMAGE_MIB, "影像範本預設"


# ---------------------------------------------------------------- 決定

def resolve(session: Session, *, kind: str, key: dict | None, user_mib: int | None = None,
            override_mib: int | None = None, product: str | None = None) -> Estimate:
    if override_mib:
        return Estimate(int(override_mib), "admin", f"訓練設定由管理員指定 {gb(override_mib)}")
    if user_mib:
        return Estimate(int(user_mib), "user", f"送出時指定 {gb(user_mib)}")
    if key:
        hist = history_for(session, key)
        if hist is not None:
            p95, count, seen = hist
            mib = int(math.ceil(p95 * FACTOR))
            return Estimate(mib, "history", f"最近 {seen} 件相同設定中 {count} 件有紀錄，"
                                            f"P95 {int(round(p95)):,} MiB × {FACTOR}")
        product = product or gpu_product()
        bench = benchmark_for(session, key, product)
        if bench is not None:
            mib = int(math.ceil((bench.peak_mib + CUDA_CONTEXT_MIB) * FACTOR))
            return Estimate(mib, "benchmark", f"對照表實測 {bench.peak_mib:,} MiB（{product}）"
                                              f"＋CUDA context {CUDA_CONTEXT_MIB} MiB，× {FACTOR}")
    mib, label = default_for(kind, (key or {}).get("template"))
    return Estimate(mib, "default", f"{label} {gb(mib)}")
