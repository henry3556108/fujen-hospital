"""驗收第 1 組：獨佔池（真 Kueue，kind 實驗叢集；docs/specs/gpu-ticket-vram.md 第 1、2、7.1、9 節）。

驗收模式：1 張假卡 GPU-lab-0000（97,887 MiB）→ 獨佔 b1、b2 各 24,576 MiB，b3 共享。
LAB_CONTEXT=kind-gpulab-1 .venv/bin/python -m pytest -p no:cacheprovider tests/scheduling/lab/test_lab_exclusive.py
"""
import os
import subprocess

import pytest
from sqlalchemy import select

from app.models import AuditLog
from app.scheduling import notify
from app.scheduling.capacity import EXCLUSIVE
from app.scheduling.models import Job

LAB = os.environ.get("LAB_CONTEXT", "")
pytestmark = pytest.mark.skipif(not LAB, reason="需要 LAB_CONTEXT（kind 實驗叢集）")
NS = "platform-jobs"

GB = 1024
CARD = "GPU-lab-0000"
BLOCK_MIB = 24576


@pytest.fixture
def sent():
    out = []
    notify.set_sender(out.extend)
    yield out
    notify.set_sender(None)


@pytest.fixture
def ex(make_project, member):
    p = make_project("P-ex", "gpu-exclusive")
    return p, member(p, "ra01")


def post(client, project, headers, **body):
    return client.post(f"/api/projects/{project.id}/jobs", headers=headers, json={"kind": "training", **body})


def submit(client, project, headers, **body) -> dict:
    r = post(client, project, headers, **body)
    assert r.status_code == 201, r.text
    return r.json()


def get(client, project, headers, job_id) -> dict:
    r = client.get(f"/api/projects/{project.id}/jobs/{job_id}", headers=headers)
    assert r.status_code == 200, r.text
    return r.json()


def pod_of(kube, k8s_name):
    pods = kube.core.list_namespaced_pod(NS, label_selector=f"job-name={k8s_name}").items
    return pods[0] if pods else None


def exec_env(pod_name) -> dict:
    out = subprocess.run(["kubectl", "--context", LAB, "-n", NS, "exec", pod_name, "--", "env"],
                         capture_output=True, text=True, timeout=30)
    assert out.returncode == 0, out.stderr
    return dict(line.split("=", 1) for line in out.stdout.splitlines() if "=" in line)


def track(client, project, headers, ids, seen):
    """讀一次各工作的狀態，記下每件工作經過的狀態（去除連續重複）。回 {id: job_out}。"""
    now = {}
    for i in ids:
        j = get(client, project, headers, i)
        now[i] = j
        hist = seen.setdefault(i, [])
        if not hist or hist[-1] != j["status"]:
            hist.append(j["status"])
    return now


def queues(client, admin) -> dict:
    r = client.get("/api/admin/queues", headers=admin)
    assert r.status_code == 200, r.text
    return {q["queue"]: q for q in r.json()}


def wait_running_pod(kube, wait_until, client, p, h, job):
    """等工作 running 且 Pod 在 Running（可 exec）。回 Pod。"""
    state = {}

    def cond():
        j = get(client, p, h, job["id"])
        pod = pod_of(kube, job["k8s_name"])
        state.update(job=j, pod=pod)
        return j["status"] == "running" and pod is not None and pod.status.phase == "Running"
    wait_until(cond, timeout=120, what=f"工作 {job['id']} 執行中：{state.get('job')}")
    return state["pod"]


# ---------------------------------------------------------------- E1

def test_e1_single_block_runs_immediately_with_block_env(client, kube, wait_until, ex):
    p, h = ex
    job = submit(client, p, h, vram_mib=20 * GB, duration_seconds=20)
    assert job["status"] == "queued" and job["ticket_no"] == 1
    assert (job["gpu_count"], job["vram_mib"], job["vram_source"]) == (1, 20 * GB, "user")
    pod = wait_running_pod(kube, wait_until, client, p, h, job)
    ann = pod.metadata.annotations or {}
    assert ann.get("platform/gpu-blocks") == "b1", ann
    assert ann.get("platform/gpu-devices") == CARD, ann
    assert ann.get("platform/vram-limit-mib") == str(20 * GB), ann
    # Pod spec：環境變數來自 downward API 註記
    env_spec = {e.name: e for e in pod.spec.containers[0].env}
    assert env_spec["NVIDIA_VISIBLE_DEVICES"].value_from.field_ref.field_path == \
        "metadata.annotations['platform/gpu-devices']"
    assert env_spec["NVIDIA_DRIVER_CAPABILITIES"].value == "compute,utility"
    # 容器內實際值
    env = exec_env(pod.metadata.name)
    assert env.get("NVIDIA_VISIBLE_DEVICES") == CARD
    assert env.get("PLATFORM_VRAM_LIMIT_MIB") == str(20 * GB)
    assert env.get("PLATFORM_GPU_BLOCKS") == "b1"
    assert get(client, p, h, job["id"])["gpu_blocks"] == "b1"
    wait_until(lambda: get(client, p, h, job["id"])["status"] == "succeeded", timeout=90, what="E1 完成")


