"""GPU 號碼牌排程與 VRAM 預估（docs/specs/gpu-ticket-vram.md 第 7、9 節）。

驗收模式：1 張卡（97,887 MiB）→ 獨佔 24 GB × 2、共享其餘（扣常駐 24 GB 後任務上限 18,778 MiB）。
"""
import pytest
from sqlalchemy import select

from app.models import AuditLog
from app.scheduling import capacity, estimate, notify, reconcile
from app.scheduling.backend import FakeJobBackend, JobSpec
from app.scheduling.capacity import EXCLUSIVE, SHARED, CapacitySettings
from app.scheduling.models import GpuTicket, Job
from app.scheduling.states import JobStatus

GB = 1024
CAPACITY = "/api/admin/cluster/gpu-capacity"


def acceptance_backend() -> FakeJobBackend:
    b = FakeJobBackend()
    b.add_gpu_card(0, "GPU-accept-0", 97887, "maies")
    b.configure_capacity(capacity.compute(b.cards(), CapacitySettings()))
    return b


def gspec(name, pool=EXCLUSIVE, *, count=1, vram=20 * GB, duration=10):
    return JobSpec(name=name, queue=pool, pool=pool, gpus=count, gpu_count=count, vram_mib=vram,
                   duration_seconds=duration, labels={"platform/job-id": name})


def states(b, *names):
    return [b.get(n).state for n in names]


# ---------------------------------------------------------------- 假後端（區塊語意）

def test_acceptance_layout_numbers():
    b = acceptance_backend()
    layout = b.layout
    assert [blk.pool for blk in layout.blocks] == [EXCLUSIVE, EXCLUSIVE, SHARED]
    assert layout.exclusive_max_vram_mib == 24576 and layout.exclusive_count == 2
    assert layout.shared_max_vram_mib == 92506 - 2 * 24576 - 24576


def test_e1_e2_exclusive_blocks():
    b = acceptance_backend()
    b.submit(gspec("e1", vram=20 * GB))
    assert states(b, "e1") == [JobStatus.RUNNING]
    assert b.job_blocks("e1") == ["b1"]                      # 號碼最小的空區塊
    b.submit(gspec("e2", count=2, vram=24 * GB))
    assert states(b, "e2") == [JobStatus.QUEUED]              # 要 2 塊，只空 1 塊
    b.advance(10)
    assert states(b, "e2") == [JobStatus.RUNNING] and sorted(b.job_blocks("e2")) == ["b1", "b2"]


def test_e5_strict_fifo_head_blocks_later_jobs():
    b = acceptance_backend()
    b.submit(gspec("a", duration=10))
    b.submit(gspec("one", count=2, duration=5))
    b.submit(gspec("two", count=1, duration=5))
    assert states(b, "a", "one", "two") == [JobStatus.RUNNING, JobStatus.QUEUED, JobStatus.QUEUED]
    b.advance(10)
    assert states(b, "one", "two") == [JobStatus.RUNNING, JobStatus.QUEUED]
    b.advance(5)
    assert states(b, "two") == [JobStatus.RUNNING]
    assert b.start_order() == ["a", "one", "two"]


def test_s3_s4_shared_vram_and_concurrency():
    b = acceptance_backend()
    limit = b.layout.shared_max_vram_mib
    b.submit(gspec("run", SHARED, vram=12 * GB, duration=10))
    b.submit(gspec("one", SHARED, vram=10 * GB))
    b.submit(gspec("two", SHARED, vram=2 * GB))
    assert limit < 22 * GB
    assert states(b, "run", "one", "two") == [JobStatus.RUNNING, JobStatus.QUEUED, JobStatus.QUEUED]
    b.advance(10)
    assert states(b, "one", "two") == [JobStatus.RUNNING, JobStatus.RUNNING]

    c = acceptance_backend()
    for i in range(5):
        c.submit(gspec(f"s{i}", SHARED, vram=GB))
    assert [c.get(f"s{i}").state for i in range(5)] == [JobStatus.RUNNING] * 4 + [JobStatus.QUEUED]
    usage = c.block_usage()
    assert len(usage["b3"]) == 4 and usage["b1"] == []


