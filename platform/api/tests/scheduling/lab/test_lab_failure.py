"""驗收第 4 組：失敗與回滾（docs/specs/gpu-ticket-vram.md 第 1、2、5.5、7、9 節），在真 Kueue 實驗叢集上執行。

LAB_CONTEXT=kind-gpulab-4 .venv/bin/python -m pytest -p no:cacheprovider tests/scheduling/lab/test_lab_failure.py

驗收模式：獨佔 b1、b2 各 24,576 MiB；共享 b3 任務上限 18,778 MiB（max_concurrent 4）。
會改到的叢集狀態（節點自訂資源、ClusterQueue 配額、AdmissionCheck 條件）每個測試結束都還原成預設。
"""
import hashlib
import json
import os
import subprocess
import sys
import time
from pathlib import Path

import pytest
from sqlalchemy import func, select

from app.models import AuditLog
from app.scheduling import capacity, capacity_settings, notify, reconcile
from app.scheduling.capacity import EXCLUSIVE, SHARED, CapacitySettings
from app.scheduling.models import GpuTicket, Job
from app.scheduling.states import JobStatus


LAB = os.environ.get("LAB_CONTEXT", "")
NS = "platform-jobs"
pytestmark = pytest.mark.skipif(not LAB, reason="需要 LAB_CONTEXT（kind 實驗叢集）")

GB = 1024
CAPACITY = "/api/admin/cluster/gpu-capacity"
RESOURCES = ("platform/gpu-block", "platform/vram-mib", "platform/gpu-shared")
DEFAULT_NODE = {"platform/gpu-block": 2, "platform/vram-mib": 18778, "platform/gpu-shared": 4}
PLATFORM = Path(__file__).resolve().parents[4]


# ---------------------------------------------------------------- 共用

@pytest.fixture
def sent():
    out = []
    notify.set_sender(out.extend)
    yield out
    notify.set_sender(None)


@pytest.fixture
def restore_default(kube):
    """測試結束（不論成敗）把叢集的區塊設定還原成預設。"""
    yield
    layout = capacity.compute(capacity_settings.cards_of(kube), CapacitySettings())
    kube.configure_capacity(layout)


def post(client, project, headers, **body):
    return client.post(f"/api/projects/{project.id}/jobs", headers=headers, json={"kind": "training", **body})


def submit(client, project, headers, **body):
    r = post(client, project, headers, **body)
    assert r.status_code == 201, r.text
    return r.json()


def db_job(session, job_id) -> Job:
    session.expire_all()
    return session.get(Job, job_id)


def status_of(session, job_id) -> str:
    return db_job(session, job_id).status


def k8s_jobs(kube) -> dict[str, object]:
    return {j.metadata.name: j for j in kube.batch.list_namespaced_job(NS).items}


def node(kube):
    return kube.core.list_node().items[0]


def node_capacity(kube) -> dict[str, int]:
    cap = node(kube).status.capacity or {}
    return {r: int(cap.get(r, 0)) for r in RESOURCES}


def cq_quota(kube, name: str) -> dict[str, str]:
    cq = kube.custom.get_cluster_custom_object("kueue.x-k8s.io", "v1beta2", "clusterqueues", name)
    out = {}
    for group in cq["spec"]["resourceGroups"]:
        for flavor in group["flavors"]:
            for r in flavor["resources"]:
                out[r["name"]] = str(r["nominalQuota"])
    return out


def cq_usage(kube, name: str) -> dict[str, str]:
    cq = kube.custom.get_cluster_custom_object("kueue.x-k8s.io", "v1beta2", "clusterqueues", name)
    out = {}
    for flavor in (cq.get("status") or {}).get("flavorsReservation") or []:
        for r in flavor["resources"]:
            out[r["name"]] = str(r["total"])
    return out


def kubectl(*args) -> str:
    return subprocess.run(["kubectl", "--context", LAB, *args], check=True, capture_output=True,
                          text=True).stdout


def blocks_of(kube, k8s_name) -> list[str]:
    return sorted(b for b, rows in kube.block_usage().items() if any(n == k8s_name for n, _ in rows))


def audits(session, action) -> list[AuditLog]:
    session.expire_all()
    return session.scalars(select(AuditLog).where(AuditLog.action == action)).all()


# ---------------------------------------------------------------- 1. 送出失敗回滾

