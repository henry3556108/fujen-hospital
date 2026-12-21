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
from app.imaging.models import ImagingFile, ImagingInstance, ImagingInstanceSource, ImagingStudy
from app.imaging.service import DICOM_EXTENSIONS, allowlist, clean_name

HEAD_BYTES = 64 * 1024
MAX_HEAD_BYTES = 4 * 1024 * 1024    # 檔頭超過 64 KB（大型私有標籤、內嵌縮圖）時，網頁會再送最多 4 MB 重讀
MAX_FILES = 2000                    # 每次預檢最多幾個檔案（網頁每段送 200 個）
JUNK_NAMES = {"thumbs.db", "desktop.ini", ".ds_store"}
_FILE_EXTENSIONS = tuple(ext for ext, _ in formats._EXTENSIONS)


DICOMDIR_REASON = "DICOMDIR 是光碟的目錄檔（列出光碟裡有哪些影像），不是影像，略過"
DICOMDIR_SOP_CLASS = "1.2.840.10008.1.3.10"

# 常見檔案開頭（magic bytes）→ 實際內容：副檔名寫 .dcm（或沒有副檔名）但內容是別的格式時，說清楚是什麼
_SIGNATURES: tuple[tuple[bytes, str], ...] = (
    (b"\xff\xd8\xff", "JPEG 圖片"), (b"\x89PNG\r\n\x1a\n", "PNG 圖片"), (b"GIF8", "GIF 圖片"),
    (b"BM", "BMP 圖片"), (b"II*\x00", "TIFF 圖片"), (b"MM\x00*", "TIFF 圖片"), (b"%PDF", "PDF 文件"),
    (b"PK\x03\x04", "ZIP 壓縮檔（或 Office 文件）"), (b"\x1f\x8b", "gzip 壓縮檔"), (b"Rar!", "RAR 壓縮檔"),
    (b"7z\xbc\xaf", "7-Zip 壓縮檔"), (b"\xd0\xcf\x11\xe0", "舊版 Office 文件（或 Thumbs.db）"),
)


def sniff(head: bytes) -> str | None:
    """依檔案開頭猜實際內容；認不出來回 None。"""
    for magic, what in _SIGNATURES:
        if head.startswith(magic):
            return what
    sample = head[:512]
    if sample and all(b in b"\t\n\r" or 32 <= b < 127 or b >= 128 for b in sample):
        try:
            sample.decode("utf-8")
            return "純文字檔"
        except UnicodeDecodeError:
            pass
    return None


def not_dicom_reason(name: str, head: bytes) -> str:
    ext = posixpath.splitext(name.lower())[1]
    what = sniff(head)
    label = f"副檔名是 {ext}" if ext else "沒有副檔名"
    return (f"{label}，但內容是{what}，不是 DICOM；不會上傳" if what
            else f"{label}，但內容不是 DICOM（缺少 DICM 檔頭）；不會上傳")


