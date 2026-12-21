"""影像匯入與查詢的業務邏輯（路由、DICOMweb 授權共用）。"""
import hashlib
import os
import posixpath
import re
from collections.abc import Iterable, Sequence
from dataclasses import dataclass
from datetime import timedelta, timezone

from fastapi import HTTPException
from sqlalchemy import delete, func, select
from sqlalchemy.orm import Session, selectinload

from app.audit import AuditCategory, record
from app.authz import DicomwebTarget
from app.imaging import reviews
from app.imaging.dicom import DicomInfo, InvalidDicom, parse_dicom
from app.imaging.formats import InvalidFile, parse_file
from app.imaging.models import (AccessionAllowlist, ImagingFile, ImagingInstance, ImagingInstanceSource,
                                ImagingSeries, ImagingStudy, ImportFileResult, ImportJob)
from app.imaging.orthanc import QUERY_KEYS, OrthancClient, OrthancError
from app.models import utcnow
from app.storage import ObjectStore

DICOM_EXTENSIONS = ("", ".dcm", ".dicom", ".ima")
DEFAULT_MAX_FILE_MB = 512
DEFAULT_MAX_DECOMPRESSED_MB = 2048


@dataclass(frozen=True)
class Oversize:
    """上傳時就超過單檔上限的檔案：內容沒有讀進來，只在匯入結果記成失敗。"""
    limit: int

    @property
    def reason(self) -> str:
        return f"檔案超過上限 {self.limit / 1024 / 1024:g} MB"


@dataclass(frozen=True)
class Rejected:
    """上傳時就被擋下的檔案（例如掃毒攔截）：只在匯入結果記成失敗。"""
    reason: str


FileItem = tuple[str, bytes | Oversize | Rejected]


def upload_limits(state) -> tuple[int, int]:
    """（單檔上限, 解壓後上限）位元組。app.state.imaging_max_*_bytes > 環境變數 IMAGING_MAX_*_MB > 預設 512／2048 MB。"""
    def one(attr: str, env: str, default_mb: int) -> int:
        configured = getattr(state, attr, None)
        if configured:
            return int(configured)
        return int(float(os.environ.get(env, default_mb)) * 1024 * 1024)
    return (one("imaging_max_file_bytes", "IMAGING_MAX_FILE_MB", DEFAULT_MAX_FILE_MB),
            one("imaging_max_decompressed_bytes", "IMAGING_MAX_DECOMPRESSED_MB", DEFAULT_MAX_DECOMPRESSED_MB))


# ---------- 共用 ----------

def clean_name(name: str | None) -> str:
    """上傳檔名只當顯示與配對用：去掉開頭斜線、反斜線改斜線、限制長度。"""
    name = (name or "").replace("\\", "/").lstrip("/")
    return name[-512:] or "(未命名)"


def allowlist(session: Session, project_id: int) -> set[str]:
    return set(session.scalars(select(AccessionAllowlist.accession_number)
                               .where(AccessionAllowlist.project_id == project_id)))


# 批次匯入程式每個請求都帶 X-Import-Client: importer/<版本>（platform/tools/importer）。只用來標示來源，不影響權限。
IMPORT_CLIENT_HEADER = "X-Import-Client"
_IMPORTER_CLIENT = re.compile(r"^importer/[0-9A-Za-z.+\-]{1,32}$")


def source_of(client: str | None) -> str:
    """匯入工作的來源：批次匯入程式（importer）或網頁（web）。"""
    return "importer" if client and _IMPORTER_CLIENT.match(client.strip()) else "web"


def _client_extra(client: str | None) -> dict | None:
    return {"client": client.strip()} if source_of(client) == "importer" else None


