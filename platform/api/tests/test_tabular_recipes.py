"""前處理範本（Recipe）：專案內存成範本、版本、套用到其他資料集（檢查欄位）、刪除、權限、稽核。"""
from sqlalchemy import select

from app.models import AuditLog
from tabular_helpers import PROJECT_ONLY, dataset, member, schema_text, synth, upload  # noqa: F401

STEPS = [{"id": "impute_mean", "columns": ["glucose"]}, {"id": "scale_standard", "columns": ["age", "bmi"]},
         {"id": "onehot", "columns": ["smoker"]}, {"id": "drop_columns", "columns": ["smoker_never"]}]


def _base(pid):
    return f"/api/projects/{pid}/tabular"


def _save(client, pid, headers, did, name="標準前處理", steps=STEPS, **extra):
    return client.post(f"{_base(pid)}/recipes", headers=headers,
                       json={"name": name, "steps": steps, "dataset_id": did, **extra})


def _second_dataset(client, pid, headers, synth, schema_text, drop=None, name="cohort_02"):
    lines = (synth / "cohort_02.csv").read_text().splitlines()
    if drop:
        header = lines[0].split(",")
        keep = [i for i, c in enumerate(header) if c not in drop]
        lines = [",".join(line.split(",")[i] for i in keep) for line in lines]
        import json
        schema = json.loads(schema_text)
        schema["columns"] = [c for c in schema["columns"] if c["name"] not in drop]
        schema_text = json.dumps(schema)
    response = upload(client, pid, headers, ("\n".join(lines) + "\n").encode(), schema_text, name=name)
    assert response.status_code == 201, response.text
    return response.json()["dataset"]["id"]


def _audit(session, action):
    return session.scalars(select(AuditLog).where(AuditLog.action == action).order_by(AuditLog.id)).all()


def test_save_lists_and_versions_recipes(client, dataset, session):
    pid, headers, did = dataset
    first = _save(client, pid, headers, did, description="血糖補平均、年齡與 BMI 標準化")
    assert first.status_code == 201, first.text
    body = first.json()
    assert body["version"] == 1 and body["source_dataset_name"] == "cohort_01"
    assert body["required_columns"] == ["glucose", "age", "bmi", "smoker"], \
        "One-Hot 產生的 smoker_never 由前面的步驟產生，不算需要的原始欄位"
    second = _save(client, pid, headers, did, steps=STEPS[:2]).json()
    assert second["version"] == 2 and second["required_columns"] == ["glucose", "age", "bmi"]
    listing = client.get(f"{_base(pid)}/recipes", headers=headers).json()
    assert [(r["name"], r["version"], r["versions"]) for r in listing] == [("標準前處理", 2, 2)]
    versions = client.get(f"{_base(pid)}/recipes", headers=headers, params={"name": "標準前處理"}).json()
    assert [v["version"] for v in versions] == [2, 1]
    old = client.get(f"{_base(pid)}/recipes/{first.json()['id']}", headers=headers).json()
    assert len(old["steps"]) == 4 and len(old["step_names"]) == 4, "舊版本仍可查看"
    saves = _audit(session, "recipe_save")
    assert [a.detail["version"] for a in saves] == [1, 2] and saves[0].category == "training"
    assert saves[0].target == f"tabular_recipe:{body['id']}" and saves[0].actor == "pi01"


def test_apply_to_another_dataset_returns_the_steps(client, dataset, synth, schema_text, session):
    pid, headers, did = dataset
    recipe = _save(client, pid, headers, did).json()
    other = _second_dataset(client, pid, headers, synth, schema_text)
    response = client.post(f"{_base(pid)}/recipes/{recipe['id']}/apply", headers=headers, json={"dataset_id": other})
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["steps"] == recipe["steps"] and body["dataset_id"] == other
    names = [c["name"] for c in body["columns"]]
    assert "smoker_current" in names and "smoker_never" not in names and "smoker" not in names
    applied = _audit(session, "recipe_apply")
    assert applied[-1].result == "success" and applied[-1].target == f"tabular_dataset:{other}"


