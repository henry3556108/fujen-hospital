from sqlalchemy import select

from app.models import AuditLog

BASE = "/api/admin/gpu-groups"


def names(client, admin):
    return [g["name"] for g in client.get(BASE, headers=admin).json()]


def test_default_groups_match_seed_baseline(client, backend, admin):
    groups = {g["name"]: g for g in client.get(BASE, headers=admin).json()}
    assert groups["gpu-exclusive"] == {"name": "gpu-exclusive", "pool": "gpu-exclusive", "gpu_count": 2,
                                       "mode": "exclusive", "queue": "gpu-exclusive", "gpu_model": "",
                                       "detected_models": [], "model_label": "", "gpu_tier": ""}
    assert groups["gpu-shared"]["mode"] == "shared" and groups["gpu-shared"]["gpu_count"] == 1


def test_tc_c01_02_create_two_groups_then_reload(client, backend, admin):
    created = [
        client.post(BASE, headers=admin, json={"name": "img-train", "pool": "gpu-exclusive", "gpu_count": 1,
                                               "mode": "exclusive"}),
        client.post(BASE, headers=admin, json={"name": "tab-small", "pool": "gpu-shared", "gpu_count": 1,
                                               "mode": "shared"}),
    ]
    assert [r.status_code for r in created] == [201, 201]
    reloaded = {g["name"]: g for g in client.get(BASE, headers=admin).json()}
    for r in created:
        assert reloaded[r.json()["name"]] == r.json()


def test_deleted_default_groups_are_not_recreated(client, backend, admin):
    names(client, admin)
    assert client.delete(f"{BASE}/gpu-shared", headers=admin).status_code == 204
    assert "gpu-shared" not in names(client, admin)


def test_group_validation(client, backend, admin):
    bad = [
        {"name": "x", "pool": "gpu-exclusive", "gpu_count": 1, "mode": "timeslice"},
        {"name": "x", "pool": "gpu-nowhere", "gpu_count": 1, "mode": "exclusive"},
        {"name": "x", "pool": "gpu-exclusive", "gpu_count": 0, "mode": "exclusive"},
        {"name": "x", "pool": "gpu-shared", "gpu_count": 1, "mode": "exclusive"},
        {"name": "", "pool": "gpu-shared", "gpu_count": 1, "mode": "shared"},
    ]
    assert [client.post(BASE, headers=admin, json=b).status_code for b in bad] == [422] * 5


def test_duplicate_group_is_409(client, backend, admin):
    body = {"name": "gpu-exclusive", "pool": "gpu-exclusive", "gpu_count": 2, "mode": "exclusive"}
    response = client.post(BASE, headers=admin, json=body)
    assert response.status_code == 409 and "已存在" in response.json()["detail"]


def test_patch_group(client, backend, admin):
    response = client.patch(f"{BASE}/gpu-exclusive", headers=admin, json={"gpu_count": 1})
    assert response.status_code == 200 and response.json()["gpu_count"] == 1
    assert client.patch(f"{BASE}/nope", headers=admin, json={"gpu_count": 1}).status_code == 404
    assert client.patch(f"{BASE}/gpu-exclusive", headers=admin, json={"gpu_count": None}).status_code == 422


def test_cannot_delete_group_bound_to_project(client, backend, admin, make_project):
    make_project("P1", gpu_group="gpu-exclusive")
    response = client.delete(f"{BASE}/gpu-exclusive", headers=admin)
    assert response.status_code == 409 and "P1" in response.json()["detail"]


def test_non_admin_denied(client, backend, add_user):
    _, headers = add_user("user01")
    assert client.get(BASE, headers=headers).status_code == 403
    assert client.post(BASE, headers=headers, json={"name": "x", "pool": "gpu-shared", "gpu_count": 1,
                                                    "mode": "shared"}).status_code == 403


