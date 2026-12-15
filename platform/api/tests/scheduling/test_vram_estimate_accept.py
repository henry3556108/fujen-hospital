"""驗收第 5 組：任務記憶體（VRAM）評估（docs/specs/gpu-ticket-vram.md 第 4、5.5、9.5、9.6 節）。

需求順序：Admin 覆寫 → 使用者指定 → 歷史 P95×1.15 → 對照表 (peak+600)×1.15 → 範本預設。
驗收模式：1 張卡 97,887 MiB → 獨佔 24 GB × 2、共享任務上限 18,778 MiB（18.3 GB）。
所有預期數值都在測試裡手算寫死，不呼叫被測的公式。
"""
import math
import sys
from dataclasses import replace
from pathlib import Path

import pytest
from sqlalchemy import select

from app.scheduling import estimate
from app.scheduling.backend import FakeJobBackend
from app.scheduling.capacity import EXCLUSIVE, SHARED
from app.scheduling.models import Job, VramBenchmark
from app.scheduling.service import job_out

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "training"))
from conftest_training import ok, setting_body, simulate_job, synth, upload_files  # noqa: E402,F401  synth 是 fixture

GB = 1024
PRODUCT = "NVIDIA RTX PRO 6000 Blackwell"
SEG_KEY = {"template": "image_segmentation", "backbone": "resnet50", "image_size": 256, "batch_size": 8}


@pytest.fixture(autouse=True)
def _no_stage0_benchmarks(session):
    """本檔的數字是在空對照表下手算的：不讓 vram_benchmarks.json（T0-6 實測，108 組）自動載入。
    需要載入的測試自己呼叫 load_benchmarks(..., force=True)。"""
    with estimate._loaded_lock:
        estimate._loaded.add(session.get_bind())
    yield


@pytest.fixture
def accept(app):
    b = FakeJobBackend()
    b.add_gpu_card(0, "GPU-accept-0", 97887, "maies")
    app.state.job_backend = b
    return b


def add_job(session, key, peak, status="succeeded"):
    job = Job(project_id=1, user="u", kind="training", queue=EXCLUSIVE, status=status, estimate_key=key,
              peak_vram_mib=peak)
    session.add(job)
    session.commit()
    return job


def add_bench(session, peak, key=SEG_KEY, product=PRODUCT, source="stage0"):
    session.add(VramBenchmark(template=key["template"], backbone=key["backbone"], image_size=key["image_size"],
                              batch_size=key["batch_size"], gpu_product=product, peak_mib=peak, source=source))
    session.commit()


def resolve(session, key=SEG_KEY, **kw):
    return estimate.resolve(session, kind="training", key=key, **kw)


# ---------------------------------------------------------------- A1 順序與來源標籤

def test_a1_each_layer_overrides_the_next(session):
    # 範本預設
    got = resolve(session)
    assert (got.vram_mib, got.source, got.source_label) == (8192, "default", "範本預設值")
    # 對照表蓋過預設：(5000+600)×1.15 = 6440
    add_bench(session, 5000)
    got = resolve(session)
    assert (got.vram_mib, got.source, got.source_label) == (6440, "benchmark", "依實測對照表")
    # 歷史蓋過對照表：[3000, 3000, 3000] → P95 3000 × 1.15 = 3450
    for _ in range(3):
        add_job(session, SEG_KEY, 3000)
    got = resolve(session)
    assert (got.vram_mib, got.source, got.source_label) == (3450, "history", "依歷史紀錄")
    # 使用者指定蓋過歷史
    got = resolve(session, user_mib=12000)
    assert (got.vram_mib, got.source, got.source_label) == (12000, "user", "使用者指定")
    # Admin 覆寫蓋過使用者
    got = resolve(session, user_mib=12000, override_mib=20000)
    assert (got.vram_mib, got.source, got.source_label) == (20000, "admin", "管理員指定")


