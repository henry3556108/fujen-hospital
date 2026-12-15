"""LangGraph 工作流：以 JSON 定義節點與連線，平台組成 StateGraph 執行，逐節點留下紀錄。

狀態是一個字典（定義裡的 state 是初始值，執行時的 input 覆蓋同名欄位）；每個節點讀狀態、寫回自己的 output 欄位。
LangGraph 以 checkpointer 保存每一步的狀態；平台另外把每個節點的輸入狀態、寫回的欄位、LLM 請求與回應存進資料庫。
`continue_from` 可以接著前一次執行的最終狀態繼續跑（多輪流程）。

節點種類：
  template   把樣板（{欄位}）填好寫進 output
  retrieve   以 query 檢索知識庫，結果寫進 output
  wiki       以 Wiki API 取一頁文件，內容寫進 output
  llm        把 prompt 交給模型，回答寫進 output；context 指到的欄位會當成參考資料。
             取樣參數用節點自己的 temperature（預設 0）、seed（預設 42）、max_tokens（預設 2048），
             不吃執行者在 Playground 的文字產生設定參數：同一份定義誰來跑、跑幾次都用同一組參數（抽取類流程要可重現）。
  condition  依狀態決定下一個節點（then／else）
"""
import json
import logging
import os
import re
import threading
from concurrent.futures import ThreadPoolExecutor
from datetime import timedelta
from typing import Annotated, TypedDict

from langgraph.checkpoint.memory import MemorySaver
from langgraph.errors import GraphRecursionError
from langgraph.graph import END, START, StateGraph
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.audit import AuditCategory, patient_detail, record
from app.llm import knowledge
from app.llm.calls import call_llm
from app.llm.chat import choose_model
from app.llm.client import LlmError
from app.llm.errors import Conflict, Invalid, LlmServiceError, NotFound
from app.llm.models import LlmCallRecord, Workflow, WorkflowNodeRecord, WorkflowRun
from app.llm.services import LlmServices
from app.models import utcnow
from app.llm.util import iso

NODE_TYPES = ("template", "retrieve", "wiki", "llm", "condition")
OPERATORS = ("contains", "equals", "not_empty")
MAX_NODES = 50
MAX_STEPS = 50
END_NAME = "END"
_ID = re.compile(r"^[A-Za-z][A-Za-z0-9_-]{0,63}$")
_KEY = re.compile(r"^[A-Za-z_][A-Za-z0-9_]{0,63}$")
_PLACEHOLDER = re.compile(r"\{([A-Za-z_][A-Za-z0-9_]*)\}")
_PROVENANCE = "_context_sources"     # 狀態裡記錄各欄位脈絡來源的保留欄位
# llm 節點的取樣參數預設值（不看執行者的 Playground 設定）
NODE_TEMPERATURE = 0.0
NODE_SEED = 42
NODE_MAX_TOKENS = 2048
# 背景執行（wait=false）超過這麼久還是「執行中」，視為中斷（例如 API 重新啟動），改標失敗
STALE_MINUTES = int(os.environ.get("LLM_WORKFLOW_STALE_MINUTES", "60"))

log = logging.getLogger(__name__)


def render(template: str, state: dict) -> str:
    """只做 {欄位} 取代，不用 str.format（避免存取屬性或索引）。"""
    return _PLACEHOLDER.sub(lambda m: str(state.get(m.group(1), "")), template)


def placeholders(template: str) -> set[str]:
    return set(_PLACEHOLDER.findall(template))


# ---------------------------------------------------------------- 定義驗證

