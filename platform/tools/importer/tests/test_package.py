"""package.py：打包成可離線安裝的 zip；版本號一致；wheel 可安裝成 importer 指令。"""
import hashlib
import json
import subprocess
import sys
import tomllib
import zipfile
from pathlib import Path

import pytest

import package
from importer import __version__

ROOT = Path(__file__).resolve().parents[1]


def test_version_matches_pyproject():
    assert tomllib.loads((ROOT / "pyproject.toml").read_text())["project"]["version"] == __version__


def _fake_dep(folder: Path, name="dep-1.0-py3-none-any.whl") -> Path:
    folder.mkdir(parents=True, exist_ok=True)
    with zipfile.ZipFile(folder / name, "w") as zf:
        zf.writestr("dep/__init__.py", "")
    return folder


def test_build_zip_manifest_and_readme(tmp_path):
    wheels = _fake_dep(tmp_path / "wheels")
    manifest = package.build(wheels, tmp_path / "out")
    out = tmp_path / "out"
    data = (out / manifest["filename"]).read_bytes()
    assert manifest == {"version": __version__, "filename": f"ai-platform-importer-{__version__}.zip",
                        "size": len(data), "sha256": hashlib.sha256(data).hexdigest()}
    assert json.loads((out / "importer.json").read_text()) == manifest
    assert (out / "README.md").read_bytes() == (ROOT / "README.md").read_bytes()
    top = f"ai-platform-importer-{__version__}"
    with zipfile.ZipFile(out / manifest["filename"]) as zf:
        names = set(zf.namelist())
        assert {f"{top}/README.md", f"{top}/install.bat", f"{top}/install.sh",
                f"{top}/wheels/importer-{__version__}-py3-none-any.whl",
                f"{top}/wheels/dep-1.0-py3-none-any.whl"} == names
        assert (zf.getinfo(f"{top}/install.sh").external_attr >> 16) & 0o111
        assert b"\r\n" in zf.read(f"{top}/install.bat")     # Windows 批次檔用 CRLF
    # 同樣原始碼打出同樣的檔案
    assert package.build(wheels, tmp_path / "again")["sha256"] == manifest["sha256"]


def test_refuses_platform_specific_or_missing_wheels(tmp_path):
    with pytest.raises(SystemExit):
        package.build(tmp_path / "none", tmp_path / "out")
    wheels = _fake_dep(tmp_path / "w", "native-1.0-cp312-cp312-win_amd64.whl")
    with pytest.raises(SystemExit, match="純 Python"):
        package.build(wheels, tmp_path / "out")


def test_wheel_metadata_and_entry_point():
    name, data = package.build_wheel(package.project())
    assert name == f"importer-{__version__}-py3-none-any.whl"
    import io
    with zipfile.ZipFile(io.BytesIO(data)) as zf:
        dist = f"importer-{__version__}.dist-info"
        meta = zf.read(f"{dist}/METADATA").decode()
        assert f"Version: {__version__}" in meta and "Requires-Dist: httpx" in meta
        assert "importer = importer.cli:entry" in zf.read(f"{dist}/entry_points.txt").decode()
        assert {"importer/__init__.py", "importer/cli.py", "importer/__main__.py"} <= set(zf.namelist())
        record = zf.read(f"{dist}/RECORD").decode()
        assert all(n in record for n in zf.namelist())


def test_wheel_installs_importer_command(tmp_path):
    """pip 能安裝這個 wheel，並建立 importer 指令。"""
    name, data = package.build_wheel(package.project())
    (tmp_path / name).write_bytes(data)
    target = tmp_path / "site"
    r = subprocess.run([sys.executable, "-m", "pip", "install", "-q", "--no-deps", "--no-index",
                        "--target", str(target), str(tmp_path / name)], capture_output=True, text=True)
    if r.returncode != 0 and "No module named pip" in r.stderr:
        pytest.skip("這個 Python 沒有 pip")
    assert r.returncode == 0, r.stderr
    assert (target / "importer" / "cli.py").is_file()
    assert (target / "bin" / "importer").is_file() or (target / "Scripts" / "importer.exe").is_file()