def test_gpu_usage_is_injectable_and_only_for_running_jobs():
    b = acceptance_backend()
    b.submit(gspec("a", SHARED, vram=GB))
    b.set_gpu_usage("a", 3000)
    b.set_gpu_usage("ghost", 10)
    assert b.gpu_usage() == {"a": 3000}


def test_default_fake_simulates_three_cards():
    b = FakeJobBackend()
    layout = capacity.compute(b.cards(), CapacitySettings())
    assert layout.exclusive_count == 2 and len(layout.shared) == 1
    b.configure_capacity(layout)
    b.submit(gspec("x", vram=GB))
    (row,) = b.allocations()
    assert (row.node, row.gpu_index, row.slot) == ("gpu-exclusive-1", 0, 0)


# ---------------------------------------------------------------- API：送出、號碼牌、拒絕

@pytest.fixture
def sent():
    out = []
    notify.set_sender(out.extend)
    yield out
    notify.set_sender(None)


@pytest.fixture
def accept(app):
    b = FakeJobBackend()
    b.add_gpu_card(0, "GPU-accept-0", 97887, "maies")
    app.state.job_backend = b
    return b


def post(client, project, headers, **body):
    return client.post(f"/api/projects/{project.id}/jobs", headers=headers, json={"kind": "training", **body})


def test_e3_vram_exceeds_block_is_422_with_four_parts(client, accept, session, make_project, member, sent):
    p = make_project("P-ex", "gpu-exclusive")
    headers = member(p, "ra01")
    r = post(client, p, headers, vram_mib=25 * GB)
    assert r.status_code == 422
    detail = r.json()["detail"]
    assert detail["code"] == "vram_exceeds_block"
    assert detail["title"] == "不允許送出：VRAM 需求超過獨佔區塊上限"
    assert detail["reason"] == "這個任務每塊需要 25.0 GB，獨佔池每塊最多 24.0 GB"
    # 驗收模式的兩個獨佔區塊在同一張卡：提示改申請 2 塊（合併使用）
    assert detail["action"] == ("把區塊數改成 2 塊（驗收模式的獨佔區塊在同一張卡，多塊可合併使用，每塊 12.5 GB），"
                                "或把 VRAM 需求改成 24 GB 以下")
    assert detail["technical"] == "vram_exceeds_block（需要 25600 MiB，上限 24576 MiB）"
    assert session.scalars(select(Job)).all() == []
    audit = session.scalar(select(AuditLog).where(AuditLog.action == "job.reject"))
    assert audit.result == "failure" and audit.detail["code"] == "vram_exceeds_block"
    assert sent and sent[0]["labels"]["user"] == "ra01" and sent[0]["labels"]["category"] == "job-failure"
    # 沒有取號：下一件拿到 1 號
    ok = post(client, p, headers, vram_mib=20 * GB)
    assert ok.status_code == 201 and ok.json()["ticket_no"] == 1


def test_e4_gpu_count_exceeds_pool(client, accept, make_project, member, sent):
    p = make_project("P-ex", "gpu-exclusive")
    r = post(client, p, member(p, "ra01"), gpu_count=3)
    assert r.status_code == 422 and r.json()["detail"]["code"] == "gpu_count_exceeds_pool"
    assert "獨佔池只有 2 塊" in r.json()["detail"]["reason"]


def test_s2_shared_vram_exceeds_pool(client, accept, make_project, member, sent):
    p = make_project("P-sh", "gpu-shared")
    r = post(client, p, member(p, "ra01"), vram_mib=21 * GB, gpu_count=3)
    assert r.status_code == 422 and r.json()["detail"]["code"] == "vram_exceeds_pool"