def test_1_submit_failure_rolls_back_everything(client, kube, tick, session, make_project, member, monkeypatch):
    from kubernetes.client.exceptions import ApiException

    p = make_project("P-ex", EXCLUSIVE)
    h = member(p, "ra01")
    tick()
    first = submit(client, p, h, vram_mib=GB, duration_seconds=120)
    assert first["ticket_no"] == 1

    calls = []

    def boom(namespace, body, **kw):
        calls.append(body["metadata"]["name"])
        raise ApiException(status=500, reason="kube-apiserver unavailable")

    with monkeypatch.context() as m:
        m.setattr(kube.batch, "create_namespaced_job", boom)
        r = post(client, p, h, vram_mib=GB, duration_seconds=120)
    assert r.status_code == 503, r.text
    assert "無法送出工作到排程系統" in r.json()["detail"]
    assert calls, "真的有呼叫叢集建立 Job"

    session.expire_all()
    assert session.scalar(select(func.count()).select_from(Job)) == 1, "資料庫沒有留下失敗的 Job"
    assert [a.target for a in audits(session, "job.submit")] == [f"job:{first['id']}"], "稽核沒有失敗那件的 job.submit"
    assert session.get(GpuTicket, EXCLUSIVE).next_no == 2, "號碼沒有被用掉"
    assert set(k8s_jobs(kube)) == {first["k8s_name"]}, "叢集沒有殘留 Job"

    nxt = submit(client, p, h, vram_mib=GB, duration_seconds=120)
    assert nxt["ticket_no"] == 2, "下一件拿到原本的號碼"
    assert set(k8s_jobs(kube)) == {first["k8s_name"], nxt["k8s_name"]}


def test_1b_submit_lost_response_leaves_no_orphan(client, kube, tick, session, make_project, member, monkeypatch):
    """叢集其實建好了 Job，但回應遺失（逾時、連線中斷）→ API 回 503 並回滾；叢集不應留下資料庫不知道的 Job
    （否則它會被 Kueue 放行、占用區塊，平台卻看不到也不能取消）。"""
    from kubernetes.client.exceptions import ApiException

    p = make_project("P-ex", EXCLUSIVE)
    h = member(p, "ra01")
    tick()
    real = kube.batch.create_namespaced_job
    created = []

    def lost(namespace, body, **kw):
        real(namespace, body, **kw)
        created.append(body["metadata"]["name"])
        raise ApiException(status=504, reason="Gateway Timeout")

    with monkeypatch.context() as m:
        m.setattr(kube.batch, "create_namespaced_job", lost)
        r = post(client, p, h, vram_mib=GB, duration_seconds=120)
    assert r.status_code == 503
    session.expire_all()
    assert session.scalar(select(func.count()).select_from(Job)) == 0
    assert session.get(GpuTicket, EXCLUSIVE).next_no == 1
    for _ in range(3):
        tick()
    orphan = [n for n in created if n in k8s_jobs(kube)]
    assert orphan == [], f"叢集殘留資料庫沒有的 Job：{orphan}（區塊使用：{kube.block_usage()}）"


# ---------------------------------------------------------------- 2. 工作失敗會釋放區塊

def test_2a_exclusive_failure_releases_block(client, kube, wait_until, session, make_project, member):
    p = make_project("P-ex", EXCLUSIVE)
    h = member(p, "ra01")
    wait_until(lambda: True)
    a = submit(client, p, h, vram_mib=4 * GB, duration_seconds=20, fail=True)
    b = submit(client, p, h, vram_mib=4 * GB, duration_seconds=600)
    c = submit(client, p, h, vram_mib=4 * GB, duration_seconds=600)
    wait_until(lambda: status_of(session, a["id"]) == "running" and status_of(session, b["id"]) == "running",
               what="A、B 執行中")
    assert status_of(session, c["id"]) == "queued"
    a_blocks = blocks_of(kube, a["k8s_name"])
    assert len(a_blocks) == 1 and blocks_of(kube, c["k8s_name"]) == []
    jobs = {j["id"]: j for j in client.get(f"/api/projects/{p.id}/jobs", headers=h).json()}
    assert jobs[c["id"]]["position"] == 1 and "目前空 0 塊" in jobs[c["id"]]["wait_reason"]

    wait_until(lambda: status_of(session, c["id"]) == "running", timeout=120, what="A 失敗後 C 接上")
    row = db_job(session, a["id"])
    assert row.status == JobStatus.FAILED.value
    assert row.message and "工作失敗" in row.message, row.message
    assert row.finished_at is not None
    assert blocks_of(kube, c["k8s_name"]) == a_blocks, "C 接上 A 放出的區塊"
    assert blocks_of(kube, a["k8s_name"]) == []
    out = client.get(f"/api/projects/{p.id}/jobs/{a['id']}", headers=h).json()
    assert out["status"] == "failed" and out["suggested_vram_mib"] is None   # 一般失敗不是 OOM，不給建議值
    assert cq_usage(kube, EXCLUSIVE)["platform/gpu-block"] == "2"