# ---------------------------------------------------------------- 多個獨佔（C-01-4）

def test_two_exclusive_run_third_waits_then_runs(client, kube, wait_until, ex):
    p, h = ex
    a = submit(client, p, h, vram_mib=8 * GB, duration_seconds=15)
    b = submit(client, p, h, vram_mib=8 * GB, duration_seconds=15)
    c = submit(client, p, h, vram_mib=8 * GB, duration_seconds=5)
    assert [a["ticket_no"], b["ticket_no"], c["ticket_no"]] == [1, 2, 3]
    ids = [a["id"], b["id"], c["id"]]
    seen: dict[int, list[str]] = {}
    snap = {}

    def two_running():
        snap.update(track(client, p, h, ids, seen))
        return snap[a["id"]]["status"] == "running" and snap[b["id"]]["status"] == "running"
    wait_until(two_running, timeout=120, what=f"前兩件執行中：{snap}")
    # 等前兩件的區塊都寫回（Pod 已放行）
    wait_until(lambda: all(get(client, p, h, i)["gpu_blocks"] for i in ids[:2]), timeout=30, what="區塊寫回")
    snap.update(track(client, p, h, ids, seen))
    assert sorted([snap[a["id"]]["gpu_blocks"], snap[b["id"]]["gpu_blocks"]]) == ["b1", "b2"]
    third = snap[c["id"]]
    assert third["status"] == "queued", third
    assert third["position"] == 1, third
    assert third["wait_reason"].startswith("輪到你了，等待資源：需要 1 塊，目前空 0 塊"), third["wait_reason"]
    assert "#1" in third["wait_reason"] and "#2" in third["wait_reason"], third["wait_reason"]

    def all_done():
        snap.update(track(client, p, h, ids, seen))
        return all(snap[i]["status"] in ("succeeded", "failed", "cancelled") for i in ids)
    wait_until(all_done, timeout=150, what=f"三件結束：{seen}")
    assert all(snap[i]["status"] == "succeeded" for i in ids), snap
    assert seen[c["id"]] == ["queued", "running", "succeeded"], seen
    # 順序一致：第 3 件在前兩件中較早結束的那件之後才開始
    first_end = min(snap[a["id"]]["finished_at"], snap[b["id"]]["finished_at"])
    assert snap[c["id"]]["started_at"] >= first_end, snap
    assert snap[a["id"]]["started_at"] <= snap[c["id"]]["started_at"]
    assert snap[c["id"]]["gpu_blocks"] in ("b1", "b2")


# ---------------------------------------------------------------- E2

def test_e2_two_blocks_waits_for_both_free(client, kube, wait_until, ex):
    p, h = ex
    a = submit(client, p, h, vram_mib=8 * GB, duration_seconds=15)
    wait_until(lambda: get(client, p, h, a["id"])["status"] == "running", timeout=120, what="A 執行中")
    e2 = submit(client, p, h, gpu_count=2, vram_mib=BLOCK_MIB, duration_seconds=20)
    assert (e2["gpu_count"], e2["vram_mib"]) == (2, BLOCK_MIB)
    # A 還在跑時，E2 不能放行（只空 1 塊）
    state = {}

    def reason_ready():
        state["e2"] = get(client, p, h, e2["id"])
        return bool(state["e2"]["wait_reason"])
    wait_until(reason_ready, timeout=20, what="E2 等待原因")
    j = state["e2"]
    assert j["status"] == "queued", j
    assert j["wait_reason"].startswith("輪到你了，等待資源：需要 2 塊，目前空 1 塊"), j["wait_reason"]
    seen: dict[int, list[str]] = {}

    def e2_running():
        snap = track(client, p, h, [a["id"], e2["id"]], seen)
        # A 未結束前 E2 不得進入 running
        if snap[e2["id"]]["status"] == "running":
            assert snap[a["id"]]["status"] == "succeeded", snap
        return snap[e2["id"]]["status"] == "running"
    wait_until(e2_running, timeout=150, what=f"E2 執行中：{seen}")
    pod = wait_running_pod(kube, wait_until, client, p, h, e2)
    ann = pod.metadata.annotations or {}
    assert sorted(ann.get("platform/gpu-blocks", "").split(",")) == ["b1", "b2"], ann
    assert ann.get("platform/gpu-devices") == CARD, ann
    env = exec_env(pod.metadata.name)
    assert env.get("NVIDIA_VISIBLE_DEVICES") == CARD
    assert env.get("PLATFORM_VRAM_LIMIT_MIB") == str(BLOCK_MIB * 2)
    assert get(client, p, h, e2["id"])["gpu_blocks"] == "b1,b2"
    wait_until(lambda: get(client, p, h, e2["id"])["status"] == "succeeded", timeout=90, what="E2 完成")


# ---------------------------------------------------------------- E3、E4

