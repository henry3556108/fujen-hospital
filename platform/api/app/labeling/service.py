"""標註服務：CRUD、評分、摘要、CSV 自動分類、自動影像標注。寫入與 dataset 稽核同一個交易。"""
import os
import time
from datetime import datetime, timezone

from sqlalchemy import func, select
from sqlalchemy.orm import Session

from app import audit
from app.admin_service import Conflict, NotFound
from app.audit import AuditCategory
from app.imaging.models import ImagingInstance, ImagingSeries, ImagingStudy
from app.imaging.service import allowlist, find_accessible_study
from app.labeling import csv_labels, formats, rejections
from app.labeling import datasets as label_datasets
from app.labeling.autolabel import AutolabelClient, AutolabelRejected, AutolabelUnavailable
from app.labeling.models import Annotation, AutolabelRun
from app.labeling.payloads import KINDS, MAX_LABEL, InvalidPayload, labels_of, normalize
from app.models import utcnow

SOURCES = ("manual", "csv", "fhir", "autolabel", "dicom_seg")
SUPERSEDED = "superseded"     # 自動影像標注重跑時被新結果取代的舊草稿（保留內容，可還原）


def _not_superseded(a: Annotation) -> None:
    if a.status == SUPERSEDED:
        raise Conflict(f"標註 #{a.id} 已被較新的自動影像標注結果取代，要先還原才能修改或確認")


def _iso(value: datetime) -> str:
    if value.tzinfo is None:        # SQLite 不保留時區
        value = value.replace(tzinfo=timezone.utc)
    return value.astimezone(timezone.utc).isoformat().replace("+00:00", "Z")


def annotation_out(a: Annotation) -> dict:
    return {
        "id": a.id, "project_id": a.project_id, "study_instance_uid": a.study_instance_uid,
        "series_instance_uid": a.series_instance_uid, "sop_instance_uid": a.sop_instance_uid,
        "kind": a.kind, "payload": a.payload, "source": a.source, "rating": a.rating, "version": a.version,
        "autolabel_run_id": a.autolabel_run_id, "created_by": a.created_by, "updated_by": a.updated_by,
        "created_at": _iso(a.created_at), "updated_at": _iso(a.updated_at),
        "status": a.status or "confirmed", "confirmed_by": a.confirmed_by,
        "confirmed_at": _iso(a.confirmed_at) if a.confirmed_at else None,
        "superseded_by": a.superseded_by,
        "superseded_at": _iso(a.superseded_at) if a.superseded_at else None,
    }


def _audit(session: Session, a: Annotation, action: str, *, actor: str, source_ip: str | None, **detail) -> None:
    audit.record(session, actor=actor, category=AuditCategory.DATASET, action=action,
                 target=f"project:{a.project_id}/annotation:{a.id}", source_ip=source_ip,
                 detail={"kind": a.kind, "source": a.source, "study_instance_uid": a.study_instance_uid,
                         "sop_instance_uid": a.sop_instance_uid, "version": a.version,
                         "status": a.status or "confirmed", **detail})


def _confirm(a: Annotation, actor: str) -> None:
    """標成已確認，記下確認的人與時間。"""
    a.status, a.confirmed_by, a.confirmed_at = "confirmed", actor, utcnow()


def resolve_target(session: Session, project_id: int, study_uid: str, series_uid: str | None,
                   sop_uid: str | None) -> tuple[ImagingStudy, str | None, str | None]:
    """確認研究可存取、series／影像屬於該研究；只給影像時補上它的 series。"""
    study = find_accessible_study(session, project_id, study_uid)
    if study is None:
        raise NotFound("找不到研究，或不在本專案的檢查編號（Accession）清單內")
    series = None
    if series_uid is not None:
        series = session.scalar(select(ImagingSeries).where(ImagingSeries.study_id == study.id,
                                                            ImagingSeries.series_instance_uid == series_uid))
        if series is None:
            raise NotFound("找不到序列，或序列不屬於這個研究")
    if sop_uid is not None:
        q = (select(ImagingInstance, ImagingSeries).join(ImagingSeries, ImagingInstance.series_id == ImagingSeries.id)
             .where(ImagingSeries.study_id == study.id, ImagingInstance.sop_instance_uid == sop_uid))
        row = session.execute(q).first()
        if row is None or (series is not None and row[1].id != series.id):
            raise NotFound("找不到影像，或影像不屬於這個研究與序列")
        series = row[1]
    return study, (series.series_instance_uid if series else None), sop_uid


def accessible_study_uids(session: Session, project_id: int) -> set[str]:
    q = select(ImagingStudy.study_instance_uid, ImagingStudy.accession_number).where(
        ImagingStudy.project_id == project_id)
    allowed = allowlist(session, project_id)
    return {uid for uid, accession in session.execute(q) if not allowed or accession in allowed}


def list_annotations(session: Session, project_id: int, *, study_uid: str | None = None, sop_uid: str | None = None,
                     kind: str | None = None, source: str | None = None,
                     include_superseded: bool = False) -> list[Annotation]:
    """預設不含已取代的草稿（待處理、工作台、統計都不看它）；include_superseded=True 才一併列出。"""
    q = select(Annotation).where(Annotation.project_id == project_id)
    if not include_superseded:
        q = q.where(Annotation.status != SUPERSEDED)
    if study_uid:
        q = q.where(Annotation.study_instance_uid == study_uid)
    if sop_uid:
        q = q.where(Annotation.sop_instance_uid == sop_uid)
    if kind:
        q = q.where(Annotation.kind == kind)
    if source:
        q = q.where(Annotation.source == source)
    visible = accessible_study_uids(session, project_id)
    return [a for a in session.scalars(q.order_by(Annotation.id)) if a.study_instance_uid in visible]


