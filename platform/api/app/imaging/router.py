"""/api/projects/{project_id}/imaging/*：影像匯入、查詢、Accession 清單、PACS 查詢取像。"""
import json
from typing import Any

from fastapi import APIRouter, Depends, HTTPException, Query, Request, Response, UploadFile
from fastapi.concurrency import run_in_threadpool
from fastapi.responses import JSONResponse
from starlette.datastructures import UploadFile as StarletteUpload
from starlette.exceptions import HTTPException as StarletteHTTPException
from pydantic import BaseModel

from app import integration_tokens, scanning
from app.deps import ProjectContext, client_ip, require_project_permission
from app.imaging import deletion, dicomweb, preflight, reviews, scopes, service, viewer
from app.imaging.orthanc import OrthancClient
from app.permissions import AccountType, Permission

router = APIRouter(prefix="/api/projects/{project_id}/imaging", tags=["imaging"])

can_read = require_project_permission(Permission.PROJECT)
can_import = require_project_permission(Permission.LABELING)
# STOW-RS 另接受 Admin 建立、勾選「DICOMweb 存入影像」的整合用權杖（影像設備閘道器長期使用）
can_import_or_integration = integration_tokens.ingest_access(Permission.LABELING)


def get_orthanc(request: Request) -> OrthancClient:
    orthanc = getattr(request.app.state, "orthanc", None)
    if orthanc is None:
        raise HTTPException(503, "影像節點未設定")
    return orthanc


def _read_all(files: list[UploadFile], limit: int, request: Request) -> list[service.FileItem]:
    """同步端點在 threadpool 執行，不會卡住事件迴圈。超過單檔上限的檔案不讀進記憶體，只記成該檔失敗。"""
    items = []
    for f in files:
        data = f.file.read(limit + 1)
        blocked = None if len(data) > limit else scanning.blocked_reason(request, f.filename or "", data)
        items.append((f.filename or "", service.Oversize(limit) if len(data) > limit
                      else service.Rejected(blocked) if blocked else data))
    return items


# 每次上傳最多幾個檔案：網頁每批約 50 個；批次匯入程式預設 20 個。超過時回中文錯誤（Starlette 預設訊息是英文）
UPLOAD_MAX_FILES = 1000


async def _form_files(request: Request, max_files: int, what: str = "上傳") -> tuple[Any, list[StarletteUpload]]:
    try:
        form = await request.form(max_files=max_files, max_fields=max_files + 50)
    except StarletteHTTPException as exc:
        if exc.status_code == 400 and "Too many" in str(exc.detail):
            raise HTTPException(413, f"一次{what}最多 {max_files} 個檔案，請分批（網頁「從電腦上傳」會自動分批）")
        raise
    files = [v for v in form.getlist("files") if isinstance(v, StarletteUpload)]
    if not files:
        await form.close()
        raise HTTPException(422, "請選擇檔案")
    return form, files


@router.post("/dicom", status_code=201)
async def upload_dicom(request: Request, job_id: int | None = Query(None, description="網頁分批上傳：接在這筆匯入工作"),
                       ctx: ProjectContext = Depends(can_import),
                       orthanc: OrthancClient = Depends(get_orthanc)) -> dict:
    form, files = await _form_files(request, UPLOAD_MAX_FILES)
    try:
        def work() -> dict:
            items = _read_all(files, service.upload_limits(request.app.state)[0], request)
            job = service.import_dicom(ctx.session, orthanc, project_id=ctx.project.id, actor=ctx.user.username,
                                       files=items, source_ip=client_ip(request),
                                       client=request.headers.get(service.IMPORT_CLIENT_HEADER), job_id=job_id)
            return service.job_to_dict(job)
        return await run_in_threadpool(work)
    finally:
        await form.close()


@router.post("/files", status_code=201)
async def upload_files(request: Request, job_id: int | None = Query(None, description="網頁分批上傳：接在這筆匯入工作"),
                       ctx: ProjectContext = Depends(can_import)) -> dict:
    """NIfTI（.nii/.nii.gz）、ITK（.mha、.nrrd）、makesense（COCO .json）；存物件儲存並配對。"""
    form, files = await _form_files(request, UPLOAD_MAX_FILES)
    try:
        def work() -> dict:
            max_file, max_decompressed = service.upload_limits(request.app.state)
            items = _read_all(files, max_file, request)
            job = service.import_files(ctx.session, request.app.state.store, project_id=ctx.project.id,
                                       actor=ctx.user.username, files=items, source_ip=client_ip(request),
                                       max_decompressed=max_decompressed,
                                       client=request.headers.get(service.IMPORT_CLIENT_HEADER), job_id=job_id)
            return service.job_to_dict(job)
        return await run_in_threadpool(work)
    finally:
        await form.close()


