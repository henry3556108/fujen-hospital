"""自動影像標注服務拒絕（4xx）時，給使用者看的白話說明：不允許什麼、為什麼、怎麼辦，技術代碼放最後一行。

服務（platform/autolabel/adapter）在 422 本文帶原因代碼：{"detail": 中文說明, "code": 代碼}（規格 §1）。
沒有代碼的舊版服務或其他工具，依 detail 的文字推回代碼；都對不到時用一般說明。

說明是多行文字（\\n 分隔），單張送出放在 API 錯誤的 detail、批次存在每張的 reason（最多 500 字），
畫面（AutoLabelPage／AutoLabelBatch 的 RejectionText）依行首「這份資料格式不允許：」「原因：」「建議做法：」「技術代碼：」分段顯示。
"""
import re

HEAD = "這份資料格式不允許："
WHY = "原因："
TODO = "建議做法："
TECH = "技術代碼："
MAX_LEN = 500

_MODEL = "目前的自動影像標注模型是 3D CT 模型，會把同一序列的連續切面依位置疊成立體影像再推論"
_UNSUPPORTED = "X 光、超音波、彩色影像、單張影像不支援"

# 代碼 → (不允許什麼, 為什麼, 怎麼辦)。{min}、{max} 由服務訊息的數字帶入（取不到用預設值）。
EXPLANATIONS: dict[str, tuple[str, str, str]] = {
    "too_few_slices": (
        "序列的切面太少，組不成 3D 立體影像（單張影像、X 光、只有幾張的定位片都屬於這種）",
        f"{_MODEL}，要從上下相鄰的切面判斷器官形狀；切面少於 {{min}} 張時模型無法推論",
        f"請改選切面數 ≥ {{min}} 張的 CT 序列（一般是數十到數百張的軸切面）；{_UNSUPPORTED}",
    ),
    "too_many_slices": (
        "序列的影像張數超過上限 {max} 張",
        f"{_MODEL}；整個序列要一次載入記憶體，張數太多會超出推論服務能處理的範圍",
        "請改選一般層厚重組的軸切面序列（例如 1–5 mm），或請系統管理員調整上限",
    ),
    "not_ct": (
        "影像不是 CT（例如 MR、X 光、超音波）",
        f"{_MODEL}，只用 CT 影像訓練；CT 的灰階值（HU）有固定意義，其他儀器的亮度意義不同，結果不可信",
        f"請改選同一研究中的 CT 序列；{_UNSUPPORTED}",
    ),
    "no_usable_images": (
        "序列沒有可用的單張切面影像（例如多影格檔、報告或其他非影像物件）",
        f"{_MODEL}；多影格檔（例如超音波動態影像）與非影像物件無法依位置疊成立體影像",
        f"請改選一般 CT 軸切面序列（每張切面一個 DICOM 檔）；{_UNSUPPORTED}",
    ),
    "missing_geometry": (
        "影像缺少位置資訊（ImagePositionPatient／ImageOrientationPatient／PixelSpacing）",
        (f"{_MODEL}，要靠每張切面的位置、方向與像素大小才能疊對並把結果放回原位；"
         "X 光、螢幕擷取、轉存（Secondary Capture）的影像通常沒有這些資訊"),
        "請改選 CT 掃描的原始序列，不要選螢幕擷取或轉存的影像",
    ),
    "duplicate_slices": (
        "序列中有位置重複的切面",
        f"{_MODEL}；同一位置有兩張切面時無法決定順序，疊出的立體影像會錯位（常見於同一序列混了多次掃描）",
        "請改選只有一次掃描的序列，或請 PACS 管理者把重複的影像分到不同序列",
    ),
    "uneven_spacing": (
        "序列的切面間距不一致（可能缺片）",
        f"{_MODEL}，假設切面等距排列；缺片或間距不均時，推論結果在上下方向的位置會錯",
        "請確認序列完整（PACS 上張數是否齊全）後再送，或改選另一個完整的序列",
    ),
    "not_grayscale": (
        "影像不是單色（灰階）影像（例如彩色 RGB）",
        f"{_MODEL}，讀的是 CT 灰階值（HU）；彩色影像（超音波、內視鏡、截圖、病理）沒有可用的 CT 值",
        f"請改選 CT 原始灰階序列；{_UNSUPPORTED}",
    ),
    "not_in_volume": (
        "這張影像不在組成立體影像的切面中（例如定位片 scout／localizer）",
        f"{_MODEL}；方向或大小與序列中其他切面不同的影像會被排除，沒有對應的結果",
        "請改選序列中的一般軸切面影像（不要選定位片）",
    ),
    "unsupported": (
        "自動影像標注服務判定這張影像不適用",
        f"{_MODEL}，只接受能組成立體影像的 CT 序列",
        f"請改選切面數 ≥ {{min}} 張的 CT 軸切面序列；{_UNSUPPORTED}",
    ),
}

# 沒有代碼時，依服務訊息推回代碼（順序有意義：先比對較具體的）
_PATTERNS: tuple[tuple[str, str], ...] = (
    ("not_in_volume", r"定位片|不在組成體積"),
    ("too_few_slices", r"至少要?\s*\d+\s*張|切面不足"),
    ("too_many_slices", r"超過上限"),
    ("not_ct", r"Modality|只支援\s*CT"),
    ("missing_geometry", r"ImagePositionPatient|ImageOrientationPatient|PixelSpacing"),
    ("duplicate_slices", r"位置重複"),
    ("uneven_spacing", r"間距不均|缺片"),
    ("not_grayscale", r"單色|灰階|RGB"),
    ("no_usable_images", r"沒有可用的單張影像|序列沒有影像|多影格"),
)
_CODE = re.compile(r"^[a-z][a-z0-9_]{0,39}$")


def clean_code(value: object) -> str:
    """服務回的代碼：小寫英數與底線、最多 40 字，其他一律視為沒有。"""
    return value if isinstance(value, str) and _CODE.match(value) else ""


def classify(code: str, reason: str) -> str:
    """回傳說明表裡的代碼；服務給的代碼不認得或沒給時依訊息推回，都對不到回 unsupported。"""
    if code in EXPLANATIONS:
        return code
    for name, pattern in _PATTERNS:
        if re.search(pattern, reason or ""):
            return name
    return "unsupported"


def _number(reason: str, pattern: str, default: int) -> int:
    m = re.search(pattern, reason or "")
    return int(m.group(1)) if m else default


def explain(status: str, code: str, reason: str) -> tuple[str, str]:
    """回傳（代碼, 多行說明）。說明不超過 MAX_LEN 字，超過時截短服務訊息。"""
    key = classify(code, reason)
    values = {"min": _number(reason, r"至少要?\s*(\d+)\s*張", 8), "max": _number(reason, r"上限\s*(\d+)", 2000)}
    what, why, todo = (part.format(**values) for part in EXPLANATIONS[key])
    shown = code or key
    lines = [f"{HEAD}{what}", f"{WHY}{why}", f"{TODO}{todo}"]
    tech = f"{TECH}{shown}（{status}）"
    if reason:
        room = MAX_LEN - len("\n".join(lines)) - len(tech) - len("；服務訊息：") - 1
        if room > 10:
            text = reason if len(reason) <= room else reason[: room - 1] + "…"
            tech += f"；服務訊息：{text}"
    return key, "\n".join([*lines, tech])[:MAX_LEN]


def is_format_rejection(status: str, code: str) -> bool:
    """422（無法組成 3D 體積）或服務明確給了原因代碼，才當成「資料格式不允許」；404 等其他拒絕照舊顯示。"""
    return status == "HTTP 422" or code in EXPLANATIONS
