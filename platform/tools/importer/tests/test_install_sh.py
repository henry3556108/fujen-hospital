"""dist-files/install.sh：Python 沒有 venv 模組（Ubuntu 沒裝 python3-venv）時給清楚的訊息，有 uv 就改用 uv。

用假的 python／uv 指令（shell 腳本）模擬各種電腦，不真的建立虛擬環境。
"""
import os
import shutil
import subprocess
import sys
from pathlib import Path

import pytest

INSTALL = Path(__file__).resolve().parents[1] / "dist-files" / "install.sh"

pytestmark = pytest.mark.skipif(shutil.which("sh") is None, reason="需要 sh")


def _stub(path: Path, body: str) -> Path:
    path.write_text("#!/bin/sh\n" + body)
    path.chmod(0o755)
    return path


def _python(tmp_path: Path, *, has_venv: bool, version="3.12") -> Path:
    """假的 python3：回答版本檢查；`import venv, ensurepip` 依 has_venv 成功或失敗；-m venv 建立假的虛擬環境。"""
    major, minor = version.split(".")
    return _stub(tmp_path / "python3", f"""
LOG="{tmp_path}/calls.log"
echo "python $*" >> "$LOG"
case "$*" in
  *"import venv, ensurepip"*) {"exit 0" if has_venv else "exit 1"} ;;
  *"sys.exit(0 if sys.version_info"*) [ {major}{minor.zfill(2)} -ge 312 ] && exit 0 || exit 1 ;;
  *"print("*) echo "{version}"; exit 0 ;;
  "-m venv "*)
    T="$3"; mkdir -p "$T/bin"
    printf '#!/bin/sh\\necho "venv-python $*" >> "{tmp_path}/calls.log"\\n' > "$T/bin/python"; chmod +x "$T/bin/python"
    printf '#!/bin/sh\\necho "importer 0.1.0"\\n' > "$T/bin/importer"; chmod +x "$T/bin/importer"
    exit 0 ;;
esac
exit 0
""")


def _uv(tmp_path: Path) -> Path:
    return _stub(tmp_path / "uv", f"""
echo "uv $*" >> "{tmp_path}/calls.log"
if [ "$1" = venv ]; then
  for a in "$@"; do T="$a"; done
  mkdir -p "$T/bin"
  printf '#!/bin/sh\\necho "importer 0.1.0"\\n' > "$T/bin/importer"; chmod +x "$T/bin/importer"
  : > "$T/bin/python"
fi
exit 0
""")


def _run(tmp_path: Path, python: Path, uv: Path | None):
    home = tmp_path / "home"
    home.mkdir(exist_ok=True)
    env = {"PATH": "/usr/bin:/bin", "HOME": str(home), "PYTHON": str(python),
           "UV": str(uv) if uv else str(tmp_path / "no-uv-here")}
    r = subprocess.run(["sh", str(INSTALL)], env=env, capture_output=True, text=True)
    log = (tmp_path / "calls.log").read_text() if (tmp_path / "calls.log").exists() else ""
    return r, log, home / ".local" / "share" / "ai-platform-importer"


def test_without_venv_and_uv_explains_how_to_install(tmp_path):
    r, log, target = _run(tmp_path, _python(tmp_path, has_venv=False), None)
    assert r.returncode == 1
    assert "沒有 venv 模組" in r.stderr
    assert "sudo apt install python3-venv" in r.stderr
    assert "python3.12-venv" in r.stderr
    assert "-m venv" not in log           # 不再試著建立，也不留下半成品
    assert not target.exists()


def test_without_venv_uses_uv_when_available(tmp_path):
    r, log, target = _run(tmp_path, _python(tmp_path, has_venv=False), _uv(tmp_path))
    assert r.returncode == 0, r.stderr
    assert "改用 uv" in r.stdout and "安裝完成" in r.stdout and "importer 0.1.0" in r.stdout
    assert f"uv venv -q --allow-existing --python {tmp_path / 'python3'} {target}" in log
    assert f"uv pip install -q --python {target}/bin/python --no-index --find-links" in log
    assert "-m venv" not in log
    assert (tmp_path / "home" / ".local" / "bin" / "importer").is_symlink()


def test_with_venv_uses_python_venv(tmp_path):
    r, log, target = _run(tmp_path, _python(tmp_path, has_venv=True), _uv(tmp_path))
    assert r.returncode == 0, r.stderr
    assert f"python -m venv {target}" in log
    assert "venv-python -m pip install -q --no-index --find-links" in log
    assert "uv " not in log               # 有 venv 時照舊用 python，不用 uv
    assert "importer 0.1.0" in r.stdout


def test_old_python_is_rejected(tmp_path):
    r, log, _ = _run(tmp_path, _python(tmp_path, has_venv=True, version="3.10"), None)
    assert r.returncode == 1
    assert "需要 Python 3.12 以上，目前是 3.10" in r.stderr


def test_missing_python_is_explained(tmp_path):
    r, _, _ = _run(tmp_path, tmp_path / "no-python", None)
    assert r.returncode == 1
    assert "找不到" in r.stderr and "sudo apt install python3 python3-venv" in r.stderr


@pytest.mark.skipif(shutil.which("uv") is None, reason="需要 uv")
def test_real_install_with_uv_when_no_venv(tmp_path):
    """真的安裝一次：用 package.py 打包的 wheel，透過 uv（模擬沒有 python3-venv 的 Ubuntu）。"""
    import package
    name, data = package.build_wheel(package.project())
    wheels = tmp_path / "pkg" / "wheels"
    wheels.mkdir(parents=True)
    (wheels / name).write_bytes(data)
    shutil.copy(INSTALL, tmp_path / "pkg" / "install.sh")
    # 只擋掉 ensurepip 檢查，其餘交給真正的 python
    py = _stub(tmp_path / "py", f"""
case "$*" in *"import venv, ensurepip"*) exit 1 ;; esac
exec {sys.executable} "$@"
""")
    # httpx 等相依套件不在 wheels 裡：只裝 importer 本身（--no-deps 由下面的假 uv 包一層加上）
    real_uv = shutil.which("uv")
    uv = _stub(tmp_path / "uvwrap", f"""
if [ "$1" = pip ]; then shift; exec {real_uv} pip "$@" --no-deps; fi
exec {real_uv} "$@"
""")
    home = tmp_path / "home"
    home.mkdir()
    env = {**os.environ, "HOME": str(home), "PYTHON": str(py), "UV": str(uv), "UV_OFFLINE": "1"}
    r = subprocess.run(["sh", str(tmp_path / "pkg" / "install.sh")], env=env, capture_output=True, text=True)
    target = home / ".local" / "share" / "ai-platform-importer"
    assert "改用 uv" in r.stdout, r.stderr
    assert (target / "bin" / "importer").is_file(), r.stderr
    assert (home / ".local" / "bin" / "importer").is_symlink()
