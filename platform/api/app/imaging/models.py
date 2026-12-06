"""影像索引（專案範圍）。像素資料在 Orthanc，非 DICOM 檔案在物件儲存，這裡只存中繼資料。

外鍵到 projects 一律 ON DELETE CASCADE：刪除專案（含 seed 重建）時一併清掉索引。
"""
from datetime import datetime

from sqlalchemy import JSON, DateTime, ForeignKey, Index, String, UniqueConstraint
from sqlalchemy.orm import Mapped, mapped_column, relationship

from app.models import Base, utcnow

_PROJECT_FK = dict(ondelete="CASCADE")


class ImagingStudy(Base):
    __tablename__ = "imaging_studies"
    __table_args__ = (UniqueConstraint("project_id", "study_instance_uid"),)
    id: Mapped[int] = mapped_column(primary_key=True)
    project_id: Mapped[int] = mapped_column(ForeignKey("projects.id", **_PROJECT_FK), index=True)
    study_instance_uid: Mapped[str] = mapped_column(String(64))
    accession_number: Mapped[str] = mapped_column(String(64), default="", index=True)
    patient_id: Mapped[str] = mapped_column(String(64), default="")
    patient_sex: Mapped[str] = mapped_column(String(16), default="")
    study_date: Mapped[str] = mapped_column(String(8), default="")
    study_description: Mapped[str] = mapped_column(String(256), default="")
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow)
    series: Mapped[list["ImagingSeries"]] = relationship(back_populates="study", cascade="all, delete-orphan",
                                                         passive_deletes=True, order_by="ImagingSeries.id")


class ImagingSeries(Base):
    __tablename__ = "imaging_series"
    __table_args__ = (UniqueConstraint("study_id", "series_instance_uid"),)
    id: Mapped[int] = mapped_column(primary_key=True)
    study_id: Mapped[int] = mapped_column(ForeignKey("imaging_studies.id", ondelete="CASCADE"), index=True)
    series_instance_uid: Mapped[str] = mapped_column(String(64))
    modality: Mapped[str] = mapped_column(String(16), default="")
    series_description: Mapped[str] = mapped_column(String(256), default="")
    study: Mapped[ImagingStudy] = relationship(back_populates="series")
    instances: Mapped[list["ImagingInstance"]] = relationship(back_populates="series", cascade="all, delete-orphan",
                                                              passive_deletes=True)


class ImagingInstance(Base):
    __tablename__ = "imaging_instances"
    __table_args__ = (UniqueConstraint("project_id", "sop_instance_uid"),)
    id: Mapped[int] = mapped_column(primary_key=True)
    project_id: Mapped[int] = mapped_column(ForeignKey("projects.id", **_PROJECT_FK), index=True)
    series_id: Mapped[int] = mapped_column(ForeignKey("imaging_series.id", ondelete="CASCADE"), index=True)
    sop_instance_uid: Mapped[str] = mapped_column(String(64))
    source_path: Mapped[str] = mapped_column(String(512), default="")
    orthanc_id: Mapped[str] = mapped_column(String(64), default="")
    series: Mapped[ImagingSeries] = relationship(back_populates="instances")


class ImagingInstanceSource(Base):
    """同一張影像的其他來源路徑。影像已存在（例如先經 PACS 取回）又被上傳時，影像本身判為重複、不再存一份，
    但這次的檔案路徑補記在這裡，makesense 標註才能用路徑配到它。"""
    __tablename__ = "imaging_instance_sources"
    __table_args__ = (UniqueConstraint("instance_id", "source_path"),)
    id: Mapped[int] = mapped_column(primary_key=True)
    project_id: Mapped[int] = mapped_column(ForeignKey("projects.id", **_PROJECT_FK), index=True)
    instance_id: Mapped[int] = mapped_column(ForeignKey("imaging_instances.id", ondelete="CASCADE"), index=True)
    source_path: Mapped[str] = mapped_column(String(512))


class AccessionAllowlist(Base):
    __tablename__ = "imaging_accession_allowlist"
    __table_args__ = (UniqueConstraint("project_id", "accession_number"),)
    id: Mapped[int] = mapped_column(primary_key=True)
    project_id: Mapped[int] = mapped_column(ForeignKey("projects.id", **_PROJECT_FK), index=True)
    accession_number: Mapped[str] = mapped_column(String(64))


