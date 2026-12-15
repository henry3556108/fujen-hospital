"""VRAM 框架層上限（規格 docs/specs/gpu-ticket-vram.md 9.5）。

runner 把這個資料夾放在訓練子程式 PYTHONPATH 的最前面，Python 啟動時自動匯入本檔（sitecustomize）。
讀環境變數 PLATFORM_VRAM_LIMIT_MIB（平台依區塊算好的上限，MiB）；沒有這個變數就什麼都不做。

- TensorFlow 被匯入後，立刻對每張看得到的 GPU 設 LogicalDeviceConfiguration(memory_limit = 上限 − 600)
  （600 MiB 留給 CUDA context，實測約 554 MiB）。只在 GPU 初始化前有效。
- PyTorch 被匯入後，對每張看得到的 GPU 設 set_per_process_memory_fraction((上限 − 700) / 總量)
  （700 MiB 留給 CUDA context，實測約 676 MiB）；CUDA 不可用就跳過。

以 sys.meta_path 的 import hook 在框架「第一次被匯入」時套用，使用者程式不用改；
本檔本身不匯入 tensorflow／torch（CPU 工作與不用框架的程式不會因此變慢）。

注意：這是框架的記憶體配置上限，不是硬體隔離（驗收模式多個區塊在同一張卡上，運算仍會互相拖慢）。
"""
import os
import sys

_ENV = "PLATFORM_VRAM_LIMIT_MIB"
_TF_CONTEXT_MIB = 600
_TORCH_CONTEXT_MIB = 700


def _say(text):
    try:
        print(f"[vram_guard] {text}", file=sys.stderr, flush=True)
    except Exception:  # noqa: BLE001  stderr 關閉時不影響訓練
        pass


def _limit_mib():
    raw = (os.environ.get(_ENV) or "").strip()
    if not raw:
        return None
    try:
        value = int(float(raw))
    except ValueError:
        _say(f"{_ENV}={raw!r} 不是數字，未套用 VRAM 上限")
        return None
    if value <= _TORCH_CONTEXT_MIB:
        _say(f"{_ENV}={value} MiB 太小（需大於 {_TORCH_CONTEXT_MIB} MiB），未套用 VRAM 上限")
        return None
    return value


def _apply_tensorflow(tf, limit):
    try:
        gpus = tf.config.list_physical_devices("GPU")
    except Exception as exc:  # noqa: BLE001
        _say(f"無法列出 GPU，未套用 VRAM 上限（TensorFlow）：{type(exc).__name__}: {exc}")
        return
    if not gpus:
        return      # 沒有 GPU（CPU 工作）：不需要上限
    memory = limit - _TF_CONTEXT_MIB
    try:
        for gpu in gpus:
            tf.config.set_logical_device_configuration(
                gpu, [tf.config.LogicalDeviceConfiguration(memory_limit=memory)])
    except RuntimeError as exc:
        _say("TensorFlow 的 GPU 已初始化，無法再設定記憶體上限（VRAM 上限必須在使用 GPU 之前設定）；"
             f"本次訓練未受框架上限保護，超過宣告用量時由平台監控處理。{exc}")
        return
    except ValueError as exc:
        # 例如程式先呼叫了 set_memory_growth：兩者不能同時設定
        _say(f"無法設定 TensorFlow 記憶體上限：{exc}")
        return
    _say(f"VRAM 上限 {limit} MiB 已套用（TensorFlow）：每張 GPU 可配置 {memory} MiB，"
         f"其餘 {_TF_CONTEXT_MIB} MiB 留給 CUDA context")


def _apply_torch(torch, limit):
    try:
        if not torch.cuda.is_available():
            return  # CUDA 不可用（CPU 工作）：跳過
    except Exception:  # noqa: BLE001
        return

    def apply():
        try:
            for index in range(torch.cuda.device_count()):
                total_mib = torch.cuda.get_device_properties(index).total_memory / (1024 * 1024)
                fraction = min(1.0, max(0.01, (limit - _TORCH_CONTEXT_MIB) / total_mib))
                torch.cuda.set_per_process_memory_fraction(fraction, index)
        except Exception as exc:  # noqa: BLE001
            _say(f"無法設定 PyTorch 記憶體上限：{type(exc).__name__}: {exc}")
            return
        _say(f"VRAM 上限 {limit} MiB 已套用（PyTorch）：可配置 {limit - _TORCH_CONTEXT_MIB} MiB，"
             f"其餘 {_TORCH_CONTEXT_MIB} MiB 留給 CUDA context")

    # 延到 CUDA 第一次初始化時才執行：只匯入 torch、沒用到 GPU 的程式不必建立 CUDA context。
    lazy_call = getattr(torch.cuda, "_lazy_call", None)
    if callable(lazy_call) and not torch.cuda.is_initialized():
        try:
            lazy_call(apply)
            return
        except Exception:  # noqa: BLE001  私有介面變了：改成立即套用
            pass
    apply()


_HANDLERS = {"tensorflow": _apply_tensorflow, "torch": _apply_torch}


class _Loader:
    """包住原本的 loader：模組執行完畢後套用上限。其餘屬性（is_package、get_resource_reader…）照轉。"""

    def __init__(self, loader, name, limit):
        self._loader, self._name, self._limit = loader, name, limit

    def __getattr__(self, attr):
        return getattr(self._loader, attr)

    def create_module(self, spec):
        create = getattr(self._loader, "create_module", None)
        return create(spec) if create else None

    def exec_module(self, module):
        self._loader.exec_module(module)
        try:
            _HANDLERS[self._name](module, self._limit)
        except Exception as exc:  # noqa: BLE001  上限設定失敗不能讓使用者的程式匯入失敗
            _say(f"套用 VRAM 上限時發生錯誤（{self._name}）：{type(exc).__name__}: {exc}")


class _Finder:
    """只攔 tensorflow、torch 兩個頂層套件，每個只攔一次。"""

    def __init__(self, limit):
        self.limit = limit
        self.pending = set(_HANDLERS)

    def find_spec(self, name, path=None, target=None):
        if name not in self.pending:
            return None
        self.pending.discard(name)
        spec = None
        for finder in sys.meta_path:
            if finder is self or not hasattr(finder, "find_spec"):
                continue
            try:
                spec = finder.find_spec(name, path, target)
            except TypeError:       # 少數舊式 finder 只收兩個參數
                spec = finder.find_spec(name, path)
            if spec is not None:
                break
        if spec is None or spec.loader is None or not hasattr(spec.loader, "exec_module"):
            return spec
        spec.loader = _Loader(spec.loader, name, self.limit)
        if not self.pending:
            try:
                sys.meta_path.remove(self)
            except ValueError:
                pass
        return spec


def _install():
    limit = _limit_mib()
    if limit is None:
        return
    for name in list(_HANDLERS):
        module = sys.modules.get(name)
        if module is not None:          # 理論上不會發生（sitecustomize 在使用者程式之前執行）
            _HANDLERS[name](module, limit)
    sys.meta_path.insert(0, _Finder(limit))


_install()