def get_annotation(session: Session, project_id: int, annotation_id: int) -> Annotation:
    a = session.get(Annotation, annotation_id)
    if a is None or a.project_id != project_id or find_accessible_study(session, project_id, a.study_instance_uid) is None:
        raise NotFound(f"找不到標註 {annotation_id}")
    return a


def new_annotation(session: Session, *, project_id: int, actor: str, study_uid: str, series_uid: str | None,
                   sop_uid: str | None, kind: str, payload: dict, source: str = "manual") -> Annotation:
    """驗證並加入 session（不 commit、不寫稽核）；呼叫端負責稽核與交易。"""
    clean = normalize(kind, payload)
    if kind != "classification" and sop_uid is None:
        raise InvalidPayload("分割與偵測標註必須指定影像（sop_instance_uid）")
    _, series_uid, sop_uid = resolve_target(session, project_id, study_uid, series_uid, sop_uid)
    a = Annotation(project_id=project_id, study_instance_uid=study_uid, series_instance_uid=series_uid,
                   sop_instance_uid=sop_uid, kind=kind, payload=clean, source=source,
                   created_by=actor, updated_by=actor)
    if source == "autolabel":
        a.status = "draft"
    else:                                    # 人工與診斷表：有 Labeling 權限的人存檔即確認
        _confirm(a, actor)
    first = _first_of_kind(session, project_id, kind)
    session.add(a)
    session.flush()
    if first:
        label_datasets.ensure_default(session, project_id, kind, actor)
    return a


def _first_of_kind(session: Session, project_id: int, kind: str) -> bool:
    return session.scalar(select(Annotation.id).where(Annotation.project_id == project_id,
                                                      Annotation.kind == kind).limit(1)) is None


def create_annotation(session: Session, *, project_id: int, actor: str, source_ip: str | None, study_uid: str,
                      series_uid: str | None, sop_uid: str | None, kind: str, payload: dict) -> Annotation:
    a = new_annotation(session, project_id=project_id, actor=actor, study_uid=study_uid, series_uid=series_uid,
                       sop_uid=sop_uid, kind=kind, payload=payload)
    _audit(session, a, "annotation.create", actor=actor, source_ip=source_ip)
    session.commit()
    return a


def update_annotation(session: Session, *, project_id: int, annotation_id: int, actor: str,
                      source_ip: str | None, payload: dict) -> Annotation:
    a = get_annotation(session, project_id, annotation_id)
    _not_superseded(a)
    a.payload = normalize(a.kind, payload)
    a.version += 1
    a.updated_by, a.updated_at = actor, utcnow()
    was_draft = a.status == "draft"
    if was_draft:                            # 修改待確認的標註＝確認
        _confirm(a, actor)
    _audit(session, a, "annotation.update", actor=actor, source_ip=source_ip, confirmed=was_draft)
    session.commit()
    return a


def confirm_annotation(session: Session, *, project_id: int, annotation_id: int, actor: str,
                       source_ip: str | None) -> Annotation:
    """直接確認（內容不變、version 不變）。已確認的再按一次不改紀錄。"""
    a = get_annotation(session, project_id, annotation_id)
    _not_superseded(a)
    if a.status == "draft":
        _confirm(a, actor)
        a.updated_by, a.updated_at = actor, utcnow()
        _audit(session, a, "annotation.confirm", actor=actor, source_ip=source_ip)
        session.commit()
    return a


def delete_annotation(session: Session, *, project_id: int, annotation_id: int, actor: str,
                      source_ip: str | None) -> None:
    a = get_annotation(session, project_id, annotation_id)
    _audit(session, a, "annotation.delete", actor=actor, source_ip=source_ip)
    session.delete(a)
    session.commit()


def rate_annotation(session: Session, *, project_id: int, annotation_id: int, actor: str, source_ip: str | None,
                    rating: int | None) -> Annotation:
    """評分是對標註品質的評等，不算內容修改：version 不變。"""
    a = get_annotation(session, project_id, annotation_id)
    _not_superseded(a)
    a.rating = rating
    a.updated_by, a.updated_at = actor, utcnow()
    _audit(session, a, "annotation.rate", actor=actor, source_ip=source_ip, rating=rating)
    session.commit()
    return a