class AccessionReview(Base):
    """Accession 審核：專案設有清單時，清單外的研究照樣存進來但列為「審核中」，只有計畫主持人與 Admin 看得到這一列；
    通過＝單號加入清單（研究才出現在影像清單），駁回＝刪除本專案這個單號的研究、保留這列紀錄。
    每次送審一列（保留歷史）；同一專案同一單號同時最多一筆 pending（由 service 確保）。"""
    __tablename__ = "imaging_accession_reviews"
    __table_args__ = (Index("ix_imaging_accession_reviews_lookup", "project_id", "accession_number", "status"),)
    id: Mapped[int] = mapped_column(primary_key=True)
    project_id: Mapped[int] = mapped_column(ForeignKey("projects.id", **_PROJECT_FK), index=True)
    accession_number: Mapped[str] = mapped_column(String(64))
    status: Mapped[str] = mapped_column(String(16), default="pending")     # pending | approved | rejected
    requested_by: Mapped[str] = mapped_column(String(64))
    requested_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow)
    reviewed_by: Mapped[str] = mapped_column(String(64), default="")
    reviewed_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), default=None)
    note: Mapped[str] = mapped_column(String(512), default="")             # 駁回原因
    # 審核時的研究摘要（駁回後研究已刪除，紀錄仍看得到當時的內容）
    summary: Mapped[dict] = mapped_column(JSON, default=dict)


class ImportJob(Base):
    __tablename__ = "imaging_import_jobs"
    id: Mapped[int] = mapped_column(primary_key=True)
    project_id: Mapped[int] = mapped_column(ForeignKey("projects.id", **_PROJECT_FK), index=True)
    kind: Mapped[str] = mapped_column(String(16))            # dicom | files | pacs | dimse（DICOM 接收）| stow（DICOMweb）
    status: Mapped[str] = mapped_column(String(16))          # succeeded | partial | failed
    created_by: Mapped[str] = mapped_column(String(64))
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow)
    counts: Mapped[dict] = mapped_column(JSON, default=dict)
    # 送出匯入的程式：web（網頁）| importer（批次匯入程式）。既有資料一律為 web（db_init 補欄位時的預設值）
    source: Mapped[str] = mapped_column(String(16), default="web", server_default="web")
    files: Mapped[list["ImportFileResult"]] = relationship(cascade="all, delete-orphan", passive_deletes=True,
                                                           order_by="ImportFileResult.id")


class ImportFileResult(Base):
    __tablename__ = "imaging_import_files"
    id: Mapped[int] = mapped_column(primary_key=True)
    job_id: Mapped[int] = mapped_column(ForeignKey("imaging_import_jobs.id", ondelete="CASCADE"), index=True)
    filename: Mapped[str] = mapped_column(String(512))
    status: Mapped[str] = mapped_column(String(16))          # imported | pending（清單外、送審）| duplicate | failed
    reason: Mapped[str] = mapped_column(String(512), default="")


class ImagingFile(Base):
    """NIfTI／ITK 影像與標註、makesense 標註。檔案本體在物件儲存 object_key。"""
    __tablename__ = "imaging_files"
    __table_args__ = (UniqueConstraint("project_id", "filename"),
                      Index("ix_imaging_files_pairing", "project_id", "format", "case"))
    id: Mapped[int] = mapped_column(primary_key=True)
    project_id: Mapped[int] = mapped_column(ForeignKey("projects.id", **_PROJECT_FK), index=True)
    filename: Mapped[str] = mapped_column(String(512))
    format: Mapped[str] = mapped_column(String(16))          # nifti | itk | makesense
    role: Mapped[str] = mapped_column(String(16))            # image | label
    case: Mapped[str | None] = mapped_column(String(256), default=None)
    sha256: Mapped[str] = mapped_column(String(64))
    object_key: Mapped[str] = mapped_column(String(512), default="")
    meta: Mapped[dict] = mapped_column(JSON, default=dict)
    # 配對：NIfTI／ITK 標註 → 同專案同格式同 case 的影像；makesense → 同專案 DICOM 的 SOP Instance UID
    paired_file_id: Mapped[int | None] = mapped_column(ForeignKey("imaging_files.id", ondelete="SET NULL"),
                                                       default=None)
    paired_sops: Mapped[list] = mapped_column(JSON, default=list)
    pairing: Mapped[str] = mapped_column(String(16), default="unpaired")   # paired | unpaired | n/a
    pairing_note: Mapped[str] = mapped_column(String(512), default="")
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow)


