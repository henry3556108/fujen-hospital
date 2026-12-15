"""驗收第 3 組：排隊與不插隊（真 Kueue，kind 實驗叢集；docs/specs/gpu-ticket-vram.md 第 1、2、5.4、7、9 節）。

使用者要求：「排隊狀況，不會被後面的任務吃掉資源，要排隊」。
驗收模式：獨佔 b1、b2（各 24,576 MiB）；共享 b3 任務上限 18,778 MiB、同時 4 件。工作是 busybox 假工作。

執行：LAB_CONTEXT=kind-gpulab-3 .venv/bin/python -m pytest -p no:cacheprovider tests/scheduling/lab/test_lab_queue.py
"""
import os
import time

import pytest
from sqlalchemy import select

from app.models import AuditLog
from app.scheduling.capacity import EXCLUSIVE, SHARED

LAB = os.environ.get("LAB_CONTEXT", "")
NS = "platform-jobs"
pytestmark = pytest.mark.skipif(not LAB, reason="需要 LAB_CONTEXT（kind 實驗叢集）")

GB = 1024
KUEUE = ("kueue.x-k8s.io", "v1beta2")


# ---------------------------------------------------------------- 共用

@pytest.fixture
def pex(make_project):
    return make_project("P-ex", "gpu-exclusive")


@pytest.fixture
def psh(make_project):
    return make_project("P-sh", "gpu-shared")


@pytest.fixture
def hex_(pex, member):
    return member(pex, "ra-ex")


@pytest.fixture
def hsh(psh, member):
    return member(psh, "ra-sh")


def submit(client, project, headers, **body):
    r = client.post(f"/api/projects/{project.id}/jobs", headers=headers, json={"kind": "training", **body})
    assert r.status_code == 201, r.text
    return r.json()


def get(client, project, headers, job_id):
    r = client.get(f"/api/projects/{project.id}/jobs/{job_id}", headers=headers)
    assert r.status_code == 200, r.text
    return r.json()


def statuses(client, project, headers, *ids):
    return [get(client, project, headers, i)["status"] for i in ids]


def workload_conditions(kube, k8s_name):
    """Job 對應 Workload 的條件 {type: status}；沒有 Workload 回 {}。"""
    items = kube.custom.list_namespaced_custom_object(*KUEUE, NS, "workloads")["items"]
    for wl in items:
        if any(ref.get("name") == k8s_name for ref in wl["metadata"].get("ownerReferences") or []):
            return {c["type"]: c["status"] for c in (wl.get("status") or {}).get("conditions") or []}
    return {}


def pod_start(kube, k8s_name):
    """Pod 容器實際啟動時間（叢集時間）；沒有回 None。"""
    pods = kube.core.list_namespaced_pod(NS, label_selector=f"job-name={k8s_name}").items
    starts = []
    for p in pods:
        for c in (p.status.container_statuses or []) if p.status else []:
            if c.state.running and c.state.running.started_at:
                starts.append(c.state.running.started_at)
            if c.state.terminated and c.state.terminated.started_at:
                starts.append(c.state.terminated.started_at)
    return min(starts) if starts else None


def suspended(kube, k8s_name):
    job = kube.batch.read_namespaced_job(k8s_name, NS)
    return bool(job.spec.suspend)


def queue_rows(client, admin, name):
    r = client.get("/api/admin/queues", headers=admin)
    assert r.status_code == 200, r.text
    return {q["queue"]: q for q in r.json()}[name]


def assert_not_admitted(kube, client, project, headers, job):
    """排隊中：資料庫 queued、k8s Job 仍 suspend、Workload 沒有保留配額也沒放行。"""
    j = get(client, project, headers, job["id"])
    assert j["status"] == "queued", j
    assert suspended(kube, j["k8s_name"]), f"工作 {j['id']}（#{j['ticket_no']}）已被放行（suspend=false）"
    cond = workload_conditions(kube, j["k8s_name"])
    assert cond.get("QuotaReserved") != "True", f"工作 {j['id']}（#{j['ticket_no']}）已保留配額：{cond}"
    assert cond.get("Admitted") != "True", f"工作 {j['id']}（#{j['ticket_no']}）已放行：{cond}"
    return j


