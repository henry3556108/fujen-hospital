"""刪除已匯入的影像（研究／序列／單張）與非 DICOM 檔案。

規則（2026-12-21）：
- 權限：與上傳相同（專案 Labeling 權限；Admin 全部）。平台沒有逐張記錄上傳者，所以不限「只能刪自己上傳的」。
- 範圍：只能刪看得到的研究（Accession 清單內）；清單外、審核中的研究只有審核者（計畫主持人、Admin）能刪。
- 被引用時要明確確認（acknowledge）：這些影像上的標註、用到這些標註的標註資料集、已凍結這些影像的訓練。
  未確認就送出刪除 → 409，回傳影響範圍。
  - 標註：一併刪除（影像刪了，標註沒有對象；之後重新上傳同一批影像也不會「復活」舊標註）。
  - 標註資料集的版本快照只存標註編號，不改：已不存在的標註在之後凍結時自然略過。
  - 已完成（或已凍結資料）的訓練：凍結時已把 DICOM 與標註複製一份到物件儲存，訓練紀錄、模型、指標、
    依原版本重跑都不受影響，一律不動。
  - 還在「準備資料中」的訓練（正從影像節點打包 DICOM）：擋下（409），請等準備完成或取消後再刪。
  - 批次自動影像標注還沒處理到的這些影像：記為「略過：影像已刪除」（計入批次的略過張數）；
    正在推論的那一張寫回前會重新確認影像還在（labeling/service.submit_autolabel），刪掉了就不寫回標註。
- 刪除：資料庫索引（影像、來源路徑；序列、研究刪空就一併刪掉，重新上傳時研究欄位以新檔為準），
  makesense 標註配到這些影像的改回未配對；審核中的 Accession 若已沒有任何研究，移除那筆審核中紀錄。
  影像節點（Orthanc）是各專案共用的：沒有其他專案引用、也不在 DICOM 接收「待指派」的影像才刪。
  先寫待清理清單（storage_cleanup_tasks，與索引同一交易），commit 後逐筆經 project_cleanup._run_one 刪（執行當下再確認
  沒有專案引用、不在待指派），成功才移除工作；遇到失敗或超過時間上限就停，其餘留在清單。下次有人刪除影像
  （自己的節點清理完成後，少量、限時）或專案刪除、`python -m app.project_cleanup` 時重試。
- 刪除後重新上傳同一批影像（SOP Instance UID 相同）會正常匯入，不會被判為重複。
- 稽核：dataset／imaging.delete（含筆數、是否確認引用、影像節點刪除結果）；拒絕（未確認、被擋）也記。
"""
from __future__ import annotations

import json
import logging
import threading
import time
from collections import OrderedDict
from dataclasses import dataclass, field

from fastapi import HTTPException
from sqlalchemy import delete, func, or_, select, update
from sqlalchemy.orm import Session

from app.audit import AuditCategory, record
from app.imaging import reviews
from app.imaging.models import (AccessionReview, DicomReceivedInstance, ImagingFile, ImagingInstance,
                                ImagingInstanceSource, ImagingSeries, ImagingStudy)
from app.imaging.service import find_accessible_study
from app.models import User

log = logging.getLogger(__name__)

MAX_MANIFESTS = 200        # 檢查訓練引用時最多讀幾份凍結資料的清單（最新的優先）
MAX_SOPS = 5000            # 單張刪除一次最多幾張


@dataclass
class Selection:
    study: ImagingStudy
    level: str                                   # study | series | instances
    series_uid: str | None
    instances: list[tuple[int, str, str, int]]   # (instance id, sop uid, orthanc id, series id)
    whole_series: set[int] = field(default_factory=set)   # 這次會整個刪空的序列 id
    whole_study: bool = False

    @property
    def sops(self) -> set[str]:
        return {sop for _, sop, _, _ in self.instances}


def _find_study(session: Session, project_id: int, user: User, study_uid: str) -> ImagingStudy:
    study = find_accessible_study(session, project_id, study_uid)
    if study is None and reviews.is_reviewer(session, user, project_id):
        # 清單外（審核中）的研究：審核者看得到待審核區，也可以直接刪掉
        study = session.scalar(select(ImagingStudy).where(ImagingStudy.project_id == project_id,
                                                          ImagingStudy.study_instance_uid == study_uid))
    if study is None:
        raise HTTPException(404, "找不到研究，或不在本專案的檢查編號（Accession）清單內")
    return study