def summary(session: Session, project_id: int) -> dict:
    """各研究的標註數與各標籤筆數；訓練選 Label 與標註清單頁共用。只算可存取的研究。"""
    rows = list_annotations(session, project_id)
    allowed = allowlist(session, project_id)
    studies = [s for s in session.scalars(select(ImagingStudy).where(ImagingStudy.project_id == project_id)
                                          .order_by(ImagingStudy.id))
               if not allowed or s.accession_number in allowed]
    per_study = {s.study_instance_uid: {k: 0 for k in KINDS} for s in studies}
    drafts = {uid: 0 for uid in per_study}
    confirmed = {uid: 0 for uid in per_study}
    labels: dict[str, dict[str, int]] = {k: {} for k in KINDS}
    # 研究清單直接顯示分類結果，不必點進工作台才知道標了什麼
    classes: dict[str, set[str]] = {uid: set() for uid in per_study}
    for a in rows:
        per_study[a.study_instance_uid][a.kind] += 1
        if a.status == "draft":
            drafts[a.study_instance_uid] += 1
        else:
            confirmed[a.study_instance_uid] += 1
        if a.kind == "classification":
            classes[a.study_instance_uid].add(a.payload["label"])
        for label in labels_of(a.kind, a.payload):
            labels[a.kind][label] = labels[a.kind].get(label, 0) + 1
    return {
        "total": len(rows),
        "rated": sum(1 for a in rows if a.rating is not None),
        "by_kind": {k: sum(1 for a in rows if a.kind == k) for k in KINDS},
        "by_source": {s: sum(1 for a in rows if a.source == s) for s in SOURCES},
        "labels": {k: dict(sorted(v.items())) for k, v in labels.items()},
        # 待處理＝還沒有已確認標註的研究＋待確認的標註；已確認＝有已確認標註的研究
        "pending": sum(1 for uid in per_study if not confirmed[uid]) + sum(drafts.values()),
        "confirmed": sum(1 for uid in per_study if confirmed[uid]),
        "studies": [{"study_instance_uid": s.study_instance_uid, "accession_number": s.accession_number,
                     "patient_id": s.patient_id, "study_date": s.study_date,
                     "study_description": s.study_description,
                     "annotations": sum(per_study[s.study_instance_uid].values()),
                     "by_kind": per_study[s.study_instance_uid],
                     "classification_labels": sorted(classes[s.study_instance_uid]),
                     "drafts": drafts[s.study_instance_uid],
                     "confirmed": confirmed[s.study_instance_uid]} for s in studies],
    }


# ---------- CSV 自動分類標註 ----------

def classify_from_csv(session: Session, *, project_id: int, actor: str, source_ip: str | None, filename: str,
                      data: bytes, key: str, key_column: str | None = None,
                      label_column: str | None = None, dataset_id: int | None = None,
                      dataset_name: str | None = None) -> dict:
    """每個對到的研究一筆 source=csv 的研究層級分類標註；同一研究重傳時更新，不重複建立。
    逐列回報 matched／unmatched／conflict／invalid；只有 matched 會寫入。"""
    rows = csv_labels.parse(data, key=key, key_column=key_column, label_column=label_column)
    return _classify_rows(session, project_id=project_id, actor=actor, source_ip=source_ip, rows=rows, key=key,
                          source="csv", dataset_id=dataset_id, dataset_name=dataset_name,
                          action="annotation.csv_classification", audit_extra={"filename": filename})


def _check_target_dataset(session: Session, project_id: int, dataset_id: int | None) -> None:
    if dataset_id is not None:               # 加入既有資料集：先確認存在、是分類資料集
        target = label_datasets.get_dataset(session, project_id, dataset_id)
        if target.task != "classification":
            raise InvalidPayload("診斷結果只能加入分類標註資料集")


def _studies_by_key(session: Session, project_id: int, key: str) -> dict[str, list[str]]:
    """鍵值（病歷號或影像編號）→ 專案內可存取（Accession 清單內）的研究 UID。"""
    column = ImagingStudy.patient_id if key == "patient_id" else ImagingStudy.accession_number
    allowed = allowlist(session, project_id)
    by_key: dict[str, list[str]] = {}
    for study in session.scalars(select(ImagingStudy).where(ImagingStudy.project_id == project_id)
                                 .order_by(ImagingStudy.id)):
        if allowed and study.accession_number not in allowed:
            continue
        value = getattr(study, column.key)
        if value:
            by_key.setdefault(value, []).append(study.study_instance_uid)
    return by_key


