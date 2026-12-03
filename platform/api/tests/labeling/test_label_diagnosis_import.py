"""診斷結果匯入建立的資料集只含那次匯入的標註；從 FHIR Server 取得診斷做分類標註（招標五-6）。"""
import pytest
from sqlalchemy import select

from app.fhir.client import InMemoryFhir
from app.fhir.mapping import SYSTEM_MRN
from app.labeling.service import fhir_diagnoses
from app.models import AuditLog
from imaging_support import STUDIES, accession, study_uid


def _csv(rows, header="accession_number,diagnosis"):
    return ("\n".join([header, *[",".join(r) for r in rows]]) + "\n").encode()


def _post_csv(client, lab, rows, **form):
    return client.post(f"{lab.base}/classification-csv", headers=lab.doctor,
                       files={"file": ("dx.csv", _csv(rows), "text/csv")},
                       data={"key": "accession_number", **form})


def _manual(client, lab, no, label):
    r = client.post(f"{lab.base}/annotations", headers=lab.doctor,
                    json={**lab.target(no, None), "kind": "classification", "payload": {"label": label}})
    assert r.status_code == 201, r.text
    return r.json()


def _dataset(client, lab, ds_id):
    return client.get(f"{lab.base}/datasets/{ds_id}", headers=lab.viewer).json()


# ---------------------------------------------------------------- CSV 建立新資料集

def test_new_dataset_from_csv_contains_only_this_import(client, lab):
    _manual(client, lab, 3, "normal")            # 同一研究另有手動標註（ZZB0003 的情況）
    _manual(client, lab, 4, "normal")
    r = _post_csv(client, lab, [(accession(1), "abnormal"), (accession(3), "abnormal")], dataset_name="門診診斷")
    assert r.status_code == 201, r.text
    ds = _dataset(client, lab, r.json()["dataset_id"])
    assert ds["pinned"] is True
    assert ds["current"]["annotations"] == 2
    assert ds["current"]["by_class"] == {"abnormal": 2}
    assert ds["current"]["by_source"]["manual"] == 0 and ds["current"]["by_source"]["csv"] == 2
    items = client.get(f"{lab.base}/datasets/{ds['id']}/items", headers=lab.viewer).json()
    assert items["total"] == 2 and {i["source"] for i in items["items"]} == {"csv"}
    # 之後再手動標的不會跑進來
    _manual(client, lab, 2, "abnormal")
    assert _dataset(client, lab, ds["id"])["current"]["annotations"] == 2
    # 版本也只含這 2 筆
    v = client.post(f"{lab.base}/datasets/{ds['id']}/versions", headers=lab.doctor)
    assert v.status_code in (200, 201), v.text
    assert v.json()["annotations"] == 2


def test_second_csv_into_pinned_dataset_adds_its_annotations(client, lab):
    first = _post_csv(client, lab, [(accession(1), "nodule")], dataset_name="批次").json()
    _manual(client, lab, 4, "normal")
    second = _post_csv(client, lab, [(accession(2), "normal")], dataset_id=str(first["dataset_id"])).json()
    assert second["dataset_id"] == first["dataset_id"]
    ds = _dataset(client, lab, first["dataset_id"])
    assert ds["current"]["annotations"] == 2 and ds["current"]["by_class"] == {"nodule": 1, "normal": 1}


def test_filter_datasets_unchanged(client, lab):
    _manual(client, lab, 3, "normal")
    _post_csv(client, lab, [(accession(1), "nodule")])
    default = next(d for d in client.get(f"{lab.base}/datasets", headers=lab.viewer).json() if d["auto"])
    assert default["pinned"] is False and default["current"]["annotations"] == 2


# ---------------------------------------------------------------- FHIR

def _fhir(app, pid) -> InMemoryFhir:
    fhir = InMemoryFhir()
    fhir.ensure_tenant(pid)
    app.state.fhir = fhir
    return fhir


def _put(fhir, pid, kind, rid, resource):
    fhir._tenants[pid].setdefault(kind, {})[rid] = {"resourceType": kind, "id": rid, **resource}


def _patient(fhir, pid, rid, mrn):
    _put(fhir, pid, "Patient", rid, {"identifier": [{"system": SYSTEM_MRN, "value": mrn}]})


def _condition(fhir, pid, rid, patient, text=None, coding=None, **extra):
    code = {"text": text} if text else {"coding": [coding]}
    _put(fhir, pid, "Condition", rid, {"subject": {"reference": f"Patient/{patient}"}, "code": code, **extra})


