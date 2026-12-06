"""網頁上傳前的預檢：只讀每個檔案的開頭（約 64 KB），判斷格式、病人／檢查／序列、是否已在專案、是否要送審。

不存任何資料、不寫稽核（沒有存取到影像內容以外的東西：回傳的都是使用者自己選的檔案的檔頭）。
跨批次的彙總（病人數、本批重複、標註配對）在網頁端算：網頁會把大量檔案分段送來預檢。
"""
import io
import json
import posixpath
from collections.abc import Sequence

import pydicom
from pydicom.errors import InvalidDicomError
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.imaging import formats
from app.imaging.models import ImagingFile, ImagingInstance, ImagingInstanceSource
from app.imaging.service import DICOM_EXTENSIONS, allowlist, clean_name

HEAD_BYTES = 64 * 1024
MAX_HEAD_BYTES = 4 * 1024 * 1024    # 檔頭超過 64 KB（大型私有標籤、內嵌縮圖）時，網頁會再送最多 4 MB 重讀
MAX_FILES = 2000                    # 每次預檢最多幾個檔案（網頁每段送 200 個）
JUNK_NAMES = {"thumbs.db", "desktop.ini", ".ds_store"}
_FILE_EXTENSIONS = tuple(ext for ext, _ in formats._EXTENSIONS)


def skip_reason(name: str) -> str | None:
    """不是影像的雜檔：略過、不上傳、不算失敗。網頁上傳也用同一套規則（見 web 的 importFiles.ts）。"""
    base = posixpath.basename(name)
    lower = base.lower()
    if base.startswith(".") or any(part.startswith(".") for part in posixpath.dirname(name).split("/") if part):
        return "隱藏檔或隱藏資料夾，略過"
    if lower in JUNK_NAMES:
        return "系統產生的檔案，略過"
    ext = posixpath.splitext(lower)[1]
    if lower.endswith(_FILE_EXTENSIONS) or ext in DICOM_EXTENSIONS:
        return None
    return f"副檔名 {ext} 不是影像或標註格式，略過"


def _text(ds, name: str) -> str:
    value = ds.get(name)
    return "" if value is None else str(value).strip()


def _dicom(name: str, head: bytes, size: int | None = None) -> dict:
    ext = posixpath.splitext(name.lower())[1]
    truncated = size is not None and size > len(head)
    if ext == "" and head[128:132] != b"DICM":
        return {"kind": "skip", "status": "skip", "reason": "沒有副檔名，也不是 DICOM 檔案，略過"}
    try:
        ds = pydicom.dcmread(io.BytesIO(head), stop_before_pixels=True)
    except Exception as exc:  # pydicom 對壞檔可能丟出各種例外
        if truncated and head[128:132] == b"DICM":
            if len(head) < MAX_HEAD_BYTES:
                return {"kind": "dicom", "status": "need_more", "reason": "檔頭超過已讀取的長度，需要再多讀一些"}
            return {"kind": "dicom", "status": "unreadable",
                    "reason": "DICOM 檔頭超過 4 MB，預檢讀不完；仍會上傳，結果以匯入紀錄為準"}
        if isinstance(exc, (InvalidDicomError, EOFError, ValueError, TypeError, KeyError, OSError)):
            return {"kind": "dicom", "status": "unreadable", "reason": "讀不到 DICOM 檔頭（不是 DICOM 或檔案損壞），上傳會列為失敗"}
        return {"kind": "dicom", "status": "unreadable", "reason": f"DICOM 檔頭無法解析：{type(exc).__name__}"}
    info = {"patient_id": _text(ds, "PatientID"), "accession_number": _text(ds, "AccessionNumber"),
            "study_instance_uid": _text(ds, "StudyInstanceUID"), "series_instance_uid": _text(ds, "SeriesInstanceUID"),
            "sop_instance_uid": _text(ds, "SOPInstanceUID"), "modality": _text(ds, "Modality"),
            "study_date": _text(ds, "StudyDate"), "study_description": _text(ds, "StudyDescription"),
            "series_description": _text(ds, "SeriesDescription")}
    missing = [k for k in ("study_instance_uid", "series_instance_uid", "sop_instance_uid") if not info[k]]
    if missing and truncated and len(head) < MAX_HEAD_BYTES:   # 截斷在標籤之間：後面的 UID 還沒讀到
        return {"kind": "dicom", "status": "need_more", "reason": "檔頭超過已讀取的長度，需要再多讀一些"}
    if missing:
        return {"kind": "dicom", "status": "unreadable", **info,
                "reason": "DICOM 缺少 Study／Series／SOP Instance UID，上傳會列為失敗"}
    return {"kind": "dicom", "status": "new", **info}