def test_2b_shared_failure_returns_vram_quota(client, kube, wait_until, session, admin, make_project, member):
    p = make_project("P-sh", SHARED)
    h = member(p, "ra01")
    wait_until(lambda: True)
    a = submit(client, p, h, vram_mib=10 * GB, duration_seconds=20, fail=True)
    b = submit(client, p, h, vram_mib=8 * GB, duration_seconds=600)
    c = submit(client, p, h, vram_mib=10 * GB, duration_seconds=600)
    wait_until(lambda: status_of(session, a["id"]) == "running" and status_of(session, b["id"]) == "running",
               what="A、B 執行中")
    assert status_of(session, c["id"]) == "queued"
    assert cq_usage(kube, SHARED)["platform/vram-mib"] == str(18 * GB)
    shared = {q["queue"]: q for q in client.get("/api/admin/queues", headers=admin).json()}[SHARED]
    assert shared["capacity"]["used_mib"] == 18 * GB

    wait_until(lambda: status_of(session, c["id"]) == "running", timeout=120, what="A 失敗後 C 接上")
    row = db_job(session, a["id"])
    assert row.status == JobStatus.FAILED.value and "工作失敗" in (row.message or ""), row.message
    usage = kube.block_usage()
    assert sorted(n for n, _ in usage["b3"]) == sorted([b["k8s_name"], c["k8s_name"]])
    assert sum(v for _, v in usage["b3"]) == 18 * GB
    assert cq_usage(kube, SHARED)["platform/vram-mib"] == str(18 * GB), "A 的 10 GB 已歸還、C 接著用"
    shared = {q["queue"]: q for q in client.get("/api/admin/queues", headers=admin).json()}[SHARED]
    assert shared["capacity"]["used_mib"] == 18 * GB and shared["capacity"]["running"] == 2


# ---------------------------------------------------------------- 3. 取消執行中的工作

def test_3_cancel_running_releases_block(client, kube, wait_until, session, make_project, member):
    p = make_project("P-ex", EXCLUSIVE)
    h = member(p, "ra01")
    wait_until(lambda: True)
    a = submit(client, p, h, vram_mib=4 * GB, duration_seconds=600)
    b = submit(client, p, h, vram_mib=4 * GB, duration_seconds=600)
    c = submit(client, p, h, vram_mib=4 * GB, duration_seconds=600)
    wait_until(lambda: status_of(session, a["id"]) == "running" and status_of(session, b["id"]) == "running",
               what="A、B 執行中")
    a_blocks = blocks_of(kube, a["k8s_name"])
    assert status_of(session, c["id"]) == "queued"

    r = client.post(f"/api/projects/{p.id}/jobs/{a['id']}/cancel", headers=h)
    assert r.status_code == 200 and r.json()["status"] == "cancelled"
    wait_until(lambda: status_of(session, c["id"]) == "running", timeout=120, what="取消 A 後 C 接上")
    assert status_of(session, a["id"]) == "cancelled"
    assert a["k8s_name"] not in k8s_jobs(kube)
    assert blocks_of(kube, c["k8s_name"]) == a_blocks
    assert [x.target for x in audits(session, "job.cancel")] == [f"job:{a['id']}"]


# ---------------------------------------------------------------- 4. 設定變更造成「排不到」