def select_target(session: Session, project_id: int, user: User, *, study_uid: str, series_uid: str | None = None,
                  sop_uids: list[str] | None = None) -> Selection:
    study = _find_study(session, project_id, user, study_uid)
    series_rows = session.execute(select(ImagingSeries.id, ImagingSeries.series_instance_uid)
                                  .where(ImagingSeries.study_id == study.id)).all()
    if series_uid:
        series_rows = [r for r in series_rows if r[1] == series_uid]
        if not series_rows:
            raise HTTPException(404, f"研究裡找不到序列 {series_uid}")
    series_ids = [r[0] for r in series_rows]
    rows = session.execute(select(ImagingInstance.id, ImagingInstance.sop_instance_uid, ImagingInstance.orthanc_id,
                                  ImagingInstance.series_id)
                           .where(ImagingInstance.series_id.in_(series_ids)).order_by(ImagingInstance.id)).all() \
        if series_ids else []
    level = "series" if series_uid else "study"
    if sop_uids is not None:
        wanted = set(sop_uids)
        if not wanted:
            raise HTTPException(422, "請至少選一張影像")
        if len(wanted) > MAX_SOPS:
            raise HTTPException(422, f"一次最多刪除 {MAX_SOPS} 張影像")
        found = {r[1] for r in rows}
        missing = sorted(wanted - found)
        if missing:
            raise HTTPException(404, f"研究裡找不到影像：{'、'.join(missing[:3])}" + (" 等" if len(missing) > 3 else ""))
        rows = [r for r in rows if r[1] in wanted]
        level = "instances"
    sel = Selection(study=study, level=level, series_uid=series_uid, instances=[tuple(r) for r in rows])
    # 哪些序列、研究會被刪空
    totals = dict(session.execute(select(ImagingInstance.series_id, func.count())
                                  .join(ImagingSeries, ImagingSeries.id == ImagingInstance.series_id)
                                  .where(ImagingSeries.study_id == study.id)
                                  .group_by(ImagingInstance.series_id)).all())
    picked: dict[int, int] = {}
    for _, _, _, sid in sel.instances:
        picked[sid] = picked.get(sid, 0) + 1
    all_series = [r[0] for r in session.execute(select(ImagingSeries.id).where(ImagingSeries.study_id == study.id))]
    sel.whole_series = {sid for sid in all_series if picked.get(sid, 0) >= totals.get(sid, 0)
                        and (sid in picked or (level != "instances" and sid in series_ids))}
    sel.whole_study = sel.whole_series >= set(all_series)
    return sel


# ---------- 影響範圍 ----------

def _annotations(session: Session, project_id: int, sel: Selection):
    from app.labeling.models import Annotation
    series_uids = set(session.scalars(select(ImagingSeries.series_instance_uid)
                                      .where(ImagingSeries.id.in_(sel.whole_series)))) if sel.whole_series else set()
    rows = session.scalars(select(Annotation).where(Annotation.project_id == project_id,
                                                    Annotation.study_instance_uid == sel.study.study_instance_uid)).all()
    out = []
    sops = sel.sops
    for a in rows:
        if a.sop_instance_uid:
            hit = a.sop_instance_uid in sops
        elif a.series_instance_uid:
            hit = sel.whole_study or a.series_instance_uid in series_uids
        else:                       # 研究層級（例如分類）：整個研究刪掉才算
            hit = sel.whole_study
        if hit:
            out.append(a)
    return out


def _label_datasets(session: Session, project_id: int, annotation_ids: set[int]) -> list[dict]:
    from app.labeling.models import LabelDataset, LabelDatasetVersion
    if not annotation_ids:
        return []
    names = dict(session.execute(select(LabelDataset.id, LabelDataset.name)
                                 .where(LabelDataset.project_id == project_id)).all())
    hit: dict[int, list[int]] = {}
    for v in session.scalars(select(LabelDatasetVersion).where(LabelDatasetVersion.project_id == project_id)):
        if any(entry[0] in annotation_ids for entry in (v.items or [])):
            hit.setdefault(v.dataset_id, []).append(v.version)
    return [{"id": ds, "name": names.get(ds, f"#{ds}"), "versions": sorted(vs)} for ds, vs in sorted(hit.items())]


