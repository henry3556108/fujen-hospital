"""工作失敗的處理（2026-12-18）：卡住的工作由平台標失敗（不再看起來無限重試）、失敗原因分類與白話、
示範用失敗另計、管理員標為已處理、手動重新送出的次數、最長執行時間。"""
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace as NS

from app.audit import AuditLog
from app.scheduling import failures, reconcile, service
from app.scheduling.backend import BackendJob, JobSpec
from app.scheduling.kube import build_job_manifest, never_fits, stuck_problem
from app.scheduling.models import Job
from app.scheduling.states import JobStatus

NOW = datetime(2026, 12, 18, 12, 0, tzinfo=timezone.utc)


def _pod(age_s, *, waiting=None, message="", scheduled=None):
    cs = [NS(state=NS(waiting=NS(reason=waiting, message=message), terminated=None), image="platform-trainer:x")] \
        if waiting else []
    conds = [NS(type="PodScheduled", status="False", reason="Unschedulable", message="0/1 nodes are available")] \
        if scheduled == "unschedulable" else []
    return NS(metadata=NS(creation_timestamp=NOW - timedelta(seconds=age_s)),
              status=NS(container_statuses=cs, conditions=conds))


# ---------- Job 設定：不重跑、有最長執行時間 ----------

def test_manifest_never_restarts_and_has_deadline():
    spec = JobSpec(name="job-1-a", queue="gpu-exclusive", pool="gpu-exclusive", gpus=0, duration_seconds=5, labels={},
                   timeout_seconds=3600, image="platform-trainer:1", command=("python", "-m", "x"))
    m = build_job_manifest(spec, namespace="platform-jobs", image="busybox")
    assert m["spec"]["backoffLimit"] == 0
    assert m["spec"]["template"]["spec"]["restartPolicy"] == "Never"
    assert m["spec"]["activeDeadlineSeconds"] == 3600


def test_max_runtime_setting():
    assert service.max_runtime_seconds({}) == 24 * 3600
    assert service.max_runtime_seconds({"JOB_MAX_RUNTIME_MINUTES": "90"}) == 5400
    assert service.max_runtime_seconds({"JOB_MAX_RUNTIME_MINUTES": "0"}) is None
    assert service.max_runtime_seconds({"JOB_MAX_RUNTIME_MINUTES": "abc"}) == 24 * 3600


def test_exclusive_and_cpu_jobs_get_a_deadline(client, backend, session, make_project, member, monkeypatch):
    monkeypatch.setenv("JOB_MAX_RUNTIME_MINUTES", "30")
    p = make_project("P-deadline", "gpu-exclusive")
    ra = member(p, "ra01")
    seen = []
    real = backend.submit
    monkeypatch.setattr(backend, "submit", lambda spec: (seen.append(spec), real(spec)))
    for kind in ("training", "data-cleaning"):
        assert client.post(f"/api/projects/{p.id}/jobs", headers=ra, json={"kind": kind}).status_code == 201
    assert [s.timeout_seconds for s in seen] == [1800, 1800]


# ---------- 卡住的判斷（只看錯誤狀態，時間以 Pod 建立時間計） ----------

def test_image_never_pull_fails_after_one_minute():
    assert stuck_problem([_pod(30, waiting="ErrImageNeverPull")], NOW) is None
    code, text = stuck_problem([_pod(61, waiting="ErrImageNeverPull", message="image not present")], NOW)
    assert code == "image" and "ErrImageNeverPull" in text and "platform-trainer:x" in text


def test_image_pull_backoff_fails_after_five_minutes():
    assert stuck_problem([_pod(299, waiting="ImagePullBackOff")], NOW) is None
    assert stuck_problem([_pod(301, waiting="ImagePullBackOff")], NOW)[0] == "image"


def test_container_creating_is_never_stuck():
    """第一次拉大型 GPU 映像可能很久：ContainerCreating 不算卡住。"""
    assert stuck_problem([_pod(3600, waiting="ContainerCreating")], NOW) is None


def test_unschedulable_after_ten_minutes():
    assert stuck_problem([_pod(500, scheduled="unschedulable")], NOW) is None
    assert stuck_problem([_pod(601, scheduled="unschedulable")], NOW)[0] == "unschedulable"