def test_e3_e4_over_limit_rejected_without_ticket(client, kube, session, ex, sent):
    p, h = ex
    r3 = post(client, p, h, vram_mib=25 * GB, duration_seconds=5)
    assert r3.status_code == 422, r3.text
    d3 = r3.json()["detail"]
    assert set(d3) >= {"code", "title", "reason", "action", "technical"}
    assert all(d3[k] for k in ("title", "reason", "action", "technical"))
    assert d3["code"] == "vram_exceeds_block"
    assert "24.0 GB" in d3["reason"] and "25.0 GB" in d3["reason"]
    assert d3["technical"] == "vram_exceeds_block（需要 25600 MiB，上限 24576 MiB）"

    r4 = post(client, p, h, gpu_count=3, vram_mib=8 * GB, duration_seconds=5)
    assert r4.status_code == 422, r4.text
    d4 = r4.json()["detail"]
    assert d4["code"] == "gpu_count_exceeds_pool"
    assert all(d4[k] for k in ("title", "reason", "action", "technical"))
    assert "獨佔池只有 2 塊" in d4["reason"]

    session.expire_all()
    assert session.scalars(select(Job)).all() == []
    assert kube.batch.list_namespaced_job(NS).items == []
    rejects = session.scalars(select(AuditLog).where(AuditLog.action == "job.reject")).all()
    assert sorted(a.detail["code"] for a in rejects) == ["gpu_count_exceeds_pool", "vram_exceeds_block"]
    assert all(a.result == "failure" for a in rejects)
    assert len(sent) == 2
    ok = submit(client, p, h, vram_mib=8 * GB, duration_seconds=5)
    assert ok["ticket_no"] == 1          # 沒有跳號


# ---------------------------------------------------------------- 號碼牌、容量

def test_tickets_and_pool_capacity(client, kube, wait_until, ex, admin):
    p, h = ex
    a = submit(client, p, h, vram_mib=20 * GB, duration_seconds=15)
    b = submit(client, p, h, duration_seconds=15)                    # 沒給 VRAM：範本預設
    c = submit(client, p, h, vram_mib=4 * GB, duration_seconds=5)
    assert [a["ticket_no"], b["ticket_no"], c["ticket_no"]] == [1, 2, 3]
    assert (a["vram_source"], b["vram_source"], c["vram_source"]) == ("user", "default", "user")
    assert b["vram_mib"] == 4096 and b["gpu_count"] == 1
    assert all(j["gpu_blocks"] == "" for j in (a, b, c))
    ids = [a["id"], b["id"], c["id"]]

    def two_placed():
        js = [get(client, p, h, i) for i in ids[:2]]
        return all(j["status"] == "running" and j["gpu_blocks"] for j in js)
    wait_until(two_placed, timeout=120, what="前兩件執行中並寫回區塊")
    q = queues(client, admin)[EXCLUSIVE]
    assert q["capacity"] == {"blocks": 2, "used_blocks": 2, "max_vram_mib": BLOCK_MIB}, q["capacity"]
    rows = {r["id"]: r for r in q["running"] + q["waiting"]}
    assert [rows[i]["ticket_no"] for i in ids] == [1, 2, 3]
    assert [w["id"] for w in q["waiting"]] == [c["id"]]
    assert q["waiting"][0]["position"] == 1 and q["waiting"][0]["wait_reason"]
    assert sorted([get(client, p, h, a["id"])["gpu_blocks"], get(client, p, h, b["id"])["gpu_blocks"]]) == ["b1", "b2"]

    def all_done():
        return all(get(client, p, h, i)["status"] == "succeeded" for i in ids)
    wait_until(all_done, timeout=150, what="三件完成")
    q = queues(client, admin)[EXCLUSIVE]
    assert q["capacity"] == {"blocks": 2, "used_blocks": 0, "max_vram_mib": BLOCK_MIB}, q["capacity"]
    assert q["running"] == [] and q["waiting"] == []
    d = submit(client, p, h, vram_mib=GB, duration_seconds=5)
    assert d["ticket_no"] == 4


# ---------------------------------------------------------------- A-02-3（獨佔部分）

def test_a02_3_exclusive_training_job_lifecycle(client, kube, wait_until, session, ex):
    p, h = ex
    job = submit(client, p, h, vram_mib=8 * GB, duration_seconds=5)
    assert job["kind"] == "training" and job["queue"] == EXCLUSIVE and job["status"] == "queued"
    seen: dict[int, list[str]] = {}

    def done():
        s = track(client, p, h, [job["id"]], seen)[job["id"]]["status"]
        return s in ("succeeded", "failed", "cancelled")
    wait_until(done, timeout=120, every=0.5, what=f"工作完成：{seen}")
    final = get(client, p, h, job["id"])
    assert final["status"] == "succeeded", final
    assert seen[job["id"]] == ["queued", "running", "succeeded"], seen
    assert final["started_at"] and final["finished_at"] and final["started_at"] <= final["finished_at"]
    assert final["gpu_blocks"] == "b1"
    audit = session.scalar(select(AuditLog).where(AuditLog.action == "job.submit"))
    assert audit is not None and audit.detail["ticket_no"] == 1
