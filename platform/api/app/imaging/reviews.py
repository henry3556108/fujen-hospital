"""Accession 審核（待審核區）。

專案設有 Accession 清單時，清單外的研究照樣存進來，但列為「審核中」：
- 影像清單、研究檢視、DICOMweb 都看不到（沿用清單過濾，見 service._studies_query／find_accessible_study）。
- 計畫主持人（該專案角色 principal_investigator）或 Admin 可以「通過」或「駁回」；任一人即可。
- 通過：單號加入專案清單，研究出現在影像清單。駁回：刪除本專案這個單號的研究（平台節點的影像沒有其他專案用到才刪），
  審核紀錄保留（含當時的研究摘要與駁回原因）。
- 上傳者看得到自己送審的紀錄（狀態與原因），看不到影像；其他成員看不到。
- API 權杖不能審核（api_tokens._MANAGE_PATH）。
三個動作都寫稽核紀錄（dataset：imaging.review_request／review_approve／review_reject）。
"""
from __future__ import annotations

from fastapi import HTTPException
from sqlalchemy import delete, func, select
from sqlalchemy.orm import Session

from app.audit import AuditCategory, record
from app.imaging.models import (AccessionAllowlist, AccessionReview, DicomReceivedInstance, ImagingFile,
                                ImagingInstance, ImagingInstanceSource, ImagingSeries, ImagingStudy, ImportFileResult,
                                ImportJob)
from app.models import Membership, User, utcnow
from app.permissions import AccountType, Role

STATUSES = ("pending", "approved", "rejected")
STATUS_LABELS = {"pending": "審核中", "approved": "審核通過", "rejected": "已駁回"}


def pending_reason(accession: str) -> str:
    return f"Accession Number {accession} 不在本專案清單內，已送計畫主持人／管理者審核；通過後才會出現在影像清單"


BLANK_REASON = "本專案設有 Accession Number 清單，這張影像沒有 Accession Number，無法送審；請洽系統管理者"


def is_reviewer(session: Session, user: User, project_id: int) -> bool:
    if user.account_type == AccountType.ADMIN:
        return True
    role = session.scalar(select(Membership.role).where(Membership.user_id == user.id,
                                                        Membership.project_id == project_id))
    return role == Role.PRINCIPAL_INVESTIGATOR.value


def _pending_row(session: Session, project_id: int, accession: str) -> AccessionReview | None:
    return session.scalar(select(AccessionReview).where(
        AccessionReview.project_id == project_id, AccessionReview.accession_number == accession,
        AccessionReview.status == "pending"))


def ensure_pending(session: Session, *, project_id: int, accession: str, actor: str,
                   source_ip: str | None = None) -> AccessionReview:
    """這個單號已有審核中的紀錄就沿用；否則新增一筆並寫稽核紀錄。"""
    row = _pending_row(session, project_id, accession)
    if row is not None:
        return row
    row = AccessionReview(project_id=project_id, accession_number=accession, status="pending", requested_by=actor)
    session.add(row)
    session.flush()
    record(session, actor=actor, category=AuditCategory.DATASET, action="imaging.review_request",
           target=f"project:{project_id}", source_ip=source_ip,
           detail={"review_id": row.id, "accession_number": accession})
    return row


def _studies(session: Session, project_id: int, accession: str) -> list[ImagingStudy]:
    return list(session.scalars(select(ImagingStudy).where(ImagingStudy.project_id == project_id,
                                                           ImagingStudy.accession_number == accession)
                                .order_by(ImagingStudy.id)))


def _summary(session: Session, studies: list[ImagingStudy]) -> dict:
    """審核畫面顯示的研究摘要：不含影像，只有檢查日期、描述、類型、張數。"""
    out = []
    for st in studies:
        rows = session.execute(select(ImagingSeries.modality, func.count(ImagingInstance.id))
                               .join(ImagingInstance, ImagingInstance.series_id == ImagingSeries.id, isouter=True)
                               .where(ImagingSeries.study_id == st.id).group_by(ImagingSeries.id)).all()
        out.append({"study_instance_uid": st.study_instance_uid, "patient_id": st.patient_id,
                    "study_date": st.study_date, "study_description": st.study_description,
                    "modalities": sorted({m for m, _ in rows if m}), "instances": sum(n for _, n in rows)})
    return {"studies": out, "instances": sum(s["instances"] for s in out)}