def _classify_rows(session: Session, *, project_id: int, actor: str, source_ip: str | None,
                   rows: list[csv_labels.CsvRow], key: str, source: str, dataset_id: int | None,
                   dataset_name: str | None, action: str, audit_extra: dict,
                   reasons: dict[str, str] | None = None) -> dict:
    """診斷結果（CSV 或 FHIR）逐列對到研究並寫入研究層級分類標註（source＝csv／fhir）。
    reasons：鍵 → 對不到時的說明（FHIR 查無病人等），沒有就用預設說明。"""
    _check_target_dataset(session, project_id, dataset_id)
    first = _first_of_kind(session, project_id, "classification")
    by_key = _studies_by_key(session, project_id, key)

    labels_per_key: dict[str, set[str]] = {}
    for r in rows:
        if r.key and r.label and len(r.label) <= MAX_LABEL:
            labels_per_key.setdefault(r.key, set()).add(r.label)

    existing = {a.study_instance_uid: a for a in session.scalars(select(Annotation).where(
        Annotation.project_id == project_id, Annotation.source == source, Annotation.kind == "classification",
        Annotation.sop_instance_uid.is_(None)))}
    counts = {"created": 0, "updated": 0, "unchanged": 0}
    written: dict[str, list[int]] = {}     # 鍵 → 標註 id（同一鍵重複出現時只寫一次）
    results = []
    for r in rows:
        item = {"row": r.row, "key": r.key, "label": r.label, "status": "matched", "reason": "",
                "study_instance_uids": [], "annotation_ids": []}
        if not r.key or not r.label:
            item |= {"status": "invalid" if source == "csv" or not r.key else "unmatched",
                     "reason": "缺少鍵值" if not r.key else (reasons or {}).get(r.key, "缺少診斷結果")}
        elif len(r.label) > MAX_LABEL:
            item |= {"status": "invalid", "reason": f"診斷結果超過 {MAX_LABEL} 個字"}
        elif len(labels_per_key[r.key]) > 1:
            item |= {"status": "conflict",
                     "reason": f"同一個鍵有不同的診斷結果：{'、'.join(sorted(labels_per_key[r.key]))}"}
        elif r.key not in by_key:
            item |= {"status": "unmatched", "reason": "專案內找不到對應的研究（或不在檢查編號（Accession）清單內）"}
        else:
            if r.key not in written:
                ids = []
                for study_uid in by_key[r.key]:
                    a = existing.get(study_uid)
                    if a is None:
                        a = Annotation(project_id=project_id, study_instance_uid=study_uid, kind="classification",
                                       payload={"label": r.label}, source=source, created_by=actor,
                                       updated_by=actor)
                        _confirm(a, actor)          # 診斷結果就是醫師既有的判讀
                        session.add(a)
                        session.flush()
                        existing[study_uid] = a
                        counts["created"] += 1
                    elif a.payload != {"label": r.label}:
                        a.payload = {"label": r.label}
                        a.version += 1
                        a.updated_by, a.updated_at = actor, utcnow()
                        counts["updated"] += 1
                    else:
                        counts["unchanged"] += 1
                    ids.append(a.id)
                written[r.key] = ids
            item |= {"study_instance_uids": list(by_key[r.key]), "annotation_ids": written[r.key]}
        results.append(item)

    tally = {s: sum(1 for i in results if i["status"] == s) for s in ("matched", "unmatched", "conflict", "invalid")}
    annotation_ids = sorted({i for ids in written.values() for i in ids})
    used_labels = sorted({r.label for r in rows if r.key in written})
    if first and annotation_ids:
        label_datasets.ensure_default(session, project_id, "classification", actor)
    dataset = label_datasets.attach_csv(session, project_id=project_id, actor=actor, dataset_id=dataset_id,
                                        dataset_name=dataset_name, labels=used_labels, source_ip=source_ip,
                                        annotation_ids=annotation_ids)
    audit.record(session, actor=actor, category=AuditCategory.DATASET, action=action,
                 target=f"project:{project_id}", source_ip=source_ip,
                 detail={**audit_extra, "key": key, "rows": len(rows), **tally, **counts,
                         "annotation_ids": annotation_ids, "dataset_id": dataset.id if dataset else None})
    session.commit()
    return {"key": key, "rows": len(rows), **tally, **counts, "annotated_studies": len(annotation_ids),
            "results": results, "dataset_id": dataset.id if dataset else None}


# ---------- 從 FHIR Server 取得診斷結果 ----------

FHIR_DIAGNOSIS_TYPES = ("Condition", "DiagnosticReport")
_SKIP_STATUS = {"entered-in-error", "refuted", "cancelled"}


def _concept_text(concept: dict | None) -> str:
    concept = concept or {}
    if (concept.get("text") or "").strip():
        return concept["text"].strip()
    for coding in concept.get("coding") or []:
        text = (coding.get("display") or coding.get("code") or "").strip()
        if text:
            return text
    return ""


def fhir_diagnoses(resource: dict) -> list[str]:
    """Condition：code（text → coding.display → coding.code）；DiagnosticReport：conclusion，沒有就用 conclusionCode。
    輸入錯誤、已否定或取消的紀錄不算。"""
    kind = resource.get("resourceType")
    statuses = {resource.get("status") or "",
                *((c.get("code") or "") for c in (resource.get("verificationStatus") or {}).get("coding") or [])}
    if statuses & _SKIP_STATUS:
        return []
    if kind == "Condition":
        text = _concept_text(resource.get("code"))
        return [text] if text else []
    if kind == "DiagnosticReport":
        if (resource.get("conclusion") or "").strip():
            return [resource["conclusion"].strip()]
        return [t for t in (_concept_text(c) for c in resource.get("conclusionCode") or []) if t]
    return []


def _fetch_fhir_rows(fhir, project_id: int, patient_ids: list[str],
                     resource_types: tuple[str, ...]) -> tuple[list[csv_labels.CsvRow], dict[str, str]]:
    """每個病歷號查 FHIR：Patient（identifier＝urn:ai-platform:mrn|病歷號）→ 該病人的診斷資源。
    一個病歷號有幾個不同的診斷就產生幾列（同鍵不同診斷＝衝突）；查不到時診斷留空並記原因。"""
    from app.fhir.client import FhirError, FhirUnavailable
    from app.fhir.mapping import SYSTEM_MRN

    rows: list[csv_labels.CsvRow] = []
    reasons: dict[str, str] = {}
    line = 0
    for pid in patient_ids:
        try:
            _, patients = fhir.search(project_id, "Patient", {"identifier": f"{SYSTEM_MRN}|{pid}"}, count=10)
        except FhirUnavailable:
            raise
        except FhirError as exc:
            if exc.status in (400, 404):    # 本專案在 FHIR Server 還沒有資料（租戶未建立）
                patients = []
            else:
                raise
        labels: list[str] = []
        for patient in patients:
            for kind in resource_types:
                _, found = fhir.search(project_id, kind, {"subject": f"Patient/{patient['id']}"}, count=200)
                for resource in found:
                    labels += [t for t in fhir_diagnoses(resource) if t not in labels]
        if not patients:
            reasons[pid] = "FHIR Server 查無此病歷號的病人"
        elif not labels:
            reasons[pid] = "FHIR Server 這位病人沒有診斷紀錄（" + "、".join(resource_types) + "）"
        for label in labels or [""]:
            line += 1
            rows.append(csv_labels.CsvRow(row=line, key=pid, label=label))
    return rows, reasons


