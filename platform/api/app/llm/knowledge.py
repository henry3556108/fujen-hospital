"""知識庫：建立、上傳文件（解析 → 切片 → 向量化 → 寫入向量庫）、檢索。"""
from collections.abc import Callable
import hashlib

from sqlalchemy import select
from sqlalchemy.orm import Session

from app.audit import AuditCategory, record
from app.llm.calls import require_client
from app.llm.client import LlmError, LlmTimeout, LlmUnavailable
from app.llm.documents import DocumentError, chunk_text, extract_text
from app.llm.errors import Conflict, Invalid, NotFound
from app.llm.models import KbDocument, KnowledgeBase, PublishedService
from app.llm.services import LlmServices
from app.llm.util import iso

EMBED_BATCH = 32
MAX_FILES_PER_UPLOAD = 50
# 分段長度範圍（字）；重疊需小於長度的一半
MIN_CHUNK, MAX_CHUNK = 200, 2000


def kb_out(kb: KnowledgeBase, documents: int = 0, chunks: int = 0) -> dict:
    return {"id": kb.id, "project_id": kb.project_id, "name": kb.name, "description": kb.description,
            "embed_model": kb.embed_model, "chunk_size": kb.chunk_size, "chunk_overlap": kb.chunk_overlap,
            "created_by": kb.created_by, "created_at": iso(kb.created_at), "documents": documents,
            "chunks": chunks}


def document_out(d: KbDocument) -> dict:
    return {"id": d.id, "kb_id": d.kb_id, "filename": d.filename, "format": d.format, "sha256": d.sha256,
            "size": d.size, "chunks": d.chunks, "characters": d.characters, "uploaded_by": d.uploaded_by,
            "uploaded_at": iso(d.uploaded_at)}


def get_kb(session: Session, *, project_id: int, kb_id: int) -> KnowledgeBase:
    kb = session.get(KnowledgeBase, kb_id)
    # 別的專案的知識庫與不存在的知識庫回一樣的訊息
    if kb is None or kb.project_id != project_id:
        raise NotFound(f"找不到知識庫 {kb_id}")
    return kb


def documents_of(session: Session, kb_id: int) -> list[KbDocument]:
    return list(session.scalars(select(KbDocument).where(KbDocument.kb_id == kb_id).order_by(KbDocument.id)))


def describe(session: Session, kb: KnowledgeBase) -> dict:
    docs = documents_of(session, kb.id)
    return kb_out(kb, documents=len(docs), chunks=sum(d.chunks for d in docs))


def list_kbs(session: Session, *, project_id: int) -> list[dict]:
    rows = session.scalars(select(KnowledgeBase).where(KnowledgeBase.project_id == project_id)
                           .order_by(KnowledgeBase.id))
    return [describe(session, kb) for kb in rows]


def _check_chunking(size: int, overlap: int) -> None:
    if not MIN_CHUNK <= size <= MAX_CHUNK:
        raise Invalid(f"分段長度需介於 {MIN_CHUNK}～{MAX_CHUNK} 字")
    if not 0 <= overlap < size // 2:
        raise Invalid("前後重疊需小於分段長度的一半")


def create_kb(session: Session, services: LlmServices, *, project_id: int, actor: str, source_ip: str | None,
              name: str, description: str = "", chunk_size: int = 800, chunk_overlap: int = 200) -> KnowledgeBase:
    name = name.strip()
    if session.scalar(select(KnowledgeBase).where(KnowledgeBase.project_id == project_id,
                                                  KnowledgeBase.name == name)):
        raise Conflict(f"專案內已有知識庫「{name}」")
    _check_chunking(chunk_size, chunk_overlap)
    kb = KnowledgeBase(project_id=project_id, name=name, description=description,
                       embed_model=services.settings.embed_model, chunk_size=chunk_size,
                       chunk_overlap=chunk_overlap, created_by=actor)
    session.add(kb)
    session.flush()
    record(session, actor=actor, category=AuditCategory.DATASET, action="llm.kb.create", target=f"kb:{kb.id}",
           source_ip=source_ip, detail={"name": name, "embed_model": kb.embed_model, "chunk_size": chunk_size,
                                         "chunk_overlap": chunk_overlap})
    session.commit()
    return kb