def test_group_changes_are_audited(client, backend, admin, session):
    client.post(BASE, headers=admin, json={"name": "g2", "pool": "gpu-shared", "gpu_count": 1, "mode": "shared"})
    client.delete(f"{BASE}/g2", headers=admin)
    rows = session.scalars(select(AuditLog).where(AuditLog.target == "gpu_group:g2")).all()
    assert [(r.category, r.action, r.actor) for r in rows] == [("project", "gpu_group.create", "admin01"),
                                                               ("project", "gpu_group.delete", "admin01")]


def test_gpu_model_from_group_setting_or_node_label(client, backend, admin, session):
    """招標八-4：GPU 群組帶 GPU 型號。沒填型號時取池內節點的 nvidia.com/gpu.product 標籤；填了以填的為準。"""
    backend.set_product("gpu-shared-1", "NVIDIA-RTX-PRO-6000-Blackwell-Workstation-Edition")
    groups = {g["name"]: g for g in client.get(BASE, headers=admin).json()}
    assert groups["gpu-shared"]["detected_models"] == ["NVIDIA-RTX-PRO-6000-Blackwell-Workstation-Edition"]
    assert groups["gpu-shared"]["model_label"] == "NVIDIA-RTX-PRO-6000-Blackwell-Workstation-Edition"
    assert groups["gpu-exclusive"]["model_label"] == ""          # 池內節點沒有標籤
    patched = client.patch(f"{BASE}/gpu-exclusive", headers=admin, json={"gpu_model": " NVIDIA H100 80GB "})
    assert patched.status_code == 200 and patched.json()["gpu_model"] == "NVIDIA H100 80GB"
    assert patched.json()["model_label"] == "NVIDIA H100 80GB"
    made = client.post(BASE, headers=admin, json={"name": "a100", "pool": "gpu-exclusive", "gpu_count": 1,
                                                  "mode": "exclusive", "gpu_model": "NVIDIA A100"})
    assert made.status_code == 201 and made.json()["gpu_model"] == "NVIDIA A100"
    assert client.patch(f"{BASE}/a100", headers=admin, json={"gpu_model": "x" * 129}).status_code == 422
    log = session.scalars(select(AuditLog).where(AuditLog.action == "gpu_group.update")).all()
    assert log[-1].detail == {"gpu_model": "NVIDIA H100 80GB"}


def test_gpu_tier_set_listed_and_reloaded(client, backend, admin, session):
    """招標九-2／九-3：GPU 群組依等級分群（高階／中階／入門），儲存後重新載入一致；舊群組空白＝未設定。"""
    groups = {g["name"]: g for g in client.get(BASE, headers=admin).json()}
    assert groups["gpu-exclusive"]["gpu_tier"] == ""
    made = client.post(BASE, headers=admin, json={"name": "rtx-pro-6000-high", "pool": "gpu-exclusive", "gpu_count": 1,
                                                  "mode": "exclusive", "gpu_model": "NVIDIA RTX PRO 6000",
                                                  "gpu_tier": "高階"})
    assert made.status_code == 201 and made.json()["gpu_tier"] == "高階"
    assert client.patch(f"{BASE}/gpu-shared", headers=admin, json={"gpu_tier": " 入門 "}).json()["gpu_tier"] == "入門"
    again = {g["name"]: g for g in client.get(BASE, headers=admin).json()}
    assert again["rtx-pro-6000-high"]["gpu_tier"] == "高階" and again["gpu-shared"]["gpu_tier"] == "入門"
    bad = client.patch(f"{BASE}/gpu-shared", headers=admin, json={"gpu_tier": "超級"})
    assert bad.status_code in (400, 422) and "等級" in bad.text
    assert client.patch(f"{BASE}/gpu-shared", headers=admin, json={"gpu_tier": ""}).json()["gpu_tier"] == ""
    log = session.scalars(select(AuditLog).where(AuditLog.action == "gpu_group.update")).all()
    assert {"gpu_tier": "入門"} in [entry.detail for entry in log]