def observe(tick, seconds, check):
    """連續 tick seconds 秒，每輪呼叫 check()。回傳 tick 次數。"""
    end, n = time.monotonic() + seconds, 0
    while time.monotonic() < end:
        tick()
        check()
        n += 1
        time.sleep(1.0)
    return n


# ---------------------------------------------------------------- 1. E5 獨佔不插隊

def test_e5_exclusive_later_job_waits_even_with_free_block(client, kube, tick, wait_until, pex, hex_):
    a = submit(client, pex, hex_, gpu_count=1, vram_mib=20 * GB, duration_seconds=45)
    wait_until(lambda: get(client, pex, hex_, a["id"])["status"] == "running", what="A 執行")
    one = submit(client, pex, hex_, gpu_count=2, vram_mib=20 * GB, duration_seconds=12)
    two = submit(client, pex, hex_, gpu_count=1, vram_mib=20 * GB, duration_seconds=8)
    assert [a["ticket_no"], one["ticket_no"], two["ticket_no"]] == [1, 2, 3]

    def check():
        assert get(client, pex, hex_, a["id"])["status"] == "running"
        assert_not_admitted(kube, client, pex, hex_, one)
        assert_not_admitted(kube, client, pex, hex_, two)
        usage = kube.block_usage()
        assert usage.get("b2") == [], f"空著的 b2 被拿走：{usage}"
        assert [n for n, _ in usage.get("b1", [])] == [a["k8s_name"]], usage

    n = observe(tick, 15, check)
    assert n >= 10
    assert get(client, pex, hex_, a["id"])["gpu_blocks"] == "b1"

    # A 結束 → 1 號（2 塊）→ 1 號結束 → 2 號
    wait_until(lambda: get(client, pex, hex_, a["id"])["status"] == "succeeded", timeout=90, what="A 結束")
    wait_until(lambda: get(client, pex, hex_, one["id"])["status"] in ("running", "succeeded"), what="1 號執行")
    j1 = get(client, pex, hex_, one["id"])
    assert j1["gpu_blocks"] == "b1,b2"
    if j1["status"] == "running":
        assert_not_admitted(kube, client, pex, hex_, two)
    wait_until(lambda: get(client, pex, hex_, two["id"])["status"] == "succeeded", timeout=120, what="2 號完成")
    ja, j1, j2 = (get(client, pex, hex_, i) for i in (a["id"], one["id"], two["id"]))
    assert j1["status"] == "succeeded"
    # 實際開始順序：job_out started_at 與 Pod 啟動時間
    pa, p1, p2 = (pod_start(kube, j["k8s_name"]) for j in (ja, j1, j2))
    assert pa < p1 < p2, (pa, p1, p2)
    assert ja["started_at"] < j1["started_at"] < j2["started_at"]
    assert j1["started_at"] >= ja["finished_at"], "1 號在 A 結束前就開始"
    assert j2["started_at"] >= j1["finished_at"], "2 號在 1 號結束前就開始（插隊）"


# ---------------------------------------------------------------- 2. S3 共享池不插隊

