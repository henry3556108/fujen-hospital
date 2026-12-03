"""DICOMweb 的研究查詢（QIDO-RS）與存入（STOW-RS），以專案為範圍。

Gateway 把 `/dicomweb/projects/{id}/studies`（GET 查詢、POST 存入）轉到這裡：
- 查詢只在專案的影像索引裡找（含 Accession 清單限制），不會列出別的專案的研究；
  條件支援 StudyInstanceUID（可多個）、PatientID、AccessionNumber（可用 * ? 萬用字元）、StudyDate（日期或區間）、
  ModalitiesInStudy、StudyDescription。回應補上索引裡的 StudyDescription 與 Orthanc 的病人姓名等標籤。
- 存入需要專案的 Labeling（上傳影像）權限；每張先存平台節點再登記到專案，留匯入紀錄（種類 stow）與稽核。
其他 DICOMweb 路徑（series、metadata、frames…）仍由 Gateway 經 forward-auth 轉給 Orthanc。
"""
import re
from collections.abc import Mapping

from fastapi import HTTPException
from sqlalchemy import func, or_, select
from sqlalchemy.orm import Session, selectinload

from app.imaging.dicom import InvalidDicom, parse_dicom
from app.imaging.models import ImagingSeries, ImagingStudy
from app.imaging.service import UID, _instance_counts, _studies_query

DICOM_JSON = "application/dicom+json"
MAX_RESULTS = 1000

# 查詢鍵：關鍵字或標籤碼都可以
_KEYS = {
    "StudyInstanceUID": "0020000D", "PatientID": "00100020", "AccessionNumber": "00080050",
    "StudyDate": "00080020", "ModalitiesInStudy": "00080061", "StudyDescription": "00081030",
}
_BY_TAG = {tag: name for name, tag in _KEYS.items()}
_EXTRA = {"limit", "offset", "includefield", "fuzzymatching"}
_SPLIT = re.compile(r"[,\\]")


class QidoError(ValueError):
    pass


def _wildcard(column, value: str):
    """DICOM 萬用字元：* 任意長度、? 一個字元；沒有萬用字元就完全相符。"""
    if "*" not in value and "?" not in value:
        return column == value
    escaped = value.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")
    return column.like(escaped.replace("*", "%").replace("?", "_"), escape="\\")


def parse_query(params: list[tuple[str, str]]) -> tuple[dict[str, str], int | None, int]:
    query: dict[str, str] = {}
    limit, offset = None, 0
    for key, value in params:
        if key in _EXTRA:
            if key == "limit":
                limit = _int(value, "limit")
            elif key == "offset":
                offset = _int(value, "offset")
            continue
        name = _BY_TAG.get(key.upper(), key)
        if name not in _KEYS:
            raise QidoError(f"不支援的查詢條件 {key}（可用：{'、'.join(_KEYS)}、limit、offset、includefield）")
        if name in query:
            raise QidoError(f"查詢條件 {name} 重複")
        query[name] = value.strip()
    return query, limit, offset


def _int(value: str, name: str) -> int:
    if not value.isdigit():
        raise QidoError(f"{name} 必須是非負整數")
    return int(value)


def search(session: Session, project_id: int, query: Mapping[str, str], *, limit: int | None,
           offset: int) -> list[ImagingStudy]:
    study_date = query.get("StudyDate") or None
    try:
        q = _studies_query(session, project_id, study_date=study_date)
    except HTTPException as exc:
        raise QidoError("StudyDate 格式需為 YYYYMMDD 或 YYYYMMDD-YYYYMMDD") from exc
    if query.get("StudyInstanceUID"):
        uids = [u.strip() for u in _SPLIT.split(query["StudyInstanceUID"]) if u.strip()]
        if not uids or any(not UID.match(u) or len(u) > 64 for u in uids):
            raise QidoError("StudyInstanceUID 格式錯誤")
        q = q.where(ImagingStudy.study_instance_uid.in_(uids))
    if query.get("PatientID"):
        q = q.where(_wildcard(ImagingStudy.patient_id, query["PatientID"]))
    if query.get("AccessionNumber"):
        q = q.where(_wildcard(ImagingStudy.accession_number, query["AccessionNumber"]))
    if query.get("StudyDescription"):
        q = q.where(_wildcard(func.upper(ImagingStudy.study_description), query["StudyDescription"].upper()))
    if query.get("ModalitiesInStudy"):
        mods = [m.strip().upper() for m in _SPLIT.split(query["ModalitiesInStudy"]) if m.strip()]
        q = q.where(or_(*(ImagingStudy.series.any(func.upper(ImagingSeries.modality) == m) for m in mods)))
    q = q.options(selectinload(ImagingStudy.series)).order_by(ImagingStudy.study_date, ImagingStudy.id)
    return list(session.scalars(q.limit(min(limit or MAX_RESULTS, MAX_RESULTS)).offset(offset)))


def _attr(vr: str, value) -> dict:
    if value in (None, "", []):
        return {"vr": vr}
    if vr == "PN":
        return {"vr": vr, "Value": [{"Alphabetic": value}]}
    return {"vr": vr, "Value": value if isinstance(value, list) else [value]}