def validate(session: Session, *, project_id: int, definition: dict) -> dict:
    """回傳整理過的定義；有問題丟 Invalid，訊息指出是哪個節點。"""
    if not isinstance(definition, dict):
        raise Invalid("工作流定義必須是物件")
    state = definition.get("state") or {}
    nodes = definition.get("nodes")
    edges = definition.get("edges") or []
    if not isinstance(state, dict) or any(not isinstance(k, str) or not _KEY.match(k) for k in state):
        raise Invalid("state 必須是物件，欄位名稱只能用英數字與底線")
    if any(k.startswith("_") for k in state):
        raise Invalid("state 的欄位名稱不可以底線開頭")
    if not isinstance(nodes, list) or not nodes:
        raise Invalid("工作流至少要有一個節點")
    if len(nodes) > MAX_NODES:
        raise Invalid(f"節點數量上限 {MAX_NODES}")

    ids: list[str] = []
    for node in nodes:
        if not isinstance(node, dict) or not isinstance(node.get("id"), str) or not _ID.match(node["id"]):
            raise Invalid("每個節點都要有 id（英文字母開頭，可用英數字、底線、連字號）")
        if node["id"] in (END_NAME, "START") or node["id"].startswith("__"):
            raise Invalid(f"節點 id 不可使用保留字：{node['id']}")
        if node["id"] in ids:
            raise Invalid(f"節點 id 重複：{node['id']}")
        ids.append(node["id"])
        if node.get("type") not in NODE_TYPES:
            raise Invalid(f"節點 {node['id']} 的種類不認得（可用：{'、'.join(NODE_TYPES)}）")

    outputs = {n["output"] for n in nodes if isinstance(n.get("output"), str)}
    known = set(state) | outputs

    def need(node, field, kind=str):
        value = node.get(field)
        if not isinstance(value, kind) or (kind is str and not value.strip()):
            raise Invalid(f"節點 {node['id']} 缺少 {field}")
        return value

    def check_text(node, field):
        unknown = placeholders(need(node, field)) - known
        if unknown:
            raise Invalid(f"節點 {node['id']} 的 {field} 用到未定義的欄位：{'、'.join(sorted(unknown))}")

    def check_target(node, field):
        target = need(node, field)
        if target != END_NAME and target not in ids:
            raise Invalid(f"節點 {node['id']} 的 {field} 指向不存在的節點：{target}")

    for node in nodes:
        kind = node["type"]
        if kind != "condition":
            output = need(node, "output")
            if not _KEY.match(output) or output.startswith("_"):
                raise Invalid(f"節點 {node['id']} 的 output 名稱不合法")
        if kind == "template":
            check_text(node, "template")
        elif kind == "retrieve":
            check_text(node, "query")
            knowledge.get_kb(session, project_id=project_id, kb_id=need(node, "kb_id", int))
            if not 1 <= node.get("top_k", 3) <= 20:
                raise Invalid(f"節點 {node['id']} 的 top_k 需在 1 到 20 之間")
        elif kind == "wiki":
            if not isinstance(node.get("page_id"), int):
                raise Invalid(f"節點 {node['id']} 缺少 page_id")
        elif kind == "llm":
            check_text(node, "prompt")
            if node.get("system") is not None:
                check_text(node, "system")
            if node.get("context") is not None and node["context"] not in known:
                raise Invalid(f"節點 {node['id']} 的 context 指向未定義的欄位：{node['context']}")
            temperature = node.get("temperature", NODE_TEMPERATURE)
            if isinstance(temperature, bool) or not isinstance(temperature, (int, float)) or not 0 <= temperature <= 2:
                raise Invalid(f"節點 {node['id']} 的 temperature 需在 0 到 2 之間")
            seed = node.get("seed", NODE_SEED)
            if isinstance(seed, bool) or not isinstance(seed, int) or seed < 0:
                raise Invalid(f"節點 {node['id']} 的 seed 必須是 0 以上的整數")
            max_tokens = node.get("max_tokens", NODE_MAX_TOKENS)
            if isinstance(max_tokens, bool) or not isinstance(max_tokens, int) or not 1 <= max_tokens <= 8192:
                raise Invalid(f"節點 {node['id']} 的 max_tokens 需在 1 到 8192 之間")
        elif kind == "condition":
            if need(node, "key") not in known:
                raise Invalid(f"節點 {node['id']} 的 key 指向未定義的欄位：{node['key']}")
            if node.get("operator") not in OPERATORS:
                raise Invalid(f"節點 {node['id']} 的 operator 只能是 {'、'.join(OPERATORS)}")
            if node["operator"] != "not_empty" and not isinstance(node.get("value"), str):
                raise Invalid(f"節點 {node['id']} 缺少 value")
            check_target(node, "then")
            check_target(node, "else")

    types = {n["id"]: n["type"] for n in nodes}
    following: dict[str, str] = {}
    for edge in edges:
        if not (isinstance(edge, list) and len(edge) == 2 and all(isinstance(e, str) for e in edge)):
            raise Invalid("edges 的每一項必須是 [來源, 目的]")
        source, target = edge
        if source not in ids or (target != END_NAME and target not in ids):
            raise Invalid(f"連線指向不存在的節點：{source} → {target}")
        if types[source] == "condition":
            raise Invalid(f"條件節點 {source} 的去向由 then／else 決定，不能另外連線")
        if source in following:
            raise Invalid(f"節點 {source} 有一條以上的連線；分支請用條件節點")
        following[source] = target

    entry = definition.get("entry") or ids[0]
    if entry not in ids:
        raise Invalid(f"entry 指向不存在的節點：{entry}")

    reachable, stack = set(), [entry]
    while stack:
        current = stack.pop()
        if current == END_NAME or current in reachable:
            continue
        reachable.add(current)
        node = next(n for n in nodes if n["id"] == current)
        stack += [node["then"], node["else"]] if node["type"] == "condition" else [following.get(current, END_NAME)]
    unreachable = [i for i in ids if i not in reachable]
    if unreachable:
        raise Invalid(f"從 entry 走不到這些節點：{'、'.join(unreachable)}")

    return {"state": state, "entry": entry, "nodes": nodes,
            "edges": [[source, following.get(source, END_NAME)] for source in ids if types[source] != "condition"]}