def _finish_job(session: Session, job: ImportJob, results: list[ImportFileResult], *, actor: str,
                source_ip: str | None, extra: dict | None = None, commit: bool = True) -> ImportJob:
    """把這一批的結果加到匯入工作（新工作或接續的工作），counts 與狀態依工作的全部檔案重算。"""
    appended = job.id is not None and bool(job.files)
    batch = {"imported": 0, "duplicate": 0, "failed": 0}
    for r in results:
        batch[r.status] = batch.get(r.status, 0) + 1
    job.files.extend(results)
    counts = {"imported": 0, "duplicate": 0, "failed": 0}
    for r in job.files:
        counts[r.status] = counts.get(r.status, 0) + 1     # pending（清單外、送審）只在有的時候才出現
    job.counts = counts
    if counts["failed"] == 0:
        job.status = "succeeded"
    elif counts["imported"] + counts["duplicate"] + counts.get("pending", 0) == 0:
        job.status = "failed"
    else:
        job.status = "partial"
    session.flush()
    detail = {"job_id": job.id, "counts": counts, **(extra or {})}
    if appended:    # 網頁分批上傳：同一次上傳的後續批次接在同一筆匯入工作，稽核另記這一批的筆數
        detail.update(appended=True, batch=batch)
    record(session, actor=actor, category=AuditCategory.DATASET, action=f"imaging.import_{job.kind}",
           target=f"project:{job.project_id}", result="success" if job.status == "succeeded" else job.status,
           source_ip=source_ip, detail=detail)
    if commit:
        session.commit()
    return job


# 網頁分批上傳：後續批次帶 job_id 接在第一批建立的匯入工作；只限同專案、同建立者、同類型，且在建立後一段時間內
APPEND_WINDOW = timedelta(hours=12)


def open_job(session: Session, *, project_id: int, kind: str, actor: str, client: str | None,
             job_id: int | None = None) -> ImportJob:
    if job_id is None:
        job = ImportJob(project_id=project_id, kind=kind, status="running", created_by=actor,
                        source=source_of(client))
        session.add(job)
        return job
    job = session.get(ImportJob, job_id)
    if job is None or job.project_id != project_id:
        raise HTTPException(404, f"找不到匯入工作 {job_id}")
    if job.created_by != actor:
        raise HTTPException(403, "只能接續自己建立的匯入工作")
    if job.kind != kind:
        raise HTTPException(409, f"匯入工作 {job_id} 不是這種檔案的匯入（{job.kind}），請不要帶 job_id 重新上傳")
    created = job.created_at if job.created_at.tzinfo else job.created_at.replace(tzinfo=timezone.utc)
    if utcnow() - created > APPEND_WINDOW:
        raise HTTPException(409, f"匯入工作 {job_id} 建立已超過 12 小時，不能再接續；請重新上傳（不帶 job_id）")
    return job


def job_to_dict(job: ImportJob, *, with_files: bool = True) -> dict:
    out = {"id": job.id, "kind": job.kind, "source": job.source or "web", "status": job.status,
           "created_by": job.created_by,
           "created_at": job.created_at.isoformat(), "counts": job.counts}
    if with_files:
        out["files"] = [{"filename": f.filename, "status": f.status, "reason": f.reason} for f in job.files]
    return out


def get_job(session: Session, project_id: int, job_id: int) -> ImportJob:
    job = session.get(ImportJob, job_id)
    if job is None or job.project_id != project_id:
        raise HTTPException(404, f"找不到匯入工作 {job_id}")
    return job


def list_jobs(session: Session, project_id: int) -> list[ImportJob]:
    return list(session.scalars(select(ImportJob).where(ImportJob.project_id == project_id)
                                .order_by(ImportJob.id.desc())))


# ---------- DICOM ----------

_STUDY_FIELDS = (("patient_sex", "Patient's Sex"), ("study_date", "Study Date"))