_MANIFEST_CACHE_SIZE = 64      # 凍結後的清單不會再改，可以放心快取（影響範圍與刪除各算一次，不必讀兩次）
_MANIFEST_LOCK = threading.Lock()   # 同步端點在執行緒池裡跑：快取的讀寫要互斥


def _manifest_cache(store) -> OrderedDict:
    """快取掛在物件儲存上（應用程式層級的單一物件；測試每次換新的儲存，不會互相影響）。"""
    cache = getattr(store, "_imaging_manifest_pairs", None)
    if cache is None:
        cache = OrderedDict()
        try:
            store._imaging_manifest_pairs = cache
        except AttributeError:      # 不能掛屬性的儲存：不快取
            pass
    return cache


def _manifest_pairs(store, key: str) -> frozenset[tuple[str, str]] | None:
    """凍結資料清單的（研究, 影像）組合；讀不到回 None。"""
    if store is None:
        return None
    with _MANIFEST_LOCK:
        cache = _manifest_cache(store)
        if key in cache:
            cache.move_to_end(key)
            return cache[key]
    try:
        manifest = json.loads(store.get(key))
        pairs = frozenset((str(i.get("group")), str(i.get("id"))) for i in (manifest or {}).get("items", []))
    except Exception:   # noqa: BLE001  清單讀不到就依來源條件保守判斷（不快取，下次再讀）
        return None
    with _MANIFEST_LOCK:
        cache[key] = pairs
        while len(cache) > _MANIFEST_CACHE_SIZE:
            cache.popitem(last=False)
    return pairs


def _training_runs(session: Session, store, project_id: int, sel: Selection,
                   label_versions: list[dict]) -> tuple[list[dict], list[dict], dict]:
    """（已凍結這些影像的訓練, 正在準備資料、可能用到這個研究的訓練, 檢查範圍）。
    先用資料庫判斷：只看有訓練用到的資料版本；來源有研究清單的，不在清單內就略過、整個研究刪除就直接算引用；
    訓練用的標註資料集版本含這些標註的也直接算引用。其餘才讀凍結清單（快取，最多 MAX_MANIFESTS 份），
    超過上限的記在 check.unchecked（畫面註明「只檢查了部分」）。"""
    from app.training.models import DatasetVersion, TrainingRun
    from app.training.service import PREPARING
    preparing = [{"id": r.id, "name": r.name} for r in session.scalars(
        select(TrainingRun).where(TrainingRun.project_id == project_id, TrainingRun.status == PREPARING,
                                  TrainingRun.dataset_version_id.is_(None)).order_by(TrainingRun.id))]
    sops = sel.sops
    study_uid = sel.study.study_instance_uid
    hit_versions: set[int] = set()
    hit_runs: set[int] = set()
    label_hits = {(d["id"], v) for d in label_versions for v in d["versions"]}
    if label_hits:
        for run_id, ds, ver in session.execute(select(TrainingRun.id, TrainingRun.label_dataset_id,
                                                      TrainingRun.label_dataset_version)
                                               .where(TrainingRun.project_id == project_id,
                                                      TrainingRun.label_dataset_id.is_not(None))):
            if (ds, ver) in label_hits:
                hit_runs.add(run_id)
    used = select(TrainingRun.dataset_version_id).where(TrainingRun.project_id == project_id,
                                                         TrainingRun.dataset_version_id.is_not(None))
    versions = session.scalars(select(DatasetVersion).where(DatasetVersion.project_id == project_id,
                                                            DatasetVersion.id.in_(used))
                               .order_by(DatasetVersion.id.desc())).all()
    read, unchecked = 0, 0
    for v in versions:
        source = v.source or {}
        if source.get("type") in ("tabular", "files"):
            continue
        studies = source.get("studies")
        if isinstance(studies, list):
            if study_uid not in studies:
                continue
            if sel.whole_study:          # 整個研究刪除：來源列了這個研究就是引用，不必讀清單
                hit_versions.add(v.id)
                continue
        if read >= MAX_MANIFESTS:
            unchecked += 1
            continue
        read += 1
        pairs = _manifest_pairs(store, v.manifest_key)
        if pairs is None:
            if isinstance(studies, list):
                hit_versions.add(v.id)
            continue
        if any((study_uid, sop) in pairs for sop in sops):
            hit_versions.add(v.id)
    runs = []
    if hit_versions or hit_runs:
        runs = [{"id": r.id, "name": r.name, "status": r.status} for r in session.scalars(
            select(TrainingRun).where(TrainingRun.project_id == project_id,
                                      or_(TrainingRun.dataset_version_id.in_(hit_versions or {-1}),
                                          TrainingRun.id.in_(hit_runs or {-1}))).order_by(TrainingRun.id))]
    return runs, preparing, {"versions": len(versions), "manifests_read": read, "unchecked": unchecked}