# ---------------------------------------------------------------- 執行

def _merge(old: dict, new: dict) -> dict:
    return {**old, **new}


class GraphState(TypedDict, total=False):
    values: Annotated[dict, _merge]


class _NodeFailed(Exception):
    def __init__(self, node: str, error: Exception):
        super().__init__(str(error))
        self.node, self.error = node, error


def _public(state: dict) -> dict:
    return {k: v for k, v in state.items() if not k.startswith("_")}


def node_params(node: dict) -> dict:
    """llm 節點送給模型的取樣參數：只看節點定義（沒寫用預設值），不看執行者的 Playground 設定。"""
    return {"temperature": float(node.get("temperature", NODE_TEMPERATURE)),
            "max_tokens": int(node.get("max_tokens", NODE_MAX_TOKENS)),
            "seed": int(node.get("seed", NODE_SEED))}


class _Runner:
    def __init__(self, session: Session, services: LlmServices, *, run: WorkflowRun, model: str):
        self.session, self.services, self.run = session, services, run
        self.model = model
        self.seq = 0

    def wrap(self, node: dict):
        def step(graph_state: GraphState) -> dict:
            state = dict(graph_state.get("values") or {})
            self.seq += 1
            entry = WorkflowNodeRecord(run_id=self.run.id, seq=self.seq, node=node["id"], type=node["type"],
                                       status="running", state_in=_public(state), state_out={})
            self.session.add(entry)
            try:
                update, call_id = getattr(self, f"_{node['type']}")(node, state)
            except (LlmError, LlmServiceError) as exc:
                entry.status, entry.error, entry.finished_at = "failed", str(exc)[:512], utcnow()
                if isinstance(exc, LlmError):
                    # call_llm 失敗時已把呼叫紀錄 commit；這裡把它掛回節點紀錄
                    failed = self.session.scalar(select(LlmCallRecord).where(
                        LlmCallRecord.origin_ref == self._ref(node)).order_by(LlmCallRecord.id.desc()))
                    entry.call_id = failed.id if failed else None
                    self.session.add(entry)
                raise _NodeFailed(node["id"], exc)
            entry.status, entry.state_out, entry.call_id = "succeeded", _public(update), call_id
            entry.finished_at = utcnow()
            self.session.flush()
            return {"values": update}
        return step

    def _ref(self, node: dict) -> str:
        return f"workflow-run:{self.run.id}:{node['id']}"

    def _template(self, node, state):
        return {node["output"]: render(node["template"], state)}, None

    def _condition(self, node, state):
        return {}, None

    def _retrieve(self, node, state):
        kb = knowledge.get_kb(self.session, project_id=self.run.project_id, kb_id=node["kb_id"])
        hits = knowledge.search(self.session, self.services, kb=kb, query=render(node["query"], state),
                                k=node.get("top_k", 3))
        text = "\n".join(f"[{i}]（{h['filename']}）{h['content']}" for i, h in enumerate(hits, start=1))
        refs = [{k: h[k] for k in ("document_id", "filename", "chunk_index", "score")} for h in hits]
        provenance = {**state.get(_PROVENANCE, {}), node["output"]: {"source": "vector", "refs": refs}}
        return {node["output"]: text, _PROVENANCE: provenance}, None

    def _wiki(self, node, state):
        from app.llm import wiki
        page = wiki.fetch_page(self.session, self.services, project_id=self.run.project_id, page_id=node["page_id"])
        provenance = {**state.get(_PROVENANCE, {}),
                      node["output"]: {"source": "wiki_api", "refs": [wiki.page_ref(page)]}}
        return {node["output"]: page.content, _PROVENANCE: provenance}, None

    def _llm(self, node, state):
        system = [render(node["system"], state) if node.get("system") else ""]
        source, refs = "none", []
        if node.get("context"):
            origin = state.get(_PROVENANCE, {}).get(node["context"], {})
            source, refs = origin.get("source", "none"), origin.get("refs", [])
            system.append("Context:\n" + str(state.get(node["context"], "")))
        system_text = "\n\n".join(s for s in system if s and s.strip())
        messages = ([{"role": "system", "content": system_text}] if system_text else []) + [
            {"role": "user", "content": render(node["prompt"], state)}]
        call, result = call_llm(self.session, self.services, project_id=self.run.project_id,
                                username=self.run.username, origin="workflow", origin_ref=self._ref(node),
                                model=node.get("model") or self.model, messages=messages, params=node_params(node),
                                context_source=source, context_refs=refs)
        return {node["output"]: result.content}, call.id


