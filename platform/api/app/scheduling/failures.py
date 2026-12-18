"""工作失敗的原因分類與白話說明（2026-12-18）。

失敗紀錄不改寫：分類在讀取時依「平台判定的原因代碼（jobs.failure_code）→ 訊息文字」推算，舊資料也適用。
- 示範用的測試工作（jobs.demo，或舊資料的「資料清洗」種類／訊息含「測試工作」）另外歸成 demo，
  Dashboard 不把它算進要處理的失敗。「資料清洗」種類只有「測試工作」能送出（router.JobIn），所以舊資料可以這樣判斷。
- 每一類有：標題、為什麼（白話）、下一步。原始訊息照樣保留給資訊人員看。
- 常見的程式／資料錯誤（例如目標欄位只有一種類別、有缺值、文字欄位沒轉數字）從錯誤訊息辨識，
  訓練與批次推論的錯誤訊息（trainer/runner.py 的 failure_message）會帶最後一個例外與輸出結尾。
"""
from __future__ import annotations

import re
from dataclasses import dataclass


@dataclass(frozen=True)
class Category:
    code: str
    title: str
    next_step: str
    reason: str = ""          # 為什麼會這樣（白話）；空字串＝標題已經說清楚


# 常見的程式／資料錯誤：(代碼, 標題, 為什麼, 下一步, 比對的正規式)。依序比對，先比對到的為準（具體的放前面）。
_CAUSES: tuple[tuple[str, str, str, str, str], ...] = (
    ("one_class", "目標欄位只有一種類別",
     "訓練資料（或交叉驗證切出的某一折）裡，要預測的欄位只有一種值，模型沒辦法學會分辨。常見於資料太少或類別很不平衡。",
     "確認目標欄位至少有兩種值，而且每一類的筆數不少於交叉驗證的折數（例如 5 折就每類至少 5 筆）；"
     "或減少折數、增加資料後再重新送出。",
     r"only one class|contains only one class|least populated class|number of classes has to be greater than one"
     r"|needs samples of at least 2 classes|only 1 class|只有一種類別|分組欄位只有一個值"),
    ("too_few_rows", "資料筆數太少",
     "資料筆數比交叉驗證的折數或模型需要的最少筆數還少，切分後有的部分沒有資料。",
     "增加資料、減少交叉驗證折數，或調整訓練／驗證／測試的切分比例後再重新送出。",
     r"cannot be greater than the number of members|Cannot have number of splits|n_samples=\d+ should be >="
     r"|Found array with 0 sample|Expected n_neighbors <= n_samples|train set will be empty|資料筆數不足"
     r"|無法切出訓練集|無法做 \d+ 折|不足 2 筆|資料不足|沒有標成 train"),
    ("missing_values", "資料有缺值或無限大的數字",
     "選來訓練的欄位裡有空白（缺值）或無限大，這個演算法不能直接處理。",
     "到「資料清洗」加上補值（或刪除有缺值的列），建立新的資料版本後再重新送出。",
     r"contains NaN|Input contains infinity|NaN, infinity|value too large for dtype"),
    ("text_feature", "有文字欄位沒有轉成數字",
     "特徵裡有文字（例如「男／女」），模型只能吃數字。",
     "到「資料清洗」對這個欄位做 One-Hot 或標籤編碼，或不要選這個欄位當特徵，再重新送出。",
     r"could not convert string to float|could not convert string to int|Cannot cast .* to|dtype\('O'\)"
     r"|non-numeric|Unable to parse string|是日期，不能直接當特徵"),
    ("continuous_target", "分類任務的目標欄位是連續數值",
     "選了「分類」範本，但要預測的欄位是連續的數字（例如年齡、數值），分類模型不能直接用。",
     "改用「迴歸」範本；或先在「資料清洗」把數值分組成類別（例如 <65、≥65）再訓練。",
     r"Unknown label type:? ?.?continuous"),
    ("target_not_numeric", "迴歸任務的目標欄位不是數字",
     "選了「迴歸」範本，但要預測的欄位是文字或類別，迴歸模型只能預測數字。",
     "改用「分類」範本；或選一個數值欄位當目標欄位後再重新送出。",
     r"不是數值，無法訓練迴歸"),
    ("unknown_category", "出現訓練時沒看過的類別",
     "推論或驗證資料的某個欄位出現了訓練資料沒有的值，模型不知道怎麼處理。",
     "確認推論資料與訓練資料用同一套類別；或在「資料清洗」把少見的類別合併成「其他」後重新訓練。",
     r"Found unknown categor|unseen labels|previously unseen|y contains new labels"),
    ("column_missing", "資料缺少需要的欄位",
     "模型或設定要用的欄位在這份資料裡找不到（名稱不同、大小寫或空白不一致，或欄位被刪掉）。",
     "確認資料的欄位名稱與訓練時完全一致，或修改設定選用的欄位後再重新送出。",
     r"KeyError|columns are missing|not in index|feature names (?:should match|unseen at fit time|seen at fit time)"
     r"|找不到欄位|缺少欄位|找不到特徵欄位|找不到目標欄位|不在資料裡"),
    ("shape_mismatch", "影像與標註的大小不一致",
     "標註遮罩的切面數或解析度跟影像對不上，通常是標註畫在別的序列上，或匯入的標註檔對錯影像。",
     "確認標註是在同一組影像（同一個序列）上畫的；重新匯入正確的標註或重新標註後，建立新的標註資料集版本。",
     r"shape mismatch|size of tensor a .* must match|must match the size|spatial shape|dimension mismatch"
     r"|影像與標註大小"),
    ("no_labels", "沒有可用的標註",
     "選用的標註資料集裡沒有任何標註（或標註都是空的），模型沒有東西可以學。",
     "先完成標註或匯入專家標註，建立新的標註資料集版本後再重新送出。",
     r"沒有標註|no labels? found|labels? (?:are|is) empty|標註都是空的|至少需要 \d+ 種|沒有任何影像帶有選定的 Label"),
    ("file_format", "檔案格式無法讀取",
     "上傳的檔案不是預期的格式，或編碼不對（例如 CSV 不是 UTF-8、影像不是 DICOM／NIfTI）。",
     "確認檔案格式（CSV 用 UTF-8 存檔、影像為 DICOM 或 NIfTI），重新上傳並建立新的資料版本後再重新送出。",
     r"InvalidDicomError|not a valid DICOM|Invalid DICOM|cannot identify image file|ParserError"
     r"|Error tokenizing data|UnicodeDecodeError|not a gzipped file|ImageFileError|不支援的影像格式"),
    ("no_model_output", "訓練程式沒有產生模型檔",
     "程式跑完了，但沒有把模型存到平台指定的資料夾。",
     "使用自訂原始碼時，確認程式把模型（model.pkl 或 model.h5）與 model_card.json 存到 --out 指定的資料夾。",
     r"沒有寫出模型"),
    ("missing_package", "程式用到平台沒有安裝的套件",
     "自訂程式碼 import 了訓練環境裡沒有的套件。",
     "改用平台已安裝的套件；確實需要時，請管理員把套件加進訓練映像。",
     r"ModuleNotFoundError|No module named|ImportError"),
    ("code_error", "自訂程式碼有錯誤",
     "程式碼有語法錯誤、縮排錯誤，或用到沒有定義的名稱。",
     "到「原始程式碼」打開錯誤訊息指出的那一行修正後，再重新送出。",
     r"SyntaxError|IndentationError|NameError|AttributeError: .*has no attribute"),
    ("gpu_unavailable", "GPU 無法使用",
     "工作需要 GPU，但容器裡找不到可用的 GPU（驅動或節點的 GPU 設定有問題）。",
     "請管理員在主機執行 nvidia-smi 確認驅動，並到「節點」確認 GPU 節點就緒後，再重新送出。",
     r"no CUDA-capable device|CUDA_ERROR_NO_DEVICE|NVML|CUDA driver version is insufficient"
     r"|Found no NVIDIA driver|cuda.*(?:is )?not available"),
    ("disk_full", "磁碟空間不足",
     "工作寫入暫存檔或模型時，主機或容器的磁碟空間用完了。",
     "請管理員清理磁碟空間（舊的映像、暫存檔）後再重新送出。",
     r"No space left on device|Disk quota exceeded"),
    ("token_expired", "工作的存取憑證已失效",
     "工作向平台取資料或回報結果時被拒絕，通常是這件工作已經被取消，或平台在執行中重新啟動過。",
     "直接重新送出即可；一直發生時請把工作編號交給管理員。",
     r"401 Client Error|403 Client Error|token (?:expired|invalid)|憑證已失效"),
    ("network", "工作連不上平台內部服務",
     "工作執行時連不到平台的資料或影像服務（服務正在重新啟動，或網路暫時中斷）。",
     "稍等幾分鐘後重新送出；一直發生時請管理員到「系統監控」檢查服務狀態。",
     r"Connection refused|Name or service not known|Temporary failure in name resolution|Max retries exceeded"
     r"|Read timed out|ConnectTimeout|ConnectionError|RemoteDisconnected"),
)
_CAUSE_PATTERNS = tuple((cause[0], re.compile(cause[4], re.I)) for cause in _CAUSES)


