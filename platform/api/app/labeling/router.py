"""/api/projects/{project_id}/labels/*：標註、評分、CSV 自動分類、自動影像標注。"""
import os
from contextlib import contextmanager
from typing import Any, Literal

from fastapi import APIRouter, Depends, File, Form, HTTPException, Query, Request, Response, UploadFile
from pydantic import BaseModel, Field, StrictInt
from sqlalchemy import select

from app import scanning
from app.deps import ProjectContext, client_ip, require_project_permission
from app.fhir.client import FhirClient, FhirError, FhirUnavailable
from app.fhir.router import get_fhir
from app.labeling import batch as autolabel_batch
from app.labeling import datasets as label_datasets
from app.labeling import seg_import, service
from app.labeling.autolabel import AutolabelClient, autolabel_from_env
from app.labeling.csv_labels import CsvError
from app.labeling.payloads import InvalidPayload
from app.authz import effective_permissions
from app.models import Membership
from app.permissions import AccountType, Permission, Role

router = APIRouter(prefix="/api/projects/{project_id}/labels", tags=["labeling"])

can_read = require_project_permission(Permission.PROJECT)
can_label = require_project_permission(Permission.LABELING)

Kind = Literal["classification", "segmentation", "detection"]
Source = Literal["manual", "csv", "fhir", "autolabel", "dicom_seg"]
_UID = r"^[0-9]+(\.[0-9]+)*$"


@contextmanager
def _errors():
    try:
        yield
    except (InvalidPayload, CsvError) as exc:
        raise HTTPException(422, str(exc))
    except service.AutolabelFailed as exc:
        raise HTTPException(exc.status, exc.message)


class AnnotationIn(BaseModel):
    study_instance_uid: str = Field(pattern=_UID, max_length=64)
    series_instance_uid: str | None = Field(default=None, pattern=_UID, max_length=64)
    sop_instance_uid: str | None = Field(default=None, pattern=_UID, max_length=64)
    kind: Kind
    payload: dict[str, Any]


class PayloadIn(BaseModel):
    payload: dict[str, Any]


@router.get("/annotations")
def list_annotations(study_uid: str | None = None, sop_uid: str | None = None, kind: Kind | None = None,
                     source: Source | None = None, include_superseded: bool = False,
                     ctx: ProjectContext = Depends(can_read)) -> list[dict]:
    rows = service.list_annotations(ctx.session, ctx.project.id, study_uid=study_uid, sop_uid=sop_uid,
                                    kind=kind, source=source, include_superseded=include_superseded)
    return [service.annotation_out(a) for a in rows]


@router.post("/annotations", status_code=201)
def create_annotation(body: AnnotationIn, request: Request, ctx: ProjectContext = Depends(can_label)) -> dict:
    with _errors():
        a = service.create_annotation(
            ctx.session, project_id=ctx.project.id, actor=ctx.user.username, source_ip=client_ip(request),
            study_uid=body.study_instance_uid, series_uid=body.series_instance_uid, sop_uid=body.sop_instance_uid,
            kind=body.kind, payload=body.payload)
    return service.annotation_out(a)


@router.get("/annotations/{annotation_id}")
def get_annotation(annotation_id: int, ctx: ProjectContext = Depends(can_read)) -> dict:
    return service.annotation_out(service.get_annotation(ctx.session, ctx.project.id, annotation_id))


@router.put("/annotations/{annotation_id}")
def update_annotation(annotation_id: int, body: PayloadIn, request: Request,
                      ctx: ProjectContext = Depends(can_label)) -> dict:
    with _errors():
        a = service.update_annotation(ctx.session, project_id=ctx.project.id, annotation_id=annotation_id,
                                      actor=ctx.user.username, source_ip=client_ip(request), payload=body.payload)
    return service.annotation_out(a)


@router.delete("/annotations/{annotation_id}", status_code=204)
def delete_annotation(annotation_id: int, request: Request, ctx: ProjectContext = Depends(can_label)) -> Response:
    service.delete_annotation(ctx.session, project_id=ctx.project.id, annotation_id=annotation_id,
                              actor=ctx.user.username, source_ip=client_ip(request))
    return Response(status_code=204)


class RatingIn(BaseModel):
    rating: StrictInt | None = Field(ge=1, le=5)


@router.put("/annotations/{annotation_id}/rating")
def rate_annotation(annotation_id: int, body: RatingIn, request: Request,
                    ctx: ProjectContext = Depends(can_label)) -> dict:
    a = service.rate_annotation(ctx.session, project_id=ctx.project.id, annotation_id=annotation_id,
                                actor=ctx.user.username, source_ip=client_ip(request), rating=body.rating)
    return service.annotation_out(a)


