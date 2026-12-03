import json

import pytest
from sqlalchemy import select

from app.fhir import etl
from app.fhir.mapping import BUILTIN
from app.fhir.models import FhirMapping, FhirRun, FhirSource
from app.models import AuditLog


@pytest.fixture
def project(make_project):
    return make_project("P-fhir")


@pytest.fixture
def add(session, project):
    def _add(obj):
        session.add(obj)
        session.commit()
        return obj
    return _add


@pytest.fixture
def builtin(add, project):
    made = {}

    def _mapping(name):
        if name not in made:
            b = BUILTIN[name]
            made[name] = add(FhirMapping(project_id=project.id, name=name, source_kind=b["source_kind"],
                                         rules=b["mapping"], created_by="admin01"))
        return made[name]
    return _mapping


@pytest.fixture
def sources(add, project, clinical, hl7_messages, his_dsn):
    def src(name, kind, config=None, content=None):
        return add(FhirSource(project_id=project.id, name=name, kind=kind, config=config or {}, content=content,
                              created_by="admin01"))
    return {
        "sql": src("his-patients", "sql", {"dsn": his_dsn, "query": "SELECT * FROM patients"}),
        "csv": src("encounters", "csv", content=(clinical / "encounters.csv").read_text(encoding="utf-8")),
        "json": src("labs", "json", content=(clinical / "labs.json").read_text(encoding="utf-8")),
        "hl7v2": src("adt", "hl7v2", content="\n".join(hl7_messages)),
    }


def run(session, fhir, project, source, mapping, **kwargs):
    return etl.run_etl(session, fhir, project=project, source=source, mapping=mapping, actor="admin01",
                       source_ip="10.0.0.9", **kwargs)


def audits(session):
    return list(session.scalars(select(AuditLog).where(AuditLog.category == "data_exchange").order_by(AuditLog.id)))


def test_tc_c03_04_four_sources_write_matching_counts(session, fhir, project, sources, builtin):
    expectations = [("sql", "sql-patient", {"Patient": 20}), ("csv", "csv-encounter", {"Encounter": 20}),
                    ("json", "json-lab-observation", {"Observation": 20}),
                    ("hl7v2", "hl7v2-adt", {"Patient": 20, "Encounter": 20})]
    for kind, mapping_name, written in expectations:
        result = run(session, fhir, project, sources[kind], builtin(mapping_name))
        assert (result.status, result.records_read, result.resources_written) == ("succeeded", 20, written), \
            (kind, result.errors)
    # HL7 的 20 位病人與 SQL 的是同一批（同一個病歷號），不會重複建立
    assert fhir.count(project.id, "Patient") == 20
    assert fhir.count(project.id, "Encounter") == 40
    assert fhir.count(project.id, "Observation") == 20


def test_tc_c03_01_twenty_of_each_resource_type_validate(session, fhir, project, sources, builtin):
    from app.fhir.resources import validate
    run(session, fhir, project, sources["sql"], builtin("sql-patient"))
    run(session, fhir, project, sources["csv"], builtin("csv-encounter"))
    run(session, fhir, project, sources["json"], builtin("json-lab-observation"))
    for kind in ("Patient", "Encounter", "Observation"):
        rows = fhir.all(project.id, kind)
        assert len(rows) == 20
        stored = [{k: v for k, v in r.items() if k not in ("id", "meta")} for r in rows]
        assert [validate(r) for r in stored] == [[]] * 20


def test_rerun_is_idempotent(session, fhir, project, sources, builtin):
    mapping = builtin("sql-patient")
    run(session, fhir, project, sources["sql"], mapping)
    again = run(session, fhir, project, sources["sql"], mapping)
    assert again.status == "succeeded" and fhir.count(project.id, "Patient") == 20