def _decide(node: dict):
    def route(graph_state: GraphState) -> str:
        value = str((graph_state.get("values") or {}).get(node["key"], ""))
        if node["operator"] == "contains":
            matched = node["value"] in value
        elif node["operator"] == "equals":
            matched = value.strip() == node["value"].strip()
        else:
            matched = bool(value.strip())
        return node["then"] if matched else node["else"]
    return route


def build_graph(definition: dict, runner: _Runner):
    graph = StateGraph(GraphState)
    for node in definition["nodes"]:
        graph.add_node(node["id"], runner.wrap(node))
    graph.add_edge(START, definition["entry"])
    for source, target in definition["edges"]:
        graph.add_edge(source, END if target == END_NAME else target)
    for node in definition["nodes"]:
        if node["type"] == "condition":
            targets = {t: (END if t == END_NAME else t) for t in (node["then"], node["else"])}
            graph.add_conditional_edges(node["id"], _decide(node), targets)
    return graph.compile(checkpointer=MemorySaver())


def workflow_out(w: Workflow) -> dict:
    return {"id": w.id, "project_id": w.project_id, "name": w.name, "description": w.description,
            "definition": w.definition, "created_by": w.created_by, "created_at": iso(w.created_at),
            "updated_at": iso(w.updated_at)}


def get_workflow(session: Session, *, project_id: int, workflow_id: int) -> Workflow:
    workflow = session.get(Workflow, workflow_id)
    if workflow is None or workflow.project_id != project_id:
        raise NotFound(f"找不到工作流 {workflow_id}")
    return workflow


def list_workflows(session: Session, *, project_id: int) -> list[Workflow]:
    return list(session.scalars(select(Workflow).where(Workflow.project_id == project_id).order_by(Workflow.id)))


def create_workflow(session: Session, *, project_id: int, actor: str, source_ip: str | None, name: str,
                    description: str, definition: dict) -> Workflow:
    name = name.strip()
    if session.scalar(select(Workflow).where(Workflow.project_id == project_id, Workflow.name == name)):
        raise Conflict(f"專案內已有工作流「{name}」")
    workflow = Workflow(project_id=project_id, name=name, description=description, created_by=actor,
                        definition=validate(session, project_id=project_id, definition=definition))
    session.add(workflow)
    session.flush()
    record(session, actor=actor, category=AuditCategory.PROJECT, action="llm.workflow.create",
           target=f"workflow:{workflow.id}", source_ip=source_ip,
           detail={"name": name, "nodes": [n["id"] for n in workflow.definition["nodes"]]})
    session.commit()
    return workflow


def update_workflow(session: Session, *, project_id: int, actor: str, source_ip: str | None, workflow_id: int,
                    name: str, description: str, definition: dict) -> Workflow:
    workflow = get_workflow(session, project_id=project_id, workflow_id=workflow_id)
    name = name.strip()
    clash = session.scalar(select(Workflow).where(Workflow.project_id == project_id, Workflow.name == name,
                                                  Workflow.id != workflow.id))
    if clash:
        raise Conflict(f"專案內已有工作流「{name}」")
    workflow.definition = validate(session, project_id=project_id, definition=definition)
    workflow.name, workflow.description, workflow.updated_at = name, description, utcnow()
    record(session, actor=actor, category=AuditCategory.PROJECT, action="llm.workflow.update",
           target=f"workflow:{workflow.id}", source_ip=source_ip,
           detail={"nodes": [n["id"] for n in workflow.definition["nodes"]]})
    session.commit()
    return workflow


