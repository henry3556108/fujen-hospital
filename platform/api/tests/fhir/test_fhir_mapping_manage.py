"""招標十一-3：自訂、編輯、刪除對應規則（Admin、稽核、格式驗證、內建規則唯讀可複製），
以及資料交換通道的處理筆數／耗時／吞吐量。"""
import pytest
from sqlalchemy import select

from app.fhir.mapping import BUILTIN
from app.models import AuditLog
from app.permissions import Role

RULES = {"resources": [{"resourceType": "Encounter",
                        "key": {"system": "urn:ai-platform:encounter", "from": "encounter_id"},
                        "fields": [{"path": "status", "const": "finished"},
                                   {"path": "class.system", "const": "http://terminology.hl7.org/CodeSystem/v3-ActCode"},
                                   {"path": "class.code", "from": "class"},
                                   {"path": "serviceType.text", "template": "門診 {patient_id}"}]}]}


@pytest.fixture
def p1(make_project):
    return make_project("P1")


@pytest.fixture
def base(p1):
    return f"/api/projects/{p1.id}/fhir"


def audits(session, action):
    return session.scalars(select(AuditLog).where(AuditLog.action == action).order_by(AuditLog.id)).all()


def test_custom_mapping_create_edit_delete_with_audit(client, session, admin, base):
    made = client.post(f"{base}/mappings", headers=admin,
                       json={"name": "門診-自訂", "source_kind": "csv", "rules": RULES})
    assert made.status_code == 201 and made.json()["builtin"] is False
    mid = made.json()["id"]
    changed = {"resources": [{**RULES["resources"][0], "fields": RULES["resources"][0]["fields"][:2]}]}
    r = client.put(f"{base}/mappings/{mid}", headers=admin, json={"name": "門診-v2", "rules": changed})
    assert r.status_code == 200 and r.json()["rules"] == changed
    assert client.delete(f"{base}/mappings/{mid}", headers=admin).status_code == 204

    [create] = audits(session, "fhir.mapping.create")
    assert create.category == "data_exchange" and create.detail == {
        "name": "門診-自訂", "source_kind": "csv", "resource_types": ["Encounter"]}
    [update] = audits(session, "fhir.mapping.update")
    assert update.detail == {"name": "門診-v2", "renamed_from": "門診-自訂",
                             "rules": {"resource_types": ["Encounter"], "fields": 2}}
    [delete] = audits(session, "fhir.mapping.delete")
    assert delete.detail == {"name": "門診-v2"}


@pytest.mark.parametrize("rules, problem", [
    ({"resources": [{"resourceType": "Medication", "key": {"system": "s", "from": "a"}, "fields": []}]},
     "resources[0].resourceType"),
    ({"resources": [{"resourceType": "Patient", "key": {"system": "s"}, "fields": []}]}, "resources[0].key"),
    ({"resources": [{"resourceType": "Patient", "key": {"system": "s", "from": "a"},
                     "fields": [{"path": "id", "const": "x"}]}]}, "不可設定 id"),
    ({"resources": [{"resourceType": "Patient", "key": {"system": "s", "from": "a"},
                     "fields": [{"path": "gender", "from": "sex", "transform": "eval"}]}]}, "transform"),
])
def test_invalid_rules_are_rejected_with_problems_and_nothing_saved(client, admin, base, rules, problem):
    r = client.post(f"{base}/mappings", headers=admin, json={"name": "bad", "source_kind": "csv", "rules": rules})
    assert r.status_code == 422
    detail = r.json()["detail"]
    assert detail["message"] == "對應規則格式錯誤" and any(problem in p for p in detail["problems"])
    assert client.get(f"{base}/mappings", headers=admin).json() == []


def test_oversized_rules_rejected(client, admin, base):
    big = {"resources": [{**RULES["resources"][0], "fields": [{"path": f"note[{i}].text", "const": "x" * 200}
                                                              for i in range(2000)]}]}
    r = client.post(f"{base}/mappings", headers=admin, json={"name": "big", "source_kind": "csv", "rules": big})
    assert r.status_code == 422 and "KB" in r.json()["detail"]