@router.post("/import/preflight")
async def import_preflight(request: Request, ctx: ProjectContext = Depends(can_import)) -> dict:
    """上傳前預檢：每個 part 是一個檔案的開頭（一般 64 KB；回 need_more 的檔案網頁會再送最多 4 MB；檔名＝相對路徑）；可另帶 sizes（JSON 陣列，依序為原始大小）。
    只讀不存：回傳格式、病人／檢查／序列、是否已在專案、是否會送審，網頁據此顯示確認畫面。"""
    form, files = await _form_files(request, preflight.MAX_FILES, "預檢")
    try:
        sizes: list = []
        raw = form.get("sizes")
        if isinstance(raw, str) and raw:
            try:
                sizes = json.loads(raw)
            except ValueError:
                raise HTTPException(422, "sizes 需為 JSON 陣列")
            if not isinstance(sizes, list):
                raise HTTPException(422, "sizes 需為 JSON 陣列")

        def work() -> dict:
            items = []
            for i, f in enumerate(files):
                size = sizes[i] if i < len(sizes) and isinstance(sizes[i], int) else None
                items.append((f.filename or "", f.file.read(preflight.MAX_HEAD_BYTES), size))
            return preflight.preflight(ctx.session, ctx.project.id, items,
                                       orthanc=getattr(request.app.state, "orthanc", None))
        return await run_in_threadpool(work)
    finally:
        await form.close()


@router.get("/files")
def list_files(ctx: ProjectContext = Depends(can_read)) -> list[dict]:
    return service.list_files(ctx.session, ctx.project.id)


@router.get("/files/{file_id}/view")
def view_file(file_id: int, request: Request, ctx: ProjectContext = Depends(can_read)) -> dict:
    """「檢視」：NIfTI／ITK 回切面數與配對的標註；makesense 回每張影像對到的 DICOM 與方框。"""
    return viewer.view(ctx.session, request.app.state.store, ctx.project.id, file_id)


@router.get("/files/{file_id}/slices/{index}")
def file_slice(file_id: int, index: int, request: Request, label_id: int | None = None,
               ctx: ProjectContext = Depends(can_read)) -> dict:
    """NIfTI／ITK 影像第 index 張切面（從 0 起）的像素；帶 label_id 時一併回傳該標註同一切面的遮罩。"""
    return viewer.plane(ctx.session, request.app.state.store, ctx.project.id, file_id, index, label_id)


@router.get("/jobs")
def list_jobs(ctx: ProjectContext = Depends(can_read)) -> list[dict]:
    return [service.job_to_dict(j, with_files=False) for j in service.list_jobs(ctx.session, ctx.project.id)]


@router.get("/jobs/{job_id}")
def get_job(job_id: int, ctx: ProjectContext = Depends(can_read)) -> dict:
    return service.job_to_dict(service.get_job(ctx.session, ctx.project.id, job_id))


@router.get("/studies")
def list_studies(modality: str | None = None, patient_sex: str | None = None, study_description: str | None = None,
                 study_date: str | None = None, series_description: str | None = None,
                 study_date_from: str | None = None, study_date_to: str | None = None,
                 accession_number: str | None = None, patient_id: str | None = None, scope_id: int | None = None,
                 limit: int | None = Query(None, ge=1, le=500), offset: int = Query(0, ge=0),
                 ctx: ProjectContext = Depends(can_read)) -> list[dict] | dict:
    """不帶 limit：回完整陣列（既有行為）。帶 limit：分頁，回 {items, total, offset, limit}。
    scope_id：只列資料範圍內的研究，可再加其他條件（同時成立）。"""
    filters = dict(modality=modality, patient_sex=patient_sex, study_description=study_description,
                   study_date=study_date, series_description=series_description,
                   study_date_from=study_date_from, study_date_to=study_date_to,
                   accession_number=accession_number, patient_id=patient_id)
    if scope_id is not None:
        filters["scope_filters"] = scopes.get_scope(ctx.session, ctx.project.id, scope_id).filters or {}
    if limit is None:
        return service.studies_to_dicts(ctx.session, service.list_studies(ctx.session, ctx.project.id, **filters))
    total, page = service.page_studies(ctx.session, ctx.project.id, limit=limit, offset=offset, **filters)
    return {"items": service.studies_to_dicts(ctx.session, page), "total": total, "offset": offset, "limit": limit}