def test_rerun_encounters_upserts_by_identifier(session, fhir, project, sources, builtin):
    """十一-10：重跑 CSV 與 HL7 ADT 轉換都以識別碼條件式更新，Encounter 不會重複。
    VN（HL7 就診號，urn:ai-platform:visit）與 ENC（門診紀錄編號，urn:ai-platform:encounter）來自不同來源系統，
    識別碼系統不同，本來就是兩筆；重跑不會再多。"""
    run(session, fhir, project, sources["sql"], builtin("sql-patient"))
    for _ in range(2):
        csv = run(session, fhir, project, sources["csv"], builtin("csv-encounter"))
        adt = run(session, fhir, project, sources["hl7v2"], builtin("hl7v2-adt"))
        assert (csv.status, adt.status) == ("succeeded", "succeeded")
        assert fhir.count(project.id, "Encounter") == 40
    systems = {}
    for enc in fhir.all(project.id, "Encounter"):
        [ident] = enc["identifier"]
        systems.setdefault(ident["system"], []).append(ident["value"])
    assert {k: len(v) for k, v in systems.items()} == {"urn:ai-platform:encounter": 20, "urn:ai-platform:visit": 20}
    assert all(len(set(v)) == len(v) for v in systems.values())


def test_references_require_the_patient_to_exist(session, fhir, project, sources, builtin):
    result = run(session, fhir, project, sources["csv"], builtin("csv-encounter"))
    assert result.status == "failed" and "找不到唯一的資源" in result.errors[0]["reasons"][0]
    assert fhir.count(project.id, "Encounter") == 0


def test_tc_c03_13_one_bad_record_rejects_the_whole_batch(session, fhir, project, add, clinical, builtin):
    rows = json.loads((clinical / "labs.json").read_text(encoding="utf-8"))
    rows[7]["loinc"] = ""
    rows[12]["value"] = "high"
    source = add(FhirSource(project_id=project.id, name="bad-labs", kind="json", content=json.dumps(rows),
                            created_by="admin01"))
    result = run(session, fhir, project, source, builtin("json-lab-observation"))
    assert result.status == "rejected" and result.records_read == 20 and result.resources_written == {}
    assert [e["index"] for e in result.errors] == [7, 12]
    assert "loinc" in result.errors[0]["reasons"][0] and "不是數字" in result.errors[1]["reasons"][0]
    assert fhir.transactions == 0 and fhir.tenants() == []


def test_tc_c03_13_batch_with_invalid_hl7_is_rejected_with_reasons(session, fhir, project, add, hl7_messages,
                                                                  invalid_hl7, builtin):
    source = add(FhirSource(project_id=project.id, name="adt-bad", kind="hl7v2", created_by="admin01",
                            content="\n".join(hl7_messages[:5] + list(invalid_hl7.values()))))
    result = run(session, fhir, project, source, builtin("hl7v2-adt"))
    assert result.status == "rejected" and fhir.transactions == 0
    assert {e["control_id"] for e in result.errors} == {"MSG42-INV1", "MSG42-INV2"}


@pytest.mark.parametrize("cut", [0, 7, 19])
def test_tc_c03_07_interrupted_write_leaves_nothing_behind(session, fhir, project, sources, builtin, cut):
    mapping = builtin("sql-patient")
    fhir.ensure_tenant(project.id)
    fhir.fail_after_entries = cut
    result = run(session, fhir, project, sources["sql"], mapping)
    assert result.status == "failed" and result.resources_written == {}
    assert fhir.count(project.id, "Patient") == 0
    retry = run(session, fhir, project, sources["sql"], mapping)
    assert retry.status == "succeeded" and fhir.count(project.id, "Patient") == 20


def test_fhir_server_offline_is_recorded_as_failed(session, fhir, project, sources, builtin):
    fhir.offline = True
    result = run(session, fhir, project, sources["sql"], builtin("sql-patient"))
    assert result.status == "failed" and "無法連線" in result.errors[0]["reasons"][0]


def test_mapping_for_another_source_kind_is_rejected(session, fhir, project, sources, builtin):
    result = run(session, fhir, project, sources["csv"], builtin("sql-patient"))
    assert result.status == "rejected" and "不符" in result.errors[0]["reasons"][0]


