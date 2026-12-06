"""DICOM 接收：設備以 DIMSE C-STORE 送進平台節點（Orthanc，AE PLATFORM）的影像，登記到專案。

做法（輪詢，平台 API 或 Orthanc 重啟都不會漏）：
- 讀 Orthanc 的變更紀錄 /changes（從上次讀到的序號往後），只看 NewInstance；
- 影像的 Origin 是 DicomProtocol（經 DIMSE 收進來）才處理；網頁上傳、STOW-RS 由各自的流程登記；
- 呼叫端 AE 是院內 PACS（平台 C-MOVE 取回）且沒有另設對應的，由「從影像儲傳系統取得」登記，這裡略過；
- 呼叫端 AE 有對應專案、且來源 IP 符合對應登錄的設備 IP（或網段）→ 直接登記到該專案
  （匯入紀錄種類 dimse，來源顯示「DICOM 接收」）；
  沒有對應、或 AE 有對應但來源 IP 不符 → 放「待指派」，由管理者指派到專案或捨棄。
每一張都留一筆接收紀錄（dicom_received_instances）；登記到專案時寫匯入紀錄與稽核。

設備重送平台已收過的影像（SOP Instance UID 相同）：Orthanc 不會再存一份，也不會有 NewInstance。
平台節點的 dimse-resend.lua（ReceivedInstanceFilter）看到已存在的 UID 就不存新檔（保留第一份，避免設備覆蓋別的專案在用的影像），
經 DIMSE 收到時在既有影像寫上 PlatformResend 中繼資料（呼叫端 AE、來源 IP、送來檔案的病歷號／Accession／UID），
Orthanc 記一筆 UpdatedMetadata 變更；這裡照同樣的 AE＋IP 對應處理：
- 有對應：專案還沒有就登記進去（匯入紀錄、稽核同上），已有就記「已存在，專案已有此影像」；
- 沒有對應（或 IP 不符）：放待指派；已在待指派就不重複，記「已存在，已在待指派」；
- 送來的病歷號／Accession／Study UID 與平台已存的不同：不登記，記失敗（不讓設備用相同 UID 把別人的影像拉進自己的專案）。
每次重送都寫一列接收紀錄。

對應的 AE 也替它在 Orthanc 登錄成 modality（名稱 recv-…，含來源主機），只允許 C-ECHO 與 C-STORE。
DIMSE 只收不查：C-FIND／C-MOVE／C-GET 一律不允許（DIMSE 沒有平台身分，無法依專案與 Accession 範圍回答）；
查詢影像請用 DICOMweb（QIDO-RS，需帶平台權杖）。
"""
import ipaddress
import json
import logging
import os
import re
import threading
from collections import defaultdict
from collections.abc import Sequence

from fastapi import HTTPException
from sqlalchemy import func, select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from app.audit import AuditCategory, record
from app.imaging.dicom import InvalidDicom, parse_dicom
from app.imaging.models import (DicomReceivedInstance, DicomReceiveRoute, DicomReceiveState, ImportFileResult,
                                ImportJob)
from app.imaging.orthanc import RECEIVE_PERMISSIONS, RECEIVE_PREFIX, OrthancError
from app.imaging.service import _finish_job, _import_one_dicom, resolve_pairings
from app.models import Project, utcnow

log = logging.getLogger(__name__)

# DICOM AE Title：1–16 個可列印 ASCII 字元，不可含反斜線；前後空白不算
AET = re.compile(r"^[!-\[\]-~](?:[ -\[\]-~]{0,14}[!-\[\]-~])?$")
PAGE = 100
DEFAULT_POLL_SECONDS = 15
STATUS_LABELS = {"assigned": "已登記到專案", "pending": "待指派", "discarded": "已捨棄", "failed": "失敗",
                 "existing": "已存在"}
RESEND_METADATA = "PlatformResend"   # dimse-resend.lua 寫在既有影像上的中繼資料（orthanc.json UserMetadata 1024）


def _clean_aet(value: str) -> str:
    aet = (value or "").strip()
    if not AET.match(aet):
        raise HTTPException(422, "AE Title 需為 1–16 個英數或符號字元（不可含反斜線）")
    return aet


# 來源網段最寬到 /16（IPv4）、/64（IPv6），避免一個對應涵蓋整個院內網路
MIN_PREFIX = {4: 16, 6: 64}


