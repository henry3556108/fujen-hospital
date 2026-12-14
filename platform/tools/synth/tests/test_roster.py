"""病歷號一致性：同一個 SYN-{seed}-NNNN 在 DICOM、PACS、FHIR／HL7、結構式資料都是同一個人。"""

import csv
import datetime as dt
import json
import re

import pytest

from synth import clinical, dicom, nursing, tabular
from synth.common import patients

ID = re.compile(r"^SYN-42-\d{4}$")


def test_roster_is_prefix_stable():
    """多要幾位病人不會改變前面的人（舊版會因人數不同而換人）。"""
    assert patients(42, 20) == patients(42, 40)[:20]
    assert patients(42, 1) == patients(42, 20)[:1]
    big = patients(42, 60)
    assert [p["patient_id"] for p in big] == [f"SYN-42-{i:04d}" for i in range(1, 61)]
    assert len({(p["family"], p["given"]) for p in big}) == 60


@pytest.fixture(scope="module")
def kit(tmp_path_factory):
    root = tmp_path_factory.mktemp("kit")
    return {
        "dicom": dicom.generate(root / "dicom", 42, studies=20),
        "pacs": dicom.generate(root / "pacs", 7, studies=2, patient_seed=42, first_patient=21),
        "clinical": clinical.generate(root / "clinical", 42),
        "nursing": nursing.generate(root / "nursing", 42),
        "tabular": tabular.generate(root / "tabular", 42),
        "root": root,
    }


def _people(manifest):
    return {s["patient_id"]: s for s in manifest["studies"]}


def test_pacs_patients_continue_the_roster(kit):
    roster = {p["patient_id"]: p for p in patients(42, 22)}
    studies = kit["pacs"]["studies"]
    assert [(s["patient_id"], s["accession_number"]) for s in studies] == \
        [("SYN-42-0021", "ACC0021"), ("SYN-42-0022", "ACC0022")]
    for s in studies:
        p = roster[s["patient_id"]]
        assert (s["patient_sex"], s["patient_birth_date"], s["patient_name"]) == \
            (p["sex"], p["birth_date"], f"{p['family']}^{p['given']}")
    # UID 仍用 seed 7，與主資料不重複
    main = {s["study_instance_uid"] for s in kit["dicom"]["studies"]}
    assert not main & {s["study_instance_uid"] for s in studies}
    assert not {s["accession_number"] for s in kit["dicom"]["studies"]} & {s["accession_number"] for s in studies}


def test_clinical_and_nursing_patients_are_the_dicom_patients(kit):
    images = _people(kit["dicom"])
    for p in kit["clinical"]["patients"]:
        assert images[p["patient_id"]]["patient_sex"] == p["sex"]
    encounters = list(csv.DictReader((kit["root"] / "nursing" / "encounters.csv").open()))
    in_images = [e["patient_id"] for e in encounters if e["patient_id"] in images]
    assert sorted(set(in_images)) == sorted(images)  # 護理資料的前 20 位就是影像病人


def test_tabular_ids_use_the_same_format_and_link_to_their_own_study(kit):
    images = _people(kit["dicom"])
    out = kit["root"] / "tabular"
    ids, links = [], 0
    for name in kit["tabular"]["clean_files"]:
        for row in csv.DictReader((out / name).open()):
            assert ID.match(row["patient_id"]), row["patient_id"]
            ids.append(row["patient_id"])
            if row["study_accession"]:
                links += 1
                s = images[row["patient_id"]]
                assert row["study_accession"] == s["accession_number"]
                assert row["sex"] == s["patient_sex"]
                born = dt.datetime.strptime(s["patient_birth_date"], "%Y%m%d").date()
                on = dt.datetime.strptime(s["study_date"], "%Y%m%d").date()
                assert int(row["age"]) == on.year - born.year - ((on.month, on.day) < (born.month, born.day))
            else:
                assert row["patient_id"] not in images
    assert len(ids) == len(set(ids)) == 300
    assert links == 20  # 每個影像研究恰好一列
    schema = json.loads((out / "schema.json").read_text())
    pattern = next(c["pattern"] for c in schema["columns"] if c["name"] == "patient_id")
    assert all(re.match(pattern, i) for i in ids)
    for row in csv.DictReader((out / "bad.csv").open()):
        assert ID.match(row["patient_id"]) and row["patient_id"] not in images