def test_never_fits_reads_kueue_message():
    # 2026-12-18 在 kind 叢集實測的 Kueue 訊息
    msg = ("couldn't assign flavors to pod set main: insufficient quota for memory in flavor cpu-data, previously "
           "considered podsets requests (0) + current podset request (40Gi) > maximum capacity (24Gi)")
    wl = {"status": {"conditions": [{"type": "QuotaReserved", "status": "False", "reason": "Pending", "message": msg}]}}
    code, text = never_fits([wl])
    assert code == "capacity" and "40Gi" in text
    busy = {"status": {"conditions": [{"type": "QuotaReserved", "status": "False",
                                       "message": "insufficient unused quota for cpu in flavor cpu-data, 2 more needed"}]}}
    assert never_fits([busy]) is None      # 只是暫時滿了：照常排隊


# ---------- 同步：卡住的工作標失敗、刪除 Job、寫稽核 ----------

def test_stuck_job_is_failed_cancelled_and_audited(client, backend, session, make_project, member, monkeypatch):
    p = make_project("P-stuck", "gpu-exclusive")
    ra = member(p, "ra01")
    job_id = client.post(f"/api/projects/{p.id}/jobs", headers=ra, json={"kind": "training"}).json()["id"]
    name = session.get(Job, job_id).k8s_name
    cancelled = []
    monkeypatch.setattr(backend, "cancel", lambda n: cancelled.append(n))
    monkeypatch.setattr(backend, "get", lambda n: BackendJob(
        state=JobStatus.QUEUED, problem_code="image", problem="工作映像拉不到（ErrImageNeverPull）"))
    reconcile.sync_active_jobs(session, backend)
    job = session.get(Job, job_id)
    assert job.status == JobStatus.FAILED.value and job.failure_code == "image"
    assert cancelled == [name]                           # 刪除叢集 Job：kubelet 不再重拉
    log = session.query(AuditLog).filter_by(action="job.stuck").one()
    assert log.target == f"job:{job_id}" and log.detail["code"] == "image"
    # 已失敗：之後的同步不再動它（不會一直重試）
    reconcile.sync_active_jobs(session, backend)
    assert session.query(AuditLog).filter_by(action="job.stuck").count() == 1


# ---------- 原因分類（舊紀錄不改寫，讀取時判斷） ----------

def _job(**kw):
    base = dict(status="failed", kind="training", message="", demo=False, failure_code="", acknowledged_at=None,
                acknowledged_by=None)
    return NS(**(base | kw))


def test_classify_legacy_rows():
    assert failures.classify(_job(kind="data-cleaning", message="工作失敗：BackoffLimitExceeded")) == "demo"
    assert failures.classify(_job(message="測試工作：由 admin01 要求立即以失敗結束（區塊已釋放）")) == "demo"
    assert failures.classify(_job(message="工作失敗：BackoffLimitExceeded")) == "program"
    assert failures.classify(_job(message="記憶體不足（OOMKilled），請調低影像尺寸或批次大小")) == "oom"
    assert failures.classify(_job(message="超過執行時限")) == "timeout"
    assert failures.classify(_job(message=service.MISSING_MESSAGE)) == "missing"
    assert failures.classify(_job(failure_code="image", message="x")) == "image"
    assert failures.classify(_job(status="succeeded")) == ""
    assert failures.plain_message("工作失敗：BackoffLimitExceeded") == "工作執行失敗：容器以錯誤結束"


def test_new_test_jobs_are_marked_demo(client, backend, session, make_project, member):
    p = make_project("P-demo", "gpu-exclusive")
    ra = member(p, "ra01")
    job_id = client.post(f"/api/projects/{p.id}/jobs", headers=ra, json={"kind": "training"}).json()["id"]
    assert session.get(Job, job_id).demo is True


# ---------- 失敗清單、標為已處理、Dashboard ----------

def _failed(session, project, **kw):
    job = Job(project_id=project.id, user="ra01", kind=kw.pop("kind", "training"), queue="gpu-exclusive",
              status="failed", **kw)
    session.add(job)
    session.commit()
    return job


