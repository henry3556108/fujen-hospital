"""發行版：把平台 Python 程式編譯成機器碼（.so），刪除 .py 原始檔。

用法（在建置映像內執行）：python compile_py.py <套件目錄> [<套件目錄> ...] [--keep 相對路徑 ...]
- 每個 .py 用 Cython 編成同名的擴充模組（.so），放在原位置，import 方式不變。
- annotation_typing=False：型別註解不當成 C 型別（行為與原本的 Python 相同；FastAPI／pydantic 照常讀註解）。
- binding=True：函式保有簽章與 __annotations__，FastAPI 依賴注入、inspect.signature 都可用。
- --keep：保留成明文的檔案（例如契約要求使用者可修改的訓練範本）。
- 可用 python -m 執行的模組（有 if __name__ == "__main__":）：擴充模組不能直接 -m 執行，所以本體改名為
  _<名稱>__impl 編譯，`if __name__ == "__main__":` 改成函式 __release_main__()；原名稱留一個只有轉接、
  沒有任何邏輯的入口檔（import 時換成本體模組，-m 執行時呼叫 __release_main__），原本的指令都不必改。
- 套件的 __main__.py（python -m 套件）：整個檔案包成 __release_main__() 編譯，原檔換成入口檔。
- 結束時檢查：除了 --keep 的檔案與入口檔，目錄內不得再有 .py、.pyc、.c。
"""
import argparse
import os
import re
import sys
from pathlib import Path

from Cython.Build import cythonize
from setuptools import Distribution, Extension
from setuptools.command.build_ext import build_ext

DIRECTIVES = {"language_level": 3, "annotation_typing": False, "binding": True, "embedsignature": False,
              "always_allow_keywords": True, "emit_code_comments": False}


GUARD = re.compile(r'^if __name__ == ["\']__main__["\']:\s*$', re.M)
STUB = """# 入口檔（發行版自動產生）：程式本體已編譯為 {impl}
import importlib
import sys

_impl = importlib.import_module("{pkg}.{impl}")
if __name__ == "__main__":
    _impl.__release_main__()
else:
    sys.modules[__name__] = _impl
"""
STUB_MARK = "# 入口檔（發行版自動產生）"


def split_entrypoints(sources: list[Path], base: Path) -> list[Path]:
    """有 __main__ 區塊的模組：本體另存成 _<名稱>__impl.py（區塊改成函式），原檔換成入口檔。回傳要編譯的檔案。"""
    out = []
    for p in sources:
        text = p.read_text(encoding="utf-8")
        if p.name == "__main__.py":
            # 套件的 __main__.py（python -m 套件）整個檔案就是執行內容：包成 __release_main__()，原檔換成入口檔
            impl = p.with_name("_pkg_main__impl.py")
            body = "".join(("    " + ln) if ln.strip() else ln for ln in text.splitlines(keepends=True))
            impl.write_text("def __release_main__():\n" + (body if body.strip() else "    pass\n"), encoding="utf-8")
            pkg = ".".join(p.parent.relative_to(base).parts)
            p.write_text(STUB.format(impl=impl.stem, pkg=pkg), encoding="utf-8")
            out.append(impl)
        elif p.name != "__init__.py" and GUARD.search(text):
            impl = p.with_name(f"_{p.stem}__impl.py")
            impl.write_text(GUARD.sub("def __release_main__():", text), encoding="utf-8")
            pkg = ".".join(p.parent.relative_to(base).parts)
            p.write_text(STUB.format(impl=impl.stem, pkg=pkg), encoding="utf-8")
            out.append(impl)
        else:
            out.append(p)
    return out


def is_stub(p: Path) -> bool:
    return p.suffix == ".py" and p.read_text(encoding="utf-8").startswith(STUB_MARK)


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("dirs", nargs="+")
    ap.add_argument("--keep", action="append", default=[])
    args = ap.parse_args()
    for d in args.dirs:
        root = Path(d).resolve()
        base = root.parent
        keep = {(root / k).resolve() for k in args.keep}
        sources = [p for p in sorted(root.rglob("*.py")) if p.resolve() not in keep
                   and not any(p.resolve().is_relative_to(k) for k in keep if k.is_dir())]
        sources = split_entrypoints(sources, base)
        exts = [Extension(".".join(p.relative_to(base).with_suffix("").parts).removesuffix(".__init__")
                          if p.name != "__init__.py" else ".".join(p.parent.relative_to(base).parts) + ".__init__",
                          [str(p)]) for p in sources]
        os.chdir(base)
        modules = cythonize(exts, compiler_directives=DIRECTIVES, nthreads=os.cpu_count() or 2, quiet=True)
        dist = Distribution({"ext_modules": modules})
        cmd = build_ext(dist)
        cmd.inplace = True
        cmd.parallel = os.cpu_count() or 2
        cmd.ensure_finalized()
        cmd.run()
        for p in sources:
            p.unlink()
            p.with_suffix(".c").unlink(missing_ok=True)
        for p in list(root.rglob("__pycache__")):
            for f in p.iterdir():
                f.unlink()
            p.rmdir()
        left = [str(p) for p in root.rglob("*") if p.suffix in {".py", ".pyc", ".c"} and not is_stub(p)
                and p.resolve() not in keep and not any(p.resolve().is_relative_to(k) for k in keep if k.is_dir())]
        if left:
            sys.exit(f"仍有原始碼：{left[:10]}")
        print(f"{root}: 編譯 {len(sources)} 個模組")


if __name__ == "__main__":
    main()
