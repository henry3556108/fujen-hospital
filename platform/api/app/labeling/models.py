"""標註與自動影像標注執行紀錄。標註內容存 JSON；像素資料仍只在 Orthanc。

外鍵到 projects 一律 ON DELETE CASCADE：刪除專案（含 seed 重建）時一併清掉。
標註以 UID 指向研究／序列／影像，不用外鍵：重新匯入影像（索引列重建）不會讓標註消失，
是否可存取每次都以影像索引與 Accession 清單重新判斷。
"""
from datetime import datetime

from sqlalchemy import JSON, DateTime, ForeignKey, Index, String, UniqueConstraint
from sqlalchemy.orm import Mapped, mapped_column

from app.models import Base, utcnow


class Annotation(Base):
    __tablename__ = "label_annotations"
    __table_args__ = (Index("ix_label_annotations_study", "project_id", "study_instance_uid"),)
    id: Mapped[int] = mapped_column(primary_key=True)
    project_id: Mapped[int] = mapped_column(ForeignKey("projects.id", ondelete="CASCADE"), index=True)
    study_instance_uid: Mapped[str] = mapped_column(String(64))
    series_instance_uid: Mapped[str | None] = mapped_column(String(64), default=None)
    sop_instance_uid: Mapped[str | None] = mapped_column(String(64), default=None)
    kind: Mapped[str] = mapped_column(String(16))             # classification | segmentation | detection
    payload: Mapped[dict] = mapped_column(JSON)
    source: Mapped[str] = mapped_column(String(16), default="manual")   # manual | csv | fhir | autolabel | dicom_seg
    rating: Mapped[int | None] = mapped_column(default=None)  # 1–5
    version: Mapped[int] = mapped_column(default=1)
    autolabel_run_id: Mapped[int | None] = mapped_column(default=None)
    created_by: Mapped[str] = mapped_column(String(64))
    updated_by: Mapped[str] = mapped_column(String(64))
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow)
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow)
    # 標註狀態：自動影像標注先是 draft（待確認），人工與診斷表匯入直接 confirmed。舊資料（補欄位前）一律 confirmed
    status: Mapped[str] = mapped_column(String(16), default="confirmed", server_default="confirmed")
    confirmed_by: Mapped[str | None] = mapped_column(String(64), default=None)
    confirmed_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), default=None)
    # 自動影像標注重跑時被新結果取代的舊草稿：status=superseded，記下取代它的標註與時間；可還原回 draft
    superseded_by: Mapped[int | None] = mapped_column(default=None)
    superseded_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), default=None)


class LabelDataset(Base):
    """標註資料集：名稱＋任務＋資料範圍＋類別，本身是「篩選標註的條件」，內容隨標註增加。"""
    __tablename__ = "label_datasets"
    __table_args__ = (UniqueConstraint("project_id", "name"),)
    id: Mapped[int] = mapped_column(primary_key=True)
    project_id: Mapped[int] = mapped_column(ForeignKey("projects.id", ondelete="CASCADE"), index=True)
    name: Mapped[str] = mapped_column(String(128))
    task: Mapped[str] = mapped_column(String(16))              # classification | detection | segmentation
    scope_id: Mapped[int | None] = mapped_column(default=None)  # imaging_scopes.id；不選＝全部可存取的研究
    classes: Mapped[list] = mapped_column(JSON, default=list)   # 空清單＝所有類別
    auto: Mapped[bool] = mapped_column(default=False)           # 系統自動建立的預設資料集
    # 固定成員（診斷結果匯入時「建立新資料集」）：只含這些標註 id；NULL＝依上面的條件篩選（原本的做法）
    pinned_annotation_ids: Mapped[list | None] = mapped_column(JSON, default=None)
    created_by: Mapped[str] = mapped_column(String(64))
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow)
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow, onupdate=utcnow)


class LabelDatasetVersion(Base):
    """資料集某一刻的快照：納入的標註 id 與各自的版本號。建立後不再改。"""
    __tablename__ = "label_dataset_versions"
    __table_args__ = (UniqueConstraint("dataset_id", "version"),)
    id: Mapped[int] = mapped_column(primary_key=True)
    project_id: Mapped[int] = mapped_column(ForeignKey("projects.id", ondelete="CASCADE"), index=True)
    dataset_id: Mapped[int] = mapped_column(ForeignKey("label_datasets.id", ondelete="CASCADE"), index=True)
    version: Mapped[int] = mapped_column()
    items: Mapped[list] = mapped_column(JSON, default=list)      # [[annotation_id, annotation_version], ...] 依 id 排序
    content_hash: Mapped[str] = mapped_column(String(64))
    annotations: Mapped[int] = mapped_column(default=0)
    by_class: Mapped[dict] = mapped_column(JSON, default=dict)
    created_by: Mapped[str] = mapped_column(String(64))
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow)