def _pending_autolabel(session: Session, project_id: int, sops: set[str]) -> int:
    from app.labeling.models import AutolabelBatchItem
    if not sops:
        return 0
    return session.scalar(select(func.count()).select_from(AutolabelBatchItem).where(
        AutolabelBatchItem.project_id == project_id, AutolabelBatchItem.status == "pending",
        AutolabelBatchItem.sop_instance_uid.in_(sops))) or 0


def impact(session: Session, store, project_id: int, sel: Selection) -> dict:
    annotations = _annotations(session, project_id, sel)
    ann_ids = {a.id for a in annotations}
    datasets = _label_datasets(session, project_id, ann_ids)
    runs, preparing, check = _training_runs(session, store, project_id, sel, datasets)
    by_status: dict[str, int] = {}
    for a in annotations:
        by_status[a.status or "confirmed"] = by_status.get(a.status or "confirmed", 0) + 1
    st = sel.study
    return {
        "level": sel.level,
        "study": {"study_instance_uid": st.study_instance_uid, "accession_number": st.accession_number,
                  "patient_id": st.patient_id, "study_date": st.study_date,
                  "study_description": st.study_description},
        "series_instance_uid": sel.series_uid,
        "counts": {"studies": 1 if sel.whole_study else 0, "series": len(sel.whole_series),
                   "instances": len(sel.instances)},
        "annotations": {"total": len(annotations), "by_status": by_status},
        "label_datasets": datasets,
        "training_runs": runs,
        "preparing_runs": preparing,
        # 訓練引用檢查只做了一部分（資料版本超過上限）：畫面註明，未檢查的訓練不受影響（已凍結的資料有自己的副本）
        "training_check": {"partial": check["unchecked"] > 0, "unchecked_versions": check["unchecked"]},
        "autolabel_pending": _pending_autolabel(session, project_id, sel.sops),
        "requires_acknowledgement": bool(annotations or datasets or runs),
        "blocked": bool(preparing),
        "blocked_reason": (f"訓練 {'、'.join('#' + str(r['id']) for r in preparing)} 正在準備資料（從影像節點打包影像），"
                           "請等準備完成或取消該訓練後再刪除") if preparing else "",
    }


# ---------- 刪除 ----------

def _shared_or_waiting(session: Session, sops: set[str], orthanc_ids: set[str]) -> set[str]:
    """還有其他專案引用，或在 DICOM 接收「待指派」的影像：影像節點上的檔案要留著。"""
    used = set(session.scalars(select(ImagingInstance.sop_instance_uid)
                               .where(ImagingInstance.sop_instance_uid.in_(sops)))) if sops else set()
    waiting = set(session.scalars(select(DicomReceivedInstance.sop_instance_uid).where(
        DicomReceivedInstance.status == "pending", DicomReceivedInstance.sop_instance_uid.in_(sops)))) if sops else set()
    if orthanc_ids:
        waiting |= set(session.scalars(select(DicomReceivedInstance.sop_instance_uid).where(
            DicomReceivedInstance.status == "pending", DicomReceivedInstance.orthanc_id.in_(orthanc_ids))))
    return used | waiting


