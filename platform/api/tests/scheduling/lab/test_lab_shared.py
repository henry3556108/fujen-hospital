"""驗收測試第 2 組：共享池（真 Kueue，kind 實驗叢集）。docs/specs/gpu-ticket-vram.md 第 1、2、7.2、9 節。

驗收模式：1 張假卡 97,887 MiB → 共享區塊 b3 任務上限 18,778 MiB（已扣常駐 Ollama 16,384＋MONAI 8,192）、
同時執行數上限 4。工作是 busybox 假工作（POST /api/projects/{id}/jobs，kind=training，專案綁 gpu-shared 群組）。

執行：LAB_CONTEXT=kind-gpulab-2 .venv/bin/python -m pytest -p no:cacheprovider tests/scheduling/lab/test_lab_shared.py
"""
import os
import time

import pytest

from app.scheduling.models import GpuTicket, Job

LAB = os.environ.get("LAB_CONTEXT", "")
NS = "platform-jobs"

pytestmark = pytest.mark.skipif(not LAB, reason="需要 LAB_CONTEXT（kind 實驗叢集）")

SHARED_LIMIT = 18778          # b3 任務上限
RESIDENT = 16384 + 8192
GB = 1024
KUEUE = ("kueue.x-k8s.io", "v1beta2")


@pytest.fixture
def lab(client, kube, tick, wait_until, make_project, member, admin, session):
    project = make_project("lab-shared", gpu_group="gpu-shared")
    headers = member(project, "ra01")

    class Lab:
        pass

    lab = Lab()
    lab.client, lab.kube, lab.tick, lab.wait_until, lab.session = client, kube, tick, wait_until, session
    lab.project, lab.headers, lab.admin = project, headers, admin
    lab.observed = []          # (時間, {job_id: status}) 輪詢紀錄，排序／插隊檢查用

    def submit(vram_mib=None, duration=30, expect=201):
        body = {"kind": "training", "duration_seconds": duration}
        if vram_mib is not None:
            body["vram_mib"] = vram_mib
        r = client.post(f"/api/projects/{project.id}/jobs", json=body, headers=headers)
        assert r.status_code == expect, r.text
        return r.json()

    def get(job_id):
        r = client.get(f"/api/projects/{project.id}/jobs/{job_id}", headers=headers)
        assert r.status_code == 200, r.text
        return r.json()

    def statuses(ids):
        out = {i: get(i)["status"] for i in ids}
        lab.observed.append((time.monotonic(), out))
        return out

    def pod(k8s_name):
        pods = kube.core.list_namespaced_pod(NS, label_selector=f"job-name={k8s_name}").items
        return pods[0] if pods else None

    def node():
        return kube.core.list_node().items[0]

    def cq(name):
        return kube.custom.get_cluster_custom_object(*KUEUE, "clusterqueues", name)

    def quota(name):
        out = {}
        for g in cq(name)["spec"]["resourceGroups"]:
            for f in g.get("flavors") or []:
                for r in f.get("resources") or []:
                    out[r["name"]] = str(r["nominalQuota"])
        return out

    lab.submit, lab.get, lab.statuses, lab.pod, lab.node, lab.cq, lab.quota = (submit, get, statuses, pod, node,
                                                                               cq, quota)
    tick()     # 套用區塊設定（節點容量、ClusterQueue 配額、AdmissionCheck Active）
    return lab


def _running_all(lab, ids):
    return all(s == "running" for s in lab.statuses(ids).values())


def _done(lab, ids):
    return all(s in ("succeeded", "failed", "cancelled") for s in lab.statuses(ids).values())


# ------------------------------------------------------------------ S1

def test_s1_shared_15gb_runs_immediately(lab):
    job = lab.submit(vram_mib=15 * GB, duration=20)
    assert job["queue"] == "gpu-shared" and job["vram_mib"] == 15360 and job["gpu_count"] == 1
    assert job["vram_source"] == "user" and job["ticket_no"] is not None
    lab.wait_until(lambda: lab.get(job["id"])["status"] == "running", timeout=90, what="S1 15 GB 進入執行中")
    p = lab.pod(job["k8s_name"])
    assert p is not None
    ann = p.metadata.annotations or {}
    assert ann.get("platform/gpu-blocks") == "b3", ann
    req = p.spec.containers[0].resources.requests
    assert req.get("platform/vram-mib") == "15360", req
    assert req.get("platform/gpu-shared") == "1", req
    assert "nvidia.com/gpu" not in req
    assert lab.get(job["id"])["gpu_blocks"] == "b3"
    lab.wait_until(lambda: lab.get(job["id"])["status"] == "succeeded", timeout=90, what="S1 完成")


# ------------------------------------------------------------------ A-02-3／C-01-4 共享部分

def test_contract_two_shared_jobs_run_together(lab):
    a = lab.submit(vram_mib=4 * GB, duration=25)
    b = lab.submit(vram_mib=4 * GB, duration=25)
    ids = [a["id"], b["id"]]
    lab.wait_until(lambda: _running_all(lab, ids), timeout=90, what="2 件 4 GB 同時執行中")
    lab.wait_until(lambda: _done(lab, ids), timeout=120, what="2 件完成")
    assert all(lab.get(i)["status"] == "succeeded" for i in ids)