def delete_kb(session: Session, services: LlmServices, *, project_id: int, actor: str, source_ip: str | None,
              kb_id: int) -> None:
    kb = get_kb(session, project_id=project_id, kb_id=kb_id)
    used_by = session.scalar(select(PublishedService).where(PublishedService.kb_id == kb.id))
    if used_by:
        raise Conflict(f"知識庫正被已發布的服務「{used_by.name}」使用，請先取消發布")
    services.vectors.delete_kb(session, kb.id)
    for doc in documents_of(session, kb.id):
        session.delete(doc)
    session.delete(kb)
    record(session, actor=actor, category=AuditCategory.DATASET, action="llm.kb.delete", target=f"kb:{kb_id}",
           source_ip=source_ip, detail={"name": kb.name})
    session.commit()


# 需要任務前綴的向量模型（名稱片段 → 查詢、文件的前綴），依各模型的說明；不加時檢索準確度明顯變差
EMBED_PREFIXES = {"embeddinggemma": ("task: search result | query: ", "title: none | text: "),
                  "nomic-embed": ("search_query: ", "search_document: ")}


def _prefixed(model: str, texts: list[str], *, query: bool) -> list[str]:
    for fragment, (query_prefix, document_prefix) in EMBED_PREFIXES.items():
        if fragment in model.lower():
            prefix = query_prefix if query else document_prefix
            return [prefix + t for t in texts]
    return texts


def _embed(services: LlmServices, model: str, texts: list[str], *, query: bool = False) -> list[list[float]]:
    client = require_client(services)
    texts = _prefixed(model, texts, query=query)
    vectors: list[list[float]] = []
    for start in range(0, len(texts), EMBED_BATCH):
        batch = texts[start:start + EMBED_BATCH]
        try:
            vectors += client.embed(model=model, texts=batch)
        except (LlmTimeout, LlmUnavailable):
            # 向量模型冷啟動（剛換模型、閒置後第一次）時第一批常逾時；模型載入後重試一次通常就成功，
            # 免得使用者手動重新加入文件
            vectors += client.embed(model=model, texts=batch)
    return vectors


def add_documents(session: Session, services: LlmServices, *, kb: KnowledgeBase, actor: str,
                  source_ip: str | None, files: list[tuple[str, bytes]],
                  blocked: Callable[[str, bytes], str | None] | None = None) -> dict:
    """逐檔處理：一份失敗不影響其他份；每份不是整份寫入就是完全不寫。
    blocked：掃毒等前置檢查，回傳拒絕原因則該檔記為失敗、不解析也不寫入。"""
    if not files:
        raise Invalid("請至少上傳一個檔案")
    if len(files) > MAX_FILES_PER_UPLOAD:
        raise Invalid(f"一次最多上傳 {MAX_FILES_PER_UPLOAD} 個檔案")
    require_client(services)
    results = []
    for filename, data in files:
        filename = (filename or "").replace("\\", "/").rsplit("/", 1)[-1][:256]
        entry = {"filename": filename, "status": "failed", "reason": "", "document": None}
        results.append(entry)
        reason = blocked(filename, data) if blocked else None
        if reason:
            entry["reason"] = reason
            continue
        try:
            fmt, text = extract_text(filename, data)
            digest = hashlib.sha256(data).hexdigest()
            existing = session.scalar(select(KbDocument).where(KbDocument.kb_id == kb.id,
                                                               KbDocument.sha256 == digest))
            if existing:
                entry.update(status="duplicate", reason=f"與「{existing.filename}」內容相同",
                             document=document_out(existing))
                continue
            chunks = chunk_text(text, size=kb.chunk_size, overlap=kb.chunk_overlap)
            vectors = _embed(services, kb.embed_model, chunks)
            document = KbDocument(kb_id=kb.id, filename=filename, format=fmt, sha256=digest, size=len(data),
                                  chunks=len(chunks), characters=len(text), text=text, uploaded_by=actor)
            session.add(document)
            session.flush()
            services.vectors.add(session, kb.id, document.id, chunks, vectors)
            session.commit()
            entry.update(status="indexed", document=document_out(document))
        except DocumentError as exc:
            session.rollback()
            entry["reason"] = str(exc)
        except LlmError as exc:
            session.rollback()
            entry["reason"] = str(exc)
        except ValueError as exc:
            session.rollback()
            entry["reason"] = f"向量化結果不合法：{exc}"
    counts = {status: sum(1 for r in results if r["status"] == status) for status in ("indexed", "duplicate", "failed")}
    record(session, actor=actor, category=AuditCategory.DATASET, action="llm.kb.documents.add",
           target=f"kb:{kb.id}", result="success" if not counts["failed"] else "partial" if counts["indexed"] else "failed",
           source_ip=source_ip,
           detail={"counts": counts, "files": [{"filename": r["filename"], "status": r["status"],
                                                "reason": r["reason"]} for r in results]})
    session.commit()
    return {"kb_id": kb.id, "counts": counts, "results": results}