def delete_imaging(session: Session, orthanc, store, *, project_id: int, user: User, study_uid: str,
                   series_uid: str | None = None, sop_uids: list[str] | None = None,
                   acknowledge: bool = False, source_ip: str | None = None) -> dict:
    from app.labeling.models import Annotation
    from app.project_cleanup import ORTHANC_INSTANCE, StorageCleanupTask

    sel = select_target(session, project_id, user, study_uid=study_uid, series_uid=series_uid, sop_uids=sop_uids)
    info = impact(session, store, project_id, sel)
    target = f"project:{project_id}/study:{study_uid}"
    base_detail = {"level": sel.level, "study_instance_uid": study_uid, "series_instance_uid": series_uid,
                   "accession_number": sel.study.accession_number, "counts": info["counts"]}
    if info["blocked"]:
        record(session, actor=user.username, category=AuditCategory.DATASET, action="imaging.delete", target=target,
               result="denied", source_ip=source_ip,
               detail={**base_detail, "reason": "training_preparing",
                       "training_runs": [r["id"] for r in info["preparing_runs"]]})
        session.commit()
        raise HTTPException(409, {"message": info["blocked_reason"], "impact": info})
    if info["requires_acknowledgement"] and not acknowledge:
        record(session, actor=user.username, category=AuditCategory.DATASET, action="imaging.delete", target=target,
               result="denied", source_ip=source_ip, detail={**base_detail, "reason": "not_acknowledged"})
        session.commit()
        raise HTTPException(409, {"message": "這些影像有標註或訓練引用，請先確認影響範圍再刪除", "impact": info})

    sops = sel.sops
    instance_ids = [i for i, _, _, _ in sel.instances]
    orthanc_of = {sop: oid for _, sop, oid, _ in sel.instances}
    # 0. 先鎖住要刪的影像列（PostgreSQL）：正在寫回結果的自動影像標注（labeling/service.submit_autolabel 寫入前也鎖影像列）
    #    要嘛先寫完、下面就把它產生的標註一起刪；要嘛等這裡刪完，重新確認時發現影像已刪除、不寫回標註
    #    依 id 排序取鎖，兩個同時刪除同一序列的請求不會互相死結；鎖到的比選到的少＝期間已被別人刪掉，回 409 請重新整理
    for chunk in _chunks(sorted(instance_ids), 500):
        locked = session.scalars(select(ImagingInstance.id).where(ImagingInstance.id.in_(chunk))
                                 .order_by(ImagingInstance.id).with_for_update()).all()
        if len(locked) < len(chunk):
            session.rollback()
            raise HTTPException(409, {"message": "有部分影像剛被其他人刪除或變動，請重新整理後再確認要刪除的範圍",
                                      "impact": None})
    # 1. 標註（含已取代的草稿）
    annotations = _annotations(session, project_id, sel)
    ann_ids = [a.id for a in annotations]
    if ann_ids:
        session.execute(delete(Annotation).where(Annotation.id.in_(ann_ids)))
    # 2. 批次自動影像標注還沒處理的這些影像：記為「略過：影像已刪除」並計入批次的略過張數
    cancelled = _skip_batch_items(session, project_id, sops)
    # 3. 影像索引（逐層，不依賴 ON DELETE CASCADE）；刪空的序列、研究一併刪掉
    for chunk in _chunks(instance_ids, 500):
        session.execute(delete(ImagingInstanceSource).where(ImagingInstanceSource.instance_id.in_(chunk)))
        session.execute(delete(ImagingInstance).where(ImagingInstance.id.in_(chunk)))
    if sel.whole_series:
        session.execute(delete(ImagingSeries).where(ImagingSeries.id.in_(sel.whole_series)))
    accession = sel.study.accession_number or ""
    if sel.whole_study:
        session.execute(delete(ImagingStudy).where(ImagingStudy.id == sel.study.id))
    session.expire_all()
    # 4. makesense 標註配到這些影像的改回未配對（之後重傳同一批影像會再配上）
    unpaired = 0
    for label in session.scalars(select(ImagingFile).where(ImagingFile.project_id == project_id,
                                                           ImagingFile.format == "makesense")).all():
        if sops & set(label.paired_sops or []):
            label.paired_sops = [s for s in label.paired_sops if s not in sops]
            label.pairing, label.pairing_note = "unpaired", "對應的影像已刪除"
            unpaired += 1
    # 5. 審核中的 Accession：專案裡已沒有這個單號的研究就移除審核中紀錄
    dropped_reviews: list[int] = []
    if accession and session.scalar(select(ImagingStudy.id).where(
            ImagingStudy.project_id == project_id, ImagingStudy.accession_number == accession).limit(1)) is None:
        for row in session.scalars(select(AccessionReview).where(
                AccessionReview.project_id == project_id, AccessionReview.accession_number == accession,
                AccessionReview.status == "pending")).all():
            dropped_reviews.append(row.id)
            session.delete(row)
    # 6. 影像節點：寫待清理清單（同一交易），commit 後刪
    keep = _shared_or_waiting(session, sops, {o for o in orthanc_of.values() if o})
    to_remove = sorted(sops - keep)
    tasks = [StorageCleanupTask(kind=ORTHANC_INSTANCE, ref=sop, project_id=project_id) for sop in to_remove]
    session.add_all(tasks)
    session.flush()
    task_ids = [t.id for t in tasks]
    detail = {**base_detail, "acknowledged": bool(acknowledge), "annotations_deleted": len(ann_ids),
              "label_datasets": [d["id"] for d in info["label_datasets"]],
              "training_runs": [r["id"] for r in info["training_runs"]],
              "autolabel_cancelled": cancelled, "makesense_unpaired": unpaired,
              "pending_reviews_removed": dropped_reviews, "node_kept_shared": len(sops) - len(to_remove)}
    record(session, actor=user.username, category=AuditCategory.DATASET, action="imaging.delete", target=target,
           source_ip=source_ip, detail=detail)
    session.commit()

    deadline = time.monotonic() + NODE_TIME_BUDGET
    node = _run_node_tasks(session, orthanc, task_ids, deadline=deadline)
    if node["failed"] or node["deferred"]:
        record(session, actor=user.username, category=AuditCategory.DATASET, action="imaging.delete_node",
               target=target, result="partial", source_ip=source_ip,
               detail={"deleted": node["deleted"], "failed": node["failed"], "deferred": node["deferred"],
                       "retry": "下次刪除影像時清理（storage_cleanup_tasks）"})
        session.commit()
    else:
        # 自己的都刪完了，順便重試之前刪不掉的（少量、限時、遇到失敗就停）
        retry_node_cleanup(session, orthanc, triggered_by=user.username, source_ip=source_ip, deadline=deadline)
    return {**info, "annotations_deleted": len(ann_ids), "autolabel_cancelled": cancelled,
            "makesense_unpaired": unpaired, "pending_reviews_removed": len(dropped_reviews),
            "node": {"deleted": node["deleted"], "failed": node["failed"], "deferred": node["deferred"],
                     "kept_shared": len(sops) - len(to_remove) + node["kept"]}}