def test_contract_two_shared_jobs_default_vram(lab):
    """不帶 vram_mib：測試工作「訓練（GPU）」預設 4096 MiB（9.6），2 件同時執行。"""
    a = lab.submit(duration=25)
    b = lab.submit(duration=25)
    assert a["vram_mib"] == 4096 and a["vram_source"] == "default", a
    assert b["vram_mib"] == 4096 and b["vram_source"] == "default", b
    ids = [a["id"], b["id"]]
    lab.wait_until(lambda: _running_all(lab, ids), timeout=90, what="2 件預設 VRAM 同時執行中")
    for i in ids:
        p = lab.pod(lab.get(i)["k8s_name"])
        assert p.spec.containers[0].resources.requests.get("platform/vram-mib") == "4096"
    lab.wait_until(lambda: _done(lab, ids), timeout=120, what="2 件完成")
    assert all(lab.get(i)["status"] == "succeeded" for i in ids)


def test_contract_three_shared_jobs_run_together(lab):
    jobs = [lab.submit(vram_mib=4 * GB, duration=25) for _ in range(3)]
    ids = [j["id"] for j in jobs]
    lab.wait_until(lambda: _running_all(lab, ids), timeout=90, what="3 件 4 GB 同時執行中")
    lab.wait_until(lambda: _done(lab, ids), timeout=120, what="3 件完成")
    assert all(lab.get(i)["status"] == "succeeded" for i in ids)


# ------------------------------------------------------------------ S4

def test_s4_fifth_waits_for_concurrency_limit(lab):
    jobs = [lab.submit(vram_mib=1 * GB, duration=d) for d in (20, 60, 60, 60)]
    fifth = lab.submit(vram_mib=1 * GB, duration=5)
    first4 = [j["id"] for j in jobs]
    lab.wait_until(lambda: _running_all(lab, first4), timeout=90, what="前 4 件執行中")
    for _ in range(3):
        lab.tick()
        time.sleep(1)
    f = lab.get(fifth["id"])
    assert f["status"] == "queued", f
    assert f["position"] == 1, f
    assert "同時" in (f["wait_reason"] or "") or "4 件執行中（上限 4）" in (f["wait_reason"] or ""), f["wait_reason"]
    # 第 1 件結束（20 秒）後，第 5 件執行
    lab.wait_until(lambda: lab.get(jobs[0]["id"])["status"] == "succeeded", timeout=90, what="第 1 件結束")
    lab.wait_until(lambda: lab.get(fifth["id"])["status"] in ("running", "succeeded"), timeout=90,
                   what="第 5 件在有一件結束後執行")
    others = [lab.get(i)["status"] for i in first4[1:]]
    assert all(s == "running" for s in others), others   # 不是等全部結束才放行


# ------------------------------------------------------------------ S2

def test_s2_21gb_rejected_422_no_job_no_ticket(lab):
    lab.session.expire_all()
    before = lab.session.get(GpuTicket, "gpu-shared")
    before_no = before.next_no if before else None
    r = lab.client.post(f"/api/projects/{lab.project.id}/jobs",
                        json={"kind": "training", "duration_seconds": 5, "vram_mib": 21 * GB}, headers=lab.headers)
    assert r.status_code == 422, r.text
    d = r.json()["detail"]
    assert set(d) >= {"code", "title", "reason", "action", "technical"}, d
    assert d["code"] == "vram_exceeds_pool"
    assert all(isinstance(d[k], str) and d[k] for k in ("title", "reason", "action", "technical")), d
    assert "21504" in d["technical"] and str(SHARED_LIMIT) in d["technical"], d
    lab.session.expire_all()
    assert lab.session.query(Job).count() == 0
    after = lab.session.get(GpuTicket, "gpu-shared")
    assert (after.next_no if after else None) == before_no
    jobs = lab.kube.batch.list_namespaced_job(NS).items
    assert jobs == [], [j.metadata.name for j in jobs]
    # 剛好在上限內的還是能送出，且號碼牌沒有因為被拒而跳號
    ok = lab.submit(vram_mib=SHARED_LIMIT, duration=3)
    assert ok["ticket_no"] == (before_no or 1), ok


# ------------------------------------------------------------------ S3