def classify_from_fhir(session: Session, fhir, *, project_id: int, actor: str, source_ip: str | None,
                       resource_types: list[str] | None = None, dataset_id: int | None = None,
                       dataset_name: str | None = None) -> dict:
    """查詢平台整合的 FHIR Server（租戶＝專案），依專案內研究的病歷號取得診斷，寫成 source=fhir 的研究層級分類標註。
    FHIR 連不上時丟 FhirUnavailable（呼叫端回 503），不寫任何東西。"""
    types = tuple(resource_types or FHIR_DIAGNOSIS_TYPES)
    bad = [t for t in types if t not in FHIR_DIAGNOSIS_TYPES]
    if bad or not types:
        raise InvalidPayload(f"診斷資源只能是：{'、'.join(FHIR_DIAGNOSIS_TYPES)}")
    _check_target_dataset(session, project_id, dataset_id)
    patient_ids = sorted(_studies_by_key(session, project_id, "patient_id"))
    if not patient_ids:
        raise InvalidPayload("專案內還沒有帶病歷號的影像研究，無法查詢 FHIR Server")
    rows, reasons = _fetch_fhir_rows(fhir, project_id, patient_ids, types)
    return _classify_rows(session, project_id=project_id, actor=actor, source_ip=source_ip, rows=rows,
                          key="patient_id", source="fhir", dataset_id=dataset_id, dataset_name=dataset_name,
                          action="annotation.fhir_classification",
                          audit_extra={"resource_types": list(types), "patients": len(patient_ids)},
                          reasons=reasons)


# ---------- 自動影像標注 ----------

class AutolabelFailed(Exception):
    """自動影像標注沒有完成；status 決定回給用戶端的狀態碼。"""

    def __init__(self, status: int, message: str, reason: str, *, code: str = ""):
        super().__init__(message)
        self.status, self.message, self.reason, self.code = status, message, reason, code


# 服務 5xx／逾時的原因 → （HTTP 狀態, 稽核與批次用的原因, 給使用者的說明：發生什麼事、怎麼辦）。
# 只有真的連不到服務才說「無法連線」（2026-12 演示：推論逾時、GPU 記憶體不足都被說成無法連線）。
UNAVAILABLE: dict[str, tuple[int, str, str]] = {
    "unreachable": (503, "unavailable",
                    "自動影像標注服務目前無法連線（連不到服務）。請稍後再試；持續發生請系統管理員確認自動影像標注服務是否啟動。"),
    "timeout": (504, "timeout",
                "自動影像標注還在推論，超過平台的等候時間（約 25 秒）。影像較大或模型第一次載入時常見，推論會在背景繼續；"
                "請約 1 分鐘後重新送出同一張（會直接取用結果），或改用批次送出（逾時會自動重試一次）。"),
    "in_progress": (504, "in_progress",
                    "這個序列的推論仍在進行中（影像較大或模型剛載入）。請約 1 分鐘後重新送出同一張，或改用批次送出（會自動重試一次）。"),
    "gpu_oom": (503, "gpu_oom",
                "GPU 記憶體不足，這次推論沒有完成。可能同時有訓練或其他推論占用 GPU，或序列太大；"
                "請稍後再試或改選切面較少的序列，持續發生請系統管理員調整 GPU 配置。"),
    "decode": (502, "decode",
               "自動影像標注服務無法解讀這個序列的影像（壓縮格式或像素資料無法解碼／轉碼）。"
               "請改選其他序列，或請 PACS 管理者以未壓縮格式重新傳送後再試。"),
    "bad_output": (502, "bad_format",
                   "自動影像標注模型的輸出不合規格（大小、座標或標籤值不符），未建立標註。請改選其他影像或模型，並通知系統管理員檢查模型。"),
    "bad_config": (502, "bad_config",
                   "自動影像標注服務的模型設定不合規格（例如標籤定義有誤），目前無法使用這個服務。請通知系統管理員檢查模型設定。"),
    "upstream": (503, "upstream_unavailable",
                 "自動影像標注服務連不到後端的推論引擎或影像節點，這次沒有完成。請稍後再試；持續發生請洽系統管理員。"),
    "engine_error": (502, "engine_error",
                     "推論引擎（MONAI Label）處理這個序列時發生內部錯誤，未建立標註。請改選其他序列或稍後再試；"
                     "持續發生請系統管理員查看推論引擎的紀錄。"),
    "server_error": (502, "server_error",
                     "自動影像標注服務處理這張影像時發生錯誤，未建立標註。請改選其他影像或稍後再試；持續發生請洽系統管理員。"),
}


class ImageDeleted(NotFound):
    """影像已從本專案刪除（例如推論期間被刪除）：不寫標註與執行紀錄。"""


IMAGE_DELETED = "影像已刪除"


def image_exists(session: Session, project_id: int, study_uid: str, sop_uid: str) -> bool:
    return bool(_image_rows(session, project_id, study_uid, sop_uid))


def _image_rows(session: Session, project_id: int, study_uid: str, sop_uid: str, *, lock: bool = False):
    q = (select(ImagingInstance.id).join(ImagingSeries, ImagingSeries.id == ImagingInstance.series_id)
         .join(ImagingStudy, ImagingStudy.id == ImagingSeries.study_id)
         .where(ImagingStudy.project_id == project_id, ImagingStudy.study_instance_uid == study_uid,
                ImagingInstance.sop_instance_uid == sop_uid))
    if lock:    # 鎖住影像列到 commit：刪除影像（imaging/deletion.py 也先鎖影像列）要等這次寫完，或這次看到已刪除
        q = q.with_for_update(of=ImagingInstance)
    return session.scalars(q).all()