def test_tickets_per_pool_and_job_out_fields(client, accept, make_project, member):
    p1, p2 = make_project("P-ex", "gpu-exclusive"), make_project("P-sh", "gpu-shared")
    h1, h2 = member(p1, "ra01"), member(p2, "ra02")
    a = post(client, p1, h1, vram_mib=20 * GB, duration_seconds=100).json()
    b = post(client, p1, h1, gpu_count=2, vram_mib=20 * GB).json()
    c = post(client, p1, h1, vram_mib=GB).json()
    s = post(client, p2, h2).json()
    assert [a["ticket_no"], b["ticket_no"], c["ticket_no"], s["ticket_no"]] == [1, 2, 3, 1]
    assert (b["gpu_count"], b["vram_mib"], b["vram_source"]) == (2, 20 * GB, "user")
    assert (s["gpu_count"], s["vram_source"], s["vram_mib"]) == (1, "default", 4096)
    jobs = {j["id"]: j for j in client.get(f"/api/projects/{p1.id}/jobs", headers=h1).json()}
    assert jobs[a["id"]]["status"] == "running" and jobs[a["id"]]["gpu_blocks"] in ("", "b1")
    assert jobs[b["id"]]["position"] == 1
    assert jobs[b["id"]]["wait_reason"].startswith("輪到你了，等待資源：需要 2 塊，目前空 1 塊")
    assert jobs[c["id"]]["position"] == 2 and jobs[c["id"]]["wait_reason"] == "前面還有 1 個號碼（#2）"


def test_backend_failure_rolls_back_ticket(client, accept, session, make_project, member, monkeypatch):
    p = make_project("P-ex", "gpu-exclusive")
    headers = member(p, "ra01")
    assert post(client, p, headers, vram_mib=GB).json()["ticket_no"] == 1

    def boom(spec):
        raise RuntimeError("kueue down")
    monkeypatch.setattr(accept, "submit", boom)
    assert post(client, p, headers, vram_mib=GB).status_code == 503
    monkeypatch.undo()
    assert post(client, p, headers, vram_mib=GB).json()["ticket_no"] == 2
    session.expire_all()
    assert session.get(GpuTicket, EXCLUSIVE).next_no == 3


def test_queue_overview_has_capacity_and_ticket(client, accept, admin, make_project, member):
    p = make_project("P-sh", "gpu-shared")
    headers = member(p, "ra01")
    post(client, p, headers, vram_mib=12 * GB, duration_seconds=100)
    post(client, p, headers, vram_mib=10 * GB)
    queues = {q["queue"]: q for q in client.get("/api/admin/queues", headers=admin).json()}
    shared = queues[SHARED]
    assert shared["capacity"]["used_mib"] == 12 * GB and shared["capacity"]["running"] == 1
    assert shared["capacity"]["max_concurrent"] == 4 and shared["capacity"]["resident_mib"] == 24576
    (waiting,) = shared["waiting"]
    assert waiting["ticket_no"] == 2 and waiting["vram_mib"] == 10 * GB
    assert "需要 10.0 GB，可用最多" in waiting["wait_reason"]
    assert queues[EXCLUSIVE]["capacity"] == {"blocks": 2, "used_blocks": 0, "max_vram_mib": 24576}


# ---------------------------------------------------------------- 設定 API