def delete_workflow(session: Session, *, project_id: int, actor: str, source_ip: str | None,
                    workflow_id: int) -> None:
    workflow = get_workflow(session, project_id=project_id, workflow_id=workflow_id)
    # 執行紀錄保留（稽核用），只刪定義
    session.delete(workflow)
    record(session, actor=actor, category=AuditCategory.PROJECT, action="llm.workflow.delete",
           target=f"workflow:{workflow_id}", source_ip=source_ip, detail={"name": workflow.name})
    session.commit()


def get_run(session: Session, *, project_id: int, workflow_id: int, run_id: int) -> WorkflowRun:
    run = session.get(WorkflowRun, run_id)
    if run is None or run.project_id != project_id or run.workflow_id != workflow_id:
        raise NotFound(f"找不到執行紀錄 {run_id}")
    return run


def list_runs(session: Session, *, project_id: int, workflow_id: int) -> list[WorkflowRun]:
    return list(session.scalars(select(WorkflowRun).where(
        WorkflowRun.project_id == project_id, WorkflowRun.workflow_id == workflow_id).order_by(WorkflowRun.id)))


def run_out(session: Session, run: WorkflowRun, *, detail: bool = True) -> dict:
    out = {"id": run.id, "workflow_id": run.workflow_id, "project_id": run.project_id, "user": run.username,
           "status": run.status, "input": run.input, "final_state": run.final_state, "error": run.error,
           "started_at": iso(run.started_at),
           "finished_at": iso(run.finished_at)}
    if detail:
        records = list(session.scalars(select(WorkflowNodeRecord).where(WorkflowNodeRecord.run_id == run.id)
                                       .order_by(WorkflowNodeRecord.seq)))
        calls = {c.id: c for c in session.scalars(select(LlmCallRecord).where(
            LlmCallRecord.id.in_([r.call_id for r in records if r.call_id])))} if records else {}
        out["nodes"] = [{
            "seq": r.seq, "node": r.node, "type": r.type, "status": r.status, "state_in": r.state_in,
            "state_out": r.state_out, "error": r.error, "call_id": r.call_id,
            "llm_request": calls[r.call_id].request if r.call_id in calls else None,
            "llm_response": calls[r.call_id].response if r.call_id in calls else None,
            "context_source": calls[r.call_id].context_source if r.call_id in calls else None,
            "started_at": iso(r.started_at),
            "finished_at": iso(r.finished_at)} for r in records]
    return out


def _start(session: Session, *, project_id: int, actor: str, workflow_id: int, input: dict,
           continue_from: int | None) -> tuple[WorkflowRun, dict]:
    workflow = get_workflow(session, project_id=project_id, workflow_id=workflow_id)
    definition = workflow.definition
    unknown = [k for k in input if k not in definition["state"]]
    if unknown:
        raise Invalid(f"input 含有 state 沒有定義的欄位：{'、'.join(sorted(unknown))}")
    initial = dict(definition["state"])
    if continue_from is not None:
        previous = get_run(session, project_id=project_id, workflow_id=workflow_id, run_id=continue_from)
        if previous.status != "succeeded":
            raise Conflict("只能接續已成功完成的執行")
        initial.update(previous.final_state or {})
    initial.update(input)
    run = WorkflowRun(workflow_id=workflow.id, project_id=project_id, username=actor, status="running",
                      definition=definition, input=input)
    session.add(run)
    session.flush()
    return run, initial


def _execute(session: Session, services: LlmServices, run: WorkflowRun, initial: dict, *,
             source_ip: str | None) -> WorkflowRun:
    runner = _Runner(session, services, run=run, model=choose_model(session, services, None))
    graph = build_graph(run.definition, runner)
    config = {"configurable": {"thread_id": f"run-{run.id}"}, "recursion_limit": MAX_STEPS}
    try:
        final = graph.invoke({"values": initial}, config)
        run.status, run.final_state = "succeeded", _public(final["values"])
    except _NodeFailed as exc:
        run.status, run.error = "failed", f"節點 {exc.node} 失敗：{exc}"[:512]
    except GraphRecursionError:
        run.status, run.error = "failed", f"超過步數上限（{MAX_STEPS}），請檢查條件節點是否形成無窮迴圈"
    run.finished_at = utcnow()
    session.add(run)
    record(session, actor=run.username, category=AuditCategory.INFERENCE, action="llm.workflow.run",
           target=f"workflow:{run.workflow_id}", result="success" if run.status == "succeeded" else "failed",
           source_ip=source_ip, detail={"project_id": run.project_id, "run_id": run.id,
                                        "nodes_executed": runner.seq, "error": run.error,
                                        **patient_detail(json.dumps(run.input or {}, ensure_ascii=False,
                                                                    default=str))})
    session.commit()
    return run


