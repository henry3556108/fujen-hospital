"""HL7 V2 ORU^R01（檢驗結果）→ FHIR Observation（院方介接需求單第六節：HL7 V2 訊息類型）。"""
import pytest

from app.fhir import etl, hl7v2
from app.fhir.mapping import BUILTIN, LOINC, apply, validate_mapping

ORU = "\r".join([
    "MSH|^~\\&|LIS|HOSP|AI|PLATFORM|20261203101500||ORU^R01^ORU_R01|LAB0001|P|2.5.1",
    "PID|1||SYN-42-0001^^^SYNTH^MR||TSAI^JACK||19650320|M",
    "PV1|1|O|||||||||||||||||VN0001",
    "OBR|1|PL123|FL456|CBC^Complete blood count^L|||20261203090000",
    "OBX|1|NM|2345-7^Glucose^LN||105|mg/dL|70-99|H|||F|||20261203093000",
    "OBX|2|ST|8251-1^Comment^LN||輕微溶血||||||F",
    "OBR|2|PL124|FL457|UA^Urinalysis^L|||20261203091000",
    "OBX|1|CE|5778-6^Color of Urine^LN||YEL^Yellow^L||||||P",
])


@pytest.fixture
def project(make_project):
    return make_project("P-oru")


def test_oru_is_parsed_into_one_observation_per_obx():
    record = hl7v2.to_record(ORU)
    assert record["message_type"] == "ORU^R01" and record["patient_id"] == "SYN-42-0001"
    obs = record["observations"]
    assert [(o["order_id"], o["set_id"], o["code"]) for o in obs] == [
        ("FL456", "1", "2345-7"), ("FL456", "2", "8251-1"), ("FL457", "1", "5778-6")]
    assert obs[0]["value_number"] == "105" and obs[0]["unit"] == "mg/dL" and obs[0]["abnormal_flag"] == "H"
    assert obs[0]["effective"] == "2026-12-03T09:30:00+08:00"
    assert obs[1]["value_text"] == "輕微溶血" and obs[1]["effective"] == "2026-12-03T09:00:00+08:00"
    assert obs[2]["value_text"] == "Yellow" and obs[2]["status"] == "preliminary"


def test_builtin_oru_mapping_builds_valid_observations():
    assert not validate_mapping(BUILTIN["hl7v2-oru"]["mapping"])
    items = apply(BUILTIN["hl7v2-oru"]["mapping"], hl7v2.to_record(ORU))
    assert [i.value for i in items] == ["FL456-1", "FL456-2", "FL457-1"]
    glucose = items[0].resource
    assert glucose["code"]["coding"][0] == {"system": LOINC, "code": "2345-7", "display": "Glucose"}
    assert glucose["valueQuantity"] == {"value": 105, "unit": "mg/dL", "system": "http://unitsofmeasure.org",
                                        "code": "mg/dL"}
    assert glucose["interpretation"][0]["coding"][0]["code"] == "H"
    assert "valueQuantity" not in items[1].resource and items[1].resource["valueString"] == "輕微溶血"


def test_oru_ingest_writes_observations_for_existing_patient(session, fhir, project, hl7_messages):
    assert etl.ingest_hl7(session, fhir, project=project, raw=hl7_messages[0], actor="admin01").status == "succeeded"
    run = etl.ingest_hl7(session, fhir, project=project, raw=ORU, actor="admin01")
    assert run.status == "succeeded", run.errors
    assert run.resources_written == {"Observation": 3}
    patient = fhir.all(project.id, "Patient")[0]
    assert {o["subject"]["reference"] for o in fhir.all(project.id, "Observation")} == {f"Patient/{patient['id']}"}
    # 修正結果重送：同一個檢驗單＋OBX-1 更新同一筆，不會多一筆
    corrected = ORU.replace("|105|mg/dL|70-99|H|||F|", "|98|mg/dL|70-99|N|||C|")
    assert etl.ingest_hl7(session, fhir, project=project, raw=corrected, actor="admin01").status == "succeeded"
    observations = fhir.all(project.id, "Observation")
    assert len(observations) == 3
    [glucose] = [o for o in observations if o["identifier"][0]["value"] == "FL456-1"]
    assert glucose["status"] == "corrected" and glucose["valueQuantity"]["value"] == 98


@pytest.mark.parametrize("mutate, expected", [
    (lambda m: m.replace("|105|", "|abc|"), "不是數字"),
    (lambda m: m.replace("2345-7^Glucose^LN", ""), "OBX-3"),
    (lambda m: m.replace("|H|||F|", "|H|||Q|"), "table 0085"),
    (lambda m: m.replace("PID|1||SYN-42-0001^^^SYNTH^MR", "PID|1||"), "PID-3"),
    (lambda m: "\r".join(s for s in m.split("\r") if not s.startswith("OBR")), "OBR"),
    (lambda m: "\r".join(s for s in m.split("\r") if not s.startswith("OBX")), "OBX"),
])
def test_invalid_oru_is_rejected_with_reasons(mutate, expected):
    with pytest.raises(hl7v2.Hl7Rejected) as exc:
        hl7v2.to_record(mutate(ORU))
    assert any(expected in r for r in exc.value.reasons), exc.value.reasons
    assert exc.value.control_id == "LAB0001"


def test_message_header_reads_msh_without_validating():
    header = hl7v2.message_header(ORU.encode())
    assert header["sending_application"] == "LIS" and header["sending_facility"] == "HOSP"
    assert header["message_type"] == "ORU^R01" and header["control_id"] == "LAB0001"
    assert hl7v2.message_header(b"garbage")["control_id"] == ""


def test_foreach_must_name_a_field():
    bad = {"resources": [{**BUILTIN["hl7v2-oru"]["mapping"]["resources"][0], "foreach": 3}]}
    assert any("foreach" in p for p in validate_mapping(bad))