def clean_source_host(value: str) -> str:
    """設備來源：一個 IP（192.168.10.21）或網段（192.168.10.0/24）。回傳正規化的字串。"""
    text = (value or "").strip()
    if not text:
        raise HTTPException(422, "請填設備的 IP 位址（或網段，例如 192.168.10.0/24）")
    try:
        net = ipaddress.ip_network(text, strict=False)
    except ValueError:
        raise HTTPException(422, "設備來源需為 IP 位址（例如 192.168.10.21）或網段（例如 192.168.10.0/24），不接受主機名稱")
    if net.prefixlen < MIN_PREFIX[net.version]:
        raise HTTPException(422, f"網段太大：IPv{net.version} 最多 /{MIN_PREFIX[net.version]}")
    return str(net.network_address) if net.num_addresses == 1 else str(net)


def host_matches(source_host: str, remote_ip: str) -> bool:
    """影像的來源 IP 是否在對應登錄的設備 IP／網段內；對應沒有填來源（舊資料）一律不符。"""
    if not source_host or not remote_ip:
        return False
    try:
        net = ipaddress.ip_network(source_host, strict=False)
        ip = ipaddress.ip_address(remote_ip.strip())
    except ValueError:
        return False
    if isinstance(ip, ipaddress.IPv6Address) and ip.ipv4_mapped is not None:
        ip = ip.ipv4_mapped
    return ip.version == net.version and ip in net


def modality_host(source_host: str) -> str:
    """Orthanc modality 的 Host（DicomCheckModalityHost 逐字比對來源 IP；網段填網段位址）。"""
    return str(ipaddress.ip_network(source_host, strict=False).network_address)


def modality_name(aet: str) -> str:
    """Orthanc modality 名稱：recv- 加上 AE 轉成小寫英數（其他字元換成 -）。"""
    return RECEIVE_PREFIX + re.sub(r"[^a-z0-9]", "-", aet.lower())


# ---------------------------------------------------------------- 對應（呼叫端 AE → 專案）

def route_out(session: Session, r: DicomReceiveRoute) -> dict:
    project = session.get(Project, r.project_id)
    return {"id": r.id, "calling_aet": r.calling_aet, "source_host": r.source_host or "", "project_id": r.project_id,
            "project_name": project.name if project else "", "note": r.note, "created_by": r.created_by,
            "created_at": r.created_at.isoformat() if r.created_at else None}


def list_routes(session: Session) -> list[DicomReceiveRoute]:
    return list(session.scalars(select(DicomReceiveRoute).order_by(DicomReceiveRoute.calling_aet)))


def create_route(session: Session, *, calling_aet: str, source_host: str, project_id: int, note: str = "",
                 actor: str, source_ip: str | None) -> DicomReceiveRoute:
    aet = _clean_aet(calling_aet)
    host = clean_source_host(source_host)
    if session.get(Project, project_id) is None:
        raise HTTPException(404, f"找不到專案 {project_id}")
    if session.scalar(select(DicomReceiveRoute.id).where(DicomReceiveRoute.calling_aet == aet)) is not None:
        raise HTTPException(409, f"AE Title「{aet}」已經有對應的專案")
    route = DicomReceiveRoute(calling_aet=aet, source_host=host, project_id=project_id, note=(note or "").strip()[:256],
                              created_by=actor)
    session.add(route)
    session.flush()
    record(session, actor=actor, category=AuditCategory.DATASET, action="imaging.receive_route_create",
           target=f"project:{project_id}", source_ip=source_ip,
           detail={"calling_aet": aet, "source_host": host, "route_id": route.id})
    session.commit()
    return route


def delete_route(session: Session, *, route_id: int, actor: str, source_ip: str | None) -> None:
    route = session.get(DicomReceiveRoute, route_id)
    if route is None:
        raise HTTPException(404, f"找不到對應 {route_id}")
    record(session, actor=actor, category=AuditCategory.DATASET, action="imaging.receive_route_delete",
           target=f"project:{route.project_id}", source_ip=source_ip,
           detail={"calling_aet": route.calling_aet, "source_host": route.source_host, "route_id": route.id})
    session.delete(route)
    session.commit()