def skip_reason(name: str) -> str | None:
    """不是影像的雜檔：略過、不上傳、不算失敗。網頁上傳也用同一套規則（見 web 的 importPlan.ts）。"""
    base = posixpath.basename(name)
    lower = base.lower()
    if base.startswith(".") or any(part.startswith(".") for part in posixpath.dirname(name).split("/") if part):
        return "隱藏檔或隱藏資料夾，略過"
    if lower in JUNK_NAMES:
        return "系統產生的檔案，略過"
    if lower == "dicomdir":
        return DICOMDIR_REASON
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
    if head[128:132] != b"DICM":
        # 不是 DICOM（.dcm 其實是 JPEG、文字檔…）：列出原因，不上傳，其他檔案照常
        if ext == "":
            what = sniff(head)
            return {"kind": "skip", "status": "skip",
                    "reason": f"沒有副檔名，內容是{what}，不是 DICOM，略過" if what else "沒有副檔名，也不是 DICOM 檔案，略過"}
        return {"kind": "dicom", "status": "invalid", "reason": not_dicom_reason(name, head)}
    try:
        ds = pydicom.dcmread(io.BytesIO(head), stop_before_pixels=True)
    except Exception as exc:  # pydicom 對壞檔可能丟出各種例外
        if truncated:
            if len(head) < MAX_HEAD_BYTES:
                return {"kind": "dicom", "status": "need_more", "reason": "檔頭超過已讀取的長度，需要再多讀一些"}
            return {"kind": "dicom", "status": "unreadable",
                    "reason": "DICOM 檔頭超過 4 MB，預檢讀不完；仍會上傳，結果以匯入紀錄為準"}
        if isinstance(exc, (InvalidDicomError, EOFError, ValueError, TypeError, KeyError, OSError)):
            return {"kind": "dicom", "status": "unreadable", "reason": "DICOM 檔頭損壞，讀不到內容，上傳會列為失敗"}
        return {"kind": "dicom", "status": "unreadable", "reason": f"DICOM 檔頭無法解析：{type(exc).__name__}"}
    media_class = str(getattr(getattr(ds, "file_meta", None), "MediaStorageSOPClassUID", "") or "")
    if media_class == DICOMDIR_SOP_CLASS or _text(ds, "SOPClassUID") == DICOMDIR_SOP_CLASS:
        return {"kind": "skip", "status": "skip", "reason": DICOMDIR_REASON}
    info = {"patient_id": _text(ds, "PatientID"), "patient_sex": _text(ds, "PatientSex"),
            "accession_number": _text(ds, "AccessionNumber"),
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
    mismatch = _format_mismatch(name, head)
    if mismatch:
        return {"kind": fmt, "status": "invalid", "role": role, "case": case, "reason": mismatch}
    return {"kind": fmt, "status": "new", "role": role, "case": case}


def _format_mismatch(name: str, head: bytes) -> str | None:
    """副檔名與內容不符的 NIfTI／ITK 檔（例如把 JPEG 改名成 .nii.gz）：回原因；看起來正確或判斷不了回 None。"""
    lower = name.lower()
    if not head:
        return "檔案是空的；不會上傳"
    ok = True
    if lower.endswith(".nii.gz"):
        ok = head.startswith(b"\x1f\x8b")
    elif lower.endswith(".nii"):
        ok = len(head) >= 4 and (int.from_bytes(head[:4], "little") in (348, 540)
                                 or int.from_bytes(head[:4], "big") in (348, 540))
    elif lower.endswith(".nrrd"):
        ok = head.startswith(b"NRRD")
    elif lower.endswith(".mha"):
        ok = b"ObjectType" in head[:4096] or b"NDims" in head[:4096]
    if ok:
        return None
    ext = next(e for e, _ in formats._EXTENSIONS if lower.endswith(e))
    what = sniff(head)
    return f"副檔名是 {ext}，但內容" + (f"是{what}" if what else "不是這種格式") + "；不會上傳"


def preflight(session: Session, project_id: int, items: Sequence[tuple[str, bytes, int | None]], *,
              orthanc=None) -> dict:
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
    existing_studies = _existing_studies(session, project_id, dicoms)
    sops = {e["sop_instance_uid"] for e in dicoms}
    existing = set()
    for chunk in _chunks(sorted(sops), 500):
        existing |= set(session.scalars(select(ImagingInstance.sop_instance_uid).where(
            ImagingInstance.project_id == project_id, ImagingInstance.sop_instance_uid.in_(chunk))))
    node_cache: dict[str, set[tuple[str, str]]] = {}
    for e in dicoms:
        accession = e["accession_number"]
        known = _identities(existing_studies.get(e["study_instance_uid"]), orthanc, e["study_instance_uid"], node_cache)
        mine = ((e["patient_id"] or "").strip(), (accession or "").strip())
        if e["sop_instance_uid"] in existing:
            e.update(status="duplicate", reason="這張影像（SOP Instance UID）已在專案裡，預設不再上傳")
        elif known - {mine}:
            # 與匯入時的 service._study_conflict 相同：同一個 Study UID 的病歷號／檢查編號不同一律拒收
            e.update(status="conflict",
                     reason="Study Instance UID 已在平台上，但病歷號或檢查編號（Accession）與既有研究不同；上傳會被拒收")
        elif allowed and not accession:
            e.update(status="invalid_accession",
                     reason="本專案設有檢查編號（Accession）清單，這張影像沒有檢查編號，上傳會列為失敗")
        elif allowed and accession not in allowed:
            e.update(status="pending_review",
                     reason=f"檢查編號（Accession）{accession} 不在本專案清單內，上傳後要等計畫主持人或系統管理者審核")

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
    # 本專案已有的研究：網頁比對本批與既有研究的病歷號、性別、檢查編號、檢查日期是否一致
    project_studies = {uid: v["project"] for uid, v in existing_studies.items() if v["project"] is not None}
    return {"files": out, "accession_list": bool(allowed), "existing_studies": project_studies}


def _identities(known: dict | None, orthanc, study_uid: str,
                cache: dict[str, set[tuple[str, str]]]) -> set[tuple[str, str]]:
    """比對用的（病歷號, 檢查編號），與匯入時的 service._study_conflict 相同：本專案已有這個研究就只比本專案那一筆；
    否則比所有專案的研究，加上平台節點（Orthanc）上這個 Study UID 的值。有任何一組與本張不同就是衝突。
    節點查不到時不判衝突（匯入時會再檢查）。"""
    own = known["project"] if known else None
    if own:
        return {(own["patient_id"].strip(), own["accession_number"].strip())}
    out = set(known["identities"]) if known else set()
    lookup = getattr(orthanc, "study_identities", None)
    if lookup is not None:
        if study_uid not in cache:
            try:
                cache[study_uid] = {((p or "").strip(), (a or "").strip()) for p, a in lookup(study_uid)}
            except Exception:   # noqa: BLE001  節點暫時查不到：預檢不擋，匯入時 _study_conflict 會再查
                cache[study_uid] = set()
        out |= cache[study_uid]
    return out


def _existing_studies(session: Session, project_id: int, dicoms: list[dict]) -> dict[str, dict]:
    """這批檔案的 Study UID 在平台上已有的研究：identities＝所有專案的（病歷號, 檢查編號），
    project＝本專案那一筆的欄位（其他專案的值不回給網頁）。"""
    uids = sorted({e["study_instance_uid"] for e in dicoms})
    out: dict[str, dict] = {}
    for chunk in _chunks(uids, 500):
        for st in session.scalars(select(ImagingStudy).where(ImagingStudy.study_instance_uid.in_(chunk))):
            entry = out.setdefault(st.study_instance_uid, {"identities": set(), "project": None})
            entry["identities"].add(((st.patient_id or "").strip(), (st.accession_number or "").strip()))
            if st.project_id == project_id:
                entry["project"] = {"patient_id": st.patient_id or "", "patient_sex": st.patient_sex or "",
                                    "accession_number": st.accession_number or "", "study_date": st.study_date or ""}
    return out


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