def _resolve_or_deleted(session: Session, project_id: int, study_uid: str, sop_uid: str, *, lock: bool = False):
    """resolve_target；影像已不在本專案（被刪除）時拋 ImageDeleted，其他不可存取的情形照舊拋 NotFound。"""
    if not _image_rows(session, project_id, study_uid, sop_uid, lock=lock):
        raise ImageDeleted(f"{IMAGE_DELETED}（不在本專案），未建立標註")
    return resolve_target(session, project_id, study_uid, None, sop_uid)


def unavailable_failure(exc: AutolabelUnavailable) -> "AutolabelFailed":
    status, reason, message = UNAVAILABLE.get(getattr(exc, "kind", "unreachable"), UNAVAILABLE["unreachable"])
    tech = getattr(exc, "status", "") or str(exc)
    detail = getattr(exc, "detail", "")
    if tech or detail:
        message += f"\n{rejections.TECH}{reason}（{tech}）" + (f"；服務訊息：{detail[:200]}" if detail else "")
    return AutolabelFailed(status, message, reason)


# ---------- 送出前檢查：3D 模型需要多切面序列（2026-12-21：單張 2D 影像送出後畫面異常） ----------

DEFAULT_MIN_SLICES = 8          # 與轉接服務（platform/autolabel/adapter）MIN_SLICES 預設相同
_VOLUME_HINT = ("3D", "3d", "立體")


def _min_slices() -> int:
    try:
        return max(1, int(os.environ.get("AUTOLABEL_MIN_SLICES") or DEFAULT_MIN_SLICES))
    except ValueError:
        return DEFAULT_MIN_SLICES


def model_requirements(meta: dict, service_description: str = "") -> dict:
    """模型對輸入的要求：{"volume": 是否要整個序列組成立體影像, "min_slices": 最少切面, "modalities": 允許的 Modality}。
    依序：模型自己宣告 input（轉接服務 1.1 起會帶；"volume"＝3D，其他值＝逐張）→ 模型說明提到 3D →
    模型沒有任何說明時才看服務說明（舊版轉接服務：「以整個序列做 3D 推論」）→ 都沒有就當成逐張 2D 模型（假服務、測試用），不限制。
    modalities：模型有宣告就照用，明確的空陣列＝不限制（轉接服務 AUTOLABEL_MODALITIES 留空）；沒宣告才預設 CT。"""
    description = str(meta.get("description") or "")
    if "input" in meta:
        volume = meta.get("input") == "volume"
    elif description:
        volume = any(h in description for h in _VOLUME_HINT)
    else:
        volume = any(h in (service_description or "") for h in _VOLUME_HINT)
    if not volume:
        return {"volume": False, "min_slices": 1, "modalities": []}
    mins = meta.get("min_slices")
    mods = meta.get("modalities")
    return {"volume": True,
            "min_slices": int(mins) if isinstance(mins, int) and not isinstance(mins, bool) and mins > 0
            else _min_slices(),
            "modalities": [str(m).upper() for m in mods] if isinstance(mods, list) else ["CT"]}


def series_eligibility(series: list[tuple[str, str, int]], req: dict) -> dict[str, tuple[str, str] | None]:
    """series：[(Series Instance UID, Modality, 影像張數)]。回傳 序列 → None（可送）或（原因代碼, 多行說明）。"""
    out: dict[str, tuple[str, str] | None] = {}
    for uid, modality, count in series:
        if not req["volume"]:
            out[uid] = None
            continue
        mod = (modality or "").strip().upper()
        if req["modalities"] and mod and mod not in req["modalities"]:
            out[uid] = rejections.explain("平台送出前檢查", "not_ct",
                                          f"序列的 Modality 是 {mod}，只支援 {'、'.join(req['modalities'])}")
        elif count < req["min_slices"]:
            out[uid] = rejections.explain("平台送出前檢查", "too_few_slices",
                                          f"序列只有 {count} 張切面，至少要 {req['min_slices']} 張才能做 3D 推論")
        else:
            out[uid] = None
    return out


def study_series(session: Session, project_id: int, study_uid: str) -> list[tuple[str, str, int]]:
    study = find_accessible_study(session, project_id, study_uid)
    if study is None:
        raise NotFound("找不到研究，或不在本專案的檢查編號（Accession）清單內")
    rows = session.execute(select(ImagingSeries.series_instance_uid, ImagingSeries.modality,
                                  func.count(ImagingInstance.id))
                           .join(ImagingInstance, ImagingInstance.series_id == ImagingSeries.id, isouter=True)
                           .where(ImagingSeries.study_id == study.id).group_by(ImagingSeries.id)
                           .order_by(ImagingSeries.id)).all()
    return [(u, m or "", int(n)) for u, m, n in rows]


def eligibility(session: Session, client: AutolabelClient, *, project_id: int, model: str,
                study_uid: str) -> dict:
    """畫面用：這個研究每個序列能不能送給這個模型、為什麼。"""
    models = {m["name"]: m for m in autolabel_models(client)}
    if model not in models:
        raise AutolabelFailed(404, f"自動影像標注服務沒有模型 {model}", "unknown_model")
    req = models[model]["requirements"]
    series = study_series(session, project_id, study_uid)
    checked = series_eligibility(series, req)
    return {"model": model, "requirements": req, "series": [
        {"series_instance_uid": u, "modality": m, "instances": n, "eligible": checked[u] is None,
         "code": checked[u][0] if checked[u] else None, "message": checked[u][1] if checked[u] else None}
        for u, m, n in series]}


