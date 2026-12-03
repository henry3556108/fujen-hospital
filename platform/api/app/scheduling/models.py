from datetime import datetime

from sqlalchemy import JSON, DateTime, ForeignKey, Integer, String
from sqlalchemy.orm import Mapped, mapped_column

from app.models import Base, utcnow


class GpuGroup(Base):
    """GPU 群組：專案以 Project.gpu_group（名稱）綁定。pool 對應節點標籤 platform/pool 與同名 Kueue 佇列。"""
    __tablename__ = "gpu_groups"
    id: Mapped[int] = mapped_column(primary_key=True)
    name: Mapped[str] = mapped_column(String(64), unique=True)
    pool: Mapped[str] = mapped_column(String(64))
    gpu_count: Mapped[int] = mapped_column(Integer)
    mode: Mapped[str] = mapped_column(String(16))  # exclusive | shared
    # GPU 型號（招標八-4「GPU 類型須於本系統內能管理的 GPU 種類」）。空白＝依池內節點的 nvidia.com/gpu.product 標籤
    gpu_model: Mapped[str] = mapped_column(String(128), default="")


class Job(Base):
    __tablename__ = "jobs"
    id: Mapped[int] = mapped_column(primary_key=True)
    # 刪除專案時一併刪除工作列（與影像、結構式、訓練資料一致）。稽核紀錄另存，不受影響。
    # 叢集中仍在執行的 Kubernetes Job 不會因此停止，見 WP5b 計畫的裁定。
    project_id: Mapped[int] = mapped_column(ForeignKey("projects.id", ondelete="CASCADE"), index=True)
    user: Mapped[str] = mapped_column(String(64))
    kind: Mapped[str] = mapped_column(String(32))
    gpu_group: Mapped[str | None] = mapped_column(String(64), default=None)
    queue: Mapped[str] = mapped_column(String(64))
    status: Mapped[str] = mapped_column(String(16), default="queued", index=True)
    k8s_name: Mapped[str | None] = mapped_column(String(63), default=None, unique=True)
    message: Mapped[str] = mapped_column(String(512), default="")
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow)
    started_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), default=None)
    finished_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), default=None)


class JobHold(Base):
    """暫存中的工作：叢集裡的 Job 已刪除，完整定義（manifest）存在這裡，恢復排隊時照原樣重建。
    另開資料表而不在 jobs 加欄位，因為平台以 create_all 建表、沒有遷移工具，既有資料庫加欄位不會生效。"""
    __tablename__ = "job_holds"
    job_id: Mapped[int] = mapped_column(ForeignKey("jobs.id", ondelete="CASCADE"), primary_key=True)
    manifest: Mapped[dict] = mapped_column(JSON)
    held_by: Mapped[str] = mapped_column(String(64))
    held_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow)


class SharedSchedulingSettings(Base):
    """共享池排程設定，單列（id=1）。"""
    __tablename__ = "shared_scheduling_settings"
    id: Mapped[int] = mapped_column(primary_key=True)
    time_slice_replicas: Mapped[int] = mapped_column(Integer, default=4)
    job_timeout_minutes: Mapped[int] = mapped_column(Integer, default=60)