def review_out(session: Session, row: AccessionReview) -> dict:
    summary = _summary(session, _studies(session, row.project_id, row.accession_number)) \
        if row.status == "pending" else (row.summary or {"studies": [], "instances": 0})
    return {"id": row.id, "accession_number": row.accession_number, "status": row.status,
            "status_label": STATUS_LABELS.get(row.status, row.status),
            "requested_by": row.requested_by, "requested_at": row.requested_at.isoformat(),
            "reviewed_by": row.reviewed_by or None,
            "reviewed_at": row.reviewed_at.isoformat() if row.reviewed_at else None,
            "note": row.note, "studies": summary.get("studies", []), "instances": summary.get("instances", 0)}


def list_reviews(session: Session, *, project_id: int, user: User, status: str | None) -> dict:
    if status and status not in STATUSES:
        raise HTTPException(422, f"status 只能是 {'、'.join(STATUSES)}")
    reviewer = is_reviewer(session, user, project_id)
    q = select(AccessionReview).where(AccessionReview.project_id == project_id)
    if not reviewer:
        q = q.where(AccessionReview.requested_by == user.username)
    if status:
        q = q.where(AccessionReview.status == status)
    rows = session.scalars(q.order_by(AccessionReview.id.desc())).all()
    return {"can_review": reviewer, "items": [review_out(session, r) for r in rows]}


def _get_pending(session: Session, project_id: int, review_id: int, user: User) -> AccessionReview:
    if not is_reviewer(session, user, project_id):
        raise HTTPException(403, "只有本專案的計畫主持人或系統管理者可以審核")
    row = session.get(AccessionReview, review_id)
    if row is None or row.project_id != project_id:
        raise HTTPException(404, f"找不到審核紀錄 {review_id}")
    if row.status != "pending":
        raise HTTPException(409, f"這筆已經是「{STATUS_LABELS[row.status]}」，不能再審核")
    return row


def approve(session: Session, *, project_id: int, review_id: int, user: User, source_ip: str | None) -> dict:
    row = _get_pending(session, project_id, review_id, user)
    row.summary = _summary(session, _studies(session, project_id, row.accession_number))
    if session.scalar(select(AccessionAllowlist.id).where(
            AccessionAllowlist.project_id == project_id,
            AccessionAllowlist.accession_number == row.accession_number)) is None:
        session.add(AccessionAllowlist(project_id=project_id, accession_number=row.accession_number))
    row.status, row.reviewed_by, row.reviewed_at = "approved", user.username, utcnow()
    record(session, actor=user.username, category=AuditCategory.DATASET, action="imaging.review_approve",
           target=f"project:{project_id}", source_ip=source_ip,
           detail={"review_id": row.id, "accession_number": row.accession_number,
                   "requested_by": row.requested_by, "instances": row.summary["instances"]})
    session.commit()
    return review_out(session, row)