CATEGORIES: dict[str, Category] = {c.code: c for c in (
    Category("demo", "示範用的測試工作",
             "這是「測試工作」或手冊示範故意讓它失敗的工作，不需要處理；看過後可以標為已處理。"),
    Category("image", "工作映像拉不到，容器無法啟動",
             "訓練映像不在叢集裡。請管理員重新啟動平台（./ai-platform.sh start 會重新載入訓練映像）"
             "或執行 ./ai-platform.sh load-trainer，再按「重新送出」。",
             "執行工作的節點上找不到訓練映像，或映像下載失敗，所以容器一直起不來。"),
    Category("container_config", "容器設定錯誤，無法啟動",
             "工作的設定（環境變數、掛載的檔案）有問題。請把錯誤訊息交給管理員檢查後再重新送出。"),
    Category("capacity", "需求超過佇列上限，永遠排不進去",
             "把需求調小（記憶體、VRAM 或區塊數），或請管理員到「GPU 容量與區塊」／「工作資源設定」放大上限後，再重新送出。",
             "這件工作要的資源比整個佇列的上限還多，就算其他工作都結束也放不下。"),
    Category("unschedulable", "叢集沒有可以執行這件工作的節點",
             "請管理員到「節點」確認節點是否就緒、用途標籤是否正確，修正後再重新送出。"),
    Category("timeout", "超過最長執行時間",
             "縮短工作（減少訓練回合或資料量）後再重新送出；或請管理員調整時限（共享池在「GPU 容量與區塊」的執行時限，"
             "獨佔池與 CPU 工作是平台設定 JOB_MAX_RUNTIME_MINUTES，預設 24 小時）。",
             "工作執行超過允許的時間，平台把它停掉，避免一直占著 GPU 或 CPU。"),
    Category("oom", "記憶體不足",
             "用畫面上的建議值重新送出，或縮小 batch size、影像大小。",
             "工作用的記憶體（GPU 的 VRAM 或主記憶體）超過分配的上限，被系統強制結束。"),
    Category("missing", "工作在叢集中消失",
             "可能是平台重新啟動或有人刪除了叢集裡的工作。直接按「重新送出」即可。"),
    *(Category(cause[0], cause[1], cause[3], cause[2]) for cause in _CAUSES),
    Category("program", "程式執行時發生錯誤",
             "展開錯誤訊息看最後一行說明，修正資料或設定後再重新送出；看不懂時把工作編號交給管理員。",
             "訓練或推論程式執行到一半出錯結束，平台無法自動判斷原因。"),
    Category("other", "工作失敗",
             "看錯誤訊息；無法判斷時請把工作編號交給管理員。"),
)}

