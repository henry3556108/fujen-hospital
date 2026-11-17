"""Encounters + long-format nursing measurements + wide monitor export, for time-window aggregation.

* ``encounters.csv``: one row per admission (anchor): encounter_id, patient_id, admit_time, ward, icu_transfer.
* ``nursing.csv``: NIS long format, one measurement of one item per row (HR, BT, SBP, RR, SPO2, PAIN),
  roughly every 4 hours from 24 h before to 48 h after admission. Patients who later move to the ICU drift
  towards higher heart rate and temperature, so window features carry signal.
* ``monitor.csv``: wide monitor export (heart_rate, spo2, resp_rate every 5 minutes) for the first 6 encounters.

Deliberate problems (counted in ``manifest.json`` -> ``problems``): non-numeric values, an unparseable time,
measurements for an encounter that is not in encounters.csv. ``expected`` holds max heart rate in the 0-3 h,
0-12 h and 0-24 h windows for every encounter, computed here without pandas so tests can cross-check.
"""

import csv
import datetime as dt
from pathlib import Path

from .common import patients, rng, write_manifest

TZ = dt.timezone(dt.timedelta(hours=8))
ITEMS = {  # code: (name, unit, baseline, noise sd, drift per hour for ICU patients, decimals)
    "HR": ("心跳", "/min", 82, 6, 0.9, 0),
    "BT": ("體溫", "Cel", 36.8, 0.25, 0.035, 1),
    "SBP": ("收縮壓", "mm[Hg]", 124, 9, -0.6, 0),
    "RR": ("呼吸", "/min", 17, 1.5, 0.12, 0),
    "SPO2": ("血氧", "%", 97, 1, -0.08, 0),
    "PAIN": ("疼痛分數", "{score}", 2, 1.2, 0.03, 0),
}
LIMITS = {"HR": (40, 180), "BT": (35.0, 41.5), "SBP": (70, 200), "RR": (8, 40), "SPO2": (80, 100), "PAIN": (0, 10)}
WARDS = ["7A", "7B", "8A"]
EXPECTED_WINDOWS = [(0, 3), (0, 12), (0, 24)]


def _fmt(t: dt.datetime) -> str:
    return t.strftime("%Y-%m-%dT%H:%M:%S")


def generate(out: Path, seed: int = 42, encounters: int = 40) -> dict:
    out = Path(out)
    out.mkdir(parents=True, exist_ok=True)
    r = rng(seed, "nursing")
    roster = patients(seed, encounters)
    base = dt.datetime(2026, 10, 1, 0, 0, tzinfo=TZ)

    enc_rows, nursing_rows, monitor_rows = [], [], []
    hr_points: dict[str, list[tuple[float, float]]] = {}
    for i, person in enumerate(roster):
        encounter_id = f"ENC-{seed}-{i + 1:04d}"
        admit = base + dt.timedelta(days=int(r.integers(0, 45)), hours=int(r.integers(0, 24)),
                                    minutes=int(r.choice([0, 15, 30, 45])))
        icu = int(i % 4 == 0)  # 每 4 人有 1 人轉 ICU：10 / 40
        enc_rows.append({"encounter_id": encounter_id, "patient_id": person["patient_id"],
                         "admit_time": _fmt(admit), "ward": WARDS[i % len(WARDS)], "icu_transfer": icu})
        hr_points[encounter_id] = []
        offset = -24.0 + float(r.uniform(0, 2))
        seq = 0
        while offset < 48:
            when = (admit + dt.timedelta(hours=offset)).replace(microsecond=0)
            exact = (when - admit).total_seconds() / 3600  # 與寫入檔案的時間一致，期望值才對得上
            for code, (_, unit, baseline, sd, drift, decimals) in ITEMS.items():
                if code == "PAIN" and r.random() < 0.5:
                    continue  # 疼痛分數不是每次都評
                after = max(offset, 0.0)
                value = baseline + (drift * after if icu else 0) + float(r.normal(0, sd))
                lo, hi = LIMITS[code]
                value = round(min(max(value, lo), hi), decimals)
                if decimals == 0:
                    value = int(value)
                seq += 1
                nursing_rows.append({"record_id": f"N-{encounter_id}-{seq:04d}", "encounter_id": encounter_id,
                                     "patient_id": person["patient_id"], "item_code": code,
                                     "measured_at": _fmt(when), "value": value, "unit": unit})
                if code == "HR":
                    hr_points[encounter_id].append((exact, float(value)))
            offset += float(r.choice([2.0, 4.0, 4.0, 4.0]))

        if i < 6:
            for k in range(24 * 12):  # 每 5 分鐘一筆，入院後 24 小時
                when = admit + dt.timedelta(minutes=5 * k)
                hours = k / 12
                monitor_rows.append({
                    "device_id": f"BED-{WARDS[i % 3]}-{i + 1:02d}", "encounter_id": encounter_id,
                    "timestamp": when.isoformat(),
                    "heart_rate": int(min(180, 80 + (0.9 * hours if icu else 0) + r.normal(0, 4))),
                    "spo2": int(min(100, 97 - (0.08 * hours if icu else 0) + r.normal(0, 0.8))),
                    "resp_rate": int(16 + (0.12 * hours if icu else 0) + r.normal(0, 1.2)),
                })

    # 刻意的問題列：非數字、時間錯誤、對不到就診
    first = enc_rows[0]["encounter_id"]
    problems = [
        {"record_id": "N-BAD-0001", "encounter_id": first, "patient_id": roster[0]["patient_id"], "item_code": "HR",
         "measured_at": enc_rows[0]["admit_time"], "value": "無法測量", "unit": "/min"},
        {"record_id": "N-BAD-0002", "encounter_id": first, "patient_id": roster[0]["patient_id"], "item_code": "BT",
         "measured_at": "2026/13/45 25:00", "value": 37.0, "unit": "Cel"},
        {"record_id": "N-BAD-0003", "encounter_id": "ENC-UNKNOWN", "patient_id": "SYN-UNKNOWN", "item_code": "HR",
         "measured_at": enc_rows[0]["admit_time"], "value": 88, "unit": "/min"},
    ]
    nursing_rows.extend(problems)

    expected = {
        enc: {f"HR_max_{a}_{b}h": (max(v for h, v in pts if a <= h < b) if any(a <= h < b for h, _ in pts) else None)
              for a, b in EXPECTED_WINDOWS}
        for enc, pts in hr_points.items()
    }

    _write_csv(out / "encounters.csv", enc_rows)
    _write_csv(out / "nursing.csv", nursing_rows)
    _write_csv(out / "monitor.csv", monitor_rows)
    return write_manifest(out, {
        "kind": "nursing",
        "seed": seed,
        "counts": {"encounters": len(enc_rows), "nursing_rows": len(nursing_rows), "monitor_rows": len(monitor_rows),
                   "icu_transfer": sum(e["icu_transfer"] for e in enc_rows)},
        "files": {"encounters": "encounters.csv", "nursing": "nursing.csv", "monitor": "monitor.csv"},
        "items": {code: {"name": v[0], "unit": v[1]} for code, v in ITEMS.items()},
        "problems": {"non_numeric": 1, "bad_time": 1, "unmatched_key": 1},
        "expected": expected,
    })


def _write_csv(path: Path, rows: list[dict]) -> None:
    with path.open("w", encoding="utf-8", newline="") as f:
        writer = csv.DictWriter(f, fieldnames=list(rows[0]), lineterminator="\n")
        writer.writeheader()
        writer.writerows(rows)
