"""Job 容器的進入點：下載資料包 → 執行範本或使用者原始碼 → 上傳產出 → 回報結果。

容器只拿到三個值（環境變數）：
  JOB_IO_URL     平台 API 的工作 I/O 位址（只對應這一次訓練）
  JOB_IO_TOKEN   這一次訓練的一次性 token：只能下載自己的資料包、上傳自己的產出，訓練結束即失效
  RUN_ID         訓練編號（只用於紀錄）

訓練程式在子程序執行，環境變數全部清掉再補上必要的幾個，所以使用者修改的程式連 token 都拿不到。
"""
from __future__ import annotations

import io
import json
import os
import re
import shutil
import subprocess
import sys
import tarfile
from pathlib import Path

import httpx

PACKAGE = Path(__file__).resolve().parent
TEMPLATES = PACKAGE / "templates"
VRAM_GUARD = PACKAGE / "vram_guard"       # sitecustomize：子程式匯入 TensorFlow／PyTorch 時套用 VRAM 上限
UPLOADS = ("model.h5", "model.pkl", "preprocess.pkl", "metrics.json", "splits.json", "model_card.json",
           "charts.json")
# 子程序可以看到的環境變數：只有執行 Python 所需的
PASS_THROUGH = ("PATH", "LANG", "LC_ALL", "TRAIN_THREADS", "TF_CPP_MIN_LOG_LEVEL", "CUDA_VISIBLE_DEVICES",
                "LD_LIBRARY_PATH", "NVIDIA_VISIBLE_DEVICES", "KERAS_BACKEND", "TF_FORCE_GPU_ALLOW_GROWTH",
                "CUBLAS_WORKSPACE_CONFIG", "PRETRAINED_WEIGHTS_DIR",      # 預訓練權重的資料夾（GPU 映像內建）
                "NVIDIA_DRIVER_CAPABILITIES",
                "PLATFORM_VRAM_LIMIT_MIB",    # 這次工作的 VRAM 上限（MiB），vram_guard 讀它設框架上限
                "PLATFORM_GPU_BLOCKS")        # 放行時分到的區塊代號（只用於紀錄）


class JobIO:
    def __init__(self, http: httpx.Client, url: str, token: str):
        self.http, self.url, self.headers = http, url.rstrip("/"), {"X-Job-Token": token}

    def bundle(self) -> bytes:
        response = self.http.get(f"{self.url}/bundle", headers=self.headers)
        response.raise_for_status()
        return response.content

    def bundle_to(self, path: Path) -> None:
        """資料包串流寫到磁碟（/work 是 emptyDir），不整包放在記憶體：上千張影像的資料包可達數百 MB，
        訓練又在同一個 Pod 的子程序，整包常駐會吃掉訓練可用的記憶體。"""
        with self.http.stream("GET", f"{self.url}/bundle", headers=self.headers) as response:
            response.raise_for_status()
            with open(path, "wb") as fh:
                for chunk in response.iter_bytes(1 << 20):
                    fh.write(chunk)

    def upload(self, name: str, data: bytes) -> None:
        self.http.put(f"{self.url}/artifacts/{name}", headers=self.headers, content=data).raise_for_status()

    def complete(self, status: str, message: str = "") -> None:
        self.http.post(f"{self.url}/complete", headers=self.headers,
                       json={"status": status, "message": clip(message)}).raise_for_status()


def clean_env(workdir: Path) -> dict[str, str]:
    env = {k: os.environ[k] for k in PASS_THROUGH if k in os.environ}
    env.setdefault("PATH", "/usr/local/bin:/usr/bin:/bin")
    env |= {"HOME": str(workdir), "PYTHONDONTWRITEBYTECODE": "1", "PYTHONUNBUFFERED": "1",
            "PYTHONIOENCODING": "utf-8", "MPLCONFIGDIR": str(workdir)}
    if VRAM_GUARD.is_dir():          # 放在最前面：Python 啟動時匯入的 sitecustomize 是 vram_guard 的
        env["PYTHONPATH"] = str(VRAM_GUARD)
    return env


def extract(data: bytes | Path, workdir: Path) -> None:
    """解開資料包（bytes 或磁碟上的 tar 檔）。"""
    if isinstance(data, Path):
        with tarfile.open(data) as archive:
            archive.extractall(workdir, filter="data")     # 拒絕絕對路徑、跳出目錄、裝置檔、連結
        return
    with tarfile.open(fileobj=io.BytesIO(data)) as archive:
        archive.extractall(workdir, filter="data")