def test_apply_lists_missing_columns_in_chinese(client, dataset, synth, schema_text, session):
    pid, headers, did = dataset
    recipe = _save(client, pid, headers, did).json()
    other = _second_dataset(client, pid, headers, synth, schema_text, drop={"glucose", "smoker"}, name="少欄位")
    response = client.post(f"{_base(pid)}/recipes/{recipe['id']}/apply", headers=headers, json={"dataset_id": other})
    assert response.status_code == 422
    detail = response.json()["detail"]
    assert detail["code"] == "recipe_columns_missing" and detail["detail"]["columns"] == ["glucose", "smoker"]
    assert detail["message"] == "資料集「少欄位」缺少範本「標準前處理」（第 1 版）需要的欄位：glucose、smoker"
    failed = _audit(session, "recipe_apply")[-1]
    assert failed.result == "failure" and failed.detail["missing_columns"] == ["glucose", "smoker"]


def test_saving_a_recipe_that_does_not_run_on_its_dataset_is_rejected(client, dataset):
    pid, headers, did = dataset
    bad = _save(client, pid, headers, did, steps=[{"id": "scale_standard", "columns": ["sex"]}])
    assert bad.status_code == 422 and "不適用" in bad.json()["detail"]["message"]
    assert _save(client, pid, headers, did, name="  ").status_code == 422
    assert _save(client, pid, headers, did, steps=[]).status_code == 422
    assert client.get(f"{_base(pid)}/recipes", headers=headers).json() == []


def test_delete_one_version_or_all(client, dataset, session):
    pid, headers, did = dataset
    v1 = _save(client, pid, headers, did).json()
    _save(client, pid, headers, did)
    v3 = _save(client, pid, headers, did).json()
    assert client.delete(f"{_base(pid)}/recipes/{v1['id']}", headers=headers).json() == {"deleted": 1}
    assert [v["version"] for v in client.get(f"{_base(pid)}/recipes", headers=headers,
                                             params={"name": v1["name"]}).json()] == [3, 2]
    next_version = _save(client, pid, headers, did).json()
    assert next_version["version"] == 4, "版本號只增不減，刪掉的版本號不重用"
    assert client.delete(f"{_base(pid)}/recipes/{v3['id']}", headers=headers,
                         params={"all_versions": True}).json() == {"deleted": 3}
    assert client.get(f"{_base(pid)}/recipes", headers=headers).json() == []
    deletes = _audit(session, "recipe_delete")
    assert [a.detail["versions"] for a in deletes] == [[1], [2, 3, 4]]


def test_viewer_can_view_but_not_save_delete_or_apply(client, dataset, member):
    pid, headers, did = dataset
    recipe = _save(client, pid, headers, did).json()
    _, viewer = member("vw01", PROJECT_ONLY)
    assert client.get(f"{_base(pid)}/recipes", headers=viewer).status_code == 200
    assert client.get(f"{_base(pid)}/recipes/{recipe['id']}", headers=viewer).status_code == 200
    assert _save(client, pid, viewer, did).status_code == 403
    assert client.delete(f"{_base(pid)}/recipes/{recipe['id']}", headers=viewer).status_code == 403
    assert client.post(f"{_base(pid)}/recipes/{recipe['id']}/apply", headers=viewer,
                       json={"dataset_id": did}).status_code == 403


def test_recipes_stay_inside_their_project(client, dataset, member, synth, schema_text):
    pid, headers, did = dataset
    recipe = _save(client, pid, headers, did).json()
    other_pid, other = member("pi02", project_name="另一個專案")
    assert client.get(f"{_base(other_pid)}/recipes", headers=other).json() == []
    assert client.get(f"{_base(other_pid)}/recipes/{recipe['id']}", headers=other).status_code == 404
    foreign = upload(client, other_pid, other, (synth / "cohort_01.csv").read_bytes(), schema_text,
                     name="c1").json()["dataset"]["id"]
    assert client.post(f"{_base(pid)}/recipes/{recipe['id']}/apply", headers=headers,
                       json={"dataset_id": foreign}).status_code == 404, "不能套用到別的專案的資料集"


def test_target_feature_save_is_unchanged_by_recipes(client, dataset):
    """B-05：前處理仍存在資料集的 Target／Feature 設定；套用範本只回傳步驟，不自動覆寫。"""
    pid, headers, did = dataset
    config = {"target": "diagnosis", "features": ["age", "bmi"], "steps": STEPS[:2]}
    saved = client.put(f"{_base(pid)}/datasets/{did}/target-feature", headers=headers, json=config)
    assert saved.status_code == 200
    recipe = _save(client, pid, headers, did).json()
    client.post(f"{_base(pid)}/recipes/{recipe['id']}/apply", headers=headers, json={"dataset_id": did})
    after = client.get(f"{_base(pid)}/datasets/{did}/target-feature", headers=headers).json()
    assert after["config"] == saved.json()["config"]