def test_capacity_get_preview_and_confirm(client, accept, admin, session, make_project, member, sent):
    got = client.get(CAPACITY, headers=admin).json()
    assert got["error"] is None and got["layout"]["exclusive"]["max_vram_mib"] == 24576
    assert got["settings"]["blocks_default"] is True and len(got["settings"]["blocks"]) == 3
    assert got["cards"] == [{"index": 0, "uuid": "GPU-accept-0", "total_mib": 97887, "node": "maies"}]
    assert got["settings"]["updated_by"] == "系統（部署時自動建立）"     # 沒有人改過時不是空白（G5-12）

    p = make_project("P-ex", "gpu-exclusive")
    headers = member(p, "ra01")
    post(client, p, headers, gpu_count=2, vram_mib=GB, duration_seconds=100)
    queued = post(client, p, headers, vram_mib=22 * GB).json()          # 排隊中，22 GB

    smaller = {"blocks": [{"id": "b1", "card": 0, "pool": EXCLUSIVE, "size_mib": 20 * GB},
                          {"id": "b2", "card": 0, "pool": EXCLUSIVE, "size_mib": 20 * GB},
                          {"id": "b3", "card": 0, "pool": SHARED, "size_mib": None}]}
    preview = client.post(CAPACITY + "/preview", headers=admin, json=smaller).json()
    assert [a["job_id"] for a in preview["affected"]] == [queued["id"]]
    bad = client.post(CAPACITY + "/preview", headers=admin,
                      json={"blocks": [{"id": "b1", "card": 9, "pool": EXCLUSIVE, "size_mib": 1}]}).json()
    assert bad["layout"] is None and bad["error"]

    r = client.put(CAPACITY, headers=admin, json=smaller)
    assert r.status_code == 409 and r.json()["detail"]["affected"][0]["job_id"] == queued["id"]
    r = client.put(CAPACITY, headers=admin, json=smaller | {"confirm": True})
    assert r.status_code == 200 and r.json()["layout"]["exclusive"]["max_vram_mib"] == 20 * GB
    assert client.get(CAPACITY, headers=admin).json()["settings"]["updated_by"] == "admin01"
    session.expire_all()
    job = session.get(Job, queued["id"])
    assert job.status == JobStatus.FAILED.value and "GPU 容量設定已由 admin01 修改" in job.message
    assert accept.layout.exclusive_max_vram_mib == 20 * GB            # 已套用到後端
    assert session.scalar(select(AuditLog).where(AuditLog.action == "gpu_capacity.update")) is not None
    assert any(a["labels"].get("job_id") == str(queued["id"]) for a in sent)


def test_invalid_capacity_put_is_422(client, accept, admin):
    r = client.put(CAPACITY, headers=admin, json={"blocks": [{"id": "b1", "card": 0, "pool": EXCLUSIVE,
                                                              "size_mib": 200000}]})
    assert r.status_code == 422 and r.json()["detail"]["code"] == "invalid_capacity"


def test_legacy_shared_scheduling_writes_new_settings(client, accept, admin):
    client.put("/api/admin/cluster/shared-scheduling", headers=admin,
               json={"time_slice_replicas": 2, "job_timeout_minutes": 15})
    got = client.get(CAPACITY, headers=admin).json()["settings"]
    assert (got["max_concurrent_shared"], got["job_timeout_minutes"]) == (2, 15)
    assert accept.layout.settings.max_concurrent_shared == 2


def test_capacity_endpoints_admin_only(client, accept, add_user):
    _, headers = add_user("user01")
    assert client.get(CAPACITY, headers=headers).status_code == 403
    assert client.put(CAPACITY, headers=headers, json={}).status_code == 403


# ---------------------------------------------------------------- VRAM 預估