def _index(session: Session, project_id: int, info: DicomInfo, *, source_path: str, orthanc_id: str) -> str:
    """登記影像；回傳提醒（研究已存在、但這張的性別或檢查日期與研究不同時說明沿用哪個值），沒有則空字串。
    病歷號與檢查編號不同的在這之前就被 _study_conflict 拒收了。"""
    note = ""
    study = session.scalar(select(ImagingStudy).where(ImagingStudy.project_id == project_id,
                                                      ImagingStudy.study_instance_uid == info.study_instance_uid))
    if study is not None:
        diffs = [f"{label} {getattr(info, attr).strip() or '（空白）'}（研究為 {(getattr(study, attr) or '').strip() or '（空白）'}）"
                 for attr, label in _STUDY_FIELDS
                 if getattr(info, attr).strip() != (getattr(study, attr) or "").strip()]
        if diffs:
            note = "注意：這張的 " + "、".join(diffs) + " 與同一研究先匯入的影像不同，研究沿用先匯入的值"
    if study is None:
        study = ImagingStudy(project_id=project_id, study_instance_uid=info.study_instance_uid,
                             accession_number=info.accession_number, patient_id=info.patient_id,
                             patient_sex=info.patient_sex, study_date=info.study_date,
                             study_description=info.study_description)
        session.add(study)
        session.flush()
    series = session.scalar(select(ImagingSeries).where(ImagingSeries.study_id == study.id,
                                                        ImagingSeries.series_instance_uid == info.series_instance_uid))
    if series is None:
        series = ImagingSeries(study_id=study.id, series_instance_uid=info.series_instance_uid,
                               modality=info.modality, series_description=info.series_description)
        session.add(series)
        session.flush()
    session.add(ImagingInstance(project_id=project_id, series_id=series.id, sop_instance_uid=info.sop_instance_uid,
                                source_path=source_path, orthanc_id=orthanc_id))
    session.flush()
    return note


def _find_instance(session: Session, project_id: int, sop_uid: str) -> ImagingInstance | None:
    return session.scalar(select(ImagingInstance).where(ImagingInstance.project_id == project_id,
                                                        ImagingInstance.sop_instance_uid == sop_uid))


def _remember_path(session: Session, instance: ImagingInstance, path: str) -> bool:
    """重複影像的這次來源路徑若是新的就補記；回傳是否有新增。"""
    if path == instance.source_path or session.scalar(select(ImagingInstanceSource.id).where(
            ImagingInstanceSource.instance_id == instance.id, ImagingInstanceSource.source_path == path)) is not None:
        return False
    session.add(ImagingInstanceSource(project_id=instance.project_id, instance_id=instance.id, source_path=path))
    session.flush()
    return True


def _study_conflict(session: Session, orthanc: OrthancClient, project_id: int, info: DicomInfo) -> str | None:
    """同一個 Study Instance UID 在平台（本專案、其他專案、平台節點）若已有不同的病歷號或 Accession Number，回傳原因。

    平台節點是各專案共用的，DICOMweb 依 Study UID 回答整個研究；若允許用他人研究的 UID 匯入一張自製影像，
    本專案就能經研究層級的 WADO／QIDO 取得別人的序列。所以同一個 UID 的病人與 Accession 必須一致。"""
    mine = (info.patient_id.strip(), info.accession_number.strip())
    own = session.scalar(select(ImagingStudy).where(ImagingStudy.project_id == project_id,
                                                    ImagingStudy.study_instance_uid == info.study_instance_uid))
    if own is not None:
        known = {((own.patient_id or "").strip(), (own.accession_number or "").strip())}
    else:
        known = {((p or "").strip(), (a or "").strip()) for p, a in session.execute(
            select(ImagingStudy.patient_id, ImagingStudy.accession_number)
            .where(ImagingStudy.study_instance_uid == info.study_instance_uid)).all()}
        lookup = getattr(orthanc, "study_identities", None)
        if lookup is not None:
            try:
                known |= lookup(info.study_instance_uid)
            except OrthancError as exc:
                return f"無法確認 Study Instance UID 是否與平台既有研究衝突：{exc}"
    if known - {mine}:
        return (f"Study Instance UID {info.study_instance_uid} 已存在於平台，但病歷號或檢查編號（Accession）不同；"
                "為避免取得其他研究的影像，拒收")
    return None


