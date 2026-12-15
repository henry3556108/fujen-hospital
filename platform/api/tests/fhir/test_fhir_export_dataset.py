"""G1-14：FHIR（Patient／Observation／Encounter）→ 專案的結構式資料集。"""
import csv
import io

from sqlalchemy import select

from app.fhir import etl
from app.models import AuditLog
from app.permissions import Role

ADT = "\r".join([
    "MSH|^~\\&|SIM_HIS|SIM_HOSP|AI|PLATFORM|20261210080000||ADT^A01^ADT_A01|ADT{n}|P|2.5.1",
    "EVN|A01|20261210080000",
    "PID|1||SYN-42-{n}^^^FJUH^MR||模擬^病人{n}||19540101|{sex}",
    "PV1|1|I|GI^501^1||||D001^王^醫師|||GI||||1|||D001^王^醫師|IP|VN{n}||||||||||||||||||||||||||20261210080000",
])
ORU = "\r".join([
    "MSH|^~\\&|SIM_HIS|SIM_HOSP|AI|PLATFORM|20261210090000||ORU^R01^ORU_R01|ORU{n}{k}|P|2.5.1",
    "PID|1||SYN-42-{n}^^^FJUH^MR||模擬^病人{n}||19540101|{sex}",
    "OBR|1|PL{n}{k}|FL{n}{k}|AFP^Alpha-fetoprotein^L|||2026121{k}0900",
    "OBX|1|NM|1834-1^AFP^LN||{afp}|ng/mL|<8.1|H|||F|||2026121{k}0930",
])


def _seed(session, fhir, project):
    for n, sex in (("1021", "M"), ("1022", "F")):
        assert etl.ingest_hl7(session, fhir, project=project, raw=ADT.format(n=n, sex=sex), actor="admin01"
                              ).status == "succeeded"
    for n, k, afp in (("1021", "1", "6.2"), ("1021", "2", "7.0"), ("1022", "1", "60.2")):
        run = etl.ingest_hl7(session, fhir, project=project, raw=ORU.format(n=n, k=k, afp=afp, sex="M"),
                             actor="admin01")
        assert run.status == "succeeded", run.errors


def test_export_patients_and_latest_lab_into_a_tabular_dataset(client, session, fhir, admin, make_project):
    project = make_project("P-fhir-export")
    _seed(session, fhir, project)
    r = client.post(f"/api/projects/{project.id}/fhir/export-dataset", headers=admin, json={"name": "FHIR 匯出"})
    assert r.status_code == 201, r.text
    body = r.json()
    assert body["patients"] == 2 and body["observations"] == 3 and body["encounters"] == 2
    assert body["columns"] == ["病歷號", "性別", "生日", "就診次數", "最近就診開始時間", "AFP（ng/mL）",
                               "AFP（ng/mL）_檢驗時間"]
    ds = body["dataset"]
    assert ds["name"] == "FHIR 匯出" and ds["valid_rows"] == 2
    datasets = client.get(f"/api/projects/{project.id}/tabular/datasets", headers=admin)
    assert datasets.status_code == 200 and [d["name"] for d in datasets.json()] == ["FHIR 匯出"]
    audit = session.scalars(select(AuditLog).where(AuditLog.action == "fhir.export.dataset")).one()
    assert audit.detail["project_id"] == project.id and audit.detail["patient_count"] == 2


def test_build_table_takes_latest_value_per_patient(session, fhir, make_project):
    from app.fhir.export import build_table
    project = make_project("P-table")
    _seed(session, fhir, project)
    header, rows = build_table(fhir.all(project.id, "Patient"), fhir.all(project.id, "Observation"),
                               fhir.all(project.id, "Encounter"))
    table = {r[0]: dict(zip(header, r)) for r in rows}
    assert table["SYN-42-1021"]["AFP（ng/mL）"] == 7.0 and table["SYN-42-1021"]["性別"] == "male"
    assert table["SYN-42-1022"]["AFP（ng/mL）"] == 60.2 and table["SYN-42-1022"]["就診次數"] == 1
    out = io.StringIO()
    csv.writer(out).writerows([header, *rows])
    assert "SYN-42-1021" in out.getvalue()


def test_export_needs_training_permission_and_patients(client, session, fhir, admin, make_project, member):
    project = make_project("P-perm")
    viewer = member(project, "vw01", Role.VIEWER)
    assert client.post(f"/api/projects/{project.id}/fhir/export-dataset", headers=viewer,
                       json={"name": "x"}).status_code == 403
    r = client.post(f"/api/projects/{project.id}/fhir/export-dataset", headers=admin, json={"name": "x"})
    assert r.status_code == 409 and "還沒有任何病人" in r.json()["detail"]