def _other(name: str, head: bytes, size: int | None) -> dict:
    try:
        fmt, stem = formats._classify(name)
    except formats.InvalidFile as exc:
        return {"kind": "skip", "status": "skip", "reason": str(exc)}
    if fmt == "makesense":
        complete = size is None or size <= len(head)
        try:
            doc = json.loads(head)
            names = [img["file_name"] for img in doc.get("images", []) if isinstance(img, dict)
                     and isinstance(img.get("file_name"), str)]
        except (ValueError, UnicodeDecodeError, AttributeError):
            if complete:
                return {"kind": "makesense", "status": "unreadable", "role": "label",
                        "reason": "不是 makesense（COCO）JSON，上傳會列為失敗"}
            return {"kind": "makesense", "status": "new", "role": "label", "file_names": None,
                    "reason": "檔案較大，配對結果上傳後才能確認"}
        return {"kind": "makesense", "status": "new", "role": "label", "file_names": names}
    role, case = formats._role_and_case(name, stem)
    return {"kind": fmt, "status": "new", "role": role, "case": case}


def preflight(session: Session, project_id: int, items: Sequence[tuple[str, bytes, int | None]]) -> dict:
    """items：（相對路徑, 檔案開頭, 原始大小或 None）。回傳每個檔案的判斷，以及本專案的 Accession 清單是否啟用。"""
    allowed = allowlist(session, project_id)
    out = []
    for raw_name, head, size in items:
        name = clean_name(raw_name)
        reason = skip_reason(name)
        if reason:
            out.append({"name": name, "size": size, "kind": "skip", "status": "skip", "reason": reason})
            continue
        ext = posixpath.splitext(name.lower())[1]
        entry = _dicom(name, head, size) if ext in DICOM_EXTENSIONS and not name.lower().endswith(_FILE_EXTENSIONS) \
            else _other(name, head, size)
        out.append({"name": name, "size": size, **entry})

    dicoms = [e for e in out if e["kind"] == "dicom" and e["status"] == "new"]
    sops = {e["sop_instance_uid"] for e in dicoms}
    existing = set()
    for chunk in _chunks(sorted(sops), 500):
        existing |= set(session.scalars(select(ImagingInstance.sop_instance_uid).where(
            ImagingInstance.project_id == project_id, ImagingInstance.sop_instance_uid.in_(chunk))))
    for e in dicoms:
        accession = e["accession_number"]
        if e["sop_instance_uid"] in existing:
            e.update(status="duplicate", reason="這張影像（SOP Instance UID）已在專案裡，預設不再上傳")
        elif allowed and not accession:
            e.update(status="invalid_accession",
                     reason="本專案設有 Accession Number 清單，這張影像沒有 Accession Number，上傳會列為失敗")
        elif allowed and accession not in allowed:
            e.update(status="pending_review",
                     reason=f"Accession Number {accession} 不在本專案清單內，上傳後要等計畫主持人或系統管理者審核")

    others = [e for e in out if e["kind"] in ("nifti", "itk", "makesense") and e["status"] == "new"]
    if others:
        names = {e["name"] for e in others}
        same = set()
        for chunk in _chunks(sorted(names), 500):
            same |= set(session.scalars(select(ImagingFile.filename).where(
                ImagingFile.project_id == project_id, ImagingFile.filename.in_(chunk))))
        for e in others:
            if e["name"] in same:
                e.update(status="duplicate", reason="專案裡已有同名檔案；內容相同會略過，不同會列為失敗")
        _project_pairing(session, project_id, others)
    return {"files": out, "accession_list": bool(allowed)}


def _chunks(values: list, size: int):
    for i in range(0, len(values), size):
        yield values[i:i + size]


def _project_pairing(session: Session, project_id: int, entries: list[dict]) -> None:
    """專案裡已有的對應影像：NIfTI／ITK 標註看同格式同 case 的影像；makesense 看已匯入 DICOM 的來源路徑。
    本批內的配對由網頁端合併各段結果後判斷。"""
    labels = [e for e in entries if e["kind"] in ("nifti", "itk") and e.get("role") == "label"]
    if labels:
        images = set(session.execute(select(ImagingFile.format, ImagingFile.case).where(
            ImagingFile.project_id == project_id, ImagingFile.role == "image")).all())
        for e in labels:
            e["image_in_project"] = (e["kind"], e["case"]) in images
    makesense = [e for e in entries if e["kind"] == "makesense" and e.get("file_names")]
    if makesense:
        paths = set(session.scalars(select(ImagingInstance.source_path)
                                    .where(ImagingInstance.project_id == project_id)))
        paths |= set(session.scalars(select(ImagingInstanceSource.source_path)
                                     .where(ImagingInstanceSource.project_id == project_id)))
        suffixes = set()        # 每個路徑的所有尾段（a/b/c.dcm → c.dcm、b/c.dcm、a/b/c.dcm），與匯入時的配對規則相同
        for p in paths:
            parts = p.split("/")
            suffixes.update("/".join(parts[i:]) for i in range(len(parts)))
        for e in makesense:
            e["matched_in_project"] = [fn for fn in e["file_names"]
                                       if fn.replace("\\", "/").lstrip("/") in suffixes]