def delete_document(session: Session, services: LlmServices, *, kb: KnowledgeBase, actor: str,
                    source_ip: str | None, document_id: int) -> None:
    document = session.get(KbDocument, document_id)
    if document is None or document.kb_id != kb.id:
        raise NotFound(f"找不到文件 {document_id}")
    services.vectors.delete_document(session, kb.id, document.id)
    session.delete(document)
    record(session, actor=actor, category=AuditCategory.DATASET, action="llm.kb.documents.delete",
           target=f"kb:{kb.id}", source_ip=source_ip, detail={"document_id": document_id, "filename": document.filename})
    session.commit()


def search(session: Session, services: LlmServices, *, kb: KnowledgeBase, query: str, k: int = 3) -> list[dict]:
    vector = _embed(services, kb.embed_model, [query], query=True)[0]
    hits = services.vectors.search(session, kb.id, vector, k)
    names = {d.id: d.filename for d in documents_of(session, kb.id)}
    return [{"document_id": h.document_id, "filename": names.get(h.document_id, ""), "chunk_index": h.chunk_index,
             "score": round(h.score, 6), "content": h.content} for h in hits]


def _join_chunks(chunks: list[str]) -> str:
    """舊文件沒有存全文：把相鄰片段依重疊的部分接回去（找最長的「前段結尾＝後段開頭」）。"""
    text = ""
    for piece in chunks:
        overlap = 0
        for k in range(min(len(text), len(piece)), 0, -1):
            if text.endswith(piece[:k]):
                overlap = k
                break
        text += piece[overlap:] if overlap else ("\n" if text else "") + piece
    return text


def _rebuild(session: Session, services: LlmServices, kb: KnowledgeBase) -> dict:
    docs = documents_of(session, kb.id)
    if docs:
        require_client(services)
    total = 0
    for doc in docs:
        text = doc.text or _join_chunks(services.vectors.chunks_of(session, kb.id, doc.id))
        chunks = chunk_text(text, size=kb.chunk_size, overlap=kb.chunk_overlap) if text else []
        vectors = _embed(services, kb.embed_model, chunks) if chunks else []
        services.vectors.delete_document(session, kb.id, doc.id)
        if chunks:
            services.vectors.add(session, kb.id, doc.id, chunks, vectors)
        doc.text, doc.chunks, doc.characters = text, len(chunks), len(text)
        total += len(chunks)
    return {"documents": len(docs), "chunks": total}


def reindex(session: Session, services: LlmServices, *, kb: KnowledgeBase, actor: str,
            source_ip: str | None) -> dict:
    """依目前的分段設定重新切段並重建向量索引；任何一份失敗就整批不寫入。"""
    try:
        counts = _rebuild(session, services, kb)
    except LlmError:
        session.rollback()
        raise
    record(session, actor=actor, category=AuditCategory.DATASET, action="llm.kb.reindex", target=f"kb:{kb.id}",
           source_ip=source_ip, detail={"chunk_size": kb.chunk_size, "chunk_overlap": kb.chunk_overlap, **counts})
    session.commit()
    return {**describe(session, kb), "reindexed": counts}


def update_kb(session: Session, services: LlmServices, *, kb: KnowledgeBase, actor: str, source_ip: str | None,
              description: str | None = None, chunk_size: int | None = None,
              chunk_overlap: int | None = None) -> dict:
    size = kb.chunk_size if chunk_size is None else chunk_size
    overlap = kb.chunk_overlap if chunk_overlap is None else chunk_overlap
    _check_chunking(size, overlap)
    before = {"chunk_size": kb.chunk_size, "chunk_overlap": kb.chunk_overlap, "description": kb.description}
    changed_chunking = (size, overlap) != (kb.chunk_size, kb.chunk_overlap)
    if description is not None:
        kb.description = description
    kb.chunk_size, kb.chunk_overlap = size, overlap
    counts = None
    try:
        if changed_chunking and documents_of(session, kb.id):
            counts = _rebuild(session, services, kb)
    except LlmError:
        session.rollback()
        raise
    record(session, actor=actor, category=AuditCategory.DATASET, action="llm.kb.update", target=f"kb:{kb.id}",
           source_ip=source_ip, detail={"before": before, "after": {"chunk_size": size, "chunk_overlap": overlap,
                                                                    "description": kb.description},
                                        "reindexed": counts})
    session.commit()
    return {**describe(session, kb), "reindexed": counts}
