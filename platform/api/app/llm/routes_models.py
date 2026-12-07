from fastapi import APIRouter, Depends, Request, Response
from pydantic import BaseModel, ConfigDict, Field
from sqlalchemy.orm import Session

from app.deps import ProjectContext, client_ip, get_session, require_admin
from app.llm import defaults, external, registry, resources
from app.scheduling.router import optional_backend
from app.scheduling.service import gpu_products
from app.llm.http import coding, errors, is_admin
from app.llm.services import LlmServices, get_services
from app.models import User
from app.llm.util import iso

router = APIRouter()
_SHA = r"^[0-9a-fA-F]{64}$"


class WhitelistIn(BaseModel):
    model_config = ConfigDict(extra="forbid")
    name: str = Field(min_length=1, max_length=128, pattern=r"^[A-Za-z0-9][A-Za-z0-9._-]*$")
    source: str = Field(min_length=1, max_length=128)
    repo: str = Field(min_length=1, max_length=256)
    revision: str = Field(min_length=7, max_length=64, pattern=r"^[0-9a-fA-F]+$")
    sha256: str = Field(pattern=_SHA)
    license: str = Field(default="", max_length=64)
    requires_token: bool = False
    has_remote_code: bool = False
    note: str = Field(default="", max_length=512)
    files: list[str] = Field(default_factory=list, max_length=50)   # 只取這些檔案（glob）；空＝整個 repo


class InspectIn(BaseModel):
    source: str = ""        # 空＝平台設定的來源
    repo: str
    revision: str = ""      # 空＝目前最新的 commit
    token: str | None = None
    files: list[str] = Field(default_factory=list, max_length=50)


class DownloadIn(BaseModel):
    model_config = ConfigDict(extra="forbid")
    name: str | None = None
    source: str | None = None
    repo: str | None = None


class ExecuteIn(BaseModel):
    token: str | None = Field(default=None, max_length=512)


class ProposalIn(BaseModel):
    """Token 不設長度等驗證：驗證失敗的 422 會把輸入值原樣帶回，Token 不能回顯；長度由 registry 檢查。"""
    model_config = ConfigDict(extra="forbid")
    repo: str = Field(min_length=1, max_length=256)
    token: str | None = None
    files: list[str] = Field(default_factory=list, max_length=50)
    note: str = Field(default="", max_length=512)


class ReviewIn(BaseModel):
    reason: str = Field(default="", max_length=512)


class LoadConfigIn(BaseModel):
    model_config = ConfigDict(extra="forbid")
    quantization: str
    cpu: int = Field(ge=1, le=256)
    memory_gb: int = Field(ge=1, le=2048)
    gpu_type: str
    gpu_count: int = Field(ge=0, le=16)


class ExternalIn(BaseModel):
    """欄位都有預設值、API Key 不設驗證：缺欄位的 422 會把整個輸入原樣帶回（含 API Key）；
    必填與長度由 external 檢查，錯誤訊息不含 API Key。"""
    model_config = ConfigDict(extra="forbid")
    name: str = ""
    base_url: str = ""
    remote_model: str = ""
    api_key: str | None = None
    enabled: bool = False
    note: str = Field(default="", max_length=512)


class ExternalPatch(BaseModel):
    model_config = ConfigDict(extra="forbid")
    base_url: str | None = None
    remote_model: str | None = None
    api_key: str | None = None            # 有填才換新的
    clear_api_key: bool = False
    enabled: bool | None = None
    note: str | None = Field(default=None, max_length=512)


# ---------------------------------------------------------------- Admin

class DefaultModelIn(BaseModel):
    model_config = ConfigDict(extra="forbid")
    model: str = Field(min_length=1, max_length=256)


@router.get("/api/admin/llm/default-model")
def get_default_model(admin: User = Depends(require_admin), session: Session = Depends(get_session),
                      services: LlmServices = Depends(get_services)) -> dict:
    with errors():
        return defaults.describe(session, services)


