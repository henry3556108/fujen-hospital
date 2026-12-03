"""「檔案與配對」→「檢視」：匯入的 NIfTI／ITK 影像逐切面顯示並疊上配對的標註遮罩；makesense 方框疊在配對的 DICOM 上。

NIfTI／ITK：API 讀物件儲存的原檔，回傳一張切面的像素（int16＋換算）與遮罩（uint8 索引），網頁用標註工作台的
Viewport 畫。makesense：回傳每張影像對到的 DICOM（研究／序列／SOP）與方框，網頁經專案範圍 DICOMweb 取像素，
所以 Accession Number 清單的限制和其他影像畫面相同。
"""
from __future__ import annotations

import json
import struct

from fastapi import HTTPException
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.imaging.formats import InvalidFile
from app.imaging.models import ImagingFile, ImagingInstance, ImagingInstanceSource, ImagingSeries, ImagingStudy
from app.imaging.service import _match_sop, find_accessible_study
from app.imaging.volume import Volume, cache, read_volume
from app.storage import ObjectNotFound, ObjectStore


def _file(session: Session, project_id: int, file_id: int) -> ImagingFile:
    f = session.get(ImagingFile, file_id)
    if f is None or f.project_id != project_id:
        raise HTTPException(404, f"找不到檔案 {file_id}")
    return f


def _load(store: ObjectStore, f: ImagingFile) -> Volume:
    def load() -> Volume:
        try:
            data = store.get(f.object_key)
        except ObjectNotFound as exc:
            raise HTTPException(404, f"物件儲存找不到 {f.filename} 的內容") from exc
        try:
            return read_volume(f.filename, data)
        except InvalidFile as exc:
            raise HTTPException(422, f"{f.filename} 無法顯示：{exc}") from exc
        except (ValueError, struct.error) as exc:   # 標頭與資料不一致等，匯入檢查沒擋到的情況
            raise HTTPException(422, f"{f.filename} 無法顯示：影像資料格式錯誤") from exc
    return cache.get(f"{f.id}:{f.sha256}", load)


def _brief(f: ImagingFile) -> dict:
    return {"id": f.id, "filename": f.filename}


def _labels_of(session: Session, image: ImagingFile) -> list[ImagingFile]:
    return list(session.scalars(select(ImagingFile).where(
        ImagingFile.project_id == image.project_id, ImagingFile.role == "label",
        ImagingFile.paired_file_id == image.id).order_by(ImagingFile.id)))


def view(session: Session, store: ObjectStore, project_id: int, file_id: int) -> dict:
    f = _file(session, project_id, file_id)
    out = {"id": f.id, "filename": f.filename, "format": f.format, "role": f.role}
    if f.format == "makesense":
        return {**out, **_makesense(session, store, project_id, f)}
    if f.role == "label":
        image = session.get(ImagingFile, f.paired_file_id) if f.paired_file_id else None
        if image is None:
            raise HTTPException(409, "這個標註還沒有配對到影像，請先匯入同一個 case 的影像")
        labels, selected = _labels_of(session, image), f
    else:
        image = f
        labels = _labels_of(session, image)
        selected = labels[0] if labels else None
    vol = _load(store, image)
    slices, rows, columns = vol.shape
    return {**out, "image": _brief(image), "labels": [_brief(x) for x in labels],
            "label_id": selected.id if selected else None,
            "slices": slices, "rows": rows, "columns": columns, "window": vol.window()}


def plane(session: Session, store: ObjectStore, project_id: int, image_id: int, index: int,
          label_id: int | None) -> dict:
    image = _file(session, project_id, image_id)
    if image.format == "makesense" or image.role != "image":
        raise HTTPException(400, "只能取 NIfTI／ITK 影像的切面")
    vol = _load(store, image)
    if not 0 <= index < vol.shape[0]:
        raise HTTPException(404, f"切面 {index + 1} 超出範圍（共 {vol.shape[0]} 張）")
    out = {"index": index, **vol.encode_plane(index), "mask": None, "label_values": []}
    if label_id is not None:
        label = _file(session, project_id, label_id)
        if label.role != "label" or label.paired_file_id != image.id:
            raise HTTPException(400, "這個標註沒有配對到這張影像")
        mask = _load(store, label)
        if mask.shape != vol.shape:
            raise HTTPException(422, "標註與影像的尺寸不同（影像 {}、標註 {}），無法疊圖".format(
                " × ".join(map(str, reversed(vol.shape))), " × ".join(map(str, reversed(mask.shape)))))
        # 遮罩跟影像用同一個翻轉，才會對齊
        out["mask"] = mask.encode_mask(index, vol.flip_rows, vol.flip_cols)
        out["label_values"] = mask.label_values()
    return out


def _makesense(session: Session, store: ObjectStore, project_id: int, f: ImagingFile) -> dict:
    try:
        coco = json.loads(store.get(f.object_key))
    except (ObjectNotFound, ValueError) as exc:
        raise HTTPException(404, f"物件儲存找不到 {f.filename} 的內容") from exc
    categories = {c.get("id"): str(c.get("name", c.get("id"))) for c in coco.get("categories", [])
                  if isinstance(c, dict)}
    by_image: dict = {}
    for a in coco.get("annotations", []):
        bbox = a.get("bbox") or []
        if len(bbox) == 4:
            x, y, w, h = (float(v) for v in bbox)
            label = categories.get(a.get("category_id"), str(a.get("category_id", "")))
            by_image.setdefault(a.get("image_id"), []).append({"label": label, "box": [x, y, x + w, y + h]})
    sources = list(session.execute(select(ImagingInstance.source_path, ImagingInstance.sop_instance_uid)
                                   .where(ImagingInstance.project_id == project_id)).all())
    sources += list(session.execute(
        select(ImagingInstanceSource.source_path, ImagingInstance.sop_instance_uid)
        .join(ImagingInstance, ImagingInstance.id == ImagingInstanceSource.instance_id)
        .where(ImagingInstanceSource.project_id == project_id)).all())
    access: dict[str, bool] = {}
    images = []
    for img in coco.get("images", []):
        file_name = str(img.get("file_name", ""))
        item = {"file_name": file_name, "width": img.get("width"), "height": img.get("height"),
                "boxes": by_image.get(img.get("id"), []), "study_instance_uid": None,
                "series_instance_uid": None, "sop_instance_uid": None, "accession_number": None, "note": ""}
        sops = _match_sop(sources, file_name)
        if len(sops) != 1:
            item["note"] = "找不到對應的 DICOM 影像" if not sops else "對應的 DICOM 影像不唯一"
        else:
            row = session.execute(
                select(ImagingStudy.study_instance_uid, ImagingSeries.series_instance_uid,
                       ImagingStudy.accession_number)
                .select_from(ImagingInstance)
                .join(ImagingSeries, ImagingSeries.id == ImagingInstance.series_id)
                .join(ImagingStudy, ImagingStudy.id == ImagingSeries.study_id)
                .where(ImagingInstance.project_id == project_id, ImagingInstance.sop_instance_uid == sops[0])).first()
            if row is None:
                item["note"] = "找不到對應的 DICOM 影像"
            else:
                study_uid = row[0]
                if study_uid not in access:
                    access[study_uid] = find_accessible_study(session, project_id, study_uid) is not None
                if access[study_uid]:
                    item.update(study_instance_uid=study_uid, series_instance_uid=row[1], sop_instance_uid=sops[0],
                                accession_number=row[2])
                else:
                    item["note"] = "影像不在本專案的 Accession Number 清單內"
        images.append(item)
    return {"categories": sorted(set(categories.values())), "images": images}