def test_s3_shared_small_later_job_does_not_jump(client, kube, tick, wait_until, psh, hsh):
    run = submit(client, psh, hsh, vram_mib=12 * GB, duration_seconds=40)
    wait_until(lambda: get(client, psh, hsh, run["id"])["status"] == "running", what="12 GB 執行")
    one = submit(client, psh, hsh, vram_mib=10 * GB, duration_seconds=8)
    two = submit(client, psh, hsh, vram_mib=2 * GB, duration_seconds=8)
    assert [run["ticket_no"], one["ticket_no"], two["ticket_no"]] == [1, 2, 3]

    def check():
        assert get(client, psh, hsh, run["id"])["status"] == "running"
        assert_not_admitted(kube, client, psh, hsh, one)
        assert_not_admitted(kube, client, psh, hsh, two)
        used = [n for n, _ in kube.block_usage().get("b3", [])]
        assert used == [run["k8s_name"]], used

    observe(tick, 15, check)
    j1, j2 = get(client, psh, hsh, one["id"]), get(client, psh, hsh, two["id"])
    assert j1["position"] == 1 and j1["wait_reason"].startswith("輪到你了，等待資源：需要 10.0 GB"), j1["wait_reason"]
    assert j2["position"] == 2 and j2["wait_reason"] == "前面還有 1 個號碼（#2）", j2["wait_reason"]

    wait_until(lambda: get(client, psh, hsh, two["id"])["status"] == "succeeded", timeout=120, what="2 號完成")
    jr, j1, j2 = (get(client, psh, hsh, i) for i in (run["id"], one["id"], two["id"]))
    assert j1["status"] == "succeeded"
    assert j1["started_at"] >= jr["finished_at"], "1 號在 12 GB 結束前開始（超過共享上限）"
    assert j1["started_at"] <= j2["started_at"], "2 號比 1 號先開始（插隊）"
    p1, p2 = pod_start(kube, j1["k8s_name"]), pod_start(kube, j2["k8s_name"])
    assert p1 <= p2, (p1, p2)


# ---------------------------------------------------------------- 3. E6 Admin 調整順序

def test_e6_admin_moves_two_ahead(client, kube, tick, wait_until, session, admin, pex, hex_):
    a = submit(client, pex, hex_, gpu_count=1, vram_mib=20 * GB, duration_seconds=60)
    wait_until(lambda: get(client, pex, hex_, a["id"])["status"] == "running", what="A 執行")
    a_pod = get(client, pex, hex_, a["id"])["k8s_name"]
    one = submit(client, pex, hex_, gpu_count=2, vram_mib=20 * GB, duration_seconds=8)
    two = submit(client, pex, hex_, gpu_count=1, vram_mib=20 * GB, duration_seconds=20)
    for _ in range(3):
        tick()
        time.sleep(1)
    assert get(client, pex, hex_, two["id"])["position"] == 2

    r = client.put(f"/api/admin/queues/{EXCLUSIVE}/order", headers=admin, json={"job_ids": [two["id"], one["id"]]})
    assert r.status_code == 200, r.text
    j1, j2 = get(client, pex, hex_, one["id"]), get(client, pex, hex_, two["id"])
    assert (j1["ticket_no"], j2["ticket_no"]) == (one["ticket_no"], two["ticket_no"])   # 號碼牌不變
    assert (j2["position"], j1["position"]) == (1, 2)                                     # 順位改變

    t0 = time.monotonic()
    wait_until(lambda: get(client, pex, hex_, two["id"])["status"] == "running", timeout=30, what="2 號立即執行")
    assert time.monotonic() - t0 < 30
    ja = get(client, pex, hex_, a["id"])
    assert ja["status"] == "running" and ja["k8s_name"] == a_pod     # A 不中斷
    assert get(client, pex, hex_, two["id"])["gpu_blocks"] == "b2"
    assert_not_admitted(kube, client, pex, hex_, one)
    session.expire_all()
    log = session.scalars(select(AuditLog).where(AuditLog.action == "queue.reorder")).one()
    assert log.detail["before"] == [one["id"], two["id"]] and log.detail["after"] == [two["id"], one["id"]]
    assert log.result == "success" and log.actor == "admin01"
    assert get(client, pex, hex_, a["id"])["status"] == "running"


# ---------------------------------------------------------------- 4. 兩個池號碼牌各自獨立