class ImagingScope(Base):
    """資料範圍：存篩選條件（與研究列表查詢參數同名），不存影像清單；之後新匯入的影像符合條件就算在內。
    與 Accession 清單是兩回事：清單決定看得到哪些影像，範圍是在看得到的影像裡再挑。"""
    __tablename__ = "imaging_scopes"
    __table_args__ = (UniqueConstraint("project_id", "name"),)
    id: Mapped[int] = mapped_column(primary_key=True)
    project_id: Mapped[int] = mapped_column(ForeignKey("projects.id", **_PROJECT_FK), index=True)
    name: Mapped[str] = mapped_column(String(128))
    filters: Mapped[dict] = mapped_column(JSON, default=dict)
    created_by: Mapped[str] = mapped_column(String(64))
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow)


# ---------- DICOM 接收（設備以 DIMSE C-STORE 送進平台節點） ----------

class DicomReceiveRoute(Base):
    """呼叫端 AE Title → 專案。設備送進來的影像依呼叫端 AE 自動登記到專案；沒有對應的放「待指派」。"""
    __tablename__ = "dicom_receive_routes"
    __table_args__ = (UniqueConstraint("calling_aet"),)
    id: Mapped[int] = mapped_column(primary_key=True)
    calling_aet: Mapped[str] = mapped_column(String(16))
    # 設備的來源 IP（或網段，例如 192.168.10.0/24）；AE Title 與來源都相符才自動登記到專案。空白＝舊對應未填，影像放待指派
    source_host: Mapped[str] = mapped_column(String(64), default="")
    project_id: Mapped[int] = mapped_column(ForeignKey("projects.id", **_PROJECT_FK), index=True)
    note: Mapped[str] = mapped_column(String(256), default="")
    created_by: Mapped[str] = mapped_column(String(64))
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow)


class DicomReceiveState(Base):
    """讀到 Orthanc 變更紀錄（/changes）的哪一筆；只有一列（id＝1），輪詢時鎖住這列避免多個 API 重複處理。"""
    __tablename__ = "dicom_receive_state"
    id: Mapped[int] = mapped_column(primary_key=True)
    last_change: Mapped[int] = mapped_column(default=0)
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow, onupdate=utcnow)


class DicomReceivedInstance(Base):
    """經 DIMSE 收到的每一張影像：登記到哪個專案（assigned）、待指派（pending）、捨棄（discarded）、失敗（failed），
    或重送平台已收過的影像且不必再處理（existing：專案已有、已在待指派）。"""
    __tablename__ = "dicom_received_instances"
    # 同一張影像可以有多列：設備重送平台已收過的影像（UID 相同）也各寫一列接收紀錄（status existing 或依對應處理）
    id: Mapped[int] = mapped_column(primary_key=True)
    orthanc_id: Mapped[str] = mapped_column(String(64), index=True)
    sop_instance_uid: Mapped[str] = mapped_column(String(64), default="")
    study_instance_uid: Mapped[str] = mapped_column(String(64), default="", index=True)
    accession_number: Mapped[str] = mapped_column(String(64), default="")
    patient_id: Mapped[str] = mapped_column(String(64), default="")
    study_date: Mapped[str] = mapped_column(String(8), default="")
    study_description: Mapped[str] = mapped_column(String(256), default="")
    modality: Mapped[str] = mapped_column(String(16), default="")
    remote_aet: Mapped[str] = mapped_column(String(16), default="", index=True)
    remote_ip: Mapped[str] = mapped_column(String(64), default="")
    status: Mapped[str] = mapped_column(String(16), index=True)
    project_id: Mapped[int | None] = mapped_column(ForeignKey("projects.id", ondelete="SET NULL"), default=None)
    job_id: Mapped[int | None] = mapped_column(default=None)
    reason: Mapped[str] = mapped_column(String(512), default="")
    received_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow)
    handled_by: Mapped[str] = mapped_column(String(64), default="")
    handled_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), default=None)