def _skip_batch_items(session: Session, project_id: int, sops: set[str]) -> int:
    from app.labeling import batch as autolabel_batch
    from app.labeling.models import AutolabelBatch, AutolabelBatchItem
    from app.labeling.service import IMAGE_DELETED
    from app.models import utcnow
    if not sops:
        return 0
    per_batch: dict[int, int] = {}
    now = utcnow()
    for chunk in _chunks(sorted(sops), 500):
        for item in session.scalars(select(AutolabelBatchItem).where(
                AutolabelBatchItem.project_id == project_id, AutolabelBatchItem.status == "pending",
                AutolabelBatchItem.sop_instance_uid.in_(chunk))):
            item.status, item.reason, item.finished_at = "skipped", IMAGE_DELETED, now
            per_batch[item.batch_id] = per_batch.get(item.batch_id, 0) + 1
    session.flush()
    for batch_id, n in sorted(per_batch.items()):     # 固定順序更新，與其他交易取鎖順序一致
        # 用 SQL 運算累加：背景處理同時在更新同一批的計數，讀出來再寫回會蓋掉對方
        session.execute(update(AutolabelBatch).where(AutolabelBatch.id == batch_id)
                        .values(skipped=AutolabelBatch.skipped + n, updated_at=now))
        b = session.get(AutolabelBatch, batch_id)
        session.refresh(b)
        autolabel_batch._finish_if_done(session, b)
    return sum(per_batch.values())


NODE_TIME_BUDGET = 20.0   # 一次刪除請求花在影像節點上的時間上限（秒）；超過就留給之後清理
NODE_CALL_TIMEOUT = 10.0  # 每個影像節點請求的逾時上限（秒）；也不超過剩餘時間（一張影像＝查詢＋刪除兩個請求）
RETRY_LIMIT = 10          # 每次刪除影像後最多重試幾筆之前失敗的影像節點清理