def _import_one_dicom(session: Session, orthanc: OrthancClient, project_id: int, name: str, data: bytes,
                      *, store_in_orthanc: bool = True, orthanc_id: str = "", actor: str = "system",
                      source_ip: str | None = None) -> ImportFileResult:
    if isinstance(data, (Oversize, Rejected)):
        return ImportFileResult(filename=name, status="failed", reason=data.reason)
    ext = posixpath.splitext(name.lower())[1]
    if ext not in DICOM_EXTENSIONS:
        return ImportFileResult(filename=name, status="failed", reason=f"副檔名 {ext} 不是 DICOM（可用 .dcm 或無副檔名）")
    try:
        info = parse_dicom(data)
    except InvalidDicom as exc:
        return ImportFileResult(filename=name, status="failed", reason=str(exc))
    existing = _find_instance(session, project_id, info.sop_instance_uid)
    if existing is not None:
        # 不重送 Orthanc、不新增影像列（TC-B01-06）。上傳的檔案才有可供配對的路徑；PACS 取回的名稱是平台自己編的
        noted = store_in_orthanc and _remember_path(session, existing, name)
        return ImportFileResult(filename=name, status="duplicate",
                                reason=f"SOP Instance UID {info.sop_instance_uid} 已匯入"
                                       + ("；已補記來源路徑" if noted else ""))
    conflict = _study_conflict(session, orthanc, project_id, info)
    if conflict:
        return ImportFileResult(filename=name, status="failed", reason=conflict)
    allowed = allowlist(session, project_id)
    accession = info.accession_number.strip()
    outside = bool(allowed) and accession not in allowed
    if outside and not accession:
        return ImportFileResult(filename=name, status="failed", reason=reviews.BLANK_REASON)
    if store_in_orthanc:
        try:
            orthanc_id = orthanc.store(data)
        except OrthancError as exc:
            return ImportFileResult(filename=name, status="failed", reason=str(exc))
    note = _index(session, project_id, info, source_path=name, orthanc_id=orthanc_id)
    if outside:     # 清單外：照存，列入待審核區（計畫主持人或 Admin 通過後才看得到）
        reviews.ensure_pending(session, project_id=project_id, accession=accession, actor=actor,
                               source_ip=source_ip)
        return ImportFileResult(filename=name, status="pending",
                                reason=(reviews.pending_reason(accession) + ("；" + note if note else ""))[:512])
    return ImportFileResult(filename=name, status="imported", reason=note[:512])


def import_dicom(session: Session, orthanc: OrthancClient, *, project_id: int, actor: str,
                 files: Sequence[FileItem], source_ip: str | None = None, client: str | None = None,
                 kind: str = "dicom", job_id: int | None = None) -> ImportJob:
    """kind：dicom（網頁上傳／批次匯入程式）或 stow（DICOMweb STOW-RS）；都先存平台節點再登記到專案。
    job_id：網頁分批上傳的後續批次，接在同一筆匯入工作。"""
    job = open_job(session, project_id=project_id, kind=kind, actor=actor, client=client, job_id=job_id)
    results = [_import_one_dicom(session, orthanc, project_id, clean_name(n), d, actor=actor, source_ip=source_ip)
               for n, d in files]
    resolve_pairings(session, project_id)
    return _finish_job(session, job, results, actor=actor, source_ip=source_ip, extra=_client_extra(client))


# ---------- Accession 清單 ----------

ACCESSION = re.compile(r"^[A-Za-z0-9._\-]{1,16}$")   # DICOM SH：最多 16 字元；不允許萬用字元與反斜線
UID = re.compile(r"^[0-9]+(\.[0-9]+)*$")


def set_allowlist(session: Session, *, project_id: int, actor: str, accessions: Sequence[str],
                  source_ip: str | None = None) -> list[str]:
    wanted = sorted(set(accessions))
    bad = [a for a in wanted if not ACCESSION.match(a)]
    if bad:
        raise HTTPException(422, f"檢查編號（Accession）格式錯誤：{', '.join(bad[:5])}")
    session.execute(delete(AccessionAllowlist).where(AccessionAllowlist.project_id == project_id))
    session.add_all(AccessionAllowlist(project_id=project_id, accession_number=a) for a in wanted)
    session.flush()
    # 清單外的既有研究補送審、已加入清單的審核中直接放行（2026-12-06：之前改清單會把影像藏起來卻不進待審核）
    synced = reviews.sync_with_allowlist(session, project_id=project_id, wanted=set(wanted), actor=actor,
                                         source_ip=source_ip)
    record(session, actor=actor, category=AuditCategory.DATASET, action="imaging.set_allowlist",
           target=f"project:{project_id}", source_ip=source_ip,
           detail={"count": len(wanted), "review_requested": len(synced["requested"]),
                   "review_released": len(synced["released"])})
    session.commit()
    return wanted