def test_tc_c03_09_every_run_is_audited_with_its_outcome(session, fhir, project, sources, builtin):
    run(session, fhir, project, sources["sql"], builtin("sql-patient"))
    run(session, fhir, project, sources["csv"], builtin("sql-patient"))
    fhir.offline = True
    run(session, fhir, project, sources["json"], builtin("json-lab-observation"))
    rows = audits(session)
    assert [(a.action, a.result) for a in rows] == [("fhir.etl.run", "success"), ("fhir.etl.run", "rejected"),
                                                    ("fhir.etl.run", "failed")]
    first = rows[0]
    assert first.actor == "admin01" and first.source_ip == "10.0.0.9" and first.at is not None
    assert first.target == f"project:{project.id}/source:{sources['sql'].id}"
    assert first.detail["records_read"] == 20 and first.detail["resources_written"] == {"Patient": 20}
    assert session.scalar(select(FhirRun).where(FhirRun.id == first.detail["run_id"])).status == "succeeded"


def test_hl7_single_message_writes_patient_and_encounter_together(session, fhir, project, hl7_messages):
    result = etl.ingest_hl7(session, fhir, project=project, raw=hl7_messages[0], actor="admin01")
    assert result.status == "succeeded" and result.resources_written == {"Patient": 1, "Encounter": 1}
    [enc] = fhir.all(project.id, "Encounter")
    assert enc["subject"]["reference"] == f"Patient/{fhir.all(project.id, 'Patient')[0]['id']}"
    assert audits(session)[-1].detail["control_id"] == "MSG42-0001"


def test_tc_c03_13_invalid_hl7_message_is_rejected_and_reason_recorded(session, fhir, project, invalid_hl7):
    for name, expected in [("adt_a01_missing_pid3.hl7", "PID-3"), ("adt_a01_bad_sex_code.hl7", "PID-8")]:
        result = etl.ingest_hl7(session, fhir, project=project, raw=invalid_hl7[name], actor="admin01")
        assert result.status == "rejected" and expected in result.errors[0]["reasons"][0]
    assert fhir.transactions == 0 and fhir.tenants() == []
    assert [(a.action, a.result) for a in audits(session)] == [("fhir.hl7v2.receive", "rejected")] * 2
    stored = list(session.scalars(select(FhirRun).order_by(FhirRun.id)))
    assert [r.errors[0]["control_id"] for r in stored] == ["MSG42-INV1", "MSG42-INV2"]


def test_tc_c03_12_hundred_monitor_readings_become_observations(session, fhir, project, vitals, sources, builtin):
    run(session, fhir, project, sources["sql"], builtin("sql-patient"))
    for reading in vitals:   # 即時：一筆讀數一次請求
        assert etl.ingest_vitals(session, fhir, project=project, readings=[reading], actor="admin01"
                                 ).status == "succeeded"
    observations = fhir.all(project.id, "Observation")
    assert len(observations) == 300
    [patient] = [p for p in fhir.all(project.id, "Patient") if p["identifier"][0]["value"] == "SYN-42-0001"]
    by_key = {o["identifier"][0]["value"]: o for o in observations}
    codes = {"heart_rate": ("8867-4", "/min"), "spo2": ("59408-5", "%"), "resp_rate": ("9279-1", "/min")}
    for reading in vitals:
        for metric, (loinc, unit) in codes.items():
            o = by_key[f"{reading['device_id']}-{reading['sequence']}-{metric}"]
            assert o["code"]["coding"][0]["code"] == loinc
            assert o["valueQuantity"]["value"] == reading[metric] and o["valueQuantity"]["unit"] == unit
            assert o["effectiveDateTime"] == reading["timestamp"]
            assert o["subject"]["reference"] == f"Patient/{patient['id']}"
            assert o["device"]["display"] == reading["device_id"]
            assert o["status"] == "final"


def test_monitor_reading_with_missing_value_is_rejected_whole(session, fhir, project, vitals, sources, builtin):
    run(session, fhir, project, sources["sql"], builtin("sql-patient"))
    broken = {k: v for k, v in vitals[1].items() if k != "spo2"}
    result = etl.ingest_vitals(session, fhir, project=project, readings=[vitals[0], broken], actor="admin01")
    assert result.status == "rejected" and result.errors == [{"index": 1, "reasons": ["缺少來源欄位 spo2"]}]
    assert fhir.count(project.id, "Observation") == 0