@router.get("/summary")
def summary(ctx: ProjectContext = Depends(can_read)) -> dict:
    return service.summary(ctx.session, ctx.project.id)


@router.post("/classification-csv", status_code=201)
def classification_csv(request: Request, file: UploadFile = File(...), key: str = Form(...),
                       key_column: str | None = Form(None), label_column: str | None = Form(None),
                       dataset_id: int | None = Form(None), dataset_name: str | None = Form(None),
                       ctx: ProjectContext = Depends(can_label)) -> dict:
    """以 CSV 診斷結果，依病歷號（patient_id）或影像編號（accession_number）自動做研究層級的分類標註。
    dataset_id：加入既有的分類標註資料集；dataset_name：建立新資料集；都不給：回預設分類資料集。"""
    data = file.file.read()
    scanning.ensure_clean(request, file.filename or "diagnosis.csv", data)
    with _errors():
        return service.classify_from_csv(
            ctx.session, project_id=ctx.project.id, actor=ctx.user.username, source_ip=client_ip(request),
            filename=file.filename or "", data=data, key=key,
            key_column=key_column or None, label_column=label_column or None,
            dataset_id=dataset_id, dataset_name=dataset_name or None)


class FhirClassifyIn(BaseModel):
    resource_types: list[Literal["Condition", "DiagnosticReport"]] | None = None
    dataset_id: int | None = None
    dataset_name: str | None = Field(default=None, max_length=128)


@router.post("/classification-fhir", status_code=201)
def classification_fhir(body: FhirClassifyIn, request: Request, ctx: ProjectContext = Depends(can_label),
                        fhir: FhirClient = Depends(get_fhir)) -> dict:
    """從平台整合的 FHIR Server（租戶＝專案）依病歷號取得診斷（Condition／DiagnosticReport），
    做研究層級的分類標註（source=fhir）。dataset_id／dataset_name 同 classification-csv。"""
    with _errors():
        try:
            return service.classify_from_fhir(
                ctx.session, fhir, project_id=ctx.project.id, actor=ctx.user.username,
                source_ip=client_ip(request), resource_types=body.resource_types, dataset_id=body.dataset_id,
                dataset_name=(body.dataset_name or "").strip() or None)
        except FhirUnavailable as exc:
            ctx.session.rollback()
            raise HTTPException(503, f"FHIR Server 目前無法連線：{exc.message}")
        except FhirError as exc:
            ctx.session.rollback()
            raise HTTPException(502, f"FHIR Server 回報錯誤：{exc.message}")


MAX_SEG_BYTES = 512 * 1024 * 1024       # 一次匯入的 SEG 檔總大小上限


@router.post("/import/dicom-seg", status_code=201)
def import_dicom_seg(request: Request, files: list[UploadFile] = File(...), mapping: str | None = Form(None),
                     only_mapped: bool = Form(False), ctx: ProjectContext = Depends(can_label)) -> dict:
    """匯入 DICOM-SEG（一或多個檔）為分割標註（source=dicom_seg，已確認）：依 frame 參照的影像 SOP UID
    對到本專案（檢查編號（Accession）清單內）的影像，同一張影像的 segment 合併成一筆。
    mapping：類別對照「Mass=tumor, Liver=liver」；only_mapped=true 只匯入有對照的類別。重匯不重複建立。"""
    blobs: list[tuple[str, bytes]] = []
    total = 0
    for f in files:
        data = f.file.read()
        total += len(data)
        if total > MAX_SEG_BYTES:
            raise HTTPException(413, f"一次匯入的檔案超過 {MAX_SEG_BYTES // 1024 // 1024} MB，請分批匯入")
        name = f.filename or "seg.dcm"
        scanning.ensure_clean(request, name, data)
        blobs.append((name, data))
    with _errors():
        return seg_import.import_dicom_seg(
            ctx.session, project_id=ctx.project.id, actor=ctx.user.username, source_ip=client_ip(request),
            files=blobs, mapping=seg_import.parse_mapping(mapping), only_mapped=only_mapped)


@router.post("/annotations/{annotation_id}/confirm")
def confirm_annotation(annotation_id: int, request: Request, ctx: ProjectContext = Depends(can_label)) -> dict:
    a = service.confirm_annotation(ctx.session, project_id=ctx.project.id, annotation_id=annotation_id,
                                   actor=ctx.user.username, source_ip=client_ip(request))
    return service.annotation_out(a)