# 平台／叢集層級的訊息關鍵字 → 類別（依序比對；程式錯誤另用 _CAUSES 辨識）
_MESSAGE_RULES: tuple[tuple[str, tuple[str, ...]], ...] = (
    ("image", ("ErrImageNeverPull", "ImagePullBackOff", "ErrImagePull", "InvalidImageName", "映像拉不到")),
    ("container_config", ("CreateContainerConfigError", "CreateContainerError")),
    ("capacity", ("maximum capacity", "GPU 容量設定已改變", "超過佇列上限")),
    ("unschedulable", ("Unschedulable", "沒有可以執行")),
    ("timeout", ("超過執行時限", "DeadlineExceeded", "最長執行時間", "訓練超過時限")),
    ("oom", ("OOMKilled", "VRAM_OOM", "vram_overuse", "記憶體不足", "VRAM 用量超過")),
    ("missing", ("工作在叢集中消失",)),
)
_PROGRAM_MARKERS = ("容器以錯誤結束", "BackoffLimitExceeded", "容器結束碼", "訓練程式以", "Traceback", "Error")

# 叢集原始代碼的白話（舊紀錄的訊息是「工作失敗：BackoffLimitExceeded」）
_RAW_TEXT = {"工作失敗：BackoffLimitExceeded": "工作執行失敗：容器以錯誤結束"}


def is_demo(job) -> bool:
    return bool(getattr(job, "demo", False)) or job.kind == "data-cleaning" or "測試工作" in (job.message or "")


def classify_text(text: str | None) -> str:
    """從失敗訊息判斷類別：平台／叢集原因 → 常見程式錯誤 → 一般程式錯誤 → other。"""
    text = text or ""
    for code, needles in _MESSAGE_RULES:
        if any(n in text for n in needles):
            return code
    for code, pattern in _CAUSE_PATTERNS:
        if pattern.search(text):
            return code
    return "program" if any(n in text for n in _PROGRAM_MARKERS) else "other"


def classify(job) -> str:
    """失敗工作的類別代碼；不是失敗的工作回空字串。"""
    if job.status != "failed":
        return ""
    if is_demo(job):
        return "demo"
    code = getattr(job, "failure_code", "") or ""
    if code in CATEGORIES:
        return code
    return classify_text(job.message)


def plain_message(message: str | None) -> str:
    text = message or ""
    return _RAW_TEXT.get(text, text)


def describe(code: str) -> dict:
    c = CATEGORIES.get(code, CATEGORIES["other"])
    return {"code": c.code, "title": c.title, "reason": c.reason, "next_step": c.next_step, "demo": c.code == "demo"}


def info(job, *, detail: str | None = None) -> dict | None:
    """給 API 的失敗說明；不是失敗的工作回 None。detail＝更完整的錯誤訊息（例如訓練回報的例外），
    工作本身只判斷得出「程式錯誤／工作失敗」時，改用它找出具體原因。"""
    code = classify(job)
    if not code:
        return None
    if detail and code in ("program", "other"):
        better = classify_text(detail)
        if better != "other":
            code = better
    return describe(code) | {"acknowledged_at": getattr(job, "acknowledged_at", None),
                             "acknowledged_by": getattr(job, "acknowledged_by", None)}