@pytest.mark.parametrize("template,kind,want", [
    ("image_classification", "training", 8192), ("image_segmentation", "training", 8192),
    ("image_detection", "training", 8192), ("tabular_classification", "training", 2048),
    ("tabular_regression", "training", 2048), ("test", "training", 4096),
])
def test_a1_template_defaults(session, template, kind, want):
    got = estimate.resolve(session, kind=kind, key=estimate.make_key(template, "x", 1, 1))
    assert (got.vram_mib, got.source) == (want, "default")


# ---------------------------------------------------------------- A2 歷史

def test_a2_history_needs_three_peaks(session):
    add_bench(session, 5000)                       # 不足 3 件時退回對照表
    add_job(session, SEG_KEY, 4000)
    add_job(session, SEG_KEY, 4000)
    assert resolve(session).source == "benchmark"
    add_job(session, SEG_KEY, None)                # 沒有 peak 的不算
    assert resolve(session).source == "benchmark"
    add_job(session, SEG_KEY, 5000)
    got = resolve(session)
    # [4000, 4000, 5000]：pos = 0.95×2 = 1.9 → 4000 + 0.9×1000 = 4900；× 1.15 = 5635
    assert (got.source, got.vram_mib) == ("history", 5635)


def test_a2_history_p95_hand_computed(session):
    for peak in range(1000, 10001, 1000):          # 10 件：1000…10000
        add_job(session, SEG_KEY, peak)
    got = resolve(session)
    # pos = 0.95×9 = 8.55 → 9000 + 0.55×1000 = 9550；× 1.15 = 10982.5 → 10983
    assert (got.source, got.vram_mib) == ("history", 10983)


def test_a2_history_only_latest_ten(session):
    for _ in range(5):
        add_job(session, SEG_KEY, 50000)           # 舊的大用量
    for _ in range(10):
        add_job(session, SEG_KEY, 2000)            # 最近 10 件
    got = resolve(session)
    assert (got.source, got.vram_mib) == ("history", 2300)   # 2000 × 1.15


def test_a2_window_is_latest_ten_including_those_without_peak(session):
    """最近 10 件中 ≥3 件有 peak：最近 10 件只有 2 件有 peak → 不用歷史（即使更早有很多件有 peak）。"""
    for _ in range(5):
        add_job(session, SEG_KEY, 3000)
    for _ in range(2):
        add_job(session, SEG_KEY, 3000)
    for _ in range(8):
        add_job(session, SEG_KEY, None)
    assert resolve(session).source == "default"


def test_a2_failed_jobs_do_not_count(session):
    for _ in range(3):
        add_job(session, SEG_KEY, 30000, status="failed")
    add_job(session, SEG_KEY, 2000)
    add_job(session, SEG_KEY, 2000)
    assert resolve(session).source == "default"
    add_job(session, SEG_KEY, 2000)
    got = resolve(session)
    assert (got.source, got.vram_mib) == ("history", 2300)


def test_a2_different_keys_do_not_mix(session):
    other = dict(SEG_KEY, batch_size=16)
    for _ in range(3):
        add_job(session, other, 9000)
    assert resolve(session).source == "default"
    assert resolve(session, key=other).vram_mib == 10350          # 9000 × 1.15
    for field, value in (("backbone", "densenet121"), ("image_size", 512), ("template", "image_detection")):
        assert resolve(session, key=dict(SEG_KEY, **{field: value})).source == "default"


# ---------------------------------------------------------------- A3 對照表

def test_a3_benchmark_hand_computed(session):
    add_bench(session, 7158)                       # 實測 resnet50 256 b8
    got = resolve(session)
    # (7158 + 600) × 1.15 = 8921.7 → 8922
    assert (got.source, got.vram_mib) == ("benchmark", 8922)
    assert "7,158 MiB" in got.detail and PRODUCT in got.detail


def test_a3_benchmark_other_gpu_product_not_applied(session, monkeypatch):
    add_bench(session, 7158, product="NVIDIA A100-SXM4-80GB")
    assert resolve(session).source == "default"
    monkeypatch.setenv("GPU_PRODUCT", "NVIDIA A100-SXM4-80GB")
    assert resolve(session).source == "benchmark"