@router.put("/api/admin/llm/default-model")
def put_default_model(body: DefaultModelIn, request: Request, admin: User = Depends(require_admin),
                      session: Session = Depends(get_session), services: LlmServices = Depends(get_services)) -> dict:
    with errors():
        return defaults.set_default(session, services, actor=admin.username, source_ip=client_ip(request),
                                    model=body.model)


@router.delete("/api/admin/llm/default-model")
def delete_default_model(request: Request, admin: User = Depends(require_admin),
                         session: Session = Depends(get_session), services: LlmServices = Depends(get_services)) -> dict:
    with errors():
        return defaults.clear_default(session, services, actor=admin.username, source_ip=client_ip(request))


@router.get("/api/admin/llm/external-models")
def admin_external(admin: User = Depends(require_admin), session: Session = Depends(get_session)) -> list[dict]:
    return [external.external_out(m) for m in external.list_external(session)]


@router.post("/api/admin/llm/external-models", status_code=201)
def create_external(body: ExternalIn, request: Request, admin: User = Depends(require_admin),
                    session: Session = Depends(get_session), services: LlmServices = Depends(get_services)) -> dict:
    with errors():
        m = external.create_external(session, services, actor=admin.username, source_ip=client_ip(request),
                                     **body.model_dump())
    return external.external_out(m)


@router.patch("/api/admin/llm/external-models/{name}")
def update_external(name: str, body: ExternalPatch, request: Request, admin: User = Depends(require_admin),
                    session: Session = Depends(get_session), services: LlmServices = Depends(get_services)) -> dict:
    with errors():
        m = external.update_external(session, services, actor=admin.username, source_ip=client_ip(request),
                                     name=name, changes=body.model_dump())
    return external.external_out(m)


@router.delete("/api/admin/llm/external-models/{name}", status_code=204)
def delete_external(name: str, request: Request, admin: User = Depends(require_admin),
                    session: Session = Depends(get_session)) -> Response:
    with errors():
        external.delete_external(session, actor=admin.username, source_ip=client_ip(request), name=name)
    return Response(status_code=204)


@router.post("/api/admin/llm/external-models/{name}/test")
def test_external(name: str, request: Request, admin: User = Depends(require_admin),
                  session: Session = Depends(get_session), services: LlmServices = Depends(get_services)) -> dict:
    with errors():
        return external.test_connection(session, services, actor=admin.username, source_ip=client_ip(request),
                                        name=name)


@router.get("/api/admin/llm/whitelist")
def list_whitelist(admin: User = Depends(require_admin), session: Session = Depends(get_session)) -> list[dict]:
    return registry.list_catalog(session)


@router.post("/api/admin/llm/whitelist", status_code=201)
def add_whitelist(body: WhitelistIn, request: Request, admin: User = Depends(require_admin),
                  session: Session = Depends(get_session)) -> dict:
    with errors():
        entry = registry.add_whitelist(session, actor=admin.username, source_ip=client_ip(request),
                                       **body.model_dump())
    return registry.whitelist_out(entry)


@router.delete("/api/admin/llm/whitelist/{name}", status_code=204)
def remove_whitelist(name: str, request: Request, admin: User = Depends(require_admin),
                     session: Session = Depends(get_session)) -> Response:
    with errors():
        registry.remove_whitelist(session, actor=admin.username, source_ip=client_ip(request), name=name)
    return Response(status_code=204)


@router.post("/api/admin/llm/whitelist/inspect")
def inspect(body: InspectIn, admin: User = Depends(require_admin),
            services: LlmServices = Depends(get_services)) -> dict:
    with errors():
        return registry.inspect_source(services.sources, **body.model_dump())


@router.get("/api/admin/llm/downloads")
def admin_downloads(admin: User = Depends(require_admin), session: Session = Depends(get_session)) -> list[dict]:
    return [registry.download_out(d) for d in registry.list_downloads(session)]


@router.post("/api/admin/llm/downloads/{download_id}/approve")
def approve(download_id: int, request: Request, body: ReviewIn | None = None, admin: User = Depends(require_admin),
            session: Session = Depends(get_session)) -> dict:
    with errors():
        d = registry.review_download(session, actor=admin.username, source_ip=client_ip(request),
                                     download_id=download_id, approve=True, reason=body.reason if body else "")
    return registry.download_out(d)