def test_failures_api_groups_and_acknowledge(client, admin, session, make_project, add_user):
    p = make_project("P-fail", "gpu-exclusive")
    real = _failed(session, p, message="工作失敗：BackoffLimitExceeded")
    stuck = _failed(session, p, message="工作映像拉不到", failure_code="image")
    demo = _failed(session, p, kind="data-cleaning", message="工作失敗：BackoffLimitExceeded")
    got = client.get("/api/admin/jobs/failures", headers=admin).json()
    s = got["summary"]
    assert (s["total"], s["unacknowledged"], s["demo_unacknowledged"]) == (3, 2, 1)
    assert {g["code"]: g["count"] for g in s["by_reason"]} == {"program": 1, "image": 1}
    item = {i["id"]: i for i in got["items"]}
    assert item[real.id]["message"] == "工作執行失敗：容器以錯誤結束"
    assert item[real.id]["failure"]["next_step"] and item[demo.id]["failure"]["demo"] is True
    assert item[stuck.id]["project_name"] == "P-fail"

    r = client.post("/api/admin/jobs/failures/acknowledge", headers=admin, json={"job_ids": [real.id, demo.id]})
    assert r.status_code == 200 and r.json()["acknowledged"] == 2
    s = r.json()["summary"]
    assert (s["unacknowledged"], s["demo_unacknowledged"], s["acknowledged"]) == (1, 0, 2)
    # 失敗紀錄本身沒改
    session.expire_all()
    assert session.get(Job, real.id).status == "failed" and session.get(Job, real.id).message.endswith("Exceeded")
    log = session.query(AuditLog).filter_by(action="job.acknowledge").one()
    assert sorted(log.detail["job_ids"]) == sorted([real.id, demo.id])
    # 重複標記不再寫稽核
    assert client.post("/api/admin/jobs/failures/acknowledge", headers=admin,
                       json={"job_ids": [real.id]}).json()["acknowledged"] == 0
    dash = client.get("/api/admin/dashboard", headers=admin).json()["jobs"]
    assert dash["by_status"]["failed"] == 3 and dash["failures"]["unacknowledged"] == 1


def test_failures_api_is_admin_only(client, add_user):
    _, user = add_user("ra01")
    assert client.get("/api/admin/jobs/failures", headers=user).status_code == 403
    assert client.post("/api/admin/jobs/failures/acknowledge", headers=user, json={"job_ids": [1]}).status_code == 403


# ---------- 手動重新送出：記第幾次 ----------

def test_resubmit_counts_attempts(client, backend, session, make_project, member):
    p = make_project("P-retry", "gpu-exclusive")
    ra = member(p, "ra01")
    first = client.post(f"/api/projects/{p.id}/jobs", headers=ra, json={"kind": "training"}).json()
    assert first["attempt"] == 1
    second = client.post(f"/api/projects/{p.id}/jobs", headers=ra,
                         json={"kind": "training", "resubmit_of": first["id"]}).json()
    third = client.post(f"/api/projects/{p.id}/jobs", headers=ra,
                        json={"kind": "training", "resubmit_of": second["id"]}).json()
    assert (second["attempt"], third["attempt"], third["resubmit_of"]) == (2, 3, second["id"])
    other = make_project("P-other", "gpu-exclusive")
    ra2 = member(other, "ra02")
    cross = client.post(f"/api/projects/{other.id}/jobs", headers=ra2,
                        json={"kind": "training", "resubmit_of": third["id"]}).json()
    assert cross["attempt"] == 1 and cross["resubmit_of"] is None     # 別的專案的工作不算


# ---------- 訓練卡在拉映像：背景同步就會把訓練標失敗，訓練詳情帶下一步，只通知一次 ----------

def test_training_run_stuck_on_image_fails_with_next_step(app, client, backend, session, make_project, member,
                                                          monkeypatch):
    from app.scheduling import notify
    from app.training.models import DatasetVersion, TrainingRun
    from app.training.service import run_out
    sent = []
    notify.set_sender(sent.extend)
    try:
        p = make_project("P-train-stuck", "gpu-exclusive")
        ra = member(p, "ra01")
        job_id = client.post(f"/api/projects/{p.id}/jobs", headers=ra, json={"kind": "training"}).json()["id"]
        session.get(Job, job_id).demo = False             # 當成訓練送出的真實工作（測試工作端點會標示範用）
        version = DatasetVersion(project_id=p.id, kind="tabular_classification", content_hash="h" * 16,
                                 manifest_key="k", item_count=1, source={}, created_by="ra01")
        session.add(version)
        session.flush()
        run = TrainingRun(project_id=p.id, dataset_version_id=version.id, job_id=job_id, name="r",
                          kind="tabular_classification", executor="fake", config={}, seed=1, created_by="ra01",
                          status="queued")
        session.add(run)
        session.commit()
        monkeypatch.setattr(backend, "cancel", lambda n: None)
        monkeypatch.setattr(backend, "get", lambda n: BackendJob(
            state=JobStatus.QUEUED, problem_code="image",
            problem="工作映像拉不到，容器已 1 分鐘無法啟動，平台已停止重試（ErrImageNeverPull）"))
        # 背景同步一輪（與 reconcile 的迴圈順序相同：先工作、再訓練），沒有人打開頁面
        reconcile.sync_active_jobs(session, backend)
        reconcile.sync_active_runs(session, app.state, backend)
        session.expire_all()
        run = session.get(TrainingRun, run.id)
        assert run.status == "failed" and "映像拉不到" in run.message
        out = run_out(run)
        assert out["failure"]["code"] == "image" and "load-trainer" in out["failure"]["next_step"]
        assert out["attempt"] == 1
        assert len([m for m in sent if "工作已失敗" in str(m)]) == 1       # 只通知一次
    finally:
        notify.set_sender(None)


