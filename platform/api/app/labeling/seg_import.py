"""匯入 DICOM-SEG 分割標註（G3-12）。

一個或多個 SEG 檔（Modality SEG，BINARY／FRACTIONAL）→ 依每個 frame 的 Referenced SOP Instance UID 找到本專案
（Accession 清單內）的影像；同一張影像的多個 segment 合併成一筆 source=dicom_seg 的分割標註（已確認）。
- 類別名稱用 SegmentLabel；mapping（例如 {"Mass": "tumor"}）可以改名，only_mapped=True 時只匯入有對照的類別。
- 同一張影像的 segment 重疊時，SegmentNumber 較大的蓋過較小的。
- 重匯：同一張影像已有 dicom_seg 標註時，內容相同算「略過」，不同就更新（version＋1），不重複建立。
"""
from __future__ import annotations

import io
from dataclasses import dataclass, field

import numpy as np
import pydicom
from sqlalchemy import select
from sqlalchemy.orm import Session

from app import audit
from app.audit import AuditCategory
from app.imaging.models import ImagingInstance, ImagingSeries, ImagingStudy
from app.imaging.service import allowlist
from app.labeling import datasets as label_datasets
from app.labeling.models import Annotation
from app.labeling.payloads import MAX_LABEL, InvalidPayload, normalize, rle_from_mask
from app.models import utcnow

SOURCE = "dicom_seg"
SEG_SOP_CLASS = "1.2.840.10008.5.1.4.1.1.66.4"
MAX_ERRORS = 50


@dataclass
class _Slice:
    """一張影像累積的遮罩：label 值已依匯入的類別順序編好。"""
    shape: tuple[int, int]
    mask: np.ndarray
    files: set[str] = field(default_factory=set)


def parse_mapping(text: str | None) -> dict[str, str]:
    """「Mass=tumor, Liver=liver」或一行一組 → {"mass": "tumor", ...}（比對 SegmentLabel 不分大小寫）。"""
    out: dict[str, str] = {}
    for part in (text or "").replace("\n", ",").replace("，", ",").split(","):
        if not part.strip():
            continue
        src, sep, dst = part.partition("=")
        if not sep or not src.strip() or not dst.strip():
            raise InvalidPayload(f"類別對照「{part.strip()}」格式不對，請寫成「原類別=新類別」，例如 Mass=tumor")
        if len(dst.strip()) > MAX_LABEL:
            raise InvalidPayload(f"類別名稱「{dst.strip()}」超過 {MAX_LABEL} 個字")
        out[src.strip().casefold()] = dst.strip()
    return out


def _frame_refs(ds) -> list[tuple[int, str | None]]:
    """每個 frame 的 (segment 編號, 參照影像 SOP UID)。"""
    shared = (ds.get("SharedFunctionalGroupsSequence") or [None])[0]
    refs = []
    for frame in ds.get("PerFrameFunctionalGroupsSequence") or []:
        seg_id = frame.get("SegmentIdentificationSequence") or (
            shared.get("SegmentIdentificationSequence") if shared is not None else None)
        number = int(seg_id[0].ReferencedSegmentNumber) if seg_id else 0
        sop = None
        for d in frame.get("DerivationImageSequence") or []:
            for src in d.get("SourceImageSequence") or []:
                sop = str(src.ReferencedSOPInstanceUID)
                break
            if sop:
                break
        refs.append((number, sop))
    return refs


def _read_seg(name: str, data: bytes):
    try:
        ds = pydicom.dcmread(io.BytesIO(data))
    except Exception as exc:  # noqa: BLE001 — 任何解析失敗（含 InvalidDicomError）都回報成這個檔不能讀
        raise InvalidPayload(f"{name}：不是可讀取的 DICOM 檔（{type(exc).__name__}）")
    if str(ds.get("Modality", "")) != "SEG" and str(ds.get("SOPClassUID", "")) != SEG_SOP_CLASS:
        raise InvalidPayload(f"{name}：不是 DICOM-SEG（Modality 是 {ds.get('Modality', '空白') or '空白'}）")
    seg_type = str(ds.get("SegmentationType", "BINARY"))
    if seg_type not in ("BINARY", "FRACTIONAL"):
        raise InvalidPayload(f"{name}：不支援的 SegmentationType {seg_type}")
    try:
        frames = ds.pixel_array
    except Exception as exc:  # noqa: BLE001
        raise InvalidPayload(f"{name}：讀不到遮罩像素（{type(exc).__name__}：{exc}）")
    frames = np.asarray(frames)
    if frames.ndim == 2:
        frames = frames[None, ...]
    if seg_type == "FRACTIONAL":
        frames = frames >= max(1, int(ds.get("MaximumFractionalValue", 255)) / 2)
    return ds, frames.astype(bool)