def test_a3_benchmark_loaded_from_json_file(session, tmp_path):
    path = tmp_path / "b.json"
    path.write_text('[{"template":"image_segmentation","backbone":"resnet50","image_size":256,"batch_size":8,'
                    '"peak_mib":7158}]', encoding="utf-8")
    assert estimate.load_benchmarks(session, path, force=True) == 1
    assert resolve(session).vram_mib == 8922


def test_a3_admin_benchmark_row_preferred_over_stage0(session):
    """程式註解（estimate.py benchmark_for）寫「admin 優先於 stage0」。"""
    add_bench(session, 10000, source="stage0")
    add_bench(session, 4000, source="admin")
    got = resolve(session)
    assert got.vram_mib == 5290, "應採用 admin 那列：(4000+600)×1.15 = 5290"


# ---------------------------------------------------------------- A4 vram-estimate API

def test_a4_api_parameters_and_sources(client, session, accept, make_project, member):
    p = make_project("P-ex", "gpu-exclusive")
    headers = member(p, "ra01")
    url = f"/api/projects/{p.id}/vram-estimate"
    params = {"kind": "training", "template": "image_segmentation", "backbone": "resnet50", "image_size": 256,
              "batch_size": 8, "gpu_count": 1}
    body = ok(client.get(url, headers=headers, params=params))
    assert (body["vram_mib"], body["source"], body["source_label"]) == (8192, "default", "範本預設值")
    assert body["key"] == SEG_KEY
    assert body["limits"] == {"pool": EXCLUSIVE, "max_vram_mib": 24576, "max_gpu_count": 2}
    assert body["problem"] is None
    add_bench(session, 7158)
    body = ok(client.get(url, headers=headers, params=params))
    assert (body["vram_mib"], body["source"]) == (8922, "benchmark")
    # 沒給 template（kind=training）→ 測試工作「訓練（GPU）」4096
    body = ok(client.get(url, headers=headers, params={"kind": "training"}))
    assert (body["vram_mib"], body["source"]) == (4096, "default")
    # gpu_count 超過獨佔池 2 塊 → 預先提示
    body = ok(client.get(url, headers=headers, params=params | {"gpu_count": 3}))
    assert body["problem"]["code"] == "gpu_count_exceeds_pool"


def test_a4_api_problem_when_estimate_exceeds_limit(client, session, accept, make_project, member):
    big = dict(SEG_KEY, image_size=512)
    add_bench(session, 26780, key=big)            # 實測 resnet50 512 b8 → (26780+600)×1.15 = 31487
    pe, ps = make_project("P-ex", "gpu-exclusive"), make_project("P-sh", "gpu-shared")
    params = {"template": "image_segmentation", "backbone": "resnet50", "image_size": 512, "batch_size": 8}
    body = ok(client.get(f"/api/projects/{pe.id}/vram-estimate", headers=member(pe, "ra01"), params=params))
    assert body["vram_mib"] == 31487 and body["source"] == "benchmark"
    assert body["problem"]["code"] == "vram_exceeds_block"
    assert "預估來源：依實測對照表" in body["problem"]["reason"]
    # 共享池：上限 18,778 MiB；預設 8192 不超過、對照表 31487 超過
    hs = member(ps, "ra02")
    body = ok(client.get(f"/api/projects/{ps.id}/vram-estimate", headers=hs, params=params))
    assert body["limits"] == {"pool": SHARED, "max_vram_mib": 18778, "max_gpu_count": 1}
    assert body["problem"]["code"] == "vram_exceeds_pool"
    body = ok(client.get(f"/api/projects/{ps.id}/vram-estimate", headers=hs,
                         params=params | {"image_size": 256}))
    assert body["problem"] is None and body["vram_mib"] == 8192


def test_a4_api_requires_training_permission(client, accept, make_project, add_user):
    p = make_project("P-ex", "gpu-exclusive")
    _, outsider = add_user("outsider01")
    r = client.get(f"/api/projects/{p.id}/vram-estimate", headers=outsider)
    assert r.status_code == 403


# ---------------------------------------------------------------- A5 訓練送出



def seg_setting(synth_dir, **extra):
    hyper = {"epochs": 1, "backbone": "resnet50", "batch_size": 8}
    body = setting_body("image_segmentation", synth=synth_dir, hyperparameters=hyper, **extra)
    body["config"]["image"]["resize"] = [256, 256]
    return body