# ---------- PACS 查詢取像 ----------

def pacs_query(session: Session, orthanc: OrthancClient, *, project_id: int, query: dict[str, str]) -> list[dict]:
    unknown = sorted(set(query) - QUERY_KEYS)
    if unknown:
        raise HTTPException(422, f"不支援的查詢欄位：{', '.join(unknown)}（可用 {', '.join(sorted(QUERY_KEYS))}）")
    try:
        answers = orthanc.pacs_find(query)
    except OrthancError as exc:
        raise HTTPException(502, f"PACS 查詢失敗：{exc}")
    allowed = allowlist(session, project_id)
    if allowed:
        answers = [a for a in answers if a.get("AccessionNumber") in allowed]
    return answers


def pacs_retrieve(session: Session, orthanc: OrthancClient, *, project_id: int, actor: str, study_uid: str,
                  source_ip: str | None = None) -> ImportJob:
    if not UID.match(study_uid) or len(study_uid) > 64:
        raise HTTPException(422, "Study Instance UID 格式錯誤")
    try:
        found = orthanc.pacs_find({"StudyInstanceUID": study_uid})
    except OrthancError as exc:
        raise HTTPException(502, f"PACS 查詢失敗：{exc}")
    if not found:
        raise HTTPException(404, f"PACS 找不到研究 {study_uid}")
    allowed = allowlist(session, project_id)
    if allowed and found[0].get("AccessionNumber") not in allowed:
        raise HTTPException(403, "此研究的 Accession 不在本專案清單內")
    try:
        orthanc.pacs_move(study_uid)
        instances = orthanc.study_instances(study_uid)
    except OrthancError as exc:
        raise HTTPException(502, f"PACS 取像失敗：{exc}")
    job = ImportJob(project_id=project_id, kind="pacs", status="running", created_by=actor)
    session.add(job)
    results = [_import_one_dicom(session, orthanc, project_id, f"pacs/{study_uid}/{i + 1}", data,
                                 store_in_orthanc=False) for i, data in enumerate(instances)]
    if not results:
        results = [ImportFileResult(filename=f"pacs/{study_uid}", status="failed", reason="取像後平台節點沒有影像")]
    resolve_pairings(session, project_id)
    return _finish_job(session, job, results, actor=actor, source_ip=source_ip,
                       extra={"study_instance_uid": study_uid})


# ---------- 研究查詢（5 欄位篩選、Accession 清單） ----------

_DATE = re.compile(r"^(\d{8})$|^(\d{8})?-(\d{8})?$")


def _like(value: str) -> str:
    return "%" + value.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_") + "%"


