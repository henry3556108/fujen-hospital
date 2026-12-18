"""工作失敗的原因分類與白話說明（2026-12-18）。

失敗紀錄不改寫：分類在讀取時依「平台判定的原因代碼（jobs.failure_code）→ 訊息文字」推算，舊資料也適用。
- 示範用的測試工作（jobs.demo，或舊資料的「資料清洗」種類／訊息含「測試工作」）另外歸成 demo，
  Dashboard 不把它算進要處理的失敗。「資料清洗」種類只有「測試工作」能送出（router.JobIn），所以舊資料可以這樣判斷。
- 每一類有：標題、白話原因、下一步。原始訊息照樣保留給資訊人員看。
"""
from __future__ import annotations

from dataclasses import dataclass


@dataclass(frozen=True)
class Category:
    code: str
    title: str
    next_step: str


CATEGORIES: dict[str, Category] = {c.code: c for c in (
    Category("demo", "示範用的測試工作",
             "這是「測試工作」或手冊示範故意讓它失敗的工作，不需要處理；看過後可以標為已處理。"),
    Category("image", "工作映像拉不到，容器無法啟動",
             "訓練映像不在叢集裡。請管理員重新啟動平台（./ai-platform.sh start 會重新載入訓練映像）"
             "或執行 ./ai-platform.sh load-trainer，再按「重新送出」。"),
    Category("container_config", "容器設定錯誤，無法啟動",
             "工作的設定（環境變數、掛載的檔案）有問題。請把錯誤訊息交給管理員檢查後再重新送出。"),
    Category("capacity", "需求超過佇列上限，永遠排不進去",
             "把需求調小（記憶體、VRAM 或區塊數），或請管理員到「GPU 容量與區塊」／「工作資源設定」放大上限後，再重新送出。"),
    Category("unschedulable", "叢集沒有可以執行這件工作的節點",
             "請管理員到「節點」確認節點是否就緒、用途標籤是否正確，修正後再重新送出。"),
    Category("timeout", "超過最長執行時間",
             "縮短工作（減少訓練回合或資料量）後再重新送出；或請管理員調整時限（共享池在「GPU 容量與區塊」的執行時限，獨佔池與 CPU 工作是平台設定 JOB_MAX_RUNTIME_MINUTES，預設 24 小時）。"),
    Category("oom", "記憶體不足",
             "用畫面上的建議值重新送出，或縮小 batch size、影像大小。"),
    Category("missing", "工作在叢集中消失",
             "可能是平台重新啟動或有人刪除了叢集裡的工作。直接按「重新送出」即可。"),
    Category("program", "程式執行時發生錯誤",
             "看錯誤訊息（例如資料欄位只有一種類別、檔案格式不對），修正資料或設定後再重新送出。"),
    Category("other", "工作失敗",
             "看錯誤訊息；無法判斷時請把工作編號交給管理員。"),
)}

# 訊息關鍵字 → 類別（依序比對，先比對到的為準）
_MESSAGE_RULES: tuple[tuple[str, tuple[str, ...]], ...] = (
    ("demo", ("測試工作",)),
    ("image", ("ErrImageNeverPull", "ImagePullBackOff", "ErrImagePull", "InvalidImageName", "映像拉不到")),
    ("container_config", ("CreateContainerConfigError", "CreateContainerError")),
    ("capacity", ("maximum capacity", "GPU 容量設定已改變", "超過佇列上限")),
    ("unschedulable", ("Unschedulable", "沒有可以執行")),
    ("timeout", ("超過執行時限", "DeadlineExceeded", "最長執行時間")),
    ("oom", ("OOMKilled", "VRAM_OOM", "vram_overuse", "記憶體不足", "VRAM 用量超過")),
    ("missing", ("工作在叢集中消失",)),
    ("program", ("容器以錯誤結束", "BackoffLimitExceeded", "容器結束碼", "訓練程式以", "Traceback", "Error")),
)

# 叢集原始代碼的白話（舊紀錄的訊息是「工作失敗：BackoffLimitExceeded」）
_RAW_TEXT = {"工作失敗：BackoffLimitExceeded": "工作執行失敗：容器以錯誤結束"}


def is_demo(job) -> bool:
    return bool(getattr(job, "demo", False)) or job.kind == "data-cleaning" or "測試工作" in (job.message or "")


def classify(job) -> str:
    """失敗工作的類別代碼；不是失敗的工作回空字串。"""
    if job.status != "failed":
        return ""
    if is_demo(job):
        return "demo"
    code = getattr(job, "failure_code", "") or ""
    if code in CATEGORIES:
        return code
    text = job.message or ""
    for code, needles in _MESSAGE_RULES:
        if any(n in text for n in needles):
            return code
    return "other"


def plain_message(message: str | None) -> str:
    text = message or ""
    return _RAW_TEXT.get(text, text)


def info(job) -> dict | None:
    """給 API 的失敗說明；不是失敗的工作回 None。"""
    code = classify(job)
    if not code:
        return None
    c = CATEGORIES[code]
    return {"code": c.code, "title": c.title, "next_step": c.next_step, "demo": c.code == "demo",
            "acknowledged_at": getattr(job, "acknowledged_at", None),
            "acknowledged_by": getattr(job, "acknowledged_by", None)}