def test_4_capacity_change_fails_unplaceable(client, kube, wait_until, session, admin, make_project, member,
                                             sent, restore_default):
    p = make_project("P-ex", EXCLUSIVE)
    h = member(p, "ra01")
    wait_until(lambda: True)
    x = submit(client, p, h, vram_mib=4 * GB, duration_seconds=600)
    wait_until(lambda: status_of(session, x["id"]) == "running", what="X 執行中")
    y = submit(client, p, h, gpu_count=2, vram_mib=4 * GB, duration_seconds=60)
    for _ in range(3):
        wait_until(lambda: True)
    assert status_of(session, y["id"]) == "queued"

    smaller = {"blocks": [{"id": "b1", "card": 0, "pool": EXCLUSIVE, "size_mib": 24576},
                          {"id": "b2", "card": 0, "pool": SHARED, "size_mib": None}]}
    r = client.put(CAPACITY, headers=admin, json=smaller)
    assert r.status_code == 409, r.text
    affected = r.json()["detail"]["affected"]
    assert [a["job_id"] for a in affected] == [y["id"]]
    assert "獨佔池只有 1 塊" in affected[0]["reason"], affected[0]
    assert status_of(session, y["id"]) == "queued", "未確認：不改任何東西"
    assert node_capacity(kube) == DEFAULT_NODE and cq_quota(kube, EXCLUSIVE)["platform/gpu-block"] == "2"

    r = client.put(CAPACITY, headers=admin, json=smaller | {"confirm": True})
    assert r.status_code == 200, r.text
    layout = r.json()["layout"]
    row = db_job(session, y["id"])
    assert row.status == JobStatus.FAILED.value
    assert "GPU 容量設定已由 admin01 修改" in row.message and "獨佔池只有 1 塊" in row.message, row.message
    assert y["k8s_name"] not in k8s_jobs(kube), "排不到的工作已從叢集刪除"
    assert status_of(session, x["id"]) == "running", "執行中的 X 不受影響"
    assert any(a["labels"].get("job_id") == str(y["id"]) and a["labels"]["user"] == "ra01" for a in sent), sent
    (audit,) = audits(session, "gpu_capacity.update")
    assert audit.detail["failed_jobs"] == [y["id"]]

    assert layout["exclusive"]["blocks"] == 1
    want_vram = layout["shared"]["total_mib"]
    assert node_capacity(kube) == {"platform/gpu-block": 1, "platform/vram-mib": want_vram,
                                   "platform/gpu-shared": 4}
    assert json.loads(node(kube).metadata.annotations["platform/gpu-capacity"]) == \
        {"platform/gpu-block": 1, "platform/vram-mib": want_vram, "platform/gpu-shared": 4}
    assert cq_quota(kube, EXCLUSIVE)["platform/gpu-block"] == "1"
    assert cq_quota(kube, SHARED)["platform/vram-mib"] == str(want_vram)

    # 改回預設（blocks 空清單＝預設區塊）
    r = client.put(CAPACITY, headers=admin, json={"blocks": [], "confirm": True})
    assert r.status_code == 200 and r.json()["settings"]["blocks_default"] is True
    assert node_capacity(kube) == DEFAULT_NODE
    assert cq_quota(kube, EXCLUSIVE)["platform/gpu-block"] == "2"
    assert cq_quota(kube, SHARED)["platform/vram-mib"] == "18778"


# ---------------------------------------------------------------- 5. 資源被清掉後自動補回

def test_5a_node_resources_restored(client, kube, tick, wait_until, session, make_project, member):
    p = make_project("P-ex", EXCLUSIVE)
    h = member(p, "ra01")
    tick()
    assert node_capacity(kube) == DEFAULT_NODE
    name = node(kube).metadata.name
    kubectl("patch", "node", name, "--subresource=status", "--type=merge", "-p",
            json.dumps({"status": {"capacity": {r: "0" for r in RESOURCES}}}))
    assert node_capacity(kube) == {r: 0 for r in RESOURCES}

    job = submit(client, p, h, vram_mib=4 * GB, duration_seconds=60)
    wait_until(lambda: status_of(session, job["id"]) == "running", timeout=120, what="補回後放行")
    assert node_capacity(kube) == DEFAULT_NODE
    # allocatable 由 kubelet 依 capacity 重新計算，會晚幾秒（排程用的 Kueue 配額不受影響）
    wait_until(lambda: int((node(kube).status.allocatable or {}).get("platform/gpu-block", 0)) == 2,
               timeout=60, what="allocatable 跟上 capacity")