class _Budgeted:
    """把影像節點的刪除呼叫限在剩餘時間內：每個請求的逾時＝min(剩餘時間的一半, NODE_CALL_TIMEOUT)，至少 1 秒。
    其他屬性照原樣轉給原本的客戶端（project_cleanup._run_one 只呼叫 delete）。"""

    def __init__(self, orthanc, deadline: float):
        self._orthanc, self._deadline = orthanc, deadline

    def delete(self, sop_instance_uid: str) -> None:
        remaining = self._deadline - time.monotonic()
        timeout = max(1.0, min(NODE_CALL_TIMEOUT, remaining / 2))
        self._orthanc.delete(sop_instance_uid, timeout=timeout)

    def __getattr__(self, name):
        return getattr(self._orthanc, name)


def _claim_task(session: Session, query):
    """鎖住一筆待清理工作（PostgreSQL：SKIP LOCKED，同時有其他請求在處理的就跳過）。
    沒有可處理的就結束交易（釋放讀取時開的交易）。"""
    task = session.scalars(query.limit(1).with_for_update(skip_locked=True)).first()
    if task is None:
        session.rollback()
    return task


def _run_task(session: Session, orthanc, task, deadline: float) -> str:
    """執行一筆（已鎖住的）影像節點清理，回傳 deleted｜kept｜failed，並 commit（釋放鎖）。
    經 project_cleanup._run_one：執行當下再確認沒有專案引用、不在待指派（避免 commit 到這裡之間有人重新匯入）。
    成功或判定保留才移除工作；失敗留著並記次數與錯誤。"""
    from app.project_cleanup import _run_one
    try:
        if orthanc is None:
            raise RuntimeError("影像節點未設定")
        _, done = _run_one(session, task, None, _Budgeted(orthanc, deadline), None, None, None)
    except Exception as exc:  # noqa: BLE001  留在待清理清單，之後重試
        task.attempts += 1
        task.last_error = f"{type(exc).__name__}: {exc}"[:512]
        session.commit()
        return "failed"
    session.delete(task)
    session.commit()
    return "deleted" if done else "kept"


def _run_node_tasks(session: Session, orthanc, task_ids: list[int], *, deadline: float) -> dict[str, int]:
    """這次刪除自己的影像節點工作。遇到第一個失敗（節點連不上、逾時…）或超過時間上限就停，
    其餘沒試的留在清單稍後清理（deferred，不算失敗；不讓請求卡住）。
    回傳 {deleted, failed, deferred, kept（因又被使用而保留）}。"""
    from app.project_cleanup import StorageCleanupTask
    out = {"deleted": 0, "failed": 0, "deferred": 0, "kept": 0}
    for n, task_id in enumerate(task_ids):
        if time.monotonic() > deadline:
            out["deferred"] += len(task_ids) - n
            break
        task = _claim_task(session, select(StorageCleanupTask).where(StorageCleanupTask.id == task_id))
        if task is None:          # 其他請求正在處理或已處理掉
            continue
        outcome = _run_task(session, orthanc, task, deadline)
        out[outcome] += 1
        if outcome == "failed":
            out["deferred"] += len(task_ids) - n - 1
            break
    return out


def retry_node_cleanup(session: Session, orthanc, *, triggered_by: str, source_ip: str | None = None,
                       limit: int | None = None, deadline: float | None = None) -> dict:
    """重試之前刪不掉的影像節點檔案（storage_cleanup_tasks 的 orthanc_instance）。在刪除影像自己的節點清理完成後跑：
    最多 limit 筆、不超過時間上限、遇到第一個失敗就停；嘗試次數少的先（一直失敗的排到後面，不會擋住其他筆）。
    專案刪除、種子重設與 `python -m app.project_cleanup` 也會重試。
    稽核：imaging.delete_node，actor＝system（工作可能屬於其他專案），detail 記觸發的帳號。"""
    from app.project_cleanup import ORTHANC_INSTANCE, StorageCleanupTask
    counts = {"deleted": 0, "failed": 0, "kept": 0}
    if orthanc is None:
        return counts
    limit = RETRY_LIMIT if limit is None else limit
    deadline = deadline if deadline is not None else time.monotonic() + NODE_TIME_BUDGET
    tried: list[int] = []
    while len(tried) < limit and time.monotonic() <= deadline:
        q = (select(StorageCleanupTask).where(StorageCleanupTask.kind == ORTHANC_INSTANCE)
             .order_by(StorageCleanupTask.attempts, StorageCleanupTask.id))
        if tried:
            q = q.where(StorageCleanupTask.id.not_in(tried))
        task = _claim_task(session, q)
        if task is None:
            break
        tried.append(task.id)
        outcome = _run_task(session, orthanc, task, deadline)
        counts[outcome] += 1
        if outcome == "failed":
            break
    if tried:
        record(session, actor="system", category=AuditCategory.DATASET, action="imaging.delete_node",
               target="imaging-node", result="partial" if counts["failed"] else "success", source_ip=source_ip,
               detail={"retried": len(tried), "deleted": counts["deleted"], "failed": counts["failed"],
                       "kept_in_use": counts["kept"], "triggered_by": triggered_by})
        session.commit()
    return counts


