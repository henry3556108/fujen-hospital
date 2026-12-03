"""招標九-5／C-01-6 節點納管設定（儲存後重新載入一致、稽核、只限 Admin、只限叢集裡的節點）
與九-4 路由檢查（網頁功能、資料清洗、GPU 工作應去的池與實際節點，只讀）。"""
from sqlalchemy import select

from app.models import AuditLog

BASE = "/api/admin/cluster/node-settings"
ROUTING = "/api/admin/cluster/routing"


def test_save_then_reload_is_consistent_and_audited(client, backend, admin, session):
    assert client.get(BASE, headers=admin).json() == []
    for purpose, pool, note in (("cpu-data", "cpu-data", "資料清洗主機"), ("gpu", "gpu-shared", "MAIES，3 張 GPU"),
                                ("", "", "")):
        r = client.put(f"{BASE}/cpu-data-1", headers=admin, json={"purpose": purpose, "pool": pool, "note": note})
        assert r.status_code == 200, r.text
        [saved] = client.get(BASE, headers=admin).json()
        assert (saved["purpose"], saved["pool"], saved["note"]) == (purpose, pool, note)
        assert saved["updated_by"] == "admin01"
    r = client.put(f"{BASE}/cpu-data-1", headers=admin, json={"purpose": "gpu", "pool": "gpu-shared", "note": " x "})
    assert r.json()["purpose_label"] == "GPU 運算" and r.json()["note"] == "x"
    logs = session.scalars(select(AuditLog).where(AuditLog.action == "cluster.node_setting.update")).all()
    assert len(logs) == 4 and logs[-1].target == "node:cpu-data-1"
    assert logs[-1].detail["changes"] == {"purpose": "gpu", "pool": "gpu-shared", "note": "x"}


def test_rejects_unknown_node_and_values(client, backend, admin):
    assert client.put(f"{BASE}/no-such-node", headers=admin, json={"purpose": "gpu"}).status_code == 404
    assert client.put(f"{BASE}/cpu-data-1", headers=admin, json={"purpose": "x"}).status_code == 422
    assert client.put(f"{BASE}/cpu-data-1", headers=admin, json={"pool": "gpu-big"}).status_code == 422
    assert client.put(f"{BASE}/cpu-data-1", headers=admin, json={"note": "x" * 501}).status_code == 422
    assert client.get(BASE, headers=admin).json() == []


def test_non_admin_denied(client, backend, add_user):
    _, user = add_user("ra01")
    assert client.get(BASE, headers=user).status_code == 403
    assert client.put(f"{BASE}/cpu-data-1", headers=user, json={"purpose": "gpu"}).status_code == 403
    assert client.get(ROUTING, headers=user).status_code == 403
    assert client.get(BASE).status_code == 401


def test_routing_check_lists_each_workload_class(client, backend, admin, make_project, member):
    p = make_project("P-route", "gpu-exclusive")
    ra = member(p, "ra01")
    for kind in ("data-cleaning", "training"):
        assert client.post(f"/api/projects/{p.id}/jobs", headers=ra, json={"kind": kind}).status_code == 201
    data = client.get(ROUTING, headers=admin).json()
    cats = {c["category"]: c for c in data["categories"]}
    assert [c["label"] for c in data["categories"]] == ["網頁功能", "平台基礎服務", "資料清洗", "GPU 訓練／推論"]
    web = cats["web"]["items"]
    assert {i["workload"] for i in web} == {"api", "web", "apisix"}
    assert all(i["expected_pool"] == "cpu-web" and i["node"] == "cpu-web-1" and i["ok"] for i in web)
    # B9：資料庫、物件儲存、身分驗證不算「網頁功能」，另列「平台基礎服務」
    assert {i["workload"] for i in cats["platform"]["items"]} == {"postgres", "minio", "keycloak"}
    assert cats["platform"]["ok"] == cats["platform"]["total"] == 3
    [data_job] = cats["data"]["items"]
    assert data_job["expected_pool"] == "cpu-data" and data_job["node_pool"] == "cpu-data" and data_job["ok"]
    [gpu_job] = cats["gpu"]["items"]
    assert gpu_job["expected_pool"] == "gpu-exclusive" and gpu_job["ok"]
    assert cats["data"]["ok"] == cats["data"]["total"] == 1


def test_routing_marks_single_node_redirect_and_mismatch(backend):
    from app.scheduling import service
    from app.scheduling.backend import NodeInfo, Placement

    class One:
        def nodes(self):
            return [NodeInfo(name="maies", pool="gpu-shared", ready=True)]

        def placements(self):
            return [
                Placement("ai-platform", "Deployment", "api", "cpu-web", "api-1", "gpu-shared", "maies", "Running"),
                Placement("platform-jobs", "Job", "job-101-a", "cpu-data", "p", "gpu-shared", "maies", "Succeeded"),
                Placement("platform-jobs", "Job", "job-102-b", "cpu-data", "q", "cpu-data", "maies", "Running"),
                Placement("platform-jobs", "Job", "job-103-c", "gpu-exclusive", "r", "gpu-exclusive", None, "Pending"),
            ]
    cats = {c["category"]: c for c in service.routing_check(One())["categories"]}
    [api] = cats["web"]["items"]
    assert cats["platform"]["items"] == []
    assert api["ok"] is True and "單節點導向：宣告 cpu-web，導到 gpu-shared" in api["note"]
    newest, older = cats["data"]["items"]
    assert newest["workload"] == "job-102-b" and newest["ok"] is False and "不同" in newest["note"]
    assert older["ok"] is True
    assert cats["gpu"]["items"][0]["ok"] is None and cats["gpu"]["items"][0]["note"] == "尚未排到節點"
