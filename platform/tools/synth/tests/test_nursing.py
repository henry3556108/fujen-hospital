"""Encounters + long-format nursing data for the time-window aggregation feature."""

import csv
import datetime as dt
import json

import pytest

from synth import nursing


@pytest.fixture(scope="module")
def generated(tmp_path_factory):
    out = tmp_path_factory.mktemp("nursing")
    nursing.generate(out, seed=42)
    return out, json.loads((out / "manifest.json").read_text())


def _rows(path):
    with path.open(encoding="utf-8") as f:
        return list(csv.DictReader(f))


def test_files_and_counts(generated):
    out, manifest = generated
    enc = _rows(out / "encounters.csv")
    rows = _rows(out / "nursing.csv")
    mon = _rows(out / "monitor.csv")
    assert manifest["counts"] == {"encounters": 40, "nursing_rows": len(rows), "monitor_rows": 6 * 288,
                                  "icu_transfer": 10}
    assert len({e["encounter_id"] for e in enc}) == 40
    assert {r["item_code"] for r in rows} == set(nursing.ITEMS)
    assert len(mon) == 6 * 288 and set(mon[0]) == {"device_id", "encounter_id", "timestamp", "heart_rate", "spo2",
                                                    "resp_rate"}


def test_expected_max_hr_matches_rows(generated):
    out, manifest = generated
    admit = {e["encounter_id"]: dt.datetime.fromisoformat(e["admit_time"]) for e in _rows(out / "encounters.csv")}
    hr: dict[str, list[tuple[float, float]]] = {}
    for r in _rows(out / "nursing.csv"):
        if r["item_code"] == "HR" and r["encounter_id"] in admit and r["record_id"].startswith("N-ENC"):
            h = (dt.datetime.fromisoformat(r["measured_at"]) - admit[r["encounter_id"]]).total_seconds() / 3600
            hr.setdefault(r["encounter_id"], []).append((h, float(r["value"])))
    for enc, cols in manifest["expected"].items():
        for a, b in nursing.EXPECTED_WINDOWS:
            name = f"HR_max_{a}_{b}h"
            inside = [v for h, v in hr[enc] if a <= h < b]
            assert cols[name] == (max(inside) if inside else None)


def test_icu_patients_drift_upwards(generated):
    out, manifest = generated
    icu = {e["encounter_id"] for e in _rows(out / "encounters.csv") if e["icu_transfer"] == "1"}
    late = [v["HR_max_0_24h"] for k, v in manifest["expected"].items() if k in icu]
    rest = [v["HR_max_0_24h"] for k, v in manifest["expected"].items() if k not in icu]
    assert sum(late) / len(late) > sum(rest) / len(rest) + 5


def test_deterministic(tmp_path):
    nursing.generate(tmp_path / "a", seed=7)
    nursing.generate(tmp_path / "b", seed=7)
    for name in ("encounters.csv", "nursing.csv", "monitor.csv", "manifest.json"):
        assert (tmp_path / "a" / name).read_bytes() == (tmp_path / "b" / name).read_bytes()