def test_s3_strict_fifo_no_jump(lab):
    a = lab.submit(vram_mib=12 * GB, duration=45)
    lab.wait_until(lambda: lab.get(a["id"])["status"] == "running", timeout=90, what="A 12 GB 執行中")
    one = lab.submit(vram_mib=10 * GB, duration=15)
    two = lab.submit(vram_mib=2 * GB, duration=15)
    for _ in range(4):
        lab.tick()
        time.sleep(1)
    j1, j2 = lab.get(one["id"]), lab.get(two["id"])
    assert j1["status"] == "queued" and j2["status"] == "queued", (j1, j2)
    assert j1["position"] == 1 and j2["position"] == 2, (j1["position"], j2["position"])
    assert "需要 10.0 GB" in j1["wait_reason"] and "可用" in j1["wait_reason"], j1["wait_reason"]
    assert "6.3 GB" in j1["wait_reason"], j1["wait_reason"]     # 18,778 − 12,288 = 6,490 MiB
    assert "前面還有 1 個號碼" in j2["wait_reason"], j2["wait_reason"]
    ids = [a["id"], one["id"], two["id"]]
    lab.wait_until(lambda: _done(lab, ids), timeout=180, what="A、1 號、2 號全部完成")
    # 輪詢紀錄：2 號從沒有在 A 執行中時開始；也沒有比 1 號先開始
    for _, st in lab.observed:
        if st.get(two["id"]) in ("running", "succeeded"):
            assert st.get(a["id"]) not in ("running", "queued"), st
            assert st.get(one["id"]) != "queued", st
    js = {i: lab.get(i) for i in ids}
    assert all(j["status"] == "succeeded" for j in js.values()), js
    assert js[one["id"]]["started_at"] <= js[two["id"]]["started_at"], js


# ------------------------------------------------------------------ 叢集端數字

def test_cluster_numbers_and_queue_capacity(lab):
    cap = lab.node().status.capacity
    assert cap.get("platform/vram-mib") == str(SHARED_LIMIT), cap
    assert cap.get("platform/gpu-shared") == "4", cap
    assert cap.get("platform/gpu-block") == "2", cap
    assert lab.quota("gpu-shared").get("platform/vram-mib") == str(SHARED_LIMIT)
    assert lab.quota("gpu-shared").get("platform/gpu-shared") == "4"
    assert lab.quota("gpu-exclusive").get("platform/gpu-block") == "2"
    ac = lab.kube.custom.get_cluster_custom_object(*KUEUE, "admissionchecks", "platform-gpu-placement")
    active = {c["type"]: c["status"] for c in (ac.get("status") or {}).get("conditions") or []}
    assert active.get("Active") == "True", ac.get("status")

    a = lab.submit(vram_mib=4 * GB, duration=40)
    b = lab.submit(vram_mib=2 * GB, duration=40)
    lab.wait_until(lambda: _running_all(lab, [a["id"], b["id"]]), timeout=90, what="2 件執行中")
    r = lab.client.get("/api/admin/queues", headers=lab.admin)
    assert r.status_code == 200, r.text
    shared = next(q for q in r.json() if q["queue"] == "gpu-shared")
    c = shared["capacity"]
    assert c["total_mib"] == SHARED_LIMIT, c
    assert c["used_mib"] == 6 * GB, c
    assert c["resident_mib"] == RESIDENT, c
    assert c["free_mib"] == SHARED_LIMIT - 6 * GB, c
    assert c["running"] == 2 and c["max_concurrent"] == 4, c
    assert c["max_vram_mib"] == SHARED_LIMIT, c
    assert {j["id"] for j in shared["running"]} == {a["id"], b["id"]}


# ------------------------------------------------------------------ 修改設定（A-02-4）

def test_update_capacity_syncs_cluster(lab):
    url = "/api/admin/cluster/gpu-capacity"
    try:
        r = lab.client.put(url, json={"max_concurrent_shared": 2}, headers=lab.admin)
        assert r.status_code == 200, r.text
        assert r.json()["settings"]["max_concurrent_shared"] == 2
        assert lab.node().status.capacity.get("platform/gpu-shared") == "2"
        assert lab.quota("gpu-shared").get("platform/gpu-shared") == "2"
        assert lab.quota("gpu-shared").get("platform/vram-mib") == str(SHARED_LIMIT)
        g = lab.client.get(url, headers=lab.admin).json()
        assert g["settings"]["max_concurrent_shared"] == 2
        assert g["layout"]["shared"]["max_concurrent"] == 2
        assert g["layout"]["shared"]["max_vram_mib"] == SHARED_LIMIT
        # 同步迴圈跑幾輪後仍一致（ensure_capacity 不會改回舊值）
        for _ in range(2):
            lab.tick()
        assert lab.node().status.capacity.get("platform/gpu-shared") == "2"
        assert lab.quota("gpu-shared").get("platform/gpu-shared") == "2"
        # 新上限生效：3 件 1 GB → 2 件執行、第 3 件等同時執行數上限
        jobs = [lab.submit(vram_mib=1 * GB, duration=30) for _ in range(3)]
        lab.wait_until(lambda: _running_all(lab, [jobs[0]["id"], jobs[1]["id"]]), timeout=90, what="2 件執行中")
        for _ in range(3):
            lab.tick()
            time.sleep(1)
        third = lab.get(jobs[2]["id"])
        assert third["status"] == "queued", third
        assert "上限 2" in (third["wait_reason"] or ""), third["wait_reason"]
    finally:
        r = lab.client.put(url, json={"max_concurrent_shared": 4}, headers=lab.admin)
    assert r.status_code == 200, r.text
    assert lab.node().status.capacity.get("platform/gpu-shared") == "4"
    assert lab.quota("gpu-shared").get("platform/gpu-shared") == "4"
    assert lab.client.get(url, headers=lab.admin).json()["settings"]["max_concurrent_shared"] == 4