def test_builtin_is_read_only_but_can_be_copied(client, session, admin, base):
    builtin = client.post(f"{base}/mappings", headers=admin, json={"builtin": "hl7v2-adt"}).json()
    assert builtin["builtin"] is True
    r = client.put(f"{base}/mappings/{builtin['id']}", headers=admin, json={"rules": RULES})
    assert r.status_code == 409 and "內建規則" in r.json()["detail"]
    # 自訂規則不能取內建規則的名稱，也不能改名成內建規則的名稱
    r = client.post(f"{base}/mappings", headers=admin, json={"name": "csv-encounter", "source_kind": "csv", "rules": RULES})
    assert r.status_code == 409
    copy = client.post(f"{base}/mappings", headers=admin,
                       json={"name": "hl7v2-adt-copy", "source_kind": "hl7v2", "rules": BUILTIN["hl7v2-adt"]["mapping"],
                             "copied_from": "hl7v2-adt"})
    assert copy.status_code == 201 and copy.json()["builtin"] is False
    assert client.put(f"{base}/mappings/{copy.json()['id']}", headers=admin, json={"name": "sql-patient"}).status_code == 409
    assert client.put(f"{base}/mappings/{copy.json()['id']}", headers=admin, json={"name": "adt-mine"}).status_code == 200
    assert audits(session, "fhir.mapping.create")[-1].detail["copied_from"] == "hl7v2-adt"
    assert audits(session, "fhir.mapping.create")[0].detail["builtin"] == "hl7v2-adt"
    # 內建規則的複本可以刪除
    assert client.delete(f"{base}/mappings/{builtin['id']}", headers=admin).status_code == 204


def test_only_admin_manages_mappings(client, admin, base, p1, member):
    made = client.post(f"{base}/mappings", headers=admin, json={"name": "m", "source_kind": "csv", "rules": RULES}).json()
    pi = member(p1, "pi01", Role.PRINCIPAL_INVESTIGATOR)
    assert client.get(f"{base}/mappings", headers=pi).status_code == 200      # 成員可看
    assert client.post(f"{base}/mappings", headers=pi, json={"name": "x", "source_kind": "csv", "rules": RULES}).status_code == 403
    assert client.put(f"{base}/mappings/{made['id']}", headers=pi, json={"name": "y"}).status_code == 403
    assert client.delete(f"{base}/mappings/{made['id']}", headers=pi).status_code == 403


def test_other_projects_mapping_is_not_found(client, admin, base, make_project):
    other = make_project("P2")
    made = client.post(f"/api/projects/{other.id}/fhir/mappings", headers=admin,
                       json={"name": "m", "source_kind": "csv", "rules": RULES}).json()
    assert client.put(f"{base}/mappings/{made['id']}", headers=admin, json={"name": "y"}).status_code == 404
    assert client.delete(f"{base}/mappings/{made['id']}", headers=admin).status_code == 404


def test_run_reports_counts_duration_and_throughput(client, admin, base, fhir):
    rows = "\n".join(f"SYN-{i:05d},ZZTEST{i}" for i in range(500))
    source = client.post(f"{base}/sources", headers=admin,
                         json={"name": "pat-500", "kind": "csv", "content": "patient_id,family\n" + rows}).json()
    rules = {"resources": [{"resourceType": "Patient", "key": {"system": "urn:ai-platform:mrn", "from": "patient_id"},
                            "fields": [{"path": "name[0].family", "from": "family"}]}]}
    mapping = client.post(f"{base}/mappings", headers=admin, json={"name": "m", "source_kind": "csv", "rules": rules}).json()
    run = client.post(f"{base}/runs", headers=admin, json={"source_id": source["id"], "mapping_id": mapping["id"]})
    assert run.status_code == 201, run.text
    body = run.json()
    assert body["records_read"] == 500 and body["resources_total"] == 500
    assert body["duration_ms"] is not None and body["duration_ms"] >= 0
    assert set(body["timings"]) == {"read", "map", "write"}
    if body["duration_ms"]:
        assert body["records_per_second"] == pytest.approx(500 / (body["duration_ms"] / 1000), rel=0.01)
    listed = client.get(f"{base}/runs", headers=admin).json()[0]
    assert listed["resources_total"] == 500 and "records_per_second" in listed
    # 整批一個 Transaction Bundle
    assert len(fhir.all(int(base.split("/")[3]), "Patient")) == 500


def test_throughput_handles_unfinished_and_old_runs():
    from datetime import datetime, timedelta, timezone

    from app.fhir.models import FhirRun
    from app.fhir.service import throughput
    t0 = datetime(2026, 12, 3, tzinfo=timezone.utc)
    old = FhirRun(records_read=10, resources_written={"Patient": 10, "Encounter": 10}, started_at=t0,
                  finished_at=t0 + timedelta(seconds=2), timings=None)
    assert throughput(old) == {"duration_ms": 2000.0, "records_per_second": 5.0, "resources_total": 20,
                               "resources_per_second": 10.0, "timings": {}}
    running = FhirRun(records_read=0, resources_written={}, started_at=t0, finished_at=None)
    assert throughput(running)["duration_ms"] is None and throughput(running)["records_per_second"] is None