# ---------- 標註資料集 ----------

Task = Literal["classification", "detection", "segmentation"]
can_version = require_project_permission(Permission.LABELING, Permission.TRAINING)


class DatasetIn(BaseModel):
    name: str = Field(min_length=1, max_length=128)
    task: Task
    scope_id: int | None = None
    classes: list[str] | None = None


def _can_manage_datasets(ctx: ProjectContext) -> bool:
    """可刪除別人建立的標註資料集：Admin、這個專案的計畫主持人（另須有標註權限才進得了刪除 API）。"""
    if ctx.user.account_type == AccountType.ADMIN:
        return True
    role = ctx.session.scalar(select(Membership.role).where(Membership.user_id == ctx.user.id,
                                                            Membership.project_id == ctx.project.id))
    return role == Role.PRINCIPAL_INVESTIGATOR.value


def _with_delete_info(ctx: ProjectContext, ds, out: dict) -> dict:
    """畫面依這兩欄顯示「刪除」：can_delete＝有標註權限且是建立者或可管理；used_by_runs＝用過的訓練編號（有就不能刪）。"""
    labeling = Permission.LABELING in effective_permissions(ctx.session, ctx.user, ctx.project.id)
    return out | {"can_delete": labeling and label_datasets.can_delete(ds, actor=ctx.user.username,
                                                                      can_manage=_can_manage_datasets(ctx)),
                  "used_by_runs": [r for r, _ in label_datasets.training_runs_using(ctx.session, ds)]}


@router.get("/datasets")
def list_datasets(ctx: ProjectContext = Depends(can_read)) -> list[dict]:
    label_datasets.ensure_defaults(ctx.session, ctx.project.id, ctx.user.username)
    return [_with_delete_info(ctx, ds, label_datasets.dataset_out(ctx.session, ds))
            for ds in label_datasets.list_datasets(ctx.session, ctx.project.id)]


@router.post("/datasets", status_code=201)
def create_dataset(body: DatasetIn, request: Request, ctx: ProjectContext = Depends(can_label)) -> dict:
    with _errors():
        ds = label_datasets.create_dataset(ctx.session, project_id=ctx.project.id, actor=ctx.user.username,
                                           source_ip=client_ip(request), name=body.name, task=body.task,
                                           scope_id=body.scope_id, classes=body.classes)
    return label_datasets.dataset_out(ctx.session, ds)


@router.get("/datasets/{dataset_id}")
def get_dataset(dataset_id: int, ctx: ProjectContext = Depends(can_read)) -> dict:
    return label_datasets.dataset_out(ctx.session, label_datasets.get_dataset(ctx.session, ctx.project.id, dataset_id))


@router.put("/datasets/{dataset_id}")
def update_dataset(dataset_id: int, body: dict[str, Any], request: Request,
                   ctx: ProjectContext = Depends(can_label)) -> dict:
    """可改 name、scope_id、classes（只改有給的欄位；scope_id 給 null＝不限範圍）。任務不可改。"""
    current = label_datasets.get_dataset(ctx.session, ctx.project.id, dataset_id)
    if "task" in body and body["task"] != current.task:
        raise HTTPException(422, "標註資料集的任務不可修改")
    fields = {k: body[k] for k in ("name", "scope_id", "classes") if k in body}
    with _errors():
        ds = label_datasets.update_dataset(ctx.session, project_id=ctx.project.id, dataset_id=dataset_id,
                                           actor=ctx.user.username, source_ip=client_ip(request), **fields)
    return label_datasets.dataset_out(ctx.session, ds)


@router.delete("/datasets/{dataset_id}", status_code=204)
def delete_dataset(dataset_id: int, request: Request, ctx: ProjectContext = Depends(can_label)) -> Response:
    try:
        label_datasets.delete_dataset(ctx.session, project_id=ctx.project.id, dataset_id=dataset_id,
                                      actor=ctx.user.username, source_ip=client_ip(request),
                                      can_manage=_can_manage_datasets(ctx))
    except label_datasets.DeleteForbidden as exc:
        raise HTTPException(403, {"code": "forbidden", "message": str(exc)})
    return Response(status_code=204)


@router.get("/datasets/{dataset_id}/items")
def dataset_items(dataset_id: int, offset: int = Query(0, ge=0), limit: int = Query(50, ge=1, le=500),
                  ctx: ProjectContext = Depends(can_read)) -> dict:
    ds = label_datasets.get_dataset(ctx.session, ctx.project.id, dataset_id)
    return label_datasets.items(ctx.session, ds, offset=offset, limit=limit)


