"""Shared helpers: seeded RNG streams, UID derivation, manifest writing."""

import datetime as dt
import json
import zlib
from pathlib import Path

import numpy as np

UID_ROOT = "1.2.826.0.1.3680043.10.9999."
DEFAULT_SEED = 42

FIRST_NAMES = ["WEI", "MEI", "JUN", "LING", "HAO", "YU", "CHEN", "TING", "JIE", "XIN",
               "ANNA", "BEN", "CLARA", "DAVID", "EMMA", "FRANK", "GRACE", "HENRY", "IRIS", "JACK"]
LAST_NAMES = ["CHANG", "LIN", "WANG", "HUANG", "LIU", "TSAI", "YANG", "HSU", "CHENG", "WU",
              "SMITH", "JONES", "BROWN", "TAYLOR", "WILSON", "DAVIS", "CLARK", "LEWIS", "WALKER", "HALL"]


def rng(seed: int, stream: str) -> np.random.Generator:
    """Independent, reproducible random stream per (seed, purpose)."""
    return np.random.default_rng([seed, zlib.crc32(stream.encode())])


def uid(seed: int, *parts: int) -> str:
    """Deterministic DICOM UID under the fixed test root: ROOT + seed + parts."""
    return UID_ROOT + ".".join(str(int(p)) for p in (seed, *parts))


def balanced(r: np.random.Generator, options: list, n: int) -> list:
    """n values cycling through options, shuffled: every option appears."""
    values = [options[i % len(options)] for i in range(n)]
    return [values[int(i)] for i in r.permutation(n)]


CORE_PATIENTS = 20  # the 20 DICOM / FHIR / HL7 patients of the acceptance baseline


def patient_id(seed: int, no: int) -> str:
    """病歷號格式（全部資料共用）：SYN-{seed}-{4 位流水號}，流水號從 1 起。"""
    return f"SYN-{seed}-{no:04d}"


def _people(r: np.random.Generator, n: int, first_no: int, seed: int,
            taken: set[tuple[str, str]] = frozenset()) -> list[dict]:
    pairs = [(last, first) for last in LAST_NAMES for first in FIRST_NAMES if (last, first) not in taken]
    names = [pairs[int(i)] for i in r.choice(len(pairs), size=n, replace=False)]
    sexes = balanced(r, ["M", "F"], n)
    births = r.integers(0, 365 * 60, size=n)
    return [
        {
            "patient_id": patient_id(seed, first_no + i),
            "family": names[i][0],
            "given": names[i][1],
            "sex": sexes[i],
            "birth_date": (dt.date(1940, 1, 1) + dt.timedelta(days=int(births[i]))).strftime("%Y%m%d"),
        }
        for i in range(n)
    ]


def patients(seed: int, n: int) -> list[dict]:
    """The shared synthetic patient roster: patient k is the same person in every output.

    Patients 1–20 are the DICOM / FHIR / HL7 baseline (unchanged since M1). Patients 21+ are
    drawn from a separate stream, so asking for more patients never changes the first 20,
    and asking for fewer returns a prefix of the same roster."""
    core = _people(rng(seed, "patients"), CORE_PATIENTS, 1, seed)
    if n <= CORE_PATIENTS:
        return core[:n]
    taken = {(p["family"], p["given"]) for p in core}
    return core + _people(rng(seed, "patients-extra"), n - CORE_PATIENTS, CORE_PATIENTS + 1, seed, taken)


def write_json(path: Path, data) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(data, indent=2, sort_keys=True, ensure_ascii=False) + "\n", encoding="utf-8")


def write_manifest(out: Path, manifest: dict) -> dict:
    write_json(Path(out) / "manifest.json", manifest)
    return manifest