def autolabel_models(client: AutolabelClient) -> list[dict]:
    try:
        info = client.info()
        models = formats.validate_info(info)
    except AutolabelUnavailable as exc:
        if exc.kind == "timeout":       # 查模型清單就逾時＝服務沒有回應（不是推論太久）
            exc.kind = "unreachable"
        raise unavailable_failure(exc)
    except AutolabelRejected:
        raise AutolabelFailed(503, UNAVAILABLE["unreachable"][2], "unavailable")
    except formats.FormatError as exc:
        raise AutolabelFailed(502, f"自動影像標注服務的回應不合規格：{exc}", "bad_format")
    service_description = str(info.get("description") or "") if isinstance(info, dict) else ""
    return [{"name": name, "type": m["type"], "labels": m["labels"], "dimension": m["dimension"],
             "description": m.get("description", ""), "requirements": model_requirements(m, service_description)}
            for name, m in sorted(models.items())]


def run_out(run: AutolabelRun, *, superseded_ids: list[int] | None = None,
            annotation_status: str | None = None) -> dict:
    """superseded_ids：這次結果取代掉的舊草稿；annotation_status：這次結果目前的狀態（已刪除為 None）。"""
    return {"id": run.id, "project_id": run.project_id, "model": run.model, "model_type": run.model_type,
            "study_instance_uid": run.study_instance_uid, "sop_instance_uid": run.sop_instance_uid,
            "annotation_id": run.annotation_id, "duration_ms": run.duration_ms, "created_by": run.created_by,
            "created_at": _iso(run.created_at), "superseded_annotation_ids": superseded_ids or [],
            "annotation_status": annotation_status}


def runs_out(session: Session, runs: list[AutolabelRun]) -> list[dict]:
    """執行紀錄＋每筆取代了哪些舊草稿（目前仍是已取代的）、這次結果目前的狀態。"""
    ids = [r.annotation_id for r in runs if r.annotation_id is not None]
    replaced: dict[int, list[int]] = {}
    status: dict[int, str] = {}
    if ids:
        for a_id, by in session.execute(select(Annotation.id, Annotation.superseded_by).where(
                Annotation.superseded_by.in_(ids), Annotation.status == SUPERSEDED).order_by(Annotation.id)):
            replaced.setdefault(by, []).append(a_id)
        status = dict(session.execute(select(Annotation.id, Annotation.status).where(Annotation.id.in_(ids))).all())
    return [run_out(r, superseded_ids=replaced.get(r.annotation_id), annotation_status=status.get(r.annotation_id))
            for r in runs]


def _untouched_drafts(session: Session, project_id: int, sop_uid: str, model: str) -> list[Annotation]:
    """同一張影像、同一個模型、還沒人動過（version 1、待確認）的自動影像標注草稿。"""
    return list(session.scalars(
        select(Annotation).join(AutolabelRun, AutolabelRun.id == Annotation.autolabel_run_id)
        .where(Annotation.project_id == project_id, Annotation.sop_instance_uid == sop_uid,
               Annotation.source == "autolabel", Annotation.status == "draft", Annotation.version == 1,
               AutolabelRun.model == model).order_by(Annotation.id)))


def existing_drafts(session: Session, project_id: int, *, sop_uid: str, model: str) -> list[Annotation]:
    """送出前提醒用：這張影像已有的同模型未修改草稿。影像不在本專案或不可存取時回空清單。"""
    visible = accessible_study_uids(session, project_id)
    return [a for a in _untouched_drafts(session, project_id, sop_uid, model) if a.study_instance_uid in visible]


def restore_annotation(session: Session, *, project_id: int, annotation_id: int, actor: str,
                       source_ip: str | None) -> tuple[Annotation, list[int]]:
    """把已取代的草稿還原成待確認。取代它的新草稿不動：兩筆都會留在待處理，由使用者確認其中一筆、刪除另一筆。
    回傳（還原的標註, 同影像同模型目前其他未修改草稿的 id）。"""
    a = get_annotation(session, project_id, annotation_id)
    if a.status != SUPERSEDED:
        raise Conflict(f"標註 #{a.id} 沒有被取代，不需要還原")
    previous = a.superseded_by
    a.status, a.superseded_by, a.superseded_at = "draft", None, None
    a.updated_by, a.updated_at = actor, utcnow()
    session.flush()
    run = session.get(AutolabelRun, a.autolabel_run_id) if a.autolabel_run_id else None
    others = ([d.id for d in _untouched_drafts(session, project_id, a.sop_instance_uid, run.model) if d.id != a.id]
              if run is not None and a.sop_instance_uid else [])
    _audit(session, a, "annotation.restore", actor=actor, source_ip=source_ip, superseded_by=previous,
           other_draft_ids=others)
    session.commit()
    return a, others


def list_runs(session: Session, project_id: int) -> list[AutolabelRun]:
    visible = accessible_study_uids(session, project_id)
    rows = session.scalars(select(AutolabelRun).where(AutolabelRun.project_id == project_id)
                           .order_by(AutolabelRun.id.desc()))
    return [r for r in rows if r.study_instance_uid in visible]