@router.get("/datasets/{dataset_id}/studies")
def dataset_studies(dataset_id: int, ctx: ProjectContext = Depends(can_read)) -> list[dict]:
    """資料集內的研究（依影像編號排序）。研究範圍已受專案與資料範圍限制（members）。"""
    ds = label_datasets.get_dataset(ctx.session, ctx.project.id, dataset_id)
    return label_datasets.study_list(ctx.session, ds)


@router.get("/datasets/{dataset_id}/versions")
def dataset_versions(dataset_id: int, ctx: ProjectContext = Depends(can_read)) -> list[dict]:
    ds = label_datasets.get_dataset(ctx.session, ctx.project.id, dataset_id)
    return [label_datasets.version_out(v) for v in label_datasets.list_versions(ctx.session, ds)]


@router.post("/datasets/{dataset_id}/versions")
def create_version(dataset_id: int, request: Request, response: Response,
                   ctx: ProjectContext = Depends(can_version)) -> dict:
    """內容與最新版相同就回最新版（created: false），不同就建新版（created: true，201）。"""
    ds = label_datasets.get_dataset(ctx.session, ctx.project.id, dataset_id)
    with _errors():
        version, created = label_datasets.ensure_version(ctx.session, ds, actor=ctx.user.username,
                                                         source_ip=client_ip(request))
    response.status_code = 201 if created else 200
    return label_datasets.version_out(version) | {"created": created}


# ---------- 自動影像標注 ----------

def get_autolabel(request: Request) -> AutolabelClient:
    client = getattr(request.app.state, "autolabel", None)
    if client is None:
        client = autolabel_from_env(os.environ)
        if client is None:
            raise HTTPException(503, "自動影像標注服務尚未設定（AUTOLABEL_URL）")
        request.app.state.autolabel = client
    return client


class AutolabelIn(BaseModel):
    model: str = Field(min_length=1, max_length=128, pattern=r"^[A-Za-z0-9_.-]+$")
    study_instance_uid: str = Field(pattern=_UID, max_length=64)
    sop_instance_uid: str = Field(pattern=_UID, max_length=64)
    # 同影像同模型已有未修改的草稿時：True＝標成已取代（預設），False＝保留舊草稿另存一筆
    replace: bool = True


@router.get("/autolabel/models")
def autolabel_models(ctx: ProjectContext = Depends(can_read),
                     client: AutolabelClient = Depends(get_autolabel)) -> list[dict]:
    with _errors():
        return service.autolabel_models(client)


@router.post("/autolabel", status_code=201)
def submit_autolabel(body: AutolabelIn, request: Request, ctx: ProjectContext = Depends(can_label),
                     client: AutolabelClient = Depends(get_autolabel)) -> dict:
    with _errors():
        run, annotation = service.submit_autolabel(
            ctx.session, client, project_id=ctx.project.id, actor=ctx.user.username, source_ip=client_ip(request),
            model=body.model, study_uid=body.study_instance_uid, sop_uid=body.sop_instance_uid, replace=body.replace)
    return {"run": service.runs_out(ctx.session, [run])[0], "annotation": service.annotation_out(annotation),
            "replaced_annotation_ids": getattr(annotation, "replaced_ids", [])}


@router.get("/autolabel/eligibility")
def autolabel_eligibility(model: str = Query(min_length=1, max_length=128, pattern=r"^[A-Za-z0-9_.-]+$"),
                          study_instance_uid: str = Query(pattern=_UID, max_length=64),
                          ctx: ProjectContext = Depends(can_read),
                          client: AutolabelClient = Depends(get_autolabel)) -> dict:
    """送出前檢查：這個研究的每個序列能不能送給這個模型（3D 模型要多切面的 CT 序列），不能時附說明。"""
    with _errors():
        return service.eligibility(ctx.session, client, project_id=ctx.project.id, model=model,
                                   study_uid=study_instance_uid)


@router.get("/autolabel/drafts")
def autolabel_drafts(sop_instance_uid: str = Query(pattern=_UID, max_length=64),
                     model: str = Query(min_length=1, max_length=128, pattern=r"^[A-Za-z0-9_.-]+$"),
                     ctx: ProjectContext = Depends(can_label)) -> list[dict]:
    """送出前提醒：這張影像已有的同模型、未修改的待確認草稿。權限與送出自動影像標注相同（Labeling）。"""
    rows = service.existing_drafts(ctx.session, ctx.project.id, sop_uid=sop_instance_uid, model=model)
    return [service.annotation_out(a) for a in rows]