def _studies_query(session: Session, project_id: int, *, modality: str | None = None,
                   patient_sex: str | None = None, study_description: str | None = None,
                   study_date: str | None = None, series_description: str | None = None,
                   study_date_from: str | None = None, study_date_to: str | None = None,
                   accession_number: str | None = None, patient_id: str | None = None,
                   scope_filters: dict | None = None):
    q = select(ImagingStudy).where(ImagingStudy.project_id == project_id)
    if scope_filters is not None:       # 資料範圍：與其他條件同時成立（AND）
        inner = _studies_query(session, project_id, **scope_filters).with_only_columns(ImagingStudy.id)
        q = q.where(ImagingStudy.id.in_(inner))
    # 起訖日（資料範圍與新版篩選用）：接受 YYYYMMDD 或 YYYY-MM-DD，可與 study_date 並用
    for name, value, op in (("study_date_from", study_date_from, "ge"), ("study_date_to", study_date_to, "le")):
        if value:
            day = value.strip().replace("-", "")
            if not re.fullmatch(r"\d{8}", day):
                raise HTTPException(422, f"{name} 格式需為 YYYYMMDD 或 YYYY-MM-DD")
            q = q.where(ImagingStudy.study_date >= day if op == "ge" else ImagingStudy.study_date <= day)
    allowed = allowlist(session, project_id)
    if allowed:
        q = q.where(ImagingStudy.accession_number.in_(allowed))
    if modality:
        q = q.where(ImagingStudy.series.any(func.upper(ImagingSeries.modality) == modality.strip().upper()))
    if patient_sex:
        q = q.where(func.upper(ImagingStudy.patient_sex) == patient_sex.strip().upper())
    if accession_number:                # 檢查編號（Accession Number）：輸入部分文字即可，不分大小寫
        q = q.where(ImagingStudy.accession_number.ilike(_like(accession_number.strip()), escape="\\"))
    if patient_id:                      # 病歷號（Patient ID）：輸入部分文字即可，不分大小寫
        q = q.where(ImagingStudy.patient_id.ilike(_like(patient_id.strip()), escape="\\"))
    if study_description:
        q = q.where(ImagingStudy.study_description.ilike(_like(study_description.strip()), escape="\\"))
    if series_description:
        q = q.where(ImagingStudy.series.any(
            ImagingSeries.series_description.ilike(_like(series_description.strip()), escape="\\")))
    if study_date:
        m = _DATE.match(study_date.strip())
        if not m:
            raise HTTPException(422, "study_date 格式需為 YYYYMMDD 或 YYYYMMDD-YYYYMMDD")
        if m.group(1):
            q = q.where(ImagingStudy.study_date == m.group(1))
        else:
            if m.group(2):
                q = q.where(ImagingStudy.study_date >= m.group(2))
            if m.group(3):
                q = q.where(ImagingStudy.study_date <= m.group(3))
    return q


def list_studies(session: Session, project_id: int, **filters) -> list[ImagingStudy]:
    """篩選條件見 _studies_query；依檢查日期、建立順序排列。"""
    q = _studies_query(session, project_id, **filters)
    return list(session.scalars(q.options(selectinload(ImagingStudy.series))
                                .order_by(ImagingStudy.study_date, ImagingStudy.id)))


def page_studies(session: Session, project_id: int, *, limit: int, offset: int = 0,
                 **filters) -> tuple[int, list[ImagingStudy]]:
    """與 list_studies 同樣的篩選與排序，回傳（符合條件的總數, 這一頁）。"""
    q = _studies_query(session, project_id, **filters)
    total = session.scalar(select(func.count()).select_from(q.subquery()))
    page = session.scalars(q.options(selectinload(ImagingStudy.series))
                           .order_by(ImagingStudy.study_date, ImagingStudy.id).limit(limit).offset(offset))
    return total, list(page)


def find_accessible_study(session: Session, project_id: int, study_uid: str) -> ImagingStudy | None:
    """專案內且（若有清單）Accession 在清單內的研究；否則 None。網頁、API、DICOMweb 共用這一個判斷。"""
    study = session.scalar(select(ImagingStudy).where(ImagingStudy.project_id == project_id,
                                                      ImagingStudy.study_instance_uid == study_uid))
    if study is None:
        return None
    allowed = allowlist(session, project_id)
    if allowed and study.accession_number not in allowed:
        return None
    return study


def dicomweb_allowed(session: Session, target: DicomwebTarget) -> bool:
    study = find_accessible_study(session, target.project_id, target.study_uid)
    if study is None:
        return False
    if target.series_uid is None:
        return True
    series = session.scalar(select(ImagingSeries).where(ImagingSeries.study_id == study.id,
                                                        ImagingSeries.series_instance_uid == target.series_uid))
    if series is None:
        return False
    if target.instance_uid is None:
        return True
    return session.scalar(select(ImagingInstance.id).where(
        ImagingInstance.series_id == series.id, ImagingInstance.sop_instance_uid == target.instance_uid)) is not None


def _instance_counts(session: Session, series_ids: Iterable[int]) -> dict[int, int]:
    ids = list(series_ids)
    if not ids:
        return {}
    rows = session.execute(select(ImagingInstance.series_id, func.count()).where(ImagingInstance.series_id.in_(ids))
                           .group_by(ImagingInstance.series_id))
    return dict(rows.all())