def _drop_studies(session: Session, orthanc, project_id: int, studies: list[ImagingStudy]) -> int:
    """刪除本專案這些研究的索引；平台節點的影像沒有其他專案、也不在「待指派」才刪。回傳刪除的影像張數。"""
    if not studies:
        return 0
    ids = [s.id for s in studies]
    instances = session.execute(
        select(ImagingInstance.sop_instance_uid, ImagingInstance.orthanc_id)
        .join(ImagingSeries, ImagingSeries.id == ImagingInstance.series_id)
        .where(ImagingSeries.study_id.in_(ids))).all()
    sops = {sop for sop, _ in instances}
    # 明確逐層刪除（不依賴資料庫的 ON DELETE CASCADE）
    series_ids = select(ImagingSeries.id).where(ImagingSeries.study_id.in_(ids))
    instance_ids = select(ImagingInstance.id).where(ImagingInstance.series_id.in_(series_ids))
    session.execute(delete(ImagingInstanceSource).where(ImagingInstanceSource.instance_id.in_(instance_ids)))
    session.execute(delete(ImagingInstance).where(ImagingInstance.series_id.in_(series_ids)))
    session.execute(delete(ImagingSeries).where(ImagingSeries.study_id.in_(ids)))
    session.execute(delete(ImagingStudy).where(ImagingStudy.id.in_(ids)))
    session.expire_all()
    # makesense 標註配到這些影像的，改回未配對（之後重傳同一批影像會再配上）
    for label in session.scalars(select(ImagingFile).where(ImagingFile.project_id == project_id,
                                                           ImagingFile.format == "makesense")).all():
        if sops & set(label.paired_sops or []):
            label.paired_sops = [s for s in label.paired_sops if s not in sops]
            label.pairing, label.pairing_note = "unpaired", "對應的影像已因 Accession 審核駁回而刪除"
    if orthanc is not None:
        used = set(session.scalars(select(ImagingInstance.sop_instance_uid)
                                   .where(ImagingInstance.sop_instance_uid.in_(sops))))
        waiting = {o for o in session.scalars(select(DicomReceivedInstance.orthanc_id).where(
            DicomReceivedInstance.status == "pending", DicomReceivedInstance.sop_instance_uid.in_(sops)))}
        for sop, orthanc_id in instances:
            if sop in used or (orthanc_id and orthanc_id in waiting):
                continue
            try:
                orthanc.delete(sop)
            except Exception:   # 節點刪除失敗不影響駁回；索引已刪，專案內看不到
                pass
    return len(sops)


def reject(session: Session, orthanc, *, project_id: int, review_id: int, user: User, note: str,
           source_ip: str | None) -> dict:
    note = (note or "").strip()
    if not note:
        raise HTTPException(422, "請填寫駁回原因")
    row = _get_pending(session, project_id, review_id, user)
    studies = _studies(session, project_id, row.accession_number)
    row.summary = _summary(session, studies)
    removed = _drop_studies(session, orthanc, project_id, studies)
    row.status, row.reviewed_by, row.reviewed_at, row.note = "rejected", user.username, utcnow(), note[:512]
    record(session, actor=user.username, category=AuditCategory.DATASET, action="imaging.review_reject",
           target=f"project:{project_id}", source_ip=source_ip,
           detail={"review_id": row.id, "accession_number": row.accession_number,
                   "requested_by": row.requested_by, "removed_instances": removed, "note": row.note})
    session.commit()
    return review_out(session, row)


def _accession_counts(session: Session, project_id: int) -> dict[str, tuple[int, int]]:
    """本專案每個單號（空白記為 ""）的研究數與影像張數。"""
    rows = session.execute(
        select(ImagingStudy.accession_number, func.count(func.distinct(ImagingStudy.id)), func.count(ImagingInstance.id))
        .join(ImagingSeries, ImagingSeries.study_id == ImagingStudy.id, isouter=True)
        .join(ImagingInstance, ImagingInstance.series_id == ImagingSeries.id, isouter=True)
        .where(ImagingStudy.project_id == project_id).group_by(ImagingStudy.accession_number)).all()
    return {(acc or ""): (int(n_st), int(n_im)) for acc, n_st, n_im in rows}


def allowlist_impact(session: Session, *, project_id: int, current: set[str], wanted: set[str]) -> dict:
    """修改清單前的影響：
    hidden＝原本看得到、改完看不到的單號（儲存時自動送審）；blank＝沒有單號的研究（有清單就看不到、也無法送審）；
    released＝審核中但會因加入清單（或清空清單）直接放行的單號。"""
    counts = _accession_counts(session, project_id)
    def visible(acc: str, lst: set[str]) -> bool:
        return not lst or (bool(acc) and acc in lst)
    hidden = sorted(a for a in counts if a and visible(a, current) and not visible(a, wanted))
    pending = set(session.scalars(select(AccessionReview.accession_number).where(
        AccessionReview.project_id == project_id, AccessionReview.status == "pending")))
    released = sorted(a for a in pending if visible(a, wanted))
    blank = counts.get("", (0, 0)) if wanted and not current else (0, 0)
    return {
        "hidden": {"accessions": hidden, "studies": sum(counts[a][0] for a in hidden),
                   "instances": sum(counts[a][1] for a in hidden)},
        "blank": {"studies": blank[0], "instances": blank[1]},
        "released": {"accessions": released, "studies": sum(counts.get(a, (0, 0))[0] for a in released),
                     "instances": sum(counts.get(a, (0, 0))[1] for a in released)},
    }