def sync_modalities(session: Session, node) -> None:
    """讓 Orthanc 登錄的 recv-* modality 與對應一致（新增、改 AE／來源、權限不符就重設、刪除）。
    Orthanc 重啟後由下一次輪詢補回；舊版登錄的（允許 C-FIND）也在這裡改成只收不查。沒填來源的舊對應不登錄。"""
    wanted = {modality_name(r.calling_aet): {"AET": r.calling_aet, "Host": modality_host(r.source_host),
                                             **RECEIVE_PERMISSIONS}
              for r in list_routes(session) if r.source_host}
    current = node.receive_modalities()
    for name, cfg in wanted.items():
        have = current.get(name) or {}
        if any(have.get(k) != v for k, v in cfg.items()):
            node.put_receive_modality(name, cfg["AET"], cfg["Host"])
    for name in set(current) - set(wanted):
        node.delete_receive_modality(name)


def try_sync_modalities(session: Session, node) -> None:
    if node is None:
        return
    try:
        sync_modalities(session, node)
    except (OrthancError, AttributeError) as exc:
        log.warning("DICOM 接收：同步 Orthanc modality 失敗（下次輪詢再試）：%s", exc)


# ---------------------------------------------------------------- 輪詢

def _lock_state(session: Session) -> DicomReceiveState | None:
    """鎖住游標列；別的 API 正在處理就回 None（這次略過）。"""
    q = select(DicomReceiveState).where(DicomReceiveState.id == 1).with_for_update(skip_locked=True)
    state = session.scalar(q)
    if state is not None:
        return state
    if session.get(DicomReceiveState, 1) is not None:      # 列存在但被鎖住
        return None
    session.add(DicomReceiveState(id=1, last_change=0))
    try:
        session.flush()
    except IntegrityError:
        session.rollback()
        return None
    return session.scalar(q)


def _job(session: Session, project_id: int, results: list[tuple[ImportFileResult, DicomReceivedInstance]], *,
         remote_aet: str, actor: str, source_ip: str | None, assigned_by: str | None = None) -> ImportJob:
    job = ImportJob(project_id=project_id, kind="dimse", status="running", created_by=actor)
    session.add(job)
    resolve_pairings(session, project_id)
    extra = {"source": "DICOM 接收", "remote_aet": remote_aet}
    if assigned_by:
        extra["assigned_by"] = assigned_by
    _finish_job(session, job, [r for r, _ in results], actor=actor, source_ip=source_ip, extra=extra, commit=False)
    for _, rec in results:
        rec.job_id = job.id
    return job


def _register(session: Session, node, rec: DicomReceivedInstance, data: bytes, project_id: int,
              actor: str | None = None) -> ImportFileResult:
    result = _import_one_dicom(session, node, project_id, f"dimse/{rec.remote_aet or '-'}/{rec.sop_instance_uid}.dcm",
                               data, store_in_orthanc=False, orthanc_id=rec.orthanc_id,
                               actor=actor or f"dicom:{rec.remote_aet or '-'}")
    rec.status, rec.project_id = ("failed", None) if result.status == "failed" else ("assigned", project_id)
    rec.reason = result.reason or ""
    return result


def poll_once(session: Session, node, *, max_changes: int = 1000) -> dict:
    """處理 Orthanc 的新變更；回傳這次的統計。整批在同一個交易，處理完才前進游標。"""
    state = _lock_state(session)
    if state is None:
        session.rollback()
        return {"skipped": True}
    try_sync_modalities(session, node)
    routes = {r.calling_aet: r for r in list_routes(session)}
    pacs_aet = node.pacs_aet()
    counts = {"changes": 0, "assigned": 0, "pending": 0, "failed": 0, "existing": 0, "ignored": 0}
    groups: dict[tuple[int, str], list] = defaultdict(list)
    while counts["changes"] < max_changes:
        page = node.changes(state.last_change, PAGE)
        changes = page.get("Changes") or []
        for change in changes:
            kind = change.get("ChangeType")
            if kind == "NewInstance":
                outcome = _handle(session, node, change["ID"], routes, pacs_aet, groups)
                counts[outcome] += 1
            elif kind == "UpdatedMetadata" and change.get("ResourceType") == "Instance":
                outcome = _handle_resend(session, node, change["ID"], routes, pacs_aet, groups)
                counts[outcome] += 1
        counts["changes"] += len(changes)
        state.last_change = max(state.last_change, int(page.get("Last", state.last_change)))
        if page.get("Done", True) or not changes:
            break
    for (project_id, aet), results in groups.items():
        _job(session, project_id, results, remote_aet=aet, actor=f"dicom:{aet or '-'}", source_ip=None)
    session.commit()
    if counts["assigned"] or counts["pending"] or counts["failed"] or counts["existing"]:
        log.info("DICOM 接收：%s", counts)
    return counts