def submit_autolabel(session: Session, client: AutolabelClient, *, project_id: int, actor: str,
                     source_ip: str | None, model: str, study_uid: str, sop_uid: str,
                     replace: bool = True) -> tuple[AutolabelRun, Annotation]:
    """送出 → 驗證格式 → 標註、執行紀錄、稽核同一個交易寫入。
    任何一步失敗都不寫標註與執行紀錄，只留一筆 result=failure 的稽核。
    推論可能要幾十秒：寫入前重新確認影像還在（鎖住影像列），推論期間影像被刪除就拋 ImageDeleted，不寫回標註。"""
    _, series_uid, _ = resolve_target(session, project_id, study_uid, None, sop_uid)
    target = f"project:{project_id}/image:{sop_uid}"
    started = time.monotonic()
    try:
        models = {m["name"]: m for m in autolabel_models(client)}
        if model not in models:
            raise AutolabelFailed(404, f"自動影像標注服務沒有模型 {model}", "unknown_model")
        model_type = models[model]["type"]
        # 送出前檢查：3D 模型不收單張／切面不足／非 CT 的序列（不必等服務拒絕，也不會送出去）
        series_list = [s for s in study_series(session, project_id, study_uid) if s[0] == series_uid]
        blocked = series_eligibility(series_list, models[model]["requirements"]).get(series_uid)
        if blocked:
            raise AutolabelFailed(422, blocked[1], "ineligible", code=blocked[0])
        try:
            body = client.infer(model, sop_uid)
        except AutolabelUnavailable as exc:
            raise unavailable_failure(exc)
        except AutolabelRejected as exc:
            # 服務拒絕（例如切面不足、無法組成 3D 體積）是這張影像不適用，不是服務故障：回 422，畫面不顯示「服務暫時無法使用」
            if rejections.is_format_rejection(exc.status, exc.code):
                # 只吃 3D CT：說明不允許什麼、為什麼、怎麼辦，技術代碼放最後（rejections.py）
                code, message = rejections.explain(exc.status, exc.code, exc.reason)
                raise AutolabelFailed(422, message, "rejected", code=code)
            reason = f"：{exc.reason}" if exc.reason else ""
            raise AutolabelFailed(422, f"自動影像標注服務拒絕這次請求（{exc.status}）{reason}", "rejected")
        try:
            payload = formats.to_payload(model_type, body, model=model, image=sop_uid)
        except formats.FormatError as exc:
            raise AutolabelFailed(502, f"自動影像標注服務的回應不合規格：{exc}", "bad_format")
        if payload is None:
            raise AutolabelFailed(422, "自動影像標注在這張影像沒有偵測到任何類別（全是背景），未建立標註；可換一張影像或換模型", "empty")
    except AutolabelFailed as failure:
        session.rollback()
        audit.record(session, actor=actor, category=AuditCategory.DATASET, action="autolabel.submit", target=target,
                     result="failure", source_ip=source_ip,
                     detail={"model": model, "study_instance_uid": study_uid, "reason": failure.reason,
                             **({"reject_code": failure.code} if failure.code else {})})
        session.commit()
        raise
    duration_ms = int((time.monotonic() - started) * 1000)
    # 推論期間影像可能被刪除（imaging/deletion.py）：同一個交易內重新確認並鎖住影像列，刪掉了就不寫回標註
    try:
        _resolve_or_deleted(session, project_id, study_uid, sop_uid, lock=True)
    except ImageDeleted:
        session.rollback()
        audit.record(session, actor=actor, category=AuditCategory.DATASET, action="autolabel.submit", target=target,
                     result="failure", source_ip=source_ip,
                     detail={"model": model, "study_instance_uid": study_uid, "reason": "image_deleted"})
        session.commit()
        raise
    # 同一張影像、同一個模型重跑（replace=True，預設）：還沒有人動過的舊草稿（version 1、待確認）標成「已取代」，
    # 不刪除、可還原。有人改過（version > 1）或已確認的不動。replace=False：保留舊草稿，另存一筆。
    # 已取代與待確認都不進資料集與訓練（datasets.py／training/labels.py 只取已確認）。
    replaced = _untouched_drafts(session, project_id, sop_uid, model) if replace else []
    annotation = Annotation(project_id=project_id, study_instance_uid=study_uid, series_instance_uid=series_uid,
                            sop_instance_uid=sop_uid, kind=model_type, payload=payload, source="autolabel",
                            created_by=actor, updated_by=actor, status="draft")   # 待確認
    first = _first_of_kind(session, project_id, model_type)
    session.add(annotation)
    session.flush()
    run = AutolabelRun(project_id=project_id, model=model, model_type=model_type, study_instance_uid=study_uid,
                       sop_instance_uid=sop_uid, annotation_id=annotation.id, duration_ms=duration_ms,
                       created_by=actor)
    session.add(run)
    session.flush()
    annotation.autolabel_run_id = run.id
    now = utcnow()
    for old in replaced:
        old.status, old.superseded_by, old.superseded_at = SUPERSEDED, annotation.id, now
        _audit(session, old, "annotation.supersede", actor=actor, source_ip=source_ip, superseded_by=annotation.id,
               run_id=run.id, model=model)
    if first:
        label_datasets.ensure_default(session, project_id, model_type, actor)
    audit.record(session, actor=actor, category=AuditCategory.DATASET, action="autolabel.submit", target=target,
                 source_ip=source_ip,
                 detail={"model": model, "model_type": model_type, "study_instance_uid": study_uid,
                         "annotation_id": annotation.id, "run_id": run.id, "duration_ms": duration_ms,
                         "spec_version": formats.SPEC_VERSION,
                         "replace": replace,
                         **({"superseded_annotation_ids": [a.id for a in replaced]} if replaced else {})})
    session.commit()
    annotation.replaced_ids = [a.id for a in replaced]       # 回應用（不存資料庫）
    return run, annotation