class AutolabelRun(Base):
    """成功回存的自動影像標注。失敗的送出不留紀錄（只有稽核），避免留下半筆結果。"""
    __tablename__ = "label_autolabel_runs"
    id: Mapped[int] = mapped_column(primary_key=True)
    project_id: Mapped[int] = mapped_column(ForeignKey("projects.id", ondelete="CASCADE"), index=True)
    model: Mapped[str] = mapped_column(String(128))
    model_type: Mapped[str] = mapped_column(String(16))       # segmentation | detection
    study_instance_uid: Mapped[str] = mapped_column(String(64))
    sop_instance_uid: Mapped[str] = mapped_column(String(64))
    annotation_id: Mapped[int] = mapped_column(index=True)
    duration_ms: Mapped[int] = mapped_column(default=0)
    created_by: Mapped[str] = mapped_column(String(64))
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow)


class AutolabelBatch(Base):
    """批次自動影像標注：一次送出多張影像，由背景逐張處理（一次只送一張給自動影像標注服務）。
    status：queued（等待）→ running（處理中）→ done（完成，含略過與失敗）｜cancelled（已取消）。"""
    __tablename__ = "label_autolabel_batches"
    id: Mapped[int] = mapped_column(primary_key=True)
    project_id: Mapped[int] = mapped_column(ForeignKey("projects.id", ondelete="CASCADE"), index=True)
    model: Mapped[str] = mapped_column(String(128))
    replace: Mapped[bool] = mapped_column(default=True)
    scope: Mapped[str] = mapped_column(String(500), default="")       # 範圍說明，例如「ZZCT0019 第 1～51 張」
    status: Mapped[str] = mapped_column(String(16), default="queued")
    total: Mapped[int] = mapped_column(default=0)
    succeeded: Mapped[int] = mapped_column(default=0)
    skipped: Mapped[int] = mapped_column(default=0)
    failed: Mapped[int] = mapped_column(default=0)
    created_by: Mapped[str] = mapped_column(String(64))
    source_ip: Mapped[str | None] = mapped_column(String(64), nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow)
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow)
    finished_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    cancelled_by: Mapped[str | None] = mapped_column(String(64), nullable=True)


class AutolabelBatchItem(Base):
    """批次中的一張影像。status：pending｜running｜succeeded｜skipped｜failed｜cancelled。
    略過＝這張影像不適用（沒偵測到任何類別、切面不足等）；失敗＝服務或資料問題。"""
    __tablename__ = "label_autolabel_batch_items"
    __table_args__ = (Index("ix_label_autolabel_batch_items_batch", "batch_id", "status"),)
    id: Mapped[int] = mapped_column(primary_key=True)
    batch_id: Mapped[int] = mapped_column(ForeignKey("label_autolabel_batches.id", ondelete="CASCADE"))
    project_id: Mapped[int] = mapped_column(ForeignKey("projects.id", ondelete="CASCADE"), index=True)
    position: Mapped[int] = mapped_column()
    study_instance_uid: Mapped[str] = mapped_column(String(64))
    sop_instance_uid: Mapped[str] = mapped_column(String(64))
    label: Mapped[str] = mapped_column(String(128), default="")      # 畫面顯示用，例如「ZZCT0019 第 21 張」
    status: Mapped[str] = mapped_column(String(16), default="pending")
    reason: Mapped[str] = mapped_column(String(500), default="")
    run_id: Mapped[int | None] = mapped_column(nullable=True)
    annotation_id: Mapped[int | None] = mapped_column(nullable=True)
    duration_ms: Mapped[int] = mapped_column(default=0)
    started_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    finished_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    # 逾時自動重試：已送出幾次、最早何時可以再送（排回待處理，不在處理鎖內等待）。既有資料庫由 db_init.add_columns 補欄位
    attempts: Mapped[int] = mapped_column(default=0, server_default="0")
    not_before: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