# ---------- 資料範圍（具名的篩選條件；寫入需 Labeling） ----------

class ScopeIn(BaseModel):
    name: str
    filters: dict[str, Any] = {}


class ScopePatch(BaseModel):
    name: str | None = None
    filters: dict[str, Any] | None = None


@router.get("/scopes")
def list_scopes(ctx: ProjectContext = Depends(can_read)) -> list[dict]:
    return [scopes.scope_out(ctx.session, s) for s in scopes.list_scopes(ctx.session, ctx.project.id)]


@router.post("/scopes", status_code=201)
def create_scope(body: ScopeIn, request: Request, ctx: ProjectContext = Depends(can_import)) -> dict:
    scope = scopes.create_scope(ctx.session, project_id=ctx.project.id, actor=ctx.user.username,
                                source_ip=client_ip(request), name=body.name, filters=body.filters)
    return scopes.scope_out(ctx.session, scope)


@router.get("/scopes/{scope_id}")
def get_scope(scope_id: int, ctx: ProjectContext = Depends(can_read)) -> dict:
    return scopes.scope_out(ctx.session, scopes.get_scope(ctx.session, ctx.project.id, scope_id))


@router.put("/scopes/{scope_id}")
def update_scope(scope_id: int, body: ScopePatch, request: Request, ctx: ProjectContext = Depends(can_import)) -> dict:
    scope = scopes.update_scope(ctx.session, project_id=ctx.project.id, scope_id=scope_id, actor=ctx.user.username,
                                source_ip=client_ip(request), name=body.name, filters=body.filters)
    return scopes.scope_out(ctx.session, scope)


@router.delete("/scopes/{scope_id}", status_code=204)
def delete_scope(scope_id: int, request: Request, ctx: ProjectContext = Depends(can_import)) -> Response:
    scopes.delete_scope(ctx.session, project_id=ctx.project.id, scope_id=scope_id, actor=ctx.user.username,
                        source_ip=client_ip(request))
    return Response(status_code=204)


class AllowlistBody(BaseModel):
    accession_numbers: list[str]


class RetrieveBody(BaseModel):
    study_instance_uid: str


@router.get("/accession-allowlist")
def get_allowlist(ctx: ProjectContext = Depends(can_read)) -> dict:
    return {"accession_numbers": sorted(service.allowlist(ctx.session, ctx.project.id))}


@router.put("/accession-allowlist")
def put_allowlist(body: AllowlistBody, request: Request, ctx: ProjectContext = Depends(can_read)) -> dict:
    if ctx.user.account_type != AccountType.ADMIN:
        raise HTTPException(403, "需要 Admin 權限才能設定檢查編號（Accession）清單")
    accessions = service.set_allowlist(ctx.session, project_id=ctx.project.id, actor=ctx.user.username,
                                       accessions=body.accession_numbers, source_ip=client_ip(request))
    return {"accession_numbers": accessions}


@router.post("/accession-allowlist/impact")
def allowlist_impact(body: AllowlistBody, ctx: ProjectContext = Depends(can_read)) -> dict:
    """儲存清單前的影響預覽（不改任何資料）：哪些既有影像會被隱藏並送審、哪些審核中會直接放行。"""
    if ctx.user.account_type != AccountType.ADMIN:
        raise HTTPException(403, "需要 Admin 權限才能設定檢查編號（Accession）清單")
    return reviews.allowlist_impact(ctx.session, project_id=ctx.project.id,
                                    current=set(service.allowlist(ctx.session, ctx.project.id)),
                                    wanted=set(body.accession_numbers))


# ---------- Accession 審核（清單外的研究：計畫主持人或 Admin 通過／駁回） ----------

class RejectBody(BaseModel):
    note: str = ""