def run_workflow(session: Session, services: LlmServices, *, project_id: int, actor: str, source_ip: str | None,
                 workflow_id: int, input: dict, continue_from: int | None = None) -> WorkflowRun:
    """同步執行：跑完才回傳（API 呼叫端、批次腳本用）。"""
    run, initial = _start(session, project_id=project_id, actor=actor, workflow_id=workflow_id, input=input,
                          continue_from=continue_from)
    with _ACTIVE_LOCK:
        _ACTIVE.add(run.id)
    try:
        return _execute(session, services, run, initial, source_ip=source_ip)
    finally:
        with _ACTIVE_LOCK:
            _ACTIVE.discard(run.id)


# ---------------------------------------------------------------- 背景執行（G4-12）
# 網頁按「執行流程」時不等整個流程跑完：先建一筆「執行中」的紀錄就回傳，流程在背景跑，網頁輪詢 GET runs/{id}。
# 長流程（例如十個 27B 節點）不再卡在一個長連線上，閘道或瀏覽器中斷連線也不影響結果。

_POOL = ThreadPoolExecutor(max_workers=int(os.environ.get("LLM_WORKFLOW_WORKERS", "2")),
                           thread_name_prefix="llm-workflow")
_ACTIVE: set[int] = set()
_ACTIVE_LOCK = threading.Lock()
# 這個 API 程序啟動的時間：比它早開始、又不在 _ACTIVE 的「執行中」紀錄，一定是重新啟動前留下的（API 只有一份，api.yaml replicas: 1；
# 多份時另一份可能正在跑，要改成只看 STALE_MINUTES）
_BOOT = utcnow()


def _pool(state):
    return getattr(state, "llm_workflow_pool", None) or _POOL


def start_workflow(session: Session, services: LlmServices, state, *, project_id: int, actor: str,
                   source_ip: str | None, workflow_id: int, input: dict,
                   continue_from: int | None = None) -> WorkflowRun:
    """背景執行：建立「執行中」的紀錄並 commit（輪詢才查得到），流程交給背景執行緒，立即回傳。"""
    run, initial = _start(session, project_id=project_id, actor=actor, workflow_id=workflow_id, input=input,
                          continue_from=continue_from)
    session.commit()
    with _ACTIVE_LOCK:
        _ACTIVE.add(run.id)
    try:
        _pool(state).submit(_background, state, services, run.id, initial, source_ip)
    except Exception:
        with _ACTIVE_LOCK:
            _ACTIVE.discard(run.id)
        raise
    return run


def _background(state, services: LlmServices, run_id: int, initial: dict, source_ip: str | None) -> None:
    try:
        with state.sessionmaker() as session:
            run = session.get(WorkflowRun, run_id)
            try:
                _execute(session, services, run, initial, source_ip=source_ip)
            except Exception as exc:  # noqa: BLE001  背景沒有呼叫端可以接錯誤：一律寫進執行紀錄
                log.warning("工作流執行 %s 失敗：%s", run_id, exc, exc_info=True)
                session.rollback()
                run = session.get(WorkflowRun, run_id)
                run.status, run.error, run.finished_at = "failed", f"執行時發生錯誤：{exc}"[:512], utcnow()
                session.commit()
    finally:
        with _ACTIVE_LOCK:
            _ACTIVE.discard(run_id)


def expire_stale(session: Session, runs: list[WorkflowRun]) -> None:
    """這個程序沒有在跑的「執行中」紀錄：API 啟動前就開始的（重新啟動中斷），或超過 STALE_MINUTES 的，改標失敗，
    網頁才不會一直等、「執行流程」按鈕也不會一直鎖住。"""
    limit = utcnow() - timedelta(minutes=STALE_MINUTES)
    changed = False
    for run in runs:
        if run.status != "running" or run.started_at is None:
            continue
        started = run.started_at if run.started_at.tzinfo else run.started_at.replace(tzinfo=limit.tzinfo)
        with _ACTIVE_LOCK:
            active = run.id in _ACTIVE
        if not active and (started < _BOOT or started < limit):
            run.status, run.finished_at = "failed", utcnow()
            run.error = "執行中斷（伺服器重新啟動或逾時），請重新執行"
            changed = True
    if changed:
        session.commit()
