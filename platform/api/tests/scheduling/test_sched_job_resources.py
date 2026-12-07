"""工作資源設定：每種工作的 CPU 需求／上限與記憶體上限（Admin），送出工作時套用。"""
import pytest
from sqlalchemy import select

from app.models import AuditLog
from app.scheduling import service
from app.scheduling.backend import Workload
from app.scheduling.kube import build_job_manifest

URL = "/api/admin/cluster/job-resources"


@pytest.fixture
def p1(make_project):
    return make_project("P1-res", "gpu-exclusive")


def by_key(rows):
    return {r["key"]: r for r in rows}


def test_list_defaults_and_queue_quota(client, backend, admin):
    rows = by_key(client.get(URL, headers=admin).json())
    assert set(rows) == {"training-image", "training-tabular", "inference-image", "inference-tabular", "data-cleaning"}
    img = rows["training-image"]
    assert img["memory_mb"] == 8192 and img["cpu_request"] == 0.25 and img["cpu_limit"] is None
    assert img["customized"] is False and img["queue_kind"] == "gpu"
    dc = rows["data-cleaning"]
    assert dc["queues"] == [{"queue": "cpu-data", "cpu_quota": 16.0, "memory_quota_mb": 24 * 1024}]


def test_non_admin_forbidden(client, backend, p1, member):
    ra = member(p1, "ra-res")
    assert client.get(URL, headers=ra).status_code == 403
    assert client.put(f"{URL}/data-cleaning", headers=ra, json={"cpu_request": 1, "memory_mb": 512}).status_code == 403
    assert client.delete(f"{URL}/data-cleaning", headers=ra).status_code == 403
    assert client.get(URL).status_code == 401


def test_save_validates_against_queue_quota(client, backend, admin):
    def put(**body):
        return client.put(f"{URL}/data-cleaning", headers=admin, json=body)
    r = put(cpu_request=20, memory_mb=1024)
    assert r.status_code == 422 and "永遠排不進去" in r.json()["detail"]
    assert put(cpu_request=2, memory_mb=30 * 1024).status_code == 422
    assert put(cpu_request=0.05, memory_mb=1024).status_code == 422
    assert "不能小於" in put(cpu_request=2, cpu_limit=1, memory_mb=1024).json()["detail"]
    assert put(cpu_request=1, memory_mb=100).status_code == 422
    assert client.put(f"{URL}/nope", headers=admin, json={"cpu_request": 1, "memory_mb": 512}).status_code == 404


def test_save_reset_and_audit(client, session, backend, admin):
    r = client.put(f"{URL}/data-cleaning", headers=admin, json={"cpu_request": 2, "cpu_limit": 4, "memory_mb": 2048})
    assert r.status_code == 200, r.text
    assert r.json()["cpu_request"] == 2 and r.json()["cpu_limit"] == 4
    row = by_key(client.get(URL, headers=admin).json())["data-cleaning"]
    assert row["customized"] and row["updated_by"] == "admin01" and row["memory_mb"] == 2048
    audit = session.scalars(select(AuditLog).where(AuditLog.action == "cluster.job_resources.update")).all()
    assert audit and audit[-1].detail["after"] == {"cpu_request": 2, "cpu_limit": 4, "memory_mb": 2048}
    back = client.delete(f"{URL}/data-cleaning", headers=admin).json()
    assert back["customized"] is False and back["cpu_request"] == 0.1
    assert session.scalars(select(AuditLog).where(AuditLog.action == "cluster.job_resources.reset")).all()


def test_test_job_data_cleaning_uses_profile(client, backend, admin, p1, member):
    client.put(f"{URL}/data-cleaning", headers=admin, json={"cpu_request": 1.5, "cpu_limit": 3, "memory_mb": 1024})
    ra = member(p1, "ra-dc")
    job = client.post(f"/api/projects/{p1.id}/jobs", headers=ra, json={"kind": "data-cleaning", "memory_mb": 16}).json()
    spec = backend._jobs[job["k8s_name"]].spec
    assert spec.cpu_request == "1500m" and spec.cpu_limit == "3000m" and spec.memory_limit_mb == 1024
    pod = build_job_manifest(spec, namespace="ns", image="busybox")["spec"]["template"]["spec"]["containers"][0]
    assert pod["resources"]["requests"]["cpu"] == "1500m"
    assert pod["resources"]["limits"] == {"memory": "1024Mi", "cpu": "3000m"}


def test_real_workload_uses_profile_and_threads(client, session, backend, admin, p1):
    client.put(f"{URL}/training-image", headers=admin, json={"cpu_request": 2, "cpu_limit": 4, "memory_mb": 6144})
    wl = Workload(image="trainer:x", command=("python", "-m", "trainer.runner"), env={"TRAIN_THREADS": "1"},
                  memory_mb=8192, cpu_request="250m", profile="training-image")
    job = service.submit_job(session, backend, project=p1, actor="ra", kind="training", source_ip=None, workload=wl)
    spec = backend._jobs[job.k8s_name].spec
    assert (spec.cpu_request, spec.cpu_limit, spec.memory_mb) == ("2000m", "4000m", 6144)
    assert dict(spec.env)["TRAIN_THREADS"] == "4"
    pod = build_job_manifest(spec, namespace="ns", image="x")["spec"]["template"]["spec"]["containers"][0]
    assert pod["resources"]["limits"]["cpu"] == "4000m" and pod["resources"]["requests"]["cpu"] == "2000m"


def test_workload_without_profile_unchanged(session, backend, p1):
    wl = Workload(image="trainer:x", command=("true",), env={"TRAIN_THREADS": "1"}, memory_mb=512, cpu_request="250m")
    job = service.submit_job(session, backend, project=p1, actor="ra", kind="training", source_ip=None, workload=wl)
    spec = backend._jobs[job.k8s_name].spec
    assert (spec.cpu_request, spec.cpu_limit, spec.memory_mb) == ("250m", None, 512)
    pod = build_job_manifest(spec, namespace="ns", image="x")["spec"]["template"]["spec"]["containers"][0]
    assert "cpu" not in pod["resources"]["limits"]