def test_fhir_import_matched_unmatched_conflict(client, app, lab, session):
    fhir = _fhir(app, lab.pid)
    _patient(fhir, lab.pid, "1", "PAT0001")
    _condition(fhir, lab.pid, "11", "1", text="肺結節")
    _patient(fhir, lab.pid, "2", "PAT0002")
    _put(fhir, lab.pid, "DiagnosticReport", "21", {"subject": {"reference": "Patient/2"}, "status": "final",
                                                    "conclusion": "正常"})
    _condition(fhir, lab.pid, "22", "2", coding={"system": "http://snomed.info/sct", "code": "1",
                                                  "display": "正常"})
    _condition(fhir, lab.pid, "23", "2", text="作廢",
               verificationStatus={"coding": [{"code": "entered-in-error"}]})
    _patient(fhir, lab.pid, "3", "PAT0003")
    _condition(fhir, lab.pid, "31", "3", text="肺炎")
    _condition(fhir, lab.pid, "32", "3", text="肺結節")
    _patient(fhir, lab.pid, "4", "PAT0004")          # 沒有診斷；PAT 之外的研究沒有病人
    _manual(client, lab, 1, "normal")

    r = client.post(f"{lab.base}/classification-fhir", headers=lab.doctor, json={"dataset_name": "FHIR 診斷"})
    assert r.status_code == 201, r.text
    body = r.json()
    by_key = {}
    for row in body["results"]:
        by_key.setdefault(row["key"], set()).add(row["status"])
    assert by_key["PAT0001"] == {"matched"} and by_key["PAT0002"] == {"matched"}
    assert by_key["PAT0003"] == {"conflict"} and by_key["PAT0004"] == {"unmatched"}
    reasons = {row["key"]: row["reason"] for row in body["results"]}
    assert "沒有診斷紀錄" in reasons["PAT0004"]
    assert body["annotated_studies"] == 2
    saved = {a["study_instance_uid"]: a["payload"]["label"] for a in
             client.get(f"{lab.base}/annotations", headers=lab.doctor, params={"source": "fhir"}).json()}
    assert saved == {study_uid(1): "肺結節", study_uid(2): "正常"}
    ds = _dataset(client, lab, body["dataset_id"])
    assert ds["pinned"] and ds["current"]["annotations"] == 2 and ds["current"]["by_source"]["fhir"] == 2
    assert ds["classes"] == ["正常", "肺結節"]
    log = session.scalars(select(AuditLog).where(AuditLog.action == "annotation.fhir_classification")).one()
    assert log.actor == "md01" and log.detail["matched"] == 2

    # 再查一次：不重複建立
    again = client.post(f"{lab.base}/classification-fhir", headers=lab.doctor, json={}).json()
    assert again["created"] == 0 and again["unchanged"] == 2


def test_fhir_unknown_patient_and_missing_tenant(client, app, lab):
    fhir = InMemoryFhir()                 # 專案租戶不存在：全部查無
    app.state.fhir = fhir
    body = client.post(f"{lab.base}/classification-fhir", headers=lab.doctor, json={}).json()
    assert body["matched"] == 0 and body["unmatched"] == len(STUDIES)
    assert all(r["reason"] == "FHIR Server 查無此病歷號的病人" for r in body["results"])


def test_fhir_unavailable_is_503_and_writes_nothing(client, app, lab):
    fhir = _fhir(app, lab.pid)
    fhir.offline = True
    r = client.post(f"{lab.base}/classification-fhir", headers=lab.doctor, json={"dataset_name": "x"})
    assert r.status_code == 503 and "無法連線" in r.json()["detail"]
    names = [d["name"] for d in client.get(f"{lab.base}/datasets", headers=lab.viewer).json()]
    assert "x" not in names


def test_fhir_not_configured_is_503(client, app, lab, monkeypatch):
    monkeypatch.delenv("FHIR_URL", raising=False)
    app.state.fhir = None
    r = client.post(f"{lab.base}/classification-fhir", headers=lab.doctor, json={})
    assert r.status_code == 503


def test_fhir_permissions_and_bad_input(client, app, lab):
    _fhir(app, lab.pid)
    assert client.post(f"{lab.base}/classification-fhir", headers=lab.viewer, json={}).status_code == 403
    assert client.post(f"{lab.base}/classification-fhir", headers=lab.doctor,
                       json={"resource_types": ["Observation"]}).status_code == 422
    det = client.post(f"{lab.base}/datasets", headers=lab.doctor, json={"name": "框", "task": "detection"}).json()
    assert client.post(f"{lab.base}/classification-fhir", headers=lab.doctor,
                       json={"dataset_id": det["id"]}).status_code == 422


@pytest.mark.parametrize("resource, expected", [
    ({"resourceType": "Condition", "code": {"text": " A "}}, ["A"]),
    ({"resourceType": "Condition", "code": {"coding": [{"code": "C1"}]}}, ["C1"]),
    ({"resourceType": "DiagnosticReport", "conclusionCode": [{"coding": [{"display": "D"}]}]}, ["D"]),
    ({"resourceType": "DiagnosticReport", "status": "cancelled", "conclusion": "X"}, []),
    ({"resourceType": "Observation", "code": {"text": "x"}}, []),
])
def test_fhir_diagnoses(resource, expected):
    assert fhir_diagnoses(resource) == expected
