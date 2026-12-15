"""FHIR OperationOutcome → 中文摘要（G1-17、G1-21）。

HAPI 的錯誤訊息是英文、常有好幾行（含 dom-6 narrative 之類的 warning）。稽核紀錄與網頁要讓醫療人員看得懂
「為什麼被擋」：只取 error／fatal，常見的錯誤翻成一句中文，原文保留在 issues 裡給資訊人員查。
"""
import json
import re

MAX_ISSUES = 10
MAX_TEXT = 300

# FHIR 路徑最後一段 → 中文欄位名稱（沒列到的照原名）
_FIELD_NAMES = {
    "gender": "性別", "birthDate": "生日", "identifier": "識別碼（病歷號）", "name": "姓名", "family": "姓",
    "given": "名", "telecom": "聯絡方式", "address": "地址", "status": "狀態", "subject": "病人參照",
    "code": "代碼", "valueQuantity": "數值", "value": "值", "effectiveDateTime": "檢驗時間",
    "period": "期間", "start": "開始時間", "end": "結束時間", "class": "就診類別", "resourceType": "資源類型",
    "deceasedDateTime": "死亡時間", "issued": "發布時間", "unit": "單位",
}
_STATUS_TEXT = {
    400: "請求格式錯誤", 401: "未登入或登入已失效", 403: "沒有權限", 404: "找不到這筆資料或路徑",
    405: "不允許這個操作", 409: "資料衝突（同一筆資料同時被修改）", 410: "這筆資料已刪除",
    412: "條件不符（識別碼對到多筆或版本不符）", 413: "資料太大", 415: "內容類型不支援（請用 application/fhir+json）",
    422: "資料內容不符合 FHIR 規格", 429: "請求太頻繁", 500: "FHIR 伺服器內部錯誤", 502: "FHIR 伺服器無法連線",
    503: "FHIR 伺服器暫時無法服務", 504: "FHIR 伺服器回應逾時",
}


def _field(issue: dict, diagnostic: str) -> str:
    paths = list(issue.get("expression") or []) + list(issue.get("location") or [])
    m = re.search(r'element="?([A-Za-z]+)"?', diagnostic) or re.search(r"\b[A-Z][A-Za-z]+\.([A-Za-z.]+)", diagnostic)
    if m:
        paths.append(m.group(1))
    for path in paths:
        last = re.sub(r"\[\d+\]", "", str(path)).split(".")[-1]
        if last in _FIELD_NAMES:
            return _FIELD_NAMES[last]
    return ""


def explain_issue(issue: dict) -> str:
    """一個 error issue → 一句中文。認不得的寫「FHIR 伺服器拒絕：<原文>」。"""
    text = str(issue.get("diagnostics") or (issue.get("details") or {}).get("text") or issue.get("code") or "").strip()
    field = _field(issue, text)
    if m := re.search(r"Unknown code '([^'#]*)#([^']+)'", text) or re.search(
            r"(?:value provided|Invalid attribute value)\s*\(?['\"]([^'\"]*)['\"]\)?.*?(?:AdministrativeGender|value ?set)",
            text, re.I | re.S):
        system, code = (m.group(1), m.group(2)) if m.lastindex == 2 else ("", m.group(1))
        if "administrative-gender" in system or "AdministrativeGender" in text or field == "性別":
            return f"性別「{code}」不是標準代碼（只能是 male、female、other、unknown）"
        name = system.rstrip("/").rsplit("/", 1)[-1] if system else "代碼表"
        return f"{field or '代碼'}「{code}」不在 {name} 的標準代碼內"
    if m := re.search(r"Unknown (?:AdministrativeGender )?code ['\"]([^'\"]+)['\"]", text):
        return f"{field or '代碼'}「{m.group(1)}」不是標準代碼"
    if m := re.search(r"(?:Not a valid date|Invalid date|date(?:/time)? format)[^'\"]*['\"]([^'\"]+)['\"]", text, re.I):
        return f"{field or '日期'}「{m.group(1)}」不是存在的日期或格式錯誤（應為 YYYY-MM-DD）"
    if re.search(r"Failed to parse request body|Unexpected character|not valid JSON|JsonParseException", text, re.I):
        return "內容不是正確的 FHIR JSON（無法解析）"
    if m := re.search(r"Unknown element ['\"]([^'\"]+)['\"]|Unrecognized element ['\"]([^'\"]+)['\"]", text):
        return f"有不認得的欄位「{m.group(1) or m.group(2)}」"
    if re.search(r"minimum required = (\d+), but only found 0", text):
        return f"缺少必填欄位{('「' + field + '」') if field else ''}"
    if re.search(r"Unknown resource type|resource type .* not supported", text, re.I):
        return "不支援的資源類型"
    if re.search(r"HAPI-1091|Invalid match URL", text):
        return "參照的資料（例如病人）在這個專案的 FHIR 資料中不存在"
    if re.search(r"is not known|HAPI-2001|not found", text, re.I):
        return "找不到這筆資料"
    return f"FHIR 伺服器拒絕：{text[:MAX_TEXT]}" if text else "FHIR 伺服器拒絕這筆資料"


def parse_body(body) -> dict | None:
    if isinstance(body, dict):
        return body
    if isinstance(body, (bytes, bytearray)):
        body = body.decode("utf-8", errors="replace")
    if isinstance(body, str) and body.strip().startswith("{"):
        try:
            parsed = json.loads(body)
        except ValueError:
            return None
        return parsed if isinstance(parsed, dict) else None
    return None


def summarize(status: int, body=None) -> dict:
    """上游狀態碼與回應本文 → {"summary": 中文摘要, "issues": [{severity, diagnostics, expression}]}。
    issues 只留 error／fatal（最多 MAX_ISSUES 筆、每筆截斷），warning 不記。"""
    outcome = parse_body(body)
    issues = []
    reasons: list[str] = []
    if outcome and outcome.get("resourceType") == "OperationOutcome":
        for issue in outcome.get("issue") or []:
            if not isinstance(issue, dict) or issue.get("severity") not in ("error", "fatal"):
                continue
            reasons.append(explain_issue(issue))
            issues.append({"severity": issue.get("severity"),
                           "diagnostics": str(issue.get("diagnostics") or "")[:MAX_TEXT],
                           **({"expression": list(issue["expression"])[:3]} if issue.get("expression") else {})})
            if len(issues) >= MAX_ISSUES:
                break
    head = _STATUS_TEXT.get(status) or ("FHIR 伺服器錯誤" if status >= 500 else "請求被拒絕")
    reasons = list(dict.fromkeys(reasons))
    summary = f"{head}：{'；'.join(reasons)}" if reasons else head
    return {"summary": summary, "issues": issues}