@router.get("/autolabel/runs")
def autolabel_runs(ctx: ProjectContext = Depends(can_read)) -> list[dict]:
    return service.runs_out(ctx.session, service.list_runs(ctx.session, ctx.project.id))


class BatchItemIn(BaseModel):
    study_instance_uid: str = Field(pattern=_UID, max_length=64)
    sop_instance_uid: str = Field(pattern=_UID, max_length=64)
    label: str = Field(default="", max_length=128)


class AutolabelBatchIn(BaseModel):
    model: str = Field(min_length=1, max_length=128, pattern=r"^[A-Za-z0-9_.-]+$")
    items: list[BatchItemIn] = Field(min_length=1, max_length=autolabel_batch.MAX_ITEMS)
    replace: bool = True
    scope: str = Field(default="", max_length=500)


@router.post("/autolabel/batches", status_code=201)
def create_autolabel_batch(body: AutolabelBatchIn, request: Request, ctx: ProjectContext = Depends(can_label),
                           client: AutolabelClient = Depends(get_autolabel)) -> dict:
    """批次自動影像標注：檢查每張影像都在本專案、可存取後建立批次，立即回應；背景逐張處理。"""
    with _errors():
        b = autolabel_batch.create_batch(
            ctx.session, client, project_id=ctx.project.id, actor=ctx.user.username, source_ip=client_ip(request),
            model=body.model, items=[i.model_dump() for i in body.items], replace=body.replace, scope=body.scope)
    out = autolabel_batch.batch_out(b)
    autolabel_batch.kick(request.app.state)
    return out


@router.get("/autolabel/batches")
def list_autolabel_batches(ctx: ProjectContext = Depends(can_read)) -> list[dict]:
    return [autolabel_batch.batch_out(b) for b in autolabel_batch.list_batches(ctx.session, ctx.project.id)]


@router.get("/autolabel/batches/{batch_id}")
def get_autolabel_batch(batch_id: int, ctx: ProjectContext = Depends(can_read)) -> dict:
    b = autolabel_batch.get_batch(ctx.session, ctx.project.id, batch_id)
    return autolabel_batch.batch_out(b) | {"items": autolabel_batch.batch_items(ctx.session, b)}


@router.post("/autolabel/batches/{batch_id}/cancel")
def cancel_autolabel_batch(batch_id: int, request: Request, ctx: ProjectContext = Depends(can_label)) -> dict:
    """取消：送出的人、計畫主持人或管理者（都需有 Labeling 權限）。"""
    b = autolabel_batch.get_batch(ctx.session, ctx.project.id, batch_id)
    if not (_can_manage_datasets(ctx) or b.created_by == ctx.user.username):
        raise HTTPException(403, "只有送出的人、計畫主持人或管理者可以取消")
    b = autolabel_batch.cancel_batch(ctx.session, b, actor=ctx.user.username, source_ip=client_ip(request))
    return autolabel_batch.batch_out(b)


@router.post("/autolabel/batches/{batch_id}/confirm")
def confirm_autolabel_batch(batch_id: int, request: Request, ctx: ProjectContext = Depends(can_label)) -> dict:
    """這一批產生、仍待確認的標註一次確認（權限與單筆確認相同：Labeling）。"""
    b = autolabel_batch.get_batch(ctx.session, ctx.project.id, batch_id)
    ids = autolabel_batch.confirm_batch(ctx.session, b, actor=ctx.user.username, source_ip=client_ip(request))
    return {"confirmed": ids}


@router.post("/annotations/{annotation_id}/restore")
def restore_annotation(annotation_id: int, request: Request, ctx: ProjectContext = Depends(can_label)) -> dict:
    """已取代的草稿還原成待確認：PI、Admin，或當初執行這次自動影像標注的人（都需有 Labeling 權限）。"""
    a = service.get_annotation(ctx.session, ctx.project.id, annotation_id)
    if not (_can_manage_datasets(ctx) or a.created_by == ctx.user.username):
        raise HTTPException(403, "只有計畫主持人、管理者或當初執行的人可以還原")
    a, others = service.restore_annotation(ctx.session, project_id=ctx.project.id, annotation_id=annotation_id,
                                           actor=ctx.user.username, source_ip=client_ip(request))
    return service.annotation_out(a) | {"other_draft_ids": others}