def sync_with_allowlist(session: Session, *, project_id: int, wanted: set[str], actor: str,
                        source_ip: str | None = None) -> dict:
    """清單改完後（同一交易內）：
    - 清單外、已在專案的研究（不論原本看不看得到）沒有審核中的紀錄就補一筆「審核中」，送審人＝修改清單的管理者；
    - 審核中但單號已在新清單（或清單清空＝不限制）的，直接改為「審核通過」，審核人＝修改清單的管理者。
    回傳 {"requested": [...], "released": [...]}。"""
    requested: list[str] = []
    released: list[str] = []
    if wanted:
        for acc in sorted(a for a in _accession_counts(session, project_id) if a and a not in wanted):
            if _pending_row(session, project_id, acc) is None:
                row = ensure_pending(session, project_id=project_id, accession=acc, actor=actor, source_ip=source_ip)
                row.note = "修改 Accession 清單後不在清單內，自動送審"
                requested.append(acc)
    for row in session.scalars(select(AccessionReview).where(AccessionReview.project_id == project_id,
                                                             AccessionReview.status == "pending")).all():
        if wanted and row.accession_number not in wanted:
            continue
        row.summary = _summary(session, _studies(session, project_id, row.accession_number))
        row.status, row.reviewed_by, row.reviewed_at = "approved", actor, utcnow()
        row.note = "管理者修改 Accession 清單時已加入清單" if wanted else "管理者清空 Accession 清單（不再限制）"
        record(session, actor=actor, category=AuditCategory.DATASET, action="imaging.review_approve",
               target=f"project:{project_id}", source_ip=source_ip,
               detail={"review_id": row.id, "accession_number": row.accession_number, "via": "allowlist",
                       "requested_by": row.requested_by, "instances": row.summary["instances"]})
        released.append(row.accession_number)
    return {"requested": requested, "released": released}


def pending_count(session: Session, project_id: int) -> int:
    return session.scalar(select(func.count()).select_from(AccessionReview).where(
        AccessionReview.project_id == project_id, AccessionReview.status == "pending")) or 0


def backfill(session: Session) -> int:
    """一次性補登（可重複執行）：已有清單的專案裡，單號不在清單內、也沒有任何審核紀錄的研究，補一筆「審核中」。
    送審人取最早登記這個研究的匯入工作建立者（從逐檔結果的成功列推不出研究時用 system）。回傳新增筆數。"""
    added = 0
    projects = session.scalars(select(AccessionAllowlist.project_id).distinct()).all()
    for pid in projects:
        allowed = set(session.scalars(select(AccessionAllowlist.accession_number)
                                      .where(AccessionAllowlist.project_id == pid)))
        reviewed = set(session.scalars(select(AccessionReview.accession_number)
                                       .where(AccessionReview.project_id == pid)))
        rows = session.execute(select(ImagingStudy.accession_number, func.min(ImagingStudy.created_at))
                               .where(ImagingStudy.project_id == pid).group_by(ImagingStudy.accession_number)).all()
        for acc, first_at in rows:
            if not acc or acc in allowed or acc in reviewed:
                continue
            actor = session.scalar(select(ImportJob.created_by).where(
                ImportJob.project_id == pid, ImportJob.created_at <= first_at,
                ImportJob.id.in_(select(ImportFileResult.job_id).where(ImportFileResult.status == "imported")))
                .order_by(ImportJob.created_at.desc()).limit(1)) or "system"
            session.add(AccessionReview(project_id=pid, accession_number=acc, status="pending",
                                        requested_by=actor, requested_at=first_at or utcnow()))
            record(session, actor="system", category=AuditCategory.DATASET, action="imaging.review_request",
                   target=f"project:{pid}", detail={"accession_number": acc, "backfill": True,
                                                    "requested_by": actor})
            added += 1
    session.commit()
    return added


__all__ = ["allowlist_impact", "approve", "sync_with_allowlist", "backfill", "ensure_pending", "is_reviewer", "list_reviews", "pending_count", "reject",
           "pending_reason", "BLANK_REASON", "STATUS_LABELS"]