def test_monitor_reading_for_unknown_patient_writes_nothing(session, fhir, project, vitals):
    result = etl.ingest_vitals(session, fhir, project=project, readings=vitals[:3], actor="admin01")
    assert result.status == "failed" and fhir.count(project.id, "Observation") == 0


def test_build_bundle_keeps_last_of_duplicates():
    from app.fhir.mapping import apply
    rules = BUILTIN["sql-patient"]["mapping"]
    base = {"patient_id": "A", "given_name": "X", "sex": "M", "birth_date": "1990-01-01"}
    mapped = apply(rules, {**base, "family_name": "OLD"}) + apply(rules, {**base, "family_name": "NEW"})
    bundle = etl.build_bundle(mapped, 7)
    [entry] = bundle["entry"]
    assert entry["resource"]["name"][0]["family"] == "NEW"
    assert entry["resource"]["meta"] == {"tag": [{"system": "urn:ai-platform:tenant", "code": "7"}]}
    assert entry["request"]["url"] == "Patient?identifier=urn:ai-platform:mrn|A&_tag=urn:ai-platform:tenant|7"


def test_build_bundle_tags_conditional_references_and_sets_full_urls():
    from app.fhir.mapping import apply
    [enc] = apply(BUILTIN["csv-encounter"]["mapping"], {"encounter_id": "E1", "patient_id": "A", "class": "IMP",
                                                        "start": "2024-01-01T10:00:00", "status": "finished"})
    [entry] = etl.build_bundle([enc], 3)["entry"]
    assert entry["resource"]["subject"]["reference"] == \
        "Patient?identifier=urn:ai-platform:mrn|A&_tag=urn:ai-platform:tenant|3"
    assert entry["fullUrl"].startswith("urn:uuid:")
    assert etl.build_bundle([enc], 3)["entry"][0]["fullUrl"] == entry["fullUrl"]
    assert enc.resource["subject"]["reference"] == "Patient?identifier=urn:ai-platform:mrn|A"   # 不改原資源


def test_tender_11_3_1200_rows_succeed_in_one_run_when_hapi_regex_validation_times_out(session, project, builtin, add):
    """十一-3：1,200 筆門診 CSV 轉換。HAPI 剛擴充的份數回「Regex evaluation timed out」時自動重送整批，
    一次執行就成功（以前 3 次失敗 2 次）；稽核記下重送次數。"""
    import httpx

    from app.fhir.client import HttpFhir

    rows = ["encounter_id,patient_id,class,department,start,end,status"] + [
        f"ENC{i:05d},SYN-42-{i % 20 + 1:04d},AMB,Internal Medicine,2024-01-05T10:32:00+08:00,"
        f"2024-01-05T11:32:00+08:00,finished" for i in range(1200)]
    source = add(FhirSource(project_id=project.id, name="門診1200", kind="csv", content="\n".join(rows),
                            created_by="admin01"))
    posts = []

    def hapi(request):
        if "partition-management" in request.url.path:
            return httpx.Response(200, json={"resourceType": "Parameters"})
        body = json.loads(request.content)
        posts.append(len(body["entry"]))
        if len(posts) <= 2:      # 前兩次被還在暖機的那一份拒絕
            return httpx.Response(400, json={"resourceType": "OperationOutcome", "issue": [
                {"severity": "error", "diagnostics": "Regex evaluation timed out after 500ms (uri)"}]})
        return httpx.Response(200, json={"resourceType": "Bundle", "entry": [
            {"response": {"status": "201 Created"}} for _ in body["entry"]]})

    fhir = HttpFhir("http://hapi:8080/fhir", transport=httpx.MockTransport(hapi), sleep=lambda s: None)
    out = run(session, fhir, project, source, builtin("csv-encounter"))
    assert out.status == "succeeded", out.errors
    assert out.records_read == 1200 and out.resources_written == {"Encounter": 1200}
    assert posts == [1200, 1200, 1200]             # 每次都是同一整批，沒有拆開或少送
    assert audits(session)[-1].detail["transient_retries"] == 2