def study_json(session: Session, studies: list[ImagingStudy], *, root: str, node=None) -> list[dict]:
    counts = _instance_counts(session, (s.id for st in studies for s in st.series))
    out = []
    for st in studies:
        extra: dict[str, str] = {}
        if node is not None:
            try:
                extra = node.study_tags(st.study_instance_uid)
            except Exception:  # noqa: BLE001  Orthanc 查不到補充標籤時，只回索引裡的欄位
                extra = {}
        mods = sorted({s.modality for s in st.series if s.modality})
        out.append({
            "00080020": _attr("DA", st.study_date),
            "00080030": _attr("TM", extra.get("StudyTime")),
            "00080050": _attr("SH", st.accession_number),
            "00080061": _attr("CS", mods),
            "00080090": _attr("PN", extra.get("ReferringPhysicianName")),
            "00081030": _attr("LO", st.study_description),
            "00081190": _attr("UR", f"{root}/studies/{st.study_instance_uid}"),
            "00100010": _attr("PN", extra.get("PatientName")),
            "00100020": _attr("LO", st.patient_id),
            "00100030": _attr("DA", extra.get("PatientBirthDate")),
            "00100040": _attr("CS", st.patient_sex),
            "0020000D": _attr("UI", st.study_instance_uid),
            "00200010": _attr("SH", extra.get("StudyID")),
            "00201206": _attr("IS", len(st.series)),
            "00201208": _attr("IS", sum(counts.get(s.id, 0) for s in st.series)),
        })
    return out


# ---------------------------------------------------------------- STOW-RS

class StowError(ValueError):
    def __init__(self, status: int, message: str):
        super().__init__(message)
        self.status = status


def _param(content_type: str, name: str) -> str | None:
    m = re.search(rf'(?:^|;)\s*{name}\s*=\s*(?:"([^"]*)"|([^;\s]*))', content_type, re.IGNORECASE)
    return (m.group(1) if m.group(1) is not None else m.group(2)) if m else None


def split_multipart(content_type: str, body: bytes) -> list[tuple[str, bytes]]:
    """multipart/related; type="application/dicom" → [(Content-Type, 內容)]。"""
    if not content_type.lower().startswith("multipart/related"):
        raise StowError(415, "STOW-RS 需要 Content-Type: multipart/related; type=\"application/dicom\"")
    part_type = (_param(content_type, "type") or "application/dicom").lower()
    if part_type != "application/dicom":
        raise StowError(415, "目前只接受 application/dicom 的 STOW-RS（不接受 metadata＋bulk data 形式）")
    boundary = _param(content_type, "boundary")
    if not boundary:
        raise StowError(400, "multipart 缺少 boundary")
    delimiter = b"--" + boundary.encode("latin-1")
    parts = []
    for chunk in body.split(delimiter)[1:]:
        if chunk.startswith(b"--"):
            break
        chunk = chunk[2:] if chunk.startswith(b"\r\n") else chunk.lstrip(b"\n")
        head, sep, content = chunk.partition(b"\r\n\r\n")
        if not sep:
            head, sep, content = chunk.partition(b"\n\n")
        if not sep:
            raise StowError(400, "multipart 格式錯誤：分段缺少標頭結尾")
        if content.endswith(b"\r\n"):
            content = content[:-2]
        elif content.endswith(b"\n"):
            content = content[:-1]
        ctype = "application/dicom"
        for line in head.decode("latin-1").splitlines():
            key, _, value = line.partition(":")
            if key.strip().lower() == "content-type":
                ctype = value.strip().lower()
        parts.append((ctype, content))
    if not parts:
        raise StowError(400, "multipart 內沒有任何影像")
    return parts


def stow_response(items: list[tuple[str, bytes]], job, *, root: str) -> tuple[int, dict]:
    """依匯入結果組 STOW-RS 回應：成功（含重複）列 ReferencedSOPSequence，失敗列 FailedSOPSequence。"""
    referenced, failed = [], []
    for (name, data), result in zip(items, job.files):
        try:
            info = parse_dicom(data) if isinstance(data, bytes) else None
        except InvalidDicom:
            info = None
        ref = {"00081150": _attr("UI", info.sop_class_uid if info else ""),
               "00081155": _attr("UI", info.sop_instance_uid if info else "")}
        if result.status == "failed":
            # 0xC000：無法處理；0xA700：資源不足（檔案超過上限也歸在這裡）
            reason = 0xA700 if "上限" in result.reason else 0xC000
            failed.append({**ref, "00081197": _attr("US", reason)})
        else:
            referenced.append({**ref, "00081190": _attr("UR", f"{root}/studies/{info.study_instance_uid}/series/"
                                                             f"{info.series_instance_uid}/instances/"
                                                             f"{info.sop_instance_uid}" if info else "")})
    body: dict = {}
    if referenced:
        body["00081199"] = {"vr": "SQ", "Value": referenced}
    if failed:
        body["00081198"] = {"vr": "SQ", "Value": failed}
    status = 200 if not failed else (202 if referenced else 409)
    return status, body