def fetch_bundle(io_, workdir: Path) -> None:
    """下載並解開資料包。支援串流的（JobIO.bundle_to）先寫到磁碟、解開後刪除；否則（測試替身）用 bytes。"""
    if not hasattr(io_, "bundle_to"):
        extract(io_.bundle(), workdir)
        return
    path = workdir / ".bundle.tar"
    try:
        io_.bundle_to(path)
        extract(path, workdir)
    finally:
        path.unlink(missing_ok=True)


def entrypoint(config: dict, workdir: Path, templates: Path = TEMPLATES) -> tuple[Path, Path]:
    """回傳（要執行的程式, 工作目錄）。"""
    executor = config.get("executor", "template")
    if executor == "source":
        source = workdir / "source"
        if not (source / "train.py").is_file():
            raise RuntimeError("資料包內沒有使用者原始碼 source/train.py")
        return source / "train.py", source
    if executor == "fake":
        return PACKAGE / "fake_trainer.py", workdir
    local = workdir / "template"
    shutil.copytree(templates, local, ignore=shutil.ignore_patterns("__pycache__"), dirs_exist_ok=True)
    script = local / f"{config['kind']}.py"
    if not script.is_file():
        raise RuntimeError(f"沒有 {config['kind']} 的訓練範本")
    return script, local


def _tail(text: str, lines: int = 12) -> str:
    return "\n".join(text.strip().splitlines()[-lines:])


DETAILS = "\n---\n"      # 訊息格式：第一段是給使用者看的原因，分隔線後是技術細節（網頁收合顯示）
_EXCEPTION = re.compile(r"^(?:[\w.]+\.)?(\w*(?:Error|Exception)): (.+)$")


