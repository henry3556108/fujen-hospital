"""FHIR → 研究用結構式資料集（G1-14）。

對應規則的方向是「院內資料 → FHIR」；這裡補上反方向：把本專案 FHIR 租戶裡的 Patient 與 Observation
攤平成「一位病人一列」的表，建成專案的結構式資料集（數據管理 → 結構式資料），之後可以照一般資料集做探索、
前處理與建模。

欄位：
- 病歷號（Patient.identifier，優先取平台 MRN 系統）、性別、生日、就診次數、最近就診開始時間（有 Encounter 時）
- 每一種檢驗（Observation.code）一欄數值＋一欄檢驗時間；同一位病人同一種檢驗有多筆時取最新一筆
  （effectiveDateTime 最晚）。欄名用 code.display（沒有就用代碼），有單位時附在括號裡，例如「AFP（ng/mL）」。
只讀本專案租戶；寫入沿用 tabular 的 create_dataset（同樣的驗證、儲存與稽核），另記一筆 fhir.export.dataset。
"""
import csv
import io
import json

from tabular.infer import infer_schema

from app.audit import AuditCategory, record
from app.deps import ProjectContext
from app.fhir.client import FhirClient
from app.fhir.mapping import SYSTEM_MRN
from app.storage import ObjectStore

PAGE = 200
MAX_RESOURCES = 20000      # 每種資源最多讀這麼多筆；超過就拒絕（請改用排程匯出到院內資料倉儲）
FILENAME = "fhir-export.csv"


class ExportError(Exception):
    def __init__(self, status_code: int, message: str):
        super().__init__(message)
        self.status_code, self.message = status_code, message


def _all(client: FhirClient, tenant: int, resource_type: str) -> list[dict]:
    rows: list[dict] = []
    offset = 0
    while True:
        total, page = client.search(tenant, resource_type, count=PAGE, offset=offset)
        rows.extend(page)
        offset += len(page)
        if total > MAX_RESOURCES:
            raise ExportError(413, f"{resource_type} 有 {total} 筆，超過一次匯出上限 {MAX_RESOURCES} 筆")
        if not page or offset >= total:
            return rows


def _mrn(patient: dict) -> str:
    identifiers = [i for i in patient.get("identifier") or [] if isinstance(i, dict) and i.get("value")]
    preferred = [i for i in identifiers if i.get("system") == SYSTEM_MRN]
    chosen = (preferred or identifiers or [{}])[0]
    return str(chosen.get("value") or f"Patient/{patient.get('id', '')}")


def _patient_id(reference: str | None) -> str | None:
    if not reference or not reference.startswith("Patient/"):
        return None
    return reference.split("/", 2)[1]


def _code(obs: dict) -> tuple[str, str]:
    codings = (obs.get("code") or {}).get("coding") or [{}]
    coding = codings[0] if isinstance(codings[0], dict) else {}
    code = str(coding.get("code") or (obs.get("code") or {}).get("text") or "未知檢驗")
    display = str(coding.get("display") or (obs.get("code") or {}).get("text") or code)
    return code, display


def _value(obs: dict):
    quantity = obs.get("valueQuantity") or {}
    if "value" in quantity:
        return quantity.get("value"), str(quantity.get("unit") or quantity.get("code") or "")
    for key in ("valueString", "valueInteger", "valueBoolean"):
        if key in obs:
            return obs[key], ""
    concept = obs.get("valueCodeableConcept") or {}
    if concept:
        return concept.get("text") or ((concept.get("coding") or [{}])[0].get("display")), ""
    return None, ""


def build_table(patients: list[dict], observations: list[dict], encounters: list[dict]) -> tuple[list[str], list[list]]:
    """回傳（欄名, 列）；列依病歷號排序。"""
    by_id = {p.get("id"): p for p in patients}
    latest: dict[tuple[str, str], dict] = {}           # (patient id, code) → 最新一筆
    columns: dict[str, tuple[str, str]] = {}           # code → (欄名, 單位)
    for obs in observations:
        pid = _patient_id((obs.get("subject") or {}).get("reference"))
        if pid not in by_id:
            continue
        code, display = _code(obs)
        value, unit = _value(obs)
        if value is None:
            continue
        when = str(obs.get("effectiveDateTime") or obs.get("issued") or "")
        key = (pid, code)
        if key not in latest or when >= latest[key]["when"]:
            latest[key] = {"value": value, "when": when}
        if code not in columns or (unit and not columns[code][1]):
            columns[code] = (display, unit)
    visits: dict[str, list[str]] = {}
    for enc in encounters:
        pid = _patient_id((enc.get("subject") or {}).get("reference"))
        if pid in by_id:
            visits.setdefault(pid, []).append(str((enc.get("period") or {}).get("start") or ""))

    names: dict[str, str] = {}
    used: set[str] = {"病歷號", "性別", "生日", "就診次數", "最近就診開始時間"}
    for code, (display, unit) in sorted(columns.items(), key=lambda kv: kv[1][0]):
        name = f"{display}（{unit}）" if unit else display
        if name in used:
            name = f"{name}［{code}］"
        used.add(name)
        names[code] = name
    header = ["病歷號", "性別", "生日"]
    if encounters:
        header += ["就診次數", "最近就診開始時間"]
    for code in names:
        header += [names[code], f"{names[code]}_檢驗時間"]
    rows = []
    for pid, patient in by_id.items():
        row = [_mrn(patient), patient.get("gender") or "", patient.get("birthDate") or ""]
        if encounters:
            starts = sorted(s for s in visits.get(pid, []) if s)
            row += [len(visits.get(pid, [])), starts[-1] if starts else ""]
        for code in names:
            hit = latest.get((pid, code))
            row += [hit["value"], hit["when"]] if hit else ["", ""]
        rows.append(row)
    rows.sort(key=lambda r: str(r[0]))
    return header, rows


def export_dataset(ctx: ProjectContext, client: FhirClient, store: ObjectStore, *, name: str,
                   source_ip: str | None):
    from app.tabular_api import service as tabular   # 延後載入：tabular 依賴較重

    tenant = ctx.project.id
    client.ensure_tenant(tenant)
    patients = _all(client, tenant, "Patient")
    if not patients:
        raise ExportError(409, "本專案的 FHIR 資料還沒有任何病人（Patient），請先執行資料接入或 HL7 接收")
    observations = _all(client, tenant, "Observation")
    encounters = _all(client, tenant, "Encounter")
    header, rows = build_table(patients, observations, encounters)
    buffer = io.StringIO()
    writer = csv.writer(buffer, lineterminator="\n")
    writer.writerow(header)
    writer.writerows(rows)
    raw = buffer.getvalue().encode("utf-8")
    inferred = infer_schema(io.BytesIO(raw))["schema"]
    for column in inferred["columns"]:      # 不套臨床範圍：檢驗值照 FHIR 原值保留
        column.pop("min", None)
        column.pop("max", None)
    ds, report = tabular.create_dataset(ctx, store, raw=raw, schema_text=json.dumps(inferred, ensure_ascii=False),
                                        name=name, filename=FILENAME, source_ip=source_ip)
    record(ctx.session, actor=ctx.user.username, category=AuditCategory.DATA_EXCHANGE, action="fhir.export.dataset",
           target=f"project:{tenant}/tabular_dataset:{ds.id}", source_ip=source_ip,
           detail={"project_id": tenant, "name": name, "patient_count": len(rows), "observations": len(observations),
                   "encounters": len(encounters), "columns": header})
    ctx.session.commit()
    return ds, report, {"patients": len(rows), "observations": len(observations), "encounters": len(encounters),
                        "columns": header}