@router.get("/accession-reviews")
def list_accession_reviews(status: str | None = None, ctx: ProjectContext = Depends(can_read)) -> dict:
    """計畫主持人與 Admin 看全部；其他成員只看自己送審的（狀態與原因，不含影像）。"""
    return reviews.list_reviews(ctx.session, project_id=ctx.project.id, user=ctx.user, status=status)


@router.post("/accession-reviews/{review_id}/approve")
def approve_accession_review(review_id: int, request: Request, ctx: ProjectContext = Depends(can_read)) -> dict:
    return reviews.approve(ctx.session, project_id=ctx.project.id, review_id=review_id, user=ctx.user,
                           source_ip=client_ip(request))


@router.post("/accession-reviews/{review_id}/reject")
def reject_accession_review(review_id: int, body: RejectBody, request: Request,
                            ctx: ProjectContext = Depends(can_read)) -> dict:
    return reviews.reject(ctx.session, getattr(request.app.state, "orthanc", None), project_id=ctx.project.id,
                          review_id=review_id, user=ctx.user, note=body.note, source_ip=client_ip(request))


@router.post("/pacs/query")
def pacs_query(query: dict[str, str], ctx: ProjectContext = Depends(can_import),
               orthanc: OrthancClient = Depends(get_orthanc)) -> list[dict]:
    return service.pacs_query(ctx.session, orthanc, project_id=ctx.project.id, query=query)


@router.post("/pacs/retrieve", status_code=201)
def pacs_retrieve(body: RetrieveBody, request: Request, ctx: ProjectContext = Depends(can_import),
                  orthanc: OrthancClient = Depends(get_orthanc)) -> dict:
    job = service.pacs_retrieve(ctx.session, orthanc, project_id=ctx.project.id, actor=ctx.user.username,
                                study_uid=body.study_instance_uid, source_ip=client_ip(request))
    return service.job_to_dict(job)


# ---------- 刪除已匯入的影像（研究／序列／單張）與檔案；規則見 deletion.py ----------

class DeleteTarget(BaseModel):
    study_instance_uid: str
    series_instance_uid: str | None = None
    sop_instance_uids: list[str] | None = None     # 指定單張；不給＝整個序列（有 series）或整個研究
    acknowledge: bool = False                      # 已看過引用（標註、資料集、訓練）並確認刪除


def _target(body: DeleteTarget) -> dict:
    return dict(study_uid=body.study_instance_uid, series_uid=body.series_instance_uid,
                sop_uids=body.sop_instance_uids)


@router.post("/delete/impact")
def delete_impact(body: DeleteTarget, request: Request, ctx: ProjectContext = Depends(can_import)) -> dict:
    """刪除前的影響範圍（不改任何資料）：會刪幾個研究／序列／影像、引用到的標註、標註資料集、訓練。"""
    sel = deletion.select_target(ctx.session, ctx.project.id, ctx.user, **_target(body))
    return deletion.impact(ctx.session, getattr(request.app.state, "store", None), ctx.project.id, sel)


@router.post("/delete")
def delete_imaging(body: DeleteTarget, request: Request, ctx: ProjectContext = Depends(can_import)) -> dict:
    """刪除影像。有引用時沒帶 acknowledge=true 回 409（detail.impact 是影響範圍）；訓練準備資料中也回 409。"""
    return deletion.delete_imaging(ctx.session, getattr(request.app.state, "orthanc", None),
                                   getattr(request.app.state, "store", None), project_id=ctx.project.id,
                                   user=ctx.user, acknowledge=body.acknowledge, source_ip=client_ip(request),
                                   **_target(body))


@router.get("/studies/{study_uid}/series/{series_uid}/instances")
def list_series_instances(study_uid: str, series_uid: str, offset: int = Query(0, ge=0),
                          limit: int = Query(100, ge=1, le=500), ctx: ProjectContext = Depends(can_import)) -> dict:
    """序列裡的影像清單（刪除單張用，需上傳權限）。"""
    return deletion.list_instances(ctx.session, ctx.project.id, ctx.user, study_uid=study_uid, series_uid=series_uid,
                                   offset=offset, limit=limit)


@router.delete("/files/{file_id}")
def delete_file(file_id: int, request: Request, ctx: ProjectContext = Depends(can_import)) -> dict:
    return deletion.delete_file(ctx.session, request.app.state.store, project_id=ctx.project.id, user=ctx.user,
                                file_id=file_id, source_ip=client_ip(request))


