"""kind 叢集的 Kueue 佇列記憶體配額要容得下平台送出的工作。

配額小於工作的記憶體需求時，Kueue 不會拒絕，而是讓工作永遠停在「等待運算資源」
（客戶安裝包第一次測試時，影像訓練要 8 GB、佇列只有 2 GiB，就卡在這裡）。
"""

from pathlib import Path

import yaml

from app.training import batch, service

QUEUES = Path(__file__).resolve().parents[3] / "deploy" / "kind" / "kueue" / "queues.yaml"


def _mib(quantity: str) -> int:
    units = {"Gi": 1024, "Mi": 1, "G": 1000 * 1000 * 1000 / 1024 / 1024, "M": 1000 * 1000 / 1024 / 1024}
    for unit, factor in units.items():
        if quantity.endswith(unit):
            return int(float(quantity[: -len(unit)]) * factor)
    return int(int(quantity) / 1024 / 1024)


def _memory_quotas() -> dict[str, int]:
    out = {}
    for doc in yaml.safe_load_all(QUEUES.read_text(encoding="utf-8")):
        if not doc or doc.get("kind") != "ClusterQueue":
            continue
        for group in doc["spec"]["resourceGroups"]:
            for flavor in group["flavors"]:
                for r in flavor["resources"]:
                    if r["name"] == "memory":
                        out[doc["metadata"]["name"]] = _mib(str(r["nominalQuota"]))
    return out


def test_every_queue_fits_the_largest_default_job():
    quotas = _memory_quotas()
    assert set(quotas) == {"gpu-exclusive", "gpu-shared", "cpu-data"}
    largest = max([*service.MEMORY_MB.values(), *batch.MEMORY_MB.values()])
    too_small = {q: mib for q, mib in quotas.items() if mib < largest}
    assert not too_small, f"佇列記憶體配額小於工作的記憶體上限 {largest} MiB，工作會永遠排不進去：{too_small}"