def test_5b_admission_check_active_restored(client, kube, tick, wait_until, session, make_project, member):
    p = make_project("P-sh", SHARED)
    h = member(p, "ra01")
    tick()

    def active():
        ac = kube.custom.get_cluster_custom_object("kueue.x-k8s.io", "v1beta2", "admissionchecks",
                                                   "platform-gpu-placement")
        return {c["type"]: c["status"] for c in (ac.get("status") or {}).get("conditions") or []}.get("Active")

    assert active() == "True"
    kubectl("patch", "admissioncheck", "platform-gpu-placement", "--subresource=status", "--type=merge", "-p",
            json.dumps({"status": {"conditions": [{"type": "Active", "status": "False", "reason": "Tampered",
                                                   "message": "test", "lastTransitionTime": "2026-12-15T00:00:00Z",
                                                   "observedGeneration": 1}]}}))
    assert active() == "False"
    job = submit(client, p, h, vram_mib=2 * GB, duration_seconds=60)
    wait_until(lambda: status_of(session, job["id"]) == "running", timeout=120, what="補回 Active 後放行")
    assert active() == "True"


# ---------------------------------------------------------------- 6. API 重啟

def test_6_restart_rebuilds_block_usage(app, client, kube, tick, wait_until, session, make_project, member):
    from kubernetes import client as k8s
    from kubernetes import config
    from app.scheduling.kube import KubernetesJobBackend

    p = make_project("P-ex", EXCLUSIVE)
    h = member(p, "ra01")
    tick()
    x = submit(client, p, h, vram_mib=4 * GB, duration_seconds=600)
    wait_until(lambda: status_of(session, x["id"]) == "running", what="X 執行中")
    x_blocks = blocks_of(kube, x["k8s_name"])
    x_uid = k8s_jobs(kube)[x["k8s_name"]].metadata.uid
    assert x_blocks == ["b1"]

    # 「重啟」：全新的後端物件（沒有 layout、沒有任何記憶），資料庫不變
    api = config.new_client_from_config(context=LAB)
    fresh = KubernetesJobBackend(core=k8s.CoreV1Api(api), batch=k8s.BatchV1Api(api),
                                 custom=k8s.CustomObjectsApi(api), apps=k8s.AppsV1Api(api), namespace=NS,
                                 image="busybox:1.36")
    app.state.job_backend = fresh
    assert blocks_of(fresh, x["k8s_name"]) == ["b1"], "沒有 layout 也能從叢集讀出使用中的區塊"

    def tick2():
        capacity_settings.ensure_applied(session, fresh)
        reconcile.sync_capacity(session, fresh)
        reconcile.sync_active_jobs(session, fresh)
        session.commit()

    y = submit(client, p, h, vram_mib=4 * GB, duration_seconds=600)
    z = submit(client, p, h, vram_mib=4 * GB, duration_seconds=600)
    end = time.monotonic() + 120
    while status_of(session, y["id"]) != "running":
        assert time.monotonic() < end, "Y 沒有放行"
        tick2()
        time.sleep(1)
    for _ in range(3):
        tick2()
    assert blocks_of(fresh, y["k8s_name"]) == ["b2"], "不會把 X 使用中的 b1 再分給 Y"
    assert status_of(session, z["id"]) == "queued", "兩塊都在用，Z 等待"
    assert blocks_of(fresh, x["k8s_name"]) == ["b1"]
    assert status_of(session, x["id"]) == "running"
    assert k8s_jobs(fresh)[x["k8s_name"]].metadata.uid == x_uid, "X 沒有被重建或中斷"
    assert db_job(session, x["id"]).gpu_blocks == "b1"
    assert db_job(session, y["id"]).gpu_blocks == "b2"


# ---------------------------------------------------------------- 7. 超用與 OOM 建議值