def clip(message: str, limit: int = 1000) -> str:
    """平台只存 1000 字左右：保留開頭的原因，技術細節只留最後一段。"""
    if len(message) <= limit:
        return message
    reason, sep, details = message.partition(DETAILS)
    if not sep:
        return message[-limit:]
    reason = reason[:limit // 2]
    return reason + sep + details[-(limit - len(reason) - len(sep)):]


# GPU 記憶體不足的字樣（TensorFlow、PyTorch、CUDA／cuBLAS／cuDNN），依可讀性排序：先找最能說明的那一行
VRAM_OOM = "VRAM_OOM"
_VRAM_OOM_PATTERNS = (
    re.compile(r"CUDA out of memory", re.I),
    re.compile(r"OOM when allocating"),
    re.compile(r"\bOutOfMemoryError\b"),
    re.compile(r"ResourceExhaustedError"),
    re.compile(r"CUDA_ERROR_OUT_OF_MEMORY|cudaErrorMemoryAllocation|CUBLAS_STATUS_ALLOC_FAILED"
               r"|CUDNN_STATUS_ALLOC_FAILED|CUDNN_STATUS_NOT_ENOUGH_WORKSPACE"),
    re.compile(r"ran out of memory trying to allocate", re.I),
)
_CPU_ALLOCATOR = re.compile(r"allocator\s+(?:mklcpu|cpu)\b", re.I)
_GPU_HINT = re.compile(r"GPU_\d+_bfc|device:GPU|cuda", re.I)


def vram_limit_mib() -> int | None:
    try:
        return int(float(os.environ.get("PLATFORM_VRAM_LIMIT_MIB", "")))
    except ValueError:
        return None


def vram_oom_line(log: str) -> str | None:
    """輸出中有 GPU 記憶體不足的錯誤 → 回傳那一行（截短）；CPU 配置器的 OOM 不算。"""
    if _CPU_ALLOCATOR.search(log) and not _GPU_HINT.search(log):
        return None             # TensorFlow 在 CPU 上配置失敗（主記憶體不足），不是 VRAM
    lines = [line.strip() for line in log.splitlines() if line.strip()]
    for pattern in _VRAM_OOM_PATTERNS:
        for line in reversed(lines):
            if pattern.search(line) and not _CPU_ALLOCATOR.search(line):
                return line if len(line) <= 300 else line[:300] + "…"
    return None


def failure_message(code: int, log: str, vram_limit: int | None = None) -> str:
    """訓練程式失敗：從輸出找出最後一個例外訊息當作原因（範本的錯誤都是繁體中文），堆疊放在技術細節。
    GPU 記憶體不足時開頭是代碼「VRAM_OOM：」（平台據此算建議值），並附實際錯誤摘要。"""
    oom = vram_oom_line(log)
    if oom:
        limit = f"（上限 {vram_limit} MiB）" if vram_limit else ""
        reason = (f"{VRAM_OOM}：訓練時 GPU 記憶體不足{limit}。請調低影像尺寸或批次大小、改用較小的骨幹，"
                  f"或提高 VRAM 需求後重新送出。\n實際錯誤：{oom}")
        return f"{reason}{DETAILS}訓練程式以 {code} 結束：\n{_tail(log)}"
    reason = ""
    for line in reversed(log.strip().splitlines()):
        match = _EXCEPTION.match(line.strip())
        if match:
            reason = match.group(2).strip()
            break
    if code == 124:
        reason = reason or "訓練超過時限，請減少資料量、樹的數量或訓練回合數後再試"
    if code == -9:          # SIGKILL：多半是超過容器記憶體上限，被系統結束
        reason = reason or "記憶體不足（訓練程式被系統強制結束），請調低影像尺寸或批次大小"
    reason = reason or "訓練程式發生錯誤，請展開技術細節或檢視訓練輸出"
    return f"{reason}{DETAILS}訓練程式以 {code} 結束：\n{_tail(log)}"


def mark_deployable(out: Path) -> None:
    """使用者程式（修改後的原始碼、匯入的環節程式）產生的模型：檢查能不能在平台推論或部署，寫進模型卡。
    平台範本產生的模型不檢查（模型卡與原本相同）。檢查用限制類別的 Unpickler，被擋下的類別不會被建立。"""
    from trainer.predict import model_check

    path = out / "model_card.json"
    try:
        card = json.loads(path.read_text(encoding="utf-8"))
    except ValueError:
        return
    if isinstance(card, dict):
        card.update(model_check(out))
        path.write_text(json.dumps(card, ensure_ascii=False, indent=2, sort_keys=True) + "\n", encoding="utf-8")


def run_job(io_: JobIO, workdir: Path, *, python: str = sys.executable, templates: Path = TEMPLATES,
            timeout: float | None = None) -> int:
    workdir = Path(workdir)
    workdir.mkdir(parents=True, exist_ok=True)
    log = ""
    try:
        fetch_bundle(io_, workdir)
        config = json.loads((workdir / "config.json").read_text(encoding="utf-8"))
        script, cwd = entrypoint(config, workdir, templates)
        out = workdir / "out"
        out.mkdir(exist_ok=True)
        try:
            done = subprocess.run(
                [python, str(script), "--config", str(workdir / "config.json"), "--data", str(workdir / "dataset"),
                 "--out", str(out)], cwd=cwd, env=clean_env(workdir), stdout=subprocess.PIPE,
                stderr=subprocess.STDOUT, timeout=timeout, text=True, encoding="utf-8", errors="replace")
            log, code = done.stdout, done.returncode
        except subprocess.TimeoutExpired as exc:
            log, code = (exc.stdout or "") + f"\n訓練超過時限 {timeout} 秒", 124
        if (out / "train.log").is_file():            # 範本自己寫的紀錄放前面
            log = (out / "train.log").read_text(encoding="utf-8", errors="replace") + log
        io_.upload("train.log", log.encode("utf-8"))
        if code != 0:
            io_.complete("failed", failure_message(code, log, vram_limit_mib()))
            return 1
        missing = [n for n in ("model_card.json",) if not (out / n).is_file()]
        if missing or not any((out / n).is_file() for n in ("model.h5", "model.pkl")):
            io_.complete("failed", "訓練程式結束，但沒有寫出模型（model.h5 或 model.pkl）與 model_card.json")
            return 1
        if config.get("executor") == "source":
            mark_deployable(out)
        for name in UPLOADS:
            if (out / name).is_file():
                io_.upload(name, (out / name).read_bytes())
        io_.complete("succeeded")
        return 0
    except Exception as exc:  # noqa: BLE001  任何錯誤都要回報，否則平台只看得到「工作失敗」
        try:
            io_.complete("failed", f"{type(exc).__name__}: {exc}\n{_tail(log)}")
        except Exception:  # noqa: BLE001
            pass
        print(f"runner 失敗：{type(exc).__name__}: {exc}", file=sys.stderr)
        return 1


def main() -> int:
    url, token = os.environ.get("JOB_IO_URL"), os.environ.get("JOB_IO_TOKEN")
    if not url or not token:
        print("缺少 JOB_IO_URL 或 JOB_IO_TOKEN", file=sys.stderr)
        return 2
    workdir = Path(os.environ.get("JOB_WORKDIR", "/work"))
    timeout = float(os.environ["JOB_TIMEOUT_SECONDS"]) if os.environ.get("JOB_TIMEOUT_SECONDS") else None
    with httpx.Client(timeout=httpx.Timeout(300.0, connect=30.0),
                      transport=httpx.HTTPTransport(retries=5)) as http:
        return run_job(JobIO(http, url, token), workdir, timeout=timeout)


if __name__ == "__main__":
    raise SystemExit(main())