def studies_to_dicts(session: Session, studies: Sequence[ImagingStudy]) -> list[dict]:
    counts = _instance_counts(session, (s.id for st in studies for s in st.series))
    out = []
    for st in studies:
        series = [{"series_instance_uid": s.series_instance_uid, "modality": s.modality,
                   "series_description": s.series_description, "instances": counts.get(s.id, 0)}
                  for s in st.series]
        out.append({
            "study_instance_uid": st.study_instance_uid, "accession_number": st.accession_number,
            "patient_id": st.patient_id, "patient_sex": st.patient_sex, "study_date": st.study_date,
            "study_description": st.study_description,
            "modalities": sorted({s["modality"] for s in series if s["modality"]}),
            "series": series, "instances": sum(s["instances"] for s in series),
        })
    return out


# ---------- 非 DICOM 檔案與配對 ----------

def _safe_basename(name: str) -> str:
    base = re.sub(r"[^A-Za-z0-9._-]", "_", posixpath.basename(name)) or "file"
    return base.lstrip(".") or "file"


def _import_one_file(session: Session, store: ObjectStore, project_id: int, name: str, data: bytes | Oversize,
                     max_decompressed: int | None = None) -> ImportFileResult:
    if isinstance(data, (Oversize, Rejected)):
        return ImportFileResult(filename=name, status="failed", reason=data.reason)
    try:
        parsed = parse_file(name, data, max_decompressed=max_decompressed)
    except InvalidFile as exc:
        return ImportFileResult(filename=name, status="failed", reason=str(exc))
    digest = hashlib.sha256(data).hexdigest()
    existing = session.scalar(select(ImagingFile).where(ImagingFile.project_id == project_id,
                                                        ImagingFile.filename == name))
    if existing is not None:
        if existing.sha256 == digest:
            return ImportFileResult(filename=name, status="duplicate", reason="同名同內容的檔案已匯入")
        return ImportFileResult(filename=name, status="failed", reason="同名檔案已存在但內容不同，請改名後再匯入")
    f = ImagingFile(project_id=project_id, filename=name, format=parsed.format, role=parsed.role,
                    case=parsed.case, sha256=digest, meta=parsed.meta,
                    pairing="n/a" if parsed.role == "image" else "unpaired")
    session.add(f)
    session.flush()
    f.object_key = f"projects/{project_id}/imaging/files/{f.id}/{_safe_basename(name)}"
    try:
        store.put(f.object_key, data)
    except Exception as exc:  # 儲存失敗只影響這個檔
        session.delete(f)
        session.flush()
        return ImportFileResult(filename=name, status="failed", reason=f"物件儲存失敗：{type(exc).__name__}")
    return ImportFileResult(filename=name, status="imported")


def import_files(session: Session, store: ObjectStore, *, project_id: int, actor: str,
                 files: Sequence[FileItem], source_ip: str | None = None,
                 max_decompressed: int | None = None, client: str | None = None,
                 job_id: int | None = None) -> ImportJob:
    job = open_job(session, project_id=project_id, kind="files", actor=actor, client=client, job_id=job_id)
    results = [_import_one_file(session, store, project_id, clean_name(n), d, max_decompressed) for n, d in files]
    resolve_pairings(session, project_id)
    return _finish_job(session, job, results, actor=actor, source_ip=source_ip, extra=_client_extra(client))


def _match_sop(sources: list[tuple[str, str]], file_name: str) -> list[str]:
    target = file_name.replace("\\", "/").lstrip("/")
    return sorted({sop for path, sop in sources if path == target or path.endswith("/" + target)})