def _handle(session: Session, node, orthanc_id: str, routes: dict[str, DicomReceiveRoute], pacs_aet: str | None,
            groups: dict) -> str:
    if session.scalar(select(DicomReceivedInstance.id).where(DicomReceivedInstance.orthanc_id == orthanc_id)):
        return "ignored"
    meta = node.instance_metadata(orthanc_id)
    if not meta or meta.get("Origin") != "DicomProtocol":
        return "ignored"
    aet = (meta.get("RemoteAET") or "").strip()
    if pacs_aet and aet == pacs_aet and aet not in routes:
        return "ignored"            # 平台向 PACS 取像（C-MOVE）回送的，由「從影像儲傳系統取得」登記
    remote_ip = (meta.get("RemoteIP") or "").strip()
    rec = DicomReceivedInstance(orthanc_id=orthanc_id, remote_aet=aet[:16], remote_ip=remote_ip[:64], status="pending")
    session.add(rec)
    try:
        data = node.instance_file(orthanc_id)
        info = parse_dicom(data)
    except (OrthancError, InvalidDicom) as exc:
        rec.status, rec.reason = "failed", str(exc)[:512]
        session.flush()
        return "failed"
    rec.sop_instance_uid, rec.study_instance_uid = info.sop_instance_uid, info.study_instance_uid
    rec.accession_number, rec.patient_id = info.accession_number[:64], info.patient_id[:64]
    rec.study_date, rec.study_description = info.study_date[:8], info.study_description[:256]
    rec.modality = info.modality[:16]
    session.flush()
    route = routes.get(aet)
    if route is None:
        return "pending"
    if not host_matches(route.source_host, remote_ip):
        # 設備身分＝AE Title＋來源：AE 對了但來源不符（冒用 AE 或設備換了 IP），不自動登記，交給管理者判斷
        rec.reason = (f"呼叫端 AE {aet} 有對應，但來源 IP {remote_ip or '（不明）'} 不在登錄的設備來源"
                      f"{' ' + route.source_host if route.source_host else '（尚未設定）'}")[:512]
        session.flush()
        return "pending"
    project_id = route.project_id
    result = _register(session, node, rec, data, project_id)
    rec.handled_by, rec.handled_at = f"dicom:{aet}", utcnow()
    groups[(project_id, aet)].append((result, rec))
    return "failed" if result.status == "failed" else "assigned"


def _resend_note(meta: dict) -> dict | None:
    raw = meta.get(RESEND_METADATA)
    if not raw:
        return None
    try:
        note = json.loads(raw)
    except ValueError:
        return None
    return note if isinstance(note, dict) else None


def _project_name(session: Session, project_id: int) -> str:
    project = session.get(Project, project_id)
    return project.name if project else str(project_id)


