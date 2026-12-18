from datetime import datetime

from sqlalchemy import JSON, Boolean, DateTime, Float, ForeignKey, Integer, String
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
    # GPU 等級（招標九-2／九-3「依 GPU 等級分群」）：高階／中階／入門；空白＝未設定（既有群組）
    gpu_tier: Mapped[str] = mapped_column(String(16), default="")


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
    # GPU 號碼牌與 VRAM（docs/specs/gpu-ticket-vram.md 9.1）。既有資料庫由 db_init.add_columns 補欄位
    ticket_no: Mapped[int | None] = mapped_column(Integer, default=None)        # 每個 GPU 池各自遞增；CPU 工作沒有
    gpu_count: Mapped[int] = mapped_column(Integer, default=0)                  # 區塊數（共享池固定 1、CPU 工作 0）
    vram_mib: Mapped[int] = mapped_column(Integer, default=0)                   # 每塊宣告的 VRAM
    vram_source: Mapped[str] = mapped_column(String(16), default="")           # admin｜user｜history｜benchmark｜default
    peak_vram_mib: Mapped[int | None] = mapped_column(Integer, default=None)    # 執行期間觀察到的最高用量
    gpu_blocks: Mapped[str] = mapped_column(String(64), default="")            # 放行後的區塊代號，逗號分隔
    estimate_key: Mapped[dict | None] = mapped_column(JSON, default=None)       # {template, backbone, image_size, batch_size}
    # 失敗處理（2026-12-18）：示範用的測試工作、平台主動判定的失敗原因代碼、管理員「標為已處理」、手動重新送出的次數
    demo: Mapped[bool] = mapped_column(Boolean, default=False)                  # 「測試工作」送出的假工作
    failure_code: Mapped[str] = mapped_column(String(32), default="")           # 平台主動判定失敗時的原因代碼（failures.py）
    acknowledged_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), default=None)
    acknowledged_by: Mapped[str | None] = mapped_column(String(64), default=None)
    resubmit_of: Mapped[int | None] = mapped_column(Integer, default=None)      # 由哪一件失敗工作手動重新送出
    attempt: Mapped[int] = mapped_column(Integer, default=1)                     # 第幾次送出（1＝第一次）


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


class NodeSetting(Base):
    """節點納管設定（招標九-5／C-01-6）：Admin 在網頁上替叢集節點記的用途、所屬池與備註，存在平台資料庫。
    不改 Kubernetes 節點標籤：實際排程仍依節點標籤 platform/pool（改標籤要叢集管理權限，見 add-node-k3s.sh）；
    兩者不同時畫面提示。新表由 db-init 建立，既有資料庫不需加欄位。"""
    __tablename__ = "node_settings"
    node_name: Mapped[str] = mapped_column(String(253), primary_key=True)
    purpose: Mapped[str] = mapped_column(String(32), default="")      # NODE_PURPOSES 的鍵；空白＝未設定
    pool: Mapped[str] = mapped_column(String(64), default="")         # 所屬池；空白＝未設定
    note: Mapped[str] = mapped_column(String(500), default="")
    updated_by: Mapped[str] = mapped_column(String(64), default="")
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow, onupdate=utcnow)


class JobResourceProfile(Base):
    """工作資源設定：每種工作（影像訓練、批次推論、資料清洗…）的 CPU 需求／上限與記憶體上限，Admin 在網頁上調整。
    沒有列＝用程式內的預設值（環境變數 TRAINING_MEMORY_MB_* 等）。新表由 db-init 建立；只影響之後新送出的工作。"""
    __tablename__ = "job_resource_profiles"
    key: Mapped[str] = mapped_column(String(32), primary_key=True)
    cpu_request_m: Mapped[int] = mapped_column(Integer)                       # 毫核（1000＝1 核）
    cpu_limit_m: Mapped[int | None] = mapped_column(Integer, default=None)     # None＝不設 CPU 上限
    memory_mb: Mapped[int] = mapped_column(Integer)
    updated_by: Mapped[str] = mapped_column(String(64), default="")
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow, onupdate=utcnow)


class GpuCapacitySettings(Base):
    """GPU 容量設定，單列（id=1），取代 shared_scheduling_settings（舊表保留，相容 API 讀寫時同步）。
    blocks 為 BlockDef.to_dict() 清單；空清單＝依實體卡數用 capacity.default_blocks。"""
    __tablename__ = "gpu_capacity_settings"
    id: Mapped[int] = mapped_column(primary_key=True)
    driver_reserve_mib: Mapped[int] = mapped_column(Integer, default=512)
    safety_margin_pct: Mapped[float] = mapped_column(Float, default=5)
    resident_reserve: Mapped[dict] = mapped_column(JSON, default=dict)
    blocks: Mapped[list] = mapped_column(JSON, default=list)
    max_concurrent_shared: Mapped[int] = mapped_column(Integer, default=4)
    job_timeout_minutes: Mapped[int] = mapped_column(Integer, default=60)
    updated_by: Mapped[str] = mapped_column(String(64), default="")
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow, onupdate=utcnow)


class GpuTicket(Base):
    """號碼牌計數器：每個 GPU 池一列。取號 SELECT … FOR UPDATE，與建立 Job 同一交易（回滾不跳號）。"""
    __tablename__ = "gpu_tickets"
    pool: Mapped[str] = mapped_column(String(64), primary_key=True)
    next_no: Mapped[int] = mapped_column(Integer, default=1)


class VramBenchmark(Base):
    """VRAM 對照表：範本 × 骨幹 × 影像大小 × batch × GPU 型號 → 實測最高用量（不含 CUDA context 與係數）。"""
    __tablename__ = "vram_benchmarks"
    id: Mapped[int] = mapped_column(primary_key=True)
    template: Mapped[str] = mapped_column(String(64))
    backbone: Mapped[str] = mapped_column(String(64), default="")
    image_size: Mapped[int] = mapped_column(Integer, default=0)
    batch_size: Mapped[int] = mapped_column(Integer, default=0)
    gpu_product: Mapped[str] = mapped_column(String(128), default="")
    peak_mib: Mapped[int] = mapped_column(Integer)
    measured_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow)
    source: Mapped[str] = mapped_column(String(16), default="stage0")   # stage0｜admin