@pytest.fixture
def pi_headers(client, member, make_project, synth):
    from app.permissions import Role

    p = make_project("P1-seg", "gpu-exclusive")
    headers = member(p, "pi01", Role.PRINCIPAL_INVESTIGATOR)
    upload_files(client, headers, p.id, sorted((synth / "nifti").glob("*.nii.gz")))
    return p, headers


def submit(client, p, headers, setting_id, **body):
    return client.post(f"/api/projects/{p.id}/training/settings/{setting_id}/runs", headers=headers,
                       json={"executor": "fake", **body})


def test_a5_training_without_vram_uses_estimate(client, session, accept, pi_headers, synth):
    p, headers = pi_headers
    setting = ok(client.post(f"/api/projects/{p.id}/training/settings", headers=headers,
                             json=seg_setting(synth)), 201)
    run = ok(submit(client, p, headers, setting["id"]), 201)
    assert (run["gpu"]["vram_mib"], run["gpu"]["vram_source"]) == (8192, "default")
    job = session.scalar(select(Job).order_by(Job.id.desc()))
    assert (job.vram_mib, job.vram_source, job.estimate_key) == (8192, "default", SEG_KEY)
    # 對照表有值後再送：用對照表
    add_bench(session, 7158)
    run = ok(submit(client, p, headers, setting["id"]), 201)
    assert (run["gpu"]["vram_mib"], run["gpu"]["vram_source"]) == (8922, "benchmark")
    # 使用者指定
    run = ok(submit(client, p, headers, setting["id"], vram_mib=10 * GB, gpu_count=2), 201)
    assert (run["gpu"]["vram_mib"], run["gpu"]["vram_source"], run["gpu"]["gpu_count"]) == (10 * GB, "user", 2)
    session.expire_all()
    jobs = session.scalars(select(Job).order_by(Job.id)).all()
    assert [j.estimate_key for j in jobs] == [SEG_KEY] * 3


def test_a5_admin_override_and_403_for_others(client, session, accept, pi_headers, synth, admin):
    p, headers = pi_headers
    # 非 Admin 建立帶覆寫值的設定 → 403
    r = client.post(f"/api/projects/{p.id}/training/settings", headers=headers,
                    json=seg_setting(synth, vram_override_mib=12 * GB))
    assert r.status_code == 403, r.text
    setting = ok(client.post(f"/api/projects/{p.id}/training/settings", headers=headers,
                             json=seg_setting(synth)), 201)
    # Admin 設定覆寫值
    body = seg_setting(synth, vram_override_mib=12 * GB, name=setting["name"])
    ok(client.put(f"/api/projects/{p.id}/training/settings/{setting['id']}", headers=admin, json=body))
    # 非 Admin 改覆寫值 → 403；非 Admin 保留原值改別的欄位 → 可以
    r = client.put(f"/api/projects/{p.id}/training/settings/{setting['id']}", headers=headers,
                   json=seg_setting(synth, vram_override_mib=20 * GB, name=setting["name"]))
    assert r.status_code == 403, r.text
    r = client.put(f"/api/projects/{p.id}/training/settings/{setting['id']}", headers=headers,
                   json=seg_setting(synth, name=setting["name"]))
    assert r.status_code == 403, "拿掉覆寫值也是修改，應 403"
    ok(client.put(f"/api/projects/{p.id}/training/settings/{setting['id']}", headers=headers,
                  json=seg_setting(synth, vram_override_mib=12 * GB, name=setting["name"], seed=7)))
    # 送出：覆寫值蓋過使用者指定
    run = ok(submit(client, p, headers, setting["id"], vram_mib=4 * GB), 201)
    assert (run["gpu"]["vram_mib"], run["gpu"]["vram_source"], run["gpu"]["vram_source_label"]) == \
        (12 * GB, "admin", "管理員指定")
    # vram-estimate 帶 setting_id 時也套用覆寫值
    est = ok(client.get(f"/api/projects/{p.id}/vram-estimate", headers=headers,
                        params={"setting_id": setting["id"]}))
    assert (est["vram_mib"], est["source"], est["key"]) == (12 * GB, "admin", SEG_KEY)
    # 複製設定：非 Admin 複製帶覆寫值的設定 → 覆寫值沿用，不算修改
    r = client.post(f"/api/projects/{p.id}/training/settings/{setting['id']}/copy", headers=headers)
    assert r.status_code in (200, 201), r.text