# ---------- 常見錯誤的白話說明（訊息取自 2026-12-18 實際執行 sklearn／pandas 與訓練範本的錯誤） ----------

import pytest  # noqa: E402

REAL_ERRORS = [
    ("ValueError: This solver needs samples of at least 2 classes in the data, but the data contains only one class: "
     "np.int64(0)", "one_class"),
    ("驗證集的目標欄位只有一種類別，無法訓練分類模型", "one_class"),
    ("ValueError: Cannot have number of splits n_splits=5 greater than the number of samples: n_samples=2.",
     "too_few_rows"),
    ("ValueError: With n_samples=1, test_size=0.2 and train_size=None, the resulting train set will be empty.",
     "too_few_rows"),
    ("可用於交叉驗證的資料只有 4 筆，無法做 5 折交叉驗證", "too_few_rows"),
    ("ValueError: Input X contains NaN. LogisticRegression does not accept missing values encoded as NaN natively.",
     "missing_values"),
    ("ValueError: could not convert string to float: '男'", "text_feature"),
    ("ValueError: Unknown label type: continuous. Maybe you are trying to fit a classifier", "continuous_target"),
    ("目標欄位「sex」不是數值，無法訓練迴歸模型", "target_not_numeric"),
    ("ValueError: Found unknown categories ['c'] in column 0 during transform", "unknown_category"),
    ("KeyError: \"None of [Index(['b'], dtype='str')] are in the [columns]\"", "column_missing"),
    ("ValueError: The feature names should match those that were passed during fit.", "column_missing"),
    ("前處理後找不到目標欄位「death」", "column_missing"),
    ("ParserError: Error tokenizing data. C error: Expected 2 fields in line 3, saw 3", "file_format"),
    ("影像分類至少需要 2 種 Label", "no_labels"),
    ("ModuleNotFoundError: No module named 'xgboost'", "missing_package"),
    ("SyntaxError: invalid syntax (train.py, line 12)", "code_error"),
    ("OSError: [Errno 28] No space left on device", "disk_full"),
    ("RuntimeError: Found no NVIDIA driver on your system.", "gpu_unavailable"),
    ("requests.exceptions.HTTPError: 401 Client Error: Unauthorized for url", "token_expired"),
    ("requests.exceptions.ConnectionError: Max retries exceeded with url: /api/jobs/io", "network"),
    ("訓練程式結束，但沒有寫出模型（model.h5 或 model.pkl）與 model_card.json", "no_model_output"),
    ("VRAM_OOM：訓練時 GPU 記憶體不足（上限 4096 MiB）", "oom"),
    ("訓練程式發生錯誤，請展開技術細節或檢視訓練輸出\n---\n訓練程式以 1 結束：\nTraceback ...", "program"),
]


@pytest.mark.parametrize("message,code", REAL_ERRORS)
def test_common_errors_are_explained(message, code):
    assert failures.classify_text(message) == code
    d = failures.describe(code)
    assert d["title"] and d["next_step"]
    if code not in ("program",):
        assert d["reason"] or code == "oom"


def test_every_category_has_title_and_next_step():
    for c in failures.CATEGORIES.values():
        assert c.title and c.next_step, c.code


def test_job_failure_uses_the_detailed_training_message():
    job = _job(message="工作執行失敗：容器以錯誤結束（容器結束碼 1）")
    assert failures.info(job)["code"] == "program"
    detailed = failures.info(job, detail="交叉驗證的訓練集的目標欄位只有一種類別，無法訓練分類模型")
    assert detailed["code"] == "one_class" and "折數" in detailed["next_step"]
    # 平台已判定的原因（例如映像）不被訓練訊息蓋掉
    assert failures.info(_job(failure_code="image", message="x"), detail="只有一種類別")["code"] == "image"