def _handle_resend(session: Session, node, orthanc_id: str, routes: dict[str, DicomReceiveRoute],
                   pacs_aet: str | None, groups: dict) -> str:
    """設備重送平台已收過的影像（Orthanc 沒有存新檔，只在既有影像寫 PlatformResend）。"""
    meta = node.instance_metadata(orthanc_id)
    note = _resend_note(meta or {})
    if note is None:
        return "ignored"
    aet = str(note.get("RemoteAET") or "").strip()
    if pacs_aet and aet == pacs_aet and aet not in routes:
        return "ignored"            # 向 PACS 取像時回送已有的影像，由「從影像儲傳系統取得」處理
    remote_ip = str(note.get("RemoteIP") or "").strip()
    rec = DicomReceivedInstance(orthanc_id=orthanc_id, remote_aet=aet[:16], remote_ip=remote_ip[:64], status="pending")
    session.add(rec)
    try:
        data = node.instance_file(orthanc_id)
        info = parse_dicom(data)
    except (OrthancError, InvalidDicom) as exc:
        rec.status, rec.reason = "failed", f"已存在：{exc}"[:512]
        session.flush()
        return "failed"
    rec.sop_instance_uid, rec.study_instance_uid = info.sop_instance_uid, info.study_instance_uid
    rec.accession_number, rec.patient_id = info.accession_number[:64], info.patient_id[:64]
    rec.study_date, rec.study_description = info.study_date[:8], info.study_description[:256]
    rec.modality = info.modality[:16]
    sent = (str(note.get("PatientID") or "").strip(), str(note.get("AccessionNumber") or "").strip(),
            str(note.get("StudyInstanceUID") or "").strip())
    if sent != (info.patient_id.strip(), info.accession_number.strip(), info.study_instance_uid.strip()):
        # 相同 SOP Instance UID、不同病人或研究：平台保留第一份，不把它登記到任何專案
        rec.status, rec.handled_by, rec.handled_at = "failed", f"dicom:{aet or '-'}", utcnow()
        rec.reason = ("已存在：平台已有相同 SOP Instance UID 的影像，但送來的病歷號／Accession Number／Study Instance UID"
                      "與平台已存的不同，未登記（請確認設備是否重複使用 UID）")
        session.flush()
        return "failed"
    route = routes.get(aet)
    if route is None or not host_matches(route.source_host, remote_ip):
        if route is None:
            why = "呼叫端 AE 沒有對應的專案"
        else:
            why = (f"呼叫端 AE {aet} 有對應，但來源 IP {remote_ip or '（不明）'} 不在登錄的設備來源"
                   f"{' ' + route.source_host if route.source_host else '（尚未設定）'}")
        session.flush()
        waiting = session.scalar(select(DicomReceivedInstance.id).where(
            DicomReceivedInstance.status == "pending", DicomReceivedInstance.id != rec.id,
            DicomReceivedInstance.sop_instance_uid == info.sop_instance_uid))
        if waiting is not None:
            rec.status, rec.reason = "existing", "已存在，已在待指派"
            session.flush()
            return "existing"
        rec.reason = f"已存在：平台已收過此影像；{why}，放待指派"[:512]
        session.flush()
        return "pending"
    project_id = route.project_id
    name = _project_name(session, project_id)
    result = _import_one_dicom(session, node, project_id, f"dimse/{aet or '-'}/{rec.sop_instance_uid}.dcm",
                               data, store_in_orthanc=False, orthanc_id=orthanc_id, actor=f"dicom:{aet or '-'}")
    rec.handled_by, rec.handled_at = f"dicom:{aet}", utcnow()
    if result.status == "duplicate":
        rec.status, rec.project_id, rec.reason = "existing", project_id, f"已存在，專案 {name} 已有此影像"[:512]
        session.flush()
        return "existing"
    if result.status == "failed":
        rec.status, rec.reason = "failed", f"已存在：{result.reason}"[:512]
    else:
        rec.status, rec.project_id, rec.reason = "assigned", project_id, f"已存在：已登記到專案 {name}"[:512]
    groups[(project_id, aet)].append((result, rec))
    return rec.status


# ---------------------------------------------------------------- 待指派

def list_pending(session: Session) -> list[dict]:
    """待指派的影像，依研究分組。"""
    rows = session.scalars(select(DicomReceivedInstance).where(DicomReceivedInstance.status == "pending")
                           .order_by(DicomReceivedInstance.id)).all()
    studies: dict[str, dict] = {}
    for r in rows:
        s = studies.setdefault(r.study_instance_uid, {
            "study_instance_uid": r.study_instance_uid, "accession_number": r.accession_number,
            "patient_id": r.patient_id, "study_date": r.study_date, "study_description": r.study_description,
            "modalities": set(), "remote_aets": set(), "instances": 0,
            "received_at": r.received_at.isoformat() if r.received_at else None})
        if r.modality:
            s["modalities"].add(r.modality)
        s["remote_aets"].add(r.remote_aet)
        s["instances"] += 1
    return [{**s, "modalities": sorted(s["modalities"]), "remote_aets": sorted(s["remote_aets"])}
            for s in studies.values()]


def _pending(session: Session, study_uids: Sequence[str]) -> list[DicomReceivedInstance]:
    uids = sorted(set(study_uids))
    if not uids:
        raise HTTPException(422, "請選擇至少一個研究")
    rows = list(session.scalars(select(DicomReceivedInstance).where(
        DicomReceivedInstance.status == "pending", DicomReceivedInstance.study_instance_uid.in_(uids))
        .order_by(DicomReceivedInstance.id)))
    if not rows:
        raise HTTPException(404, "選擇的研究不在待指派清單（可能已被指派或捨棄）")
    return rows