def import_dicom_seg(session: Session, *, project_id: int, actor: str, source_ip: str | None,
                     files: list[tuple[str, bytes]], mapping: dict[str, str] | None = None,
                     only_mapped: bool = False) -> dict:
    mapping = mapping or {}
    errors: list[dict] = []
    labels: list[str] = []                  # 匯入的類別（label 值＝索引＋1）
    slices: dict[str, _Slice] = {}
    frames_total = frames_used = 0
    unmatched: set[str] = set()
    files_ok = 0

    allowed = allowlist(session, project_id)

    for name, data in files:
        try:
            ds, frames = _read_seg(name, data)
        except InvalidPayload as exc:
            errors.append({"file": name, "reason": str(exc)})
            continue
        segments = {int(s.SegmentNumber): str(s.get("SegmentLabel", "") or f"segment{int(s.SegmentNumber)}")
                    for s in ds.get("SegmentSequence") or []}
        refs = _frame_refs(ds)
        if len(refs) != len(frames):
            errors.append({"file": name, "reason": f"frame 數（{len(frames)}）與每個 frame 的說明（{len(refs)}）不一致"})
            continue
        files_ok += 1
        value_of: dict[int, int] = {}
        for number, label in segments.items():
            target = mapping.get(label.casefold())
            if target is None:
                if only_mapped:
                    continue
                target = label[:MAX_LABEL]
            if target not in labels:
                labels.append(target)
            value_of[number] = labels.index(target) + 1
        for (number, sop), frame in zip(refs, frames):
            frames_total += 1
            if number not in value_of or not frame.any():
                continue
            if sop is None:
                errors.append({"file": name, "reason": "有 frame 沒有參照的影像（Derivation Image Sequence），已略過"})
                continue
            frames_used += 1
            sl = slices.get(sop)
            if sl is None:
                sl = slices[sop] = _Slice(shape=frame.shape, mask=np.zeros(frame.shape, dtype=np.int32))
            elif sl.shape != frame.shape:
                errors.append({"file": name, "reason": f"影像 {sop} 的遮罩大小不一致（{sl.shape} 與 {frame.shape}）"})
                continue
            sl.mask[frame] = value_of[number]
            sl.files.add(name)

    # 對影像：一次查完，再篩 Accession 清單
    targets: dict[str, tuple[str, str]] = {}
    if slices:
        q = (select(ImagingInstance.sop_instance_uid, ImagingSeries.series_instance_uid,
                    ImagingStudy.study_instance_uid, ImagingStudy.accession_number)
             .join(ImagingSeries, ImagingInstance.series_id == ImagingSeries.id)
             .join(ImagingStudy, ImagingSeries.study_id == ImagingStudy.id)
             .where(ImagingStudy.project_id == project_id, ImagingInstance.sop_instance_uid.in_(list(slices))))
        for sop, series_uid, study_uid, accession in session.execute(q):
            if not allowed or accession in allowed:
                targets[sop] = (study_uid, series_uid)

    existing = {a.sop_instance_uid: a for a in session.scalars(select(Annotation).where(
        Annotation.project_id == project_id, Annotation.source == SOURCE, Annotation.kind == "segmentation",
        Annotation.status != "superseded"))}
    first = session.scalar(select(Annotation.id).where(Annotation.project_id == project_id,
                                                       Annotation.kind == "segmentation").limit(1)) is None
    counts = {"created": 0, "updated": 0, "skipped": 0}
    ids: list[int] = []
    for sop, sl in slices.items():
        if sop not in targets:
            unmatched.add(sop)
            continue
        # 每張影像各自從 1 編號（只含這張有的類別）：重匯時不受其他影像的類別影響，內容相同才能判斷為略過
        used = sorted({int(v) for v in np.unique(sl.mask) if v})
        lut = np.zeros(len(labels) + 1, dtype=np.int32)
        for i, v in enumerate(used, start=1):
            lut[v] = i
        names = {"background": 0, **{labels[v - 1]: i for i, v in enumerate(used, start=1)}}
        payload = normalize("segmentation", {"shape": list(sl.shape), "encoding": "rle", "label_names": names,
                                             "rle": rle_from_mask(lut[sl.mask].ravel().tolist())})
        study_uid, series_uid = targets[sop]
        a = existing.get(sop)
        if a is None:
            a = Annotation(project_id=project_id, study_instance_uid=study_uid, series_instance_uid=series_uid,
                           sop_instance_uid=sop, kind="segmentation", payload=payload, source=SOURCE,
                           created_by=actor, updated_by=actor, status="confirmed", confirmed_by=actor,
                           confirmed_at=utcnow())
            session.add(a)
            session.flush()
            existing[sop] = a
            counts["created"] += 1
        elif a.payload != payload:
            a.payload = payload
            a.version += 1
            a.updated_by, a.updated_at = actor, utcnow()
            if a.status != "confirmed":
                a.status, a.confirmed_by, a.confirmed_at = "confirmed", actor, utcnow()
            counts["updated"] += 1
        else:
            counts["skipped"] += 1
        ids.append(a.id)

    if unmatched:
        errors.append({"file": "", "reason": f"{len(unmatched)} 張影像在本專案找不到（沒有上傳，或不在檢查編號（Accession）清單內），已略過"})
    if first and ids:
        label_datasets.ensure_default(session, project_id, "segmentation", actor)
    used_labels = sorted({labels[v - 1] for sop in targets for v in np.unique(slices[sop].mask) if v})
    result = {"files": len(files), "files_ok": files_ok, "frames": frames_total, "frames_used": frames_used,
              "images": len(slices), **counts, "unmatched": len(unmatched), "failed": len(files) - files_ok,
              "labels": used_labels, "annotation_ids": sorted(ids), "errors": errors[:MAX_ERRORS]}
    audit.record(session, actor=actor, category=AuditCategory.DATASET, action="annotation.dicom_seg_import",
                 target=f"project:{project_id}", source_ip=source_ip,
                 detail={"filenames": [n for n, _ in files][:20], "mapping": mapping, "only_mapped": only_mapped,
                         **{k: v for k, v in result.items() if k not in ("errors", "annotation_ids")},
                         "annotation_ids": sorted(ids)[:500]})
    session.commit()
    return result