def test_estimate_order_and_history(session):
    key = estimate.make_key("image_classification", "resnet50", 224, 16)
    assert estimate.resolve(session, kind="training", key=key).source == "default"
    assert estimate.resolve(session, kind="training", key=key, user_mib=5000).source == "user"
    assert estimate.resolve(session, kind="training", key=key, user_mib=5000, override_mib=7000).vram_mib == 7000
    for peak in (4000, 5000, 6000):
        session.add(Job(project_id=1, user="u", kind="training", queue=EXCLUSIVE, status="succeeded",
                        estimate_key=key, peak_vram_mib=peak))
    session.commit()
    got = estimate.resolve(session, kind="training", key=key)
    assert got.source == "history" and got.vram_mib == int(-(-5900 * 1.15 // 1))


def test_estimate_benchmark(session, tmp_path):
    path = tmp_path / "bench.json"
    path.write_text('[{"template": "image_segmentation", "backbone": "resnet50", "image_size": 512, '
                    '"batch_size": 8, "peak_mib": 10000}]', encoding="utf-8")
    estimate.load_benchmarks(session, path, force=True)
    key = estimate.make_key("image_segmentation", "resnet50", 512, 8)
    got = estimate.resolve(session, kind="training", key=key)
    assert got.source == "benchmark" and got.vram_mib == int(-(-(10000 + 600) * 1.15 // 1))


def test_vram_estimate_api(client, accept, make_project, member):
    p = make_project("P-sh", "gpu-shared")
    headers = member(p, "ra01")
    r = client.get(f"/api/projects/{p.id}/vram-estimate", headers=headers,
                   params={"template": "image_classification", "backbone": "resnet50", "image_size": 224,
                           "batch_size": 16})
    body = r.json()
    assert r.status_code == 200 and body["source"] == "default" and body["vram_mib"] == 8192
    assert body["source_label"] == "範本預設值"
    assert body["limits"]["pool"] == SHARED and body["limits"]["max_gpu_count"] == 1


def test_suggested_value_after_oom(session):
    job = Job(project_id=1, user="u", kind="training", queue=EXCLUSIVE, status="failed", vram_mib=4 * GB,
              peak_vram_mib=6000, message="VRAM_OOM：記憶體不足")
    from app.scheduling.service import job_out
    assert job_out(job)["suggested_vram_mib"] == 7 * GB          # 6000 × 1.15 = 6900 → 7 GB


# ---------------------------------------------------------------- 同步迴圈

def test_reconcile_peak_and_shared_overuse(client, accept, session, make_project, member, sent):
    p = make_project("P-sh", "gpu-shared")
    headers = member(p, "ra01")
    job = post(client, p, headers, vram_mib=4 * GB, duration_seconds=1000).json()
    accept.set_gpu_usage(job["k8s_name"], 5 * GB)           # 超過但沒超過 1 GB 容許
    reconcile.sync_capacity(session, accept, now=0)
    session.expire_all()
    assert session.get(Job, job["id"]).peak_vram_mib == 5 * GB
    accept.set_gpu_usage(job["k8s_name"], 6 * GB)           # 超過宣告 + 1 GB
    assert reconcile.sync_capacity(session, accept, now=100)["overuse"] == 0
    assert reconcile.sync_capacity(session, accept, now=131)["overuse"] == 1
    session.expire_all()
    row = session.get(Job, job["id"])
    assert row.status == JobStatus.FAILED.value and "實際用到 6.0 GB，超過宣告 4.0 GB" in row.message
    assert client.get(f"/api/projects/{p.id}/jobs/{job['id']}", headers=headers).json()["suggested_vram_mib"] \
        == 7 * GB
    assert accept.get(job["k8s_name"]) is None


def test_reconcile_fails_unplaceable_queued_jobs(client, accept, session, make_project, member, sent):
    p = make_project("P-ex", "gpu-exclusive")
    headers = member(p, "ra01")
    post(client, p, headers, gpu_count=2, vram_mib=GB, duration_seconds=100)
    queued = post(client, p, headers, vram_mib=22 * GB).json()
    # 設定被改小（例如直接改資料庫或卡被移除）：同步迴圈發現排不到
    from app.scheduling.models import GpuCapacitySettings
    row = session.get(GpuCapacitySettings, 1)
    row.blocks = [{"id": "b1", "card": 0, "pool": EXCLUSIVE, "size_mib": 20 * GB},
                  {"id": "b2", "card": 0, "pool": EXCLUSIVE, "size_mib": 20 * GB},
                  {"id": "b3", "card": 0, "pool": SHARED, "size_mib": None}]
    session.commit()
    assert reconcile.sync_capacity(session, accept)["unplaceable"] == 1
    session.expire_all()
    assert session.get(Job, queued["id"]).status == JobStatus.FAILED.value


# ---------------------------------------------------------------- 驗收修正：孤兒 Job、OOM 建議值、監控頻率

def test_submit_lost_response_compensates_by_deleting_the_created_job(client, accept, session, make_project, member,
                                                                      sent):
    """叢集其實建好了 Job、但回應遺失：API 回 503、回滾，並補償刪除叢集那件（否則成為孤兒占用區塊）。"""
    p = make_project("P-ex", "gpu-exclusive")
    headers = member(p, "ra01")
    real = accept.submit
    created = []

    def lost(spec):
        real(spec)
        created.append(spec.name)
        raise TimeoutError("Gateway Timeout")
    accept.submit = lost
    r = post(client, p, headers, vram_mib=GB, duration_seconds=100)
    assert r.status_code == 503
    assert created and accept.get(created[0]) is None
    assert session.scalar(select(Job).where(Job.k8s_name == created[0])) is None

    def lost_and_cancel_fails(spec):
        real(spec)
        created.append(spec.name)
        raise TimeoutError("Gateway Timeout")
    accept.submit = lost_and_cancel_fails
    accept.cancel = lambda name: (_ for _ in ()).throw(ConnectionError("down"))   # 補償刪除也失敗：只記 log
    assert post(client, p, headers, vram_mib=GB, duration_seconds=100).status_code == 503
    assert accept.get(created[-1]) is not None


def test_reconcile_cleans_orphans_older_than_grace(client, accept, session, make_project, member, sent):
    p = make_project("P-ex", "gpu-exclusive")
    headers = member(p, "ra01")
    known = post(client, p, headers, vram_mib=GB, duration_seconds=1000).json()
    accept.add_orphan("job-old-orphan", age_seconds=121)
    accept.add_orphan("job-new-orphan", age_seconds=30)     # 可能是別的交易剛建立、還沒 commit
    now = accept.epoch.timestamp() + accept.now
    assert reconcile.cleanup_orphans(session, accept, now=now) == 1
    names = set(accept.list_job_names())
    assert "job-old-orphan" not in names and {"job-new-orphan", known["k8s_name"]} <= names
    # 資料庫記的是目前名稱（reorder／hold 恢復後改名）：用舊名稱建的叢集 Job 是孤兒，新名稱那件保留
    row = session.get(Job, known["id"])
    row.k8s_name = "job-renamed"
    session.commit()
    # 叢集同時有舊名稱（例：重建後舊的沒刪成）與新名稱的 Job
    accept._jobs["job-renamed"] = accept._jobs[known["k8s_name"]]
    assert reconcile.cleanup_orphans(session, accept, now=now + 1000) == 2      # 舊名稱＋過了寬限的 job-new-orphan
    assert set(accept.list_job_names()) == {"job-renamed"}
    # 後端沒有 list_job_names（舊版）：跳過
    assert reconcile.cleanup_orphans(session, object()) == 0
    # sync_active_jobs 會順便清
    accept.add_orphan("job-x", age_seconds=500)
    assert reconcile.sync_active_jobs(session, accept)["orphans"] == 1


def test_runner_vram_oom_message_reaches_job_api_and_survives_cluster_failure(client, accept, session, make_project,
                                                                              member, sent):
    import hashlib
    from app.training import service as training
    from app.training.models import TrainingRun

    p = make_project("P-ex", "gpu-exclusive")
    headers = member(p, "ra01")
    job = post(client, p, headers, vram_mib=4 * GB, duration_seconds=10, fail=True).json()
    accept.set_gpu_usage(job["k8s_name"], 6000)
    reconcile.sync_capacity(session, accept, now=0)
    run = TrainingRun(project_id=p.id, job_id=job["id"], name="oom", kind="image_classification",
                      executor="template", config={}, seed=42, status="queued",
                      io_token_hash=hashlib.sha256(b"t").hexdigest(), created_by="ra01")
    session.add(run)
    session.commit()
    message = "VRAM_OOM：訓練用到的 GPU 記憶體超過上限 4.0 GB"
    training.io_complete(session, run, status="failed", message=message)
    assert session.get(Job, job["id"]).message == message
    accept.advance(10)                                       # 叢集回報「工作失敗：BackoffLimitExceeded」
    accept._jobs[job["k8s_name"]].message = "工作失敗：BackoffLimitExceeded"
    reconcile.sync_active_jobs(session, accept)
    session.expire_all()
    row = session.get(Job, job["id"])
    assert row.status == JobStatus.FAILED.value and row.message == message
    out = client.get(f"/api/projects/{p.id}/jobs/{job['id']}", headers=headers).json()
    assert out["suggested_vram_mib"] == 7 * GB             # 6000 × 1.15 = 6900 → 7 GB


def test_usage_seconds_defaults_to_10_and_falls_back_to_job_sync():
    assert reconcile.usage_seconds({}) == 10
    assert reconcile.usage_seconds({"GPU_USAGE_SECONDS": "5"}) == 5
    assert reconcile.usage_seconds({"GPU_USAGE_SECONDS": "x"}) == 10
    assert reconcile.usage_seconds({"GPU_USAGE_SECONDS": "0", "JOB_SYNC_SECONDS": "45"}) == 45


def test_background_loop_reads_usage_more_often_than_job_sync(app, monkeypatch):
    import threading
    import time as _time

    calls = {"capacity": 0, "jobs": 0}
    done = threading.Event()
    monkeypatch.setattr(reconcile, "sync_capacity", lambda s, b: calls.__setitem__("capacity", calls["capacity"] + 1))

    def jobs(s, b):
        calls["jobs"] += 1
        done.set()
    monkeypatch.setattr(reconcile, "sync_active_jobs", jobs)
    monkeypatch.setattr(reconcile, "sync_active_runs", lambda s, st, b: None)
    app.state.job_backend = FakeJobBackend()
    thread = reconcile.start(app, {"JOB_BACKEND": "fake", "JOB_SYNC_SECONDS": "0.5", "GPU_USAGE_SECONDS": "0.1"})
    try:
        assert done.wait(5)
        _time.sleep(0.05)
    finally:
        app.state.job_sync_stop.set()
        thread.join(5)
    assert calls["jobs"] >= 1 and calls["capacity"] >= 3 * calls["jobs"]


# ---------------------------------------------------------------- 驗收模式：同卡多塊平分預估值（2026-12-15 T0-6 後）

def test_same_card_multi_block_splits_estimate_but_not_user_value():
    from app.scheduling import tickets
    one = capacity.compute([capacity.Card(0, "g", 97887, "n")], CapacitySettings())
    three = capacity.compute([capacity.Card(i, f"g{i}", 97887, "n") for i in range(3)], CapacitySettings())
    total = 30841                                     # resnet50 512 分割：(26219+600)×1.15
    assert tickets.exclusive_same_card(one) and not tickets.exclusive_same_card(three)
    assert tickets.per_block_vram(one, EXCLUSIVE, 2, total, "benchmark") == 15421
    assert tickets.per_block_vram(one, EXCLUSIVE, 2, total, "user") == total        # 使用者填的是每塊
    assert tickets.per_block_vram(three, EXCLUSIVE, 2, total, "benchmark") == total  # 不同卡：範本只用一張
    assert tickets.per_block_vram(one, SHARED, 1, total, "benchmark") == total
    p = tickets.limit_problem(one, EXCLUSIVE, 1, total, source="benchmark")
    assert p.code == "vram_exceeds_block" and p.action.startswith("把區塊數改成 2 塊")
    assert tickets.limit_problem(one, EXCLUSIVE, 2, 15421, source="benchmark") is None


def test_vram_estimate_api_reports_per_block_and_total(client, accept, session, make_project, member):
    from app.scheduling.models import VramBenchmark
    from app.scheduling.estimate import DEFAULT_GPU_PRODUCT
    p = make_project("P-split", "gpu-exclusive")
    headers = member(p, "ra01")
    session.add(VramBenchmark(template="image_segmentation", backbone="resnet50", image_size=512, batch_size=8,
                              gpu_product=DEFAULT_GPU_PRODUCT, peak_mib=26780, source="admin"))
    session.commit()
    q = "kind=training&template=image_segmentation&backbone=resnet50&image_size=512&batch_size=8"
    r1 = client.get(f"/api/projects/{p.id}/vram-estimate?{q}", headers=headers).json()
    assert r1["problem"]["code"] == "vram_exceeds_block" and r1["total_vram_mib"] == r1["vram_mib"]
    r2 = client.get(f"/api/projects/{p.id}/vram-estimate?{q}&gpu_count=2", headers=headers).json()
    assert r2["problem"] is None and r2["vram_mib"] == -(-r2["total_vram_mib"] // 2)