@router.post("/api/admin/llm/downloads/{download_id}/reject")
def reject(download_id: int, request: Request, body: ReviewIn | None = None, admin: User = Depends(require_admin),
           session: Session = Depends(get_session)) -> dict:
    with errors():
        d = registry.review_download(session, actor=admin.username, source_ip=client_ip(request),
                                     download_id=download_id, approve=False, reason=body.reason if body else "")
    return registry.download_out(d)


@router.get("/api/admin/llm/proposals")
def admin_proposals(admin: User = Depends(require_admin), session: Session = Depends(get_session)) -> list[dict]:
    return [registry.proposal_out(p) for p in registry.list_proposals(session)]


@router.post("/api/admin/llm/proposals/{proposal_id}/approve")
def approve_proposal(proposal_id: int, request: Request, body: ReviewIn | None = None,
                     admin: User = Depends(require_admin), session: Session = Depends(get_session)) -> dict:
    with errors():
        p = registry.review_proposal(session, actor=admin.username, source_ip=client_ip(request),
                                     proposal_id=proposal_id, approve=True, reason=body.reason if body else "")
    return registry.proposal_out(p)


@router.post("/api/admin/llm/proposals/{proposal_id}/reject")
def reject_proposal(proposal_id: int, request: Request, body: ReviewIn | None = None,
                    admin: User = Depends(require_admin), session: Session = Depends(get_session)) -> dict:
    with errors():
        p = registry.review_proposal(session, actor=admin.username, source_ip=client_ip(request),
                                     proposal_id=proposal_id, approve=False, reason=body.reason if body else "")
    return registry.proposal_out(p)


@router.post("/api/admin/llm/models/{name}/remote-code-approval", status_code=201)
def approve_remote_code(name: str, request: Request, admin: User = Depends(require_admin),
                        session: Session = Depends(get_session)) -> dict:
    with errors():
        a = registry.approve_remote_code(session, actor=admin.username, source_ip=client_ip(request), name=name)
    return {"name": a.name, "commit": a.commit, "approved_by": a.approved_by, "approved_at": iso(a.approved_at)}


@router.delete("/api/admin/llm/models/{name}/remote-code-approval", status_code=204)
def revoke_remote_code(name: str, request: Request, admin: User = Depends(require_admin),
                       session: Session = Depends(get_session)) -> Response:
    with errors():
        registry.revoke_remote_code(session, actor=admin.username, source_ip=client_ip(request), name=name)
    return Response(status_code=204)


# ---------------------------------------------------------------- 專案範圍（coding）

P = "/api/projects/{project_id}/llm/models"


@router.get(P + "/catalog")
def catalog(ctx: ProjectContext = Depends(coding)) -> list[dict]:
    return registry.list_catalog(ctx.session, actor=ctx.user.username, is_admin=is_admin(ctx.user))


@router.get(P + "/external")
def external_models(ctx: ProjectContext = Depends(coding)) -> list[dict]:
    """外部模型清單（唯讀，不含 API Key）：一般使用者看得到有哪些、是否啟用；登錄與修改限管理者。"""
    return [external.external_out(m) for m in external.list_external(ctx.session)]


@router.post(P + "/downloads", status_code=201)
def request_download(body: DownloadIn, request: Request, ctx: ProjectContext = Depends(coding)) -> dict:
    with errors():
        d = registry.request_download(ctx.session, actor=ctx.user.username, source_ip=client_ip(request),
                                      project_id=ctx.project.id, **body.model_dump())
    return registry.download_out(d)


@router.post(P + "/proposals", status_code=201)
def propose(body: ProposalIn, request: Request, ctx: ProjectContext = Depends(coding),
            services: LlmServices = Depends(get_services)) -> dict:
    """一般使用者自行輸入 Hugging Face 模型名稱與 Token，申請新增模型（管理者核准後加入白名單）。"""
    with errors():
        p = registry.propose_model(ctx.session, services.sources, actor=ctx.user.username,
                                   source_ip=client_ip(request), project_id=ctx.project.id, **body.model_dump())
    return registry.proposal_out(p)