def test_tickets_independent_per_pool(client, kube, tick, wait_until, pex, psh, hex_, hsh):
    seq = [EXCLUSIVE, SHARED, SHARED, EXCLUSIVE, SHARED, EXCLUSIVE, EXCLUSIVE, SHARED]
    out = []
    first = True
    for pool in seq:
        if pool == EXCLUSIVE:
            # 第一件占滿 2 塊（長），其餘獨佔都在排隊
            body = dict(gpu_count=2, duration_seconds=40) if first else dict(gpu_count=1, duration_seconds=3)
            first = False
            out.append((pool, submit(client, pex, hex_, vram_mib=GB, **body)))
        else:
            out.append((pool, submit(client, psh, hsh, vram_mib=GB, duration_seconds=3)))
    ex = [j["ticket_no"] for p, j in out if p == EXCLUSIVE]
    sh = [j["ticket_no"] for p, j in out if p == SHARED]
    assert ex == [1, 2, 3, 4] and sh == [1, 2, 3, 4]
    # 獨佔池被占滿，共享池照常執行（互不影響）
    shared_ids = [j["id"] for p, j in out if p == SHARED]
    wait_until(lambda: all(s == "succeeded" for s in statuses(client, psh, hsh, *shared_ids)), timeout=90,
               what="共享池 4 件完成")
    ex_ids = [j["id"] for p, j in out if p == EXCLUSIVE]
    assert statuses(client, pex, hex_, *ex_ids)[0] == "running"
    assert [get(client, pex, hex_, i)["position"] for i in ex_ids[1:]] == [1, 2, 3]
    # 號碼牌送出後不再改變
    assert [get(client, pex, hex_, i)["ticket_no"] for i in ex_ids] == [1, 2, 3, 4]
    assert [get(client, psh, hsh, i)["ticket_no"] for i in shared_ids] == [1, 2, 3, 4]


# ---------------------------------------------------------------- 5. 取消／暫存恢復

def test_cancel_and_hold_resume(client, kube, tick, wait_until, admin, pex, hex_):
    a = submit(client, pex, hex_, gpu_count=1, vram_mib=GB, duration_seconds=50)
    wait_until(lambda: get(client, pex, hex_, a["id"])["status"] == "running", what="A 執行")
    head = submit(client, pex, hex_, gpu_count=2, vram_mib=GB, duration_seconds=5)   # #2 隊首，放不下
    nxt = submit(client, pex, hex_, gpu_count=1, vram_mib=GB, duration_seconds=40)   # #3
    for _ in range(3):
        tick()
        time.sleep(1)
    assert_not_admitted(kube, client, pex, hex_, nxt)

    # 取消隊首 → 下一件照順序接上（空著的 b2）
    r = client.post(f"/api/projects/{pex.id}/jobs/{head['id']}/cancel", headers=hex_)
    assert r.status_code == 200, r.text
    wait_until(lambda: get(client, pex, hex_, nxt["id"])["status"] == "running", timeout=30, what="#3 接上")
    assert get(client, pex, hex_, nxt["id"])["gpu_blocks"] == "b2"
    assert get(client, pex, hex_, head["id"])["status"] == "cancelled"

    # 兩塊都在用：再送 3 件排隊；暫存第一件再恢復 → 排到最後，號碼牌不變
    q = [submit(client, pex, hex_, gpu_count=1, vram_mib=GB, duration_seconds=4) for _ in range(3)]
    assert [j["ticket_no"] for j in q] == [4, 5, 6]
    tick()
    assert [get(client, pex, hex_, j["id"])["position"] for j in q] == [1, 2, 3]
    r = client.post(f"/api/admin/jobs/{q[0]['id']}/hold", headers=admin)
    assert r.status_code == 200, r.text
    assert r.json()["status"] == "held"
    tick()
    assert [get(client, pex, hex_, j["id"])["position"] for j in q[1:]] == [1, 2]
    r = client.post(f"/api/admin/jobs/{q[0]['id']}/resume", headers=admin)
    assert r.status_code == 200, r.text
    tick()
    jq = [get(client, pex, hex_, j["id"]) for j in q]
    assert [j["ticket_no"] for j in jq] == [4, 5, 6]
    assert [j["position"] for j in jq] == [3, 1, 2]
    rows = queue_rows(client, admin, EXCLUSIVE)
    assert [w["ticket_no"] for w in rows["waiting"]] == [5, 6, 4]

    ids = [j["id"] for j in q]
    wait_until(lambda: all(s == "succeeded" for s in statuses(client, pex, hex_, *ids)), timeout=180,
               what="排隊 3 件完成")
    jq = [get(client, pex, hex_, i) for i in ids]
    starts = {j["ticket_no"]: pod_start(kube, j["k8s_name"]) for j in jq}
    assert starts[5] <= starts[6] <= starts[4], starts
    assert jq[1]["started_at"] <= jq[2]["started_at"] <= jq[0]["started_at"]