def test_a5_override_over_limit_rejected_at_submit(client, session, accept, pi_headers, synth, admin):
    p, headers = pi_headers
    body = seg_setting(synth, vram_override_mib=30 * GB)
    setting = ok(client.post(f"/api/projects/{p.id}/training/settings", headers=admin, json=body), 201)
    r = submit(client, p, headers, setting["id"])
    assert r.status_code == 422 and r.json()["detail"]["code"] == "vram_exceeds_block"


# ---------------------------------------------------------------- A6 OOM 建議值

@pytest.mark.parametrize("vram,peak,want", [
    (4 * GB, 6000, 7 * GB),        # max(6000, 4096) × 1.15 = 6900 → 7 GB
    (8 * GB, 3000, 10 * GB),       # max(3000, 8192) × 1.15 = 9420.8 → 10 GB
    (8 * GB, None, 10 * GB),       # 沒量到 peak：用宣告值
    (8922, 9000, 11 * GB),         # 9000 × 1.15 = 10350 → 11 GB（10240 不夠）
    (4096, 7123, 8 * GB),          # 7123 × 1.15 = 8191.45 → 8 GB
])
def test_a6_suggested_value(vram, peak, want):
    job = Job(project_id=1, user="u", kind="training", queue=EXCLUSIVE, status="failed", vram_mib=vram,
              peak_vram_mib=peak, message="VRAM_OOM：訓練時 GPU 記憶體不足")
    assert job_out(job)["suggested_vram_mib"] == want
    assert want >= math.ceil(max(peak or 0, vram) * 1.15)


def test_a6_no_suggestion_without_oom_or_when_succeeded():
    failed = Job(project_id=1, user="u", kind="training", queue=EXCLUSIVE, status="failed", vram_mib=4096,
                 peak_vram_mib=6000, message="ValueError: 資料錯誤")
    done = Job(project_id=1, user="u", kind="training", queue=EXCLUSIVE, status="succeeded", vram_mib=4096,
               peak_vram_mib=6000, message="VRAM_OOM")
    assert job_out(failed)["suggested_vram_mib"] is None and job_out(done)["suggested_vram_mib"] is None


def test_a6_training_run_oom_shows_suggestion(client, session, accept, pi_headers, synth, tmp_path):
    p, headers = pi_headers
    setting = ok(client.post(f"/api/projects/{p.id}/training/settings", headers=headers,
                             json=seg_setting(synth)), 201)
    run = ok(submit(client, p, headers, setting["id"], vram_mib=4 * GB), 201)
    job = session.get(Job, session.scalar(select(Job.id).order_by(Job.id.desc())))
    job.peak_vram_mib = 6000
    session.commit()
    simulate_job(client, accept, run, tmp_path / "w", status="failed",
                 message="VRAM_OOM：訓練時 GPU 記憶體不足（上限 4096 MiB）。")
    fake = next(j for j in accept._jobs.values() if dict(j.spec.env).get("RUN_ID") == str(run["id"]))
    fake.spec = replace(fake.spec, fail=True)          # runner 以非 0 結束
    accept.advance(60)
    got = ok(client.get(f"/api/projects/{p.id}/training/runs/{run['id']}", headers=headers))
    assert got["status"] == "failed"
    assert got["gpu"]["suggested_vram_mib"] == 7 * GB
    # 用建議值重新送出
    again = ok(client.post(f"/api/projects/{p.id}/training/runs/{run['id']}/rerun", headers=headers,
                           json={"vram_mib": got["gpu"]["suggested_vram_mib"]}), 201)
    assert (again["gpu"]["vram_mib"], again["gpu"]["vram_source"]) == (7 * GB, "user")