@router.get(P + "/proposals")
def proposals(ctx: ProjectContext = Depends(coding)) -> list[dict]:
    return [registry.proposal_out(p) for p in registry.list_proposals(ctx.session, project_id=ctx.project.id)]


@router.get(P + "/downloads")
def downloads(ctx: ProjectContext = Depends(coding)) -> list[dict]:
    return [registry.download_out(d) for d in registry.list_downloads(ctx.session, project_id=ctx.project.id)]


@router.post(P + "/downloads/{download_id}/execute")
def execute(download_id: int, body: ExecuteIn, request: Request, ctx: ProjectContext = Depends(coding),
            services: LlmServices = Depends(get_services)) -> dict:
    with errors():
        d = registry.execute_download(ctx.session, services=services, actor=ctx.user.username,
                                      is_admin=is_admin(ctx.user), source_ip=client_ip(request),
                                      download_id=download_id, token=body.token)
    return registry.download_out(d)


def protected_models(services: LlmServices) -> dict[str, str]:
    return {services.settings.chat_model: "預設的對話模型", services.settings.embed_model: "預設的嵌入模型（RAG 知識庫向量化）"}


@router.delete(P + "/{name}", status_code=204)
def delete_model(name: str, request: Request, ctx: ProjectContext = Depends(coding),
                 services: LlmServices = Depends(get_services)) -> Response:
    with errors():
        registry.delete_model(ctx.session, runtime=services.runtime, actor=ctx.user.username,
                              is_admin=is_admin(ctx.user), source_ip=client_ip(request), name=name,
                              protected=protected_models(services))
    return Response(status_code=204)


@router.get(P + "/gpu-options")
def gpu_options(ctx: ProjectContext = Depends(coding), services: LlmServices = Depends(get_services),
                backend=Depends(optional_backend)) -> list[dict]:
    """載入設定「GPU 類型」的選項：平台 GPU 群組（含 GPU 型號）＋只用 CPU（招標八-4）。"""
    return resources.gpu_options(ctx.session, detected=gpu_products(backend), runtime_pool=services.runtime_pool)


@router.get(P + "/{name}/load-config")
def get_load_config(name: str, ctx: ProjectContext = Depends(coding), services: LlmServices = Depends(get_services)) -> dict:
    with errors():
        return registry.load_config_out(registry.get_load_config(ctx.session, name, actor=ctx.user.username,
                                                                 runtime_pool=services.runtime_pool))


@router.put(P + "/{name}/load-config")
def put_load_config(name: str, body: LoadConfigIn, request: Request, ctx: ProjectContext = Depends(coding)) -> dict:
    with errors():
        c = registry.put_load_config(ctx.session, actor=ctx.user.username, source_ip=client_ip(request), name=name,
                                     is_admin=is_admin(ctx.user), **body.model_dump())
    return registry.load_config_out(c)


@router.post(P + "/{name}/load")
def load(name: str, request: Request, ctx: ProjectContext = Depends(coding),
         services: LlmServices = Depends(get_services)) -> dict:
    with errors():
        return registry.load_model(ctx.session, runtime=services.runtime, actor=ctx.user.username,
                                   source_ip=client_ip(request), name=name, runtime_pool=services.runtime_pool)


@router.get(P + "/{name}/runtime")
def runtime_status(name: str, ctx: ProjectContext = Depends(coding),
                   services: LlmServices = Depends(get_services)) -> dict:
    with errors():
        return registry.describe_model(ctx.session, runtime=services.runtime, name=name,
                                       runtime_pool=services.runtime_pool)


@router.post(P + "/{name}/unload")
def unload(name: str, request: Request, ctx: ProjectContext = Depends(coding),
           services: LlmServices = Depends(get_services)) -> dict:
    with errors():
        return registry.unload_model(ctx.session, runtime=services.runtime, actor=ctx.user.username,
                                     source_ip=client_ip(request), name=name, is_admin=is_admin(ctx.user),
                                     protected=protected_models(services))