def resolve_pairings(session: Session, project_id: int) -> None:
    """重新配對專案內所有未配對的標註；只看同一專案。先後順序不影響結果。"""
    labels = session.scalars(select(ImagingFile).where(ImagingFile.project_id == project_id,
                                                       ImagingFile.role == "label",
                                                       ImagingFile.pairing != "paired")).all()
    if not labels:
        return
    sources = None
    for label in labels:
        if label.format == "makesense":
            if sources is None:
                sources = list(session.execute(select(ImagingInstance.source_path, ImagingInstance.sop_instance_uid)
                                               .where(ImagingInstance.project_id == project_id)).all())
                sources += list(session.execute(
                    select(ImagingInstanceSource.source_path, ImagingInstance.sop_instance_uid)
                    .join(ImagingInstance, ImagingInstance.id == ImagingInstanceSource.instance_id)
                    .where(ImagingInstanceSource.project_id == project_id)).all())
            matched, missing, ambiguous = [], [], []
            for file_name in label.meta.get("file_names", []):
                sops = _match_sop(sources, file_name)
                if len(sops) == 1:
                    matched.append(sops[0])
                else:
                    (ambiguous if sops else missing).append(file_name)
            if not missing and not ambiguous:
                label.paired_sops, label.pairing, label.pairing_note = matched, "paired", ""
            else:
                label.paired_sops = matched
                label.pairing_note = (f"找不到 {len(missing)} 張影像" if missing else "") + \
                                     (f"；{len(ambiguous)} 張影像路徑不唯一" if ambiguous else "")
        else:
            images = session.scalars(select(ImagingFile).where(
                ImagingFile.project_id == project_id, ImagingFile.role == "image",
                ImagingFile.format == label.format, ImagingFile.case == label.case)).all()
            if len(images) == 1:
                label.paired_file_id, label.pairing, label.pairing_note = images[0].id, "paired", ""
            else:
                label.pairing_note = "尚未匯入對應影像" if not images else "對應影像不唯一"
    session.flush()


def _paired_studies(session: Session, project_id: int, sops: set[str]) -> dict[str, dict]:
    """SOP Instance UID → 所屬研究（Accession、Study Description），「檔案與配對」顯示 makesense 配到哪個研究。"""
    if not sops:
        return {}
    rows = session.execute(
        select(ImagingInstance.sop_instance_uid, ImagingStudy.study_instance_uid, ImagingStudy.accession_number,
               ImagingStudy.study_description)
        .join(ImagingSeries, ImagingSeries.id == ImagingInstance.series_id)
        .join(ImagingStudy, ImagingStudy.id == ImagingSeries.study_id)
        .where(ImagingInstance.project_id == project_id, ImagingInstance.sop_instance_uid.in_(sops))).all()
    return {sop: {"study_instance_uid": uid, "accession_number": acc, "study_description": desc}
            for sop, uid, acc, desc in rows}


def _studies_of(sops: list[str], by_sop: dict[str, dict]) -> list[dict]:
    studies: dict[str, dict] = {}
    for sop in sops:
        study = by_sop.get(sop)
        if study:
            studies.setdefault(study["study_instance_uid"], {**study, "instances": 0})["instances"] += 1
    return sorted(studies.values(), key=lambda s: (s["accession_number"], s["study_instance_uid"]))


def list_files(session: Session, project_id: int) -> list[dict]:
    files = session.scalars(select(ImagingFile).where(ImagingFile.project_id == project_id)
                            .order_by(ImagingFile.id)).all()
    names = {f.id: f.filename for f in files}
    by_sop = _paired_studies(session, project_id, {sop for f in files for sop in (f.paired_sops or [])})
    allowed = allowlist(session, project_id)
    if allowed:     # Accession 清單外的研究不回（UID、Accession、描述都不露出）
        by_sop = {sop: st for sop, st in by_sop.items() if st["accession_number"] in allowed}

    def visible(sops: list[str] | None) -> list[str] | None:
        return sops if not allowed or sops is None else [s for s in sops if s in by_sop]

    return [{"id": f.id, "filename": f.filename, "format": f.format, "role": f.role, "case": f.case,
             "meta": f.meta, "pairing": f.pairing, "pairing_note": f.pairing_note,
             "paired_image": names.get(f.paired_file_id) if f.paired_file_id else None,
             "paired_sop_instance_uids": visible(f.paired_sops),
             "paired_studies": _studies_of(f.paired_sops or [], by_sop)} for f in files]