@router.get("/studies/{study_uid}")
def get_study(study_uid: str, ctx: ProjectContext = Depends(can_read)) -> dict:
    study = service.find_accessible_study(ctx.session, ctx.project.id, study_uid)
    if study is None:
        raise HTTPException(404, "找不到研究，或不在本專案的檢查編號（Accession）清單內")
    return service.studies_to_dicts(ctx.session, [study])[0]


# ---------- DICOMweb：研究查詢（QIDO-RS）與存入（STOW-RS）；Gateway 由 /dicomweb/projects/{id}/studies 轉來 ----------

def _dicomweb_root(request: Request, project_id: int) -> str:
    """用戶端看到的 DICOMweb 位址（Gateway 帶 X-Forwarded-Proto／Host）。"""
    proto = request.headers.get("x-forwarded-proto") or request.url.scheme
    host = request.headers.get("x-forwarded-host") or request.headers.get("host") or request.url.netloc
    return f"{proto}://{host}/dicomweb/projects/{project_id}"


def _dicom_error(status: int, message: str) -> JSONResponse:
    return JSONResponse(status_code=status, content={"detail": message})


@router.get("/dicomweb/studies")
def qido_studies(request: Request, ctx: ProjectContext = Depends(can_read)) -> Response:
    """QIDO-RS 研究查詢：只在本專案的影像裡找。"""
    try:
        query, limit, offset = dicomweb.parse_query(list(request.query_params.multi_items()))
        studies = dicomweb.search(ctx.session, ctx.project.id, query, limit=limit, offset=offset)
    except dicomweb.QidoError as exc:
        return _dicom_error(400, str(exc))
    body = dicomweb.study_json(ctx.session, studies, root=_dicomweb_root(request, ctx.project.id),
                               node=getattr(request.app.state, "orthanc", None))
    return JSONResponse(body, media_type=dicomweb.DICOM_JSON)


def _stow(request: Request, ctx: ProjectContext, orthanc: OrthancClient, content_type: str, body: bytes) -> Response:
    try:
        parts = dicomweb.split_multipart(content_type, body)
    except dicomweb.StowError as exc:
        return _dicom_error(exc.status, str(exc))
    limit = service.upload_limits(request.app.state)[0]
    items: list[service.FileItem] = []
    for i, (ctype, data) in enumerate(parts, start=1):
        name = f"stow/{i}.dcm"
        if ctype != "application/dicom":
            items.append((name, service.Rejected(f"分段的 Content-Type {ctype} 不是 application/dicom")))
        elif len(data) > limit:
            items.append((name, service.Oversize(limit)))
        else:
            blocked = scanning.blocked_reason(request, name, data)
            items.append((name, service.Rejected(blocked) if blocked else data))
    job = service.import_dicom(ctx.session, orthanc, project_id=ctx.project.id, actor=ctx.user.username,
                               files=items, source_ip=client_ip(request), kind="stow")
    status, payload = dicomweb.stow_response(items, job, root=_dicomweb_root(request, ctx.project.id))
    return JSONResponse(payload, status_code=status, media_type=dicomweb.DICOM_JSON)


@router.post("/dicomweb/studies")
async def stow_studies(request: Request, ctx: ProjectContext = Depends(can_import_or_integration),
                       orthanc: OrthancClient = Depends(get_orthanc)) -> Response:
    """STOW-RS：存入影像並登記到本專案（需要上傳影像的權限，與網頁「匯入資料」相同）。"""
    max_body = service.upload_limits(request.app.state)[1]   # 整批上限沿用解壓後上限（IMAGING_MAX_DECOMPRESSED_MB）
    declared = request.headers.get("content-length")
    if declared and declared.isdigit() and int(declared) > max_body:
        return _dicom_error(413, f"單次 STOW-RS 不可超過 {max_body / 1024 / 1024:g} MB")
    body = bytearray()
    async for chunk in request.stream():
        body += chunk
        if len(body) > max_body:
            return _dicom_error(413, f"單次 STOW-RS 不可超過 {max_body / 1024 / 1024:g} MB")
    return await run_in_threadpool(_stow, request, ctx, orthanc, request.headers.get("content-type", ""),
                                   bytes(body))