def _chunks(values: list, size: int):
    for i in range(0, len(values), size):
        yield values[i:i + size]


def list_instances(session: Session, project_id: int, user: User, *, study_uid: str, series_uid: str,
                   offset: int = 0, limit: int = 100) -> dict:
    """序列裡的影像（刪除單張用）：依匯入順序，分頁。"""
    study = _find_study(session, project_id, user, study_uid)
    series = session.scalar(select(ImagingSeries).where(ImagingSeries.study_id == study.id,
                                                        ImagingSeries.series_instance_uid == series_uid))
    if series is None:
        raise HTTPException(404, f"研究裡找不到序列 {series_uid}")
    q = select(ImagingInstance).where(ImagingInstance.series_id == series.id)
    total = session.scalar(select(func.count()).select_from(q.subquery())) or 0
    rows = session.scalars(q.order_by(ImagingInstance.id).offset(offset).limit(limit)).all()
    return {"total": total, "offset": offset, "limit": limit,
            "items": [{"sop_instance_uid": r.sop_instance_uid, "source_path": r.source_path,
                       "position": offset + n + 1} for n, r in enumerate(rows)]}


# ---------- 非 DICOM 檔案（NIfTI／ITK／makesense） ----------

def delete_file(session: Session, store, *, project_id: int, user: User, file_id: int,
                source_ip: str | None = None) -> dict:
    """刪除檔案與物件儲存的本體。配對到這個影像的標註改回未配對；已凍結的訓練資料有自己的副本，不受影響。"""
    from app.training.models import TrainingRun
    from app.training.service import PREPARING
    f = session.get(ImagingFile, file_id)
    if f is None or f.project_id != project_id:
        raise HTTPException(404, f"找不到檔案 {file_id}")
    preparing = session.scalars(select(TrainingRun.id).where(
        TrainingRun.project_id == project_id, TrainingRun.status == PREPARING,
        TrainingRun.dataset_version_id.is_(None))).all()
    if preparing:
        raise HTTPException(409, f"訓練 {'、'.join('#' + str(r) for r in preparing)} 正在準備資料，請等準備完成或取消後再刪除")
    labels = session.scalars(select(ImagingFile).where(ImagingFile.project_id == project_id,
                                                       ImagingFile.paired_file_id == f.id)).all()
    for label in labels:
        label.paired_file_id, label.pairing, label.pairing_note = None, "unpaired", "對應的影像已刪除"
    key, name = f.object_key, f.filename
    session.delete(f)
    record(session, actor=user.username, category=AuditCategory.DATASET, action="imaging.delete_file",
           target=f"project:{project_id}/file:{file_id}", source_ip=source_ip,
           detail={"filename": name, "format": f.format, "role": f.role, "unpaired_labels": len(labels)})
    session.commit()
    removed = True
    if key and store is not None:
        try:
            store.delete(key)
        except Exception as exc:  # noqa: BLE001  索引已刪；物件留著只佔空間，記在日誌
            removed = False
            log.warning("刪除檔案 %s 的物件 %s 失敗：%s", file_id, key, exc)
    return {"id": file_id, "filename": name, "unpaired_labels": len(labels), "object_deleted": removed}


__all__ = ["delete_file", "delete_imaging", "impact", "list_instances", "select_target"]