# ---------------------------------------------------------------- 6. 等待原因與順位

def test_wait_reason_and_position(client, kube, tick, wait_until, admin, pex, hex_):
    a = submit(client, pex, hex_, gpu_count=1, vram_mib=GB, duration_seconds=40)
    wait_until(lambda: get(client, pex, hex_, a["id"])["status"] == "running", what="A 執行")
    tick()
    w = [submit(client, pex, hex_, gpu_count=c, vram_mib=GB, duration_seconds=3) for c in (2, 1, 1)]
    for _ in range(3):
        tick()
        time.sleep(1)
    j = [get(client, pex, hex_, x["id"]) for x in w]
    assert [x["position"] for x in j] == [1, 2, 3]
    assert j[0]["wait_reason"] == "輪到你了，等待資源：需要 2 塊，目前空 1 塊（區塊 1 執行 #1）", j[0]["wait_reason"]
    assert j[1]["wait_reason"] == "前面還有 1 個號碼（#2）"
    assert j[2]["wait_reason"] == "前面還有 2 個號碼（#2、#3）"
    # 佇列頁（Admin）一致
    rows = queue_rows(client, admin, EXCLUSIVE)
    assert [(x["ticket_no"], x["position"]) for x in rows["waiting"]] == [(2, 1), (3, 2), (4, 3)]
    assert [x["wait_reason"] for x in rows["waiting"]] == [x["wait_reason"] for x in j]
    assert rows["capacity"] == {"blocks": 2, "used_blocks": 1, "max_vram_mib": 24576}
    # 執行中、已結束的工作沒有 position／wait_reason
    ja = get(client, pex, hex_, a["id"])
    assert ja["position"] is None and ja["wait_reason"] is None


# ---------------------------------------------------------------- 7. 壓力：連續 8 件

def test_stress_eight_jobs_in_ticket_order(client, kube, tick, wait_until, pex, hex_):
    jobs = [submit(client, pex, hex_, gpu_count=1, vram_mib=GB, duration_seconds=3) for _ in range(8)]
    assert [j["ticket_no"] for j in jobs] == list(range(1, 9))
    ids = [j["id"] for j in jobs]
    left_queue: dict[int, int] = {}      # job id → 第幾輪 tick 時離開等待（suspend=false）
    rnd = 0
    end = time.monotonic() + 240
    while True:
        rnd += 1
        tick()
        cur = [get(client, pex, hex_, i) for i in ids]
        for j in cur:
            if j["id"] not in left_queue and not suspended(kube, j["k8s_name"]):
                left_queue[j["id"]] = rnd
        # 任何時刻：獨佔池最多 2 件放行
        usage = kube.block_usage()
        assert sum(len(usage.get(b, [])) for b in ("b1", "b2")) <= 2, usage
        if all(j["status"] in ("succeeded", "failed", "cancelled") for j in cur):
            break
        assert time.monotonic() < end, f"逾時：{[(j['ticket_no'], j['status']) for j in cur]}"
        time.sleep(0.5)
    assert [j["status"] for j in cur] == ["succeeded"] * 8, [(j["ticket_no"], j["status"], j["message"]) for j in cur]
    assert [j["k8s_name"] for j in cur] == [j["k8s_name"] for j in jobs], "有工作被重建（需要重送）"
    order = [left_queue[i] for i in ids]
    assert order == sorted(order), f"放行順序與號碼不符：{order}"
    pods = [pod_start(kube, j["k8s_name"]) for j in cur]
    assert pods == sorted(pods), pods
    starts = [j["started_at"] for j in cur]
    assert starts == sorted(starts), starts