def test_7a_shared_overuse_stops_job(client, kube, wait_until, session, make_project, member, sent, monkeypatch):
    p_sh, p_ex = make_project("P-sh", SHARED), make_project("P-ex", EXCLUSIVE)
    h_sh, h_ex = member(p_sh, "ra01"), member(p_ex, "ra02")
    reconcile._over_since.clear()
    wait_until(lambda: True)
    s = submit(client, p_sh, h_sh, vram_mib=4 * GB, duration_seconds=600)
    e = submit(client, p_ex, h_ex, vram_mib=4 * GB, duration_seconds=600)
    wait_until(lambda: status_of(session, s["id"]) == "running" and status_of(session, e["id"]) == "running",
               what="S、E 執行中")
    assert blocks_of(kube, s["k8s_name"]) == ["b3"]

    usage = {s["k8s_name"]: 6 * GB, e["k8s_name"]: 10 * GB}
    monkeypatch.setattr(kube, "gpu_usage", lambda: dict(usage))
    assert reconcile.sync_capacity(session, kube, now=1000)["overuse"] == 0
    assert reconcile.sync_capacity(session, kube, now=1029)["overuse"] == 0, "未滿 30 秒不停止"
    assert status_of(session, s["id"]) == "running"
    usage[s["k8s_name"]] = 5 * GB      # 回到容許範圍（宣告＋1 GB 以內）：計時重來
    reconcile.sync_capacity(session, kube, now=1031)
    usage[s["k8s_name"]] = 6 * GB
    assert reconcile.sync_capacity(session, kube, now=1040)["overuse"] == 0
    assert reconcile.sync_capacity(session, kube, now=1069)["overuse"] == 0
    assert reconcile.sync_capacity(session, kube, now=1070)["overuse"] == 1

    row = db_job(session, s["id"])
    assert row.status == JobStatus.FAILED.value
    assert "實際用到 6.0 GB，超過宣告 4.0 GB" in row.message and "建議把 VRAM 需求改成 7.0 GB" in row.message, \
        row.message
    assert row.peak_vram_mib == 6 * GB
    out = client.get(f"/api/projects/{p_sh.id}/jobs/{s['id']}", headers=h_sh).json()
    assert out["suggested_vram_mib"] == 7 * GB
    assert s["k8s_name"] not in k8s_jobs(kube)
    assert any(a["labels"].get("code") == "vram_overuse" for a in sent)
    assert audits(session, "job.vram_overuse")
    # 獨佔池只記錄不停止
    assert status_of(session, e["id"]) == "running" and db_job(session, e["id"]).peak_vram_mib == 10 * GB
    monkeypatch.setattr(kube, "gpu_usage", lambda: {})
    wait_until(lambda: blocks_of(kube, s["k8s_name"]) == [], what="S 的共享區塊釋放")
    assert cq_usage(kube, SHARED)["platform/vram-mib"] == "0"


def test_7b_runner_vram_oom_gives_suggestion(app, client, kube, wait_until, session, make_project, member,
                                             monkeypatch):
    sys.path.insert(0, str(PLATFORM / "training"))
    from trainer.runner import failure_message
    from app.training.models import TrainingRun

    p = make_project("P-ex", EXCLUSIVE)
    h = member(p, "ra01")
    wait_until(lambda: True)
    job = submit(client, p, h, vram_mib=4 * GB, duration_seconds=25, fail=True)
    token = "tok-oom"
    run = TrainingRun(project_id=p.id, job_id=job["id"], name="oom", kind="image_classification",
                      executor="template", config={}, seed=42, status="queued",
                      io_token_hash=hashlib.sha256(token.encode()).hexdigest(), created_by="ra01")
    session.add(run)
    session.commit()
    run_id = run.id
    wait_until(lambda: status_of(session, job["id"]) == "running", what="訓練工作執行中")
    monkeypatch.setattr(kube, "gpu_usage", lambda: {job["k8s_name"]: 6000})
    reconcile.sync_capacity(session, kube)
    assert db_job(session, job["id"]).peak_vram_mib == 6000
    monkeypatch.setattr(kube, "gpu_usage", lambda: {})

    log = ("Epoch 1/2\nTraceback (most recent call last):\n"
           "tensorflow.python.framework.errors_impl.ResourceExhaustedError: OOM when allocating tensor with "
           "shape[16,64,256,256] on /job:localhost/replica:0/task:0/device:GPU:0\n")
    message = failure_message(1, log, vram_limit=4 * GB)
    assert message.startswith("VRAM_OOM：")
    r = client.post(f"/api/job-io/runs/{run_id}/complete", headers={"X-Job-Token": token},
                    json={"status": "failed", "message": message})
    assert r.status_code == 200, r.text

    def done():
        reconcile.sync_active_runs(session, app.state, kube)
        return status_of(session, job["id"]) == "failed"
    wait_until(done, timeout=120, what="工作結束")
    session.expire_all()
    got = client.get(f"/api/projects/{p.id}/training/runs/{run_id}", headers=h).json()
    assert got["status"] == "failed" and got["message"].startswith("VRAM_OOM")
    assert got["gpu"]["suggested_vram_mib"] == 7 * GB, got["gpu"]      # 6000 × 1.15 = 6900 → 7 GB
    out = client.get(f"/api/projects/{p.id}/jobs/{job['id']}", headers=h).json()
    assert out["suggested_vram_mib"] == 7 * GB, \
        f"工作 API（job_out）沒有建議值：message={out['message']!r}，suggested={out['suggested_vram_mib']}"