def assign(session: Session, node, *, study_uids: Sequence[str], project_id: int, actor: str,
           source_ip: str | None) -> list[ImportJob]:
    if session.get(Project, project_id) is None:
        raise HTTPException(404, f"找不到專案 {project_id}")
    groups: dict[str, list] = defaultdict(list)
    for rec in _pending(session, study_uids):
        try:
            data = node.instance_file(rec.orthanc_id)
        except OrthancError as exc:
            rec.status, rec.reason = "failed", str(exc)[:512]
            groups[rec.remote_aet].append((ImportFileResult(filename=f"dimse/{rec.remote_aet or '-'}/"
                                                                     f"{rec.sop_instance_uid}.dcm",
                                                            status="failed", reason=rec.reason), rec))
            continue
        groups[rec.remote_aet].append((_register(session, node, rec, data, project_id, actor), rec))
        rec.handled_by, rec.handled_at = actor, utcnow()
    jobs = [_job(session, project_id, results, remote_aet=aet, actor=actor, source_ip=source_ip, assigned_by=actor)
            for aet, results in groups.items()]
    session.commit()
    return jobs


def discard(session: Session, *, study_uids: Sequence[str], actor: str, source_ip: str | None) -> int:
    """從待指派移除（影像留在平台節點，不登記到任何專案）。"""
    rows = _pending(session, study_uids)
    for rec in rows:
        rec.status, rec.handled_by, rec.handled_at = "discarded", actor, utcnow()
    record(session, actor=actor, category=AuditCategory.DATASET, action="imaging.receive_discard",
           target="dicom-receive", source_ip=source_ip,
           detail={"study_instance_uids": sorted({r.study_instance_uid for r in rows}), "instances": len(rows)})
    session.commit()
    return len(rows)


def received_out(session: Session, r: DicomReceivedInstance, names: dict[int, str]) -> dict:
    return {"id": r.id, "sop_instance_uid": r.sop_instance_uid, "study_instance_uid": r.study_instance_uid,
            "accession_number": r.accession_number, "patient_id": r.patient_id, "modality": r.modality,
            "remote_aet": r.remote_aet, "remote_ip": r.remote_ip, "status": r.status,
            "status_label": STATUS_LABELS.get(r.status, r.status), "project_id": r.project_id,
            "project_name": names.get(r.project_id, "") if r.project_id else "", "job_id": r.job_id,
            "reason": r.reason, "handled_by": r.handled_by,
            "received_at": r.received_at.isoformat() if r.received_at else None}


def list_received(session: Session, limit: int = 100) -> list[dict]:
    rows = session.scalars(select(DicomReceivedInstance).order_by(DicomReceivedInstance.id.desc()).limit(limit)).all()
    names = dict(session.execute(select(Project.id, Project.name)).all())
    return [received_out(session, r, names) for r in rows]


def summary(session: Session) -> dict:
    counts = dict(session.execute(select(DicomReceivedInstance.status, func.count())
                                  .group_by(DicomReceivedInstance.status)).all())
    state = session.get(DicomReceiveState, 1)
    return {"counts": {s: counts.get(s, 0) for s in STATUS_LABELS},
            "last_change": state.last_change if state else 0,
            "checked_at": state.updated_at.isoformat() if state and state.updated_at else None,
            "poll_seconds": poll_seconds(os.environ)}


# ---------------------------------------------------------------- 背景輪詢

def poll_seconds(env) -> float:
    """DICOM_RECEIVE_POLL_SECONDS：輪詢間隔秒數，預設 15；0 表示不自動輪詢（仍可在管理頁按「立即檢查」）。"""
    try:
        return max(0.0, float(env.get("DICOM_RECEIVE_POLL_SECONDS", DEFAULT_POLL_SECONDS)))
    except ValueError:
        return float(DEFAULT_POLL_SECONDS)


def start_poller(app, env=os.environ) -> threading.Thread | None:
    interval = poll_seconds(env)
    node = getattr(app.state, "orthanc", None)
    if node is None or interval <= 0:
        return None
    stop = threading.Event()

    def loop() -> None:
        while not stop.wait(interval):
            try:
                with app.state.sessionmaker() as session:
                    poll_once(session, node)
            except Exception as exc:  # noqa: BLE001  下一輪再試；Orthanc 或資料庫暫時連不上不應讓執行緒結束
                log.warning("DICOM 接收輪詢失敗（%s 秒後再試）：%s", interval, exc)

    thread = threading.Thread(target=loop, name="dicom-receive", daemon=True)
    thread.start()
    app.state.dicom_receive_stop = stop
    return thread
