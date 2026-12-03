"""把批次匯入程式打包成院內電腦可離線安裝的 zip（只用 Python 標準函式庫，不需要建置後端）。

    python package.py --wheels <相依套件 wheel 資料夾> --out <輸出資料夾>

輸出：
- ai-platform-importer-<版本>.zip：README.md、install.bat（Windows）、install.sh（Linux）、
  wheels/（importer 本身的 wheel ＋ 相依套件的 wheel，全部 py3-none-any）
- README.md：同 zip 裡的說明（API 在網頁顯示用）
- importer.json：{version, filename, size, sha256}（API 的 /api/tools/importer 讀這個）

版本號取自 pyproject.toml（與 importer/__init__.py 的 __version__ 一致，tests/test_package.py 檢查）。
相依套件 wheel 由 API 映像建置階段依 uv.lock 下載（見 platform/api/Dockerfile）。
"""
from __future__ import annotations

import argparse
import base64
import hashlib
import io
import json
import sys
import tomllib
import zipfile
from pathlib import Path

HERE = Path(__file__).resolve().parent
EPOCH = (1980, 1, 1, 0, 0, 0)   # 固定時間戳：同樣的原始碼打出同樣的檔案


def project() -> dict:
    return tomllib.loads((HERE / "pyproject.toml").read_text(encoding="utf-8"))["project"]


def _entry(zf: zipfile.ZipFile, name: str, data: bytes, mode: int = 0o644) -> None:
    info = zipfile.ZipInfo(name, EPOCH)
    info.compress_type = zipfile.ZIP_DEFLATED
    info.external_attr = (0o100000 | mode) << 16
    zf.writestr(info, data)


def build_wheel(meta: dict) -> tuple[str, bytes]:
    name, version = meta["name"], meta["version"]
    dist_info = f"{name}-{version}.dist-info"
    files: list[tuple[str, bytes]] = []
    for path in sorted((HERE / name).glob("*.py")):
        files.append((f"{name}/{path.name}", path.read_bytes()))
    metadata = [f"Metadata-Version: 2.1", f"Name: {name}", f"Version: {version}",
                f"Summary: {meta.get('description', '')}", f"Requires-Python: {meta.get('requires-python', '')}"]
    metadata += [f"Requires-Dist: {dep}" for dep in meta.get("dependencies", [])]
    files.append((f"{dist_info}/METADATA", ("\n".join(metadata) + "\n").encode()))
    files.append((f"{dist_info}/WHEEL", b"Wheel-Version: 1.0\nGenerator: importer-package\n"
                                        b"Root-Is-Purelib: true\nTag: py3-none-any\n"))
    scripts = meta.get("scripts", {})
    if scripts:
        lines = ["[console_scripts]"] + [f"{k} = {v}" for k, v in sorted(scripts.items())]
        files.append((f"{dist_info}/entry_points.txt", ("\n".join(lines) + "\n").encode()))
    record = []
    for path, data in files:
        digest = base64.urlsafe_b64encode(hashlib.sha256(data).digest()).rstrip(b"=").decode()
        record.append(f"{path},sha256={digest},{len(data)}")
    record.append(f"{dist_info}/RECORD,,")
    files.append((f"{dist_info}/RECORD", ("\n".join(record) + "\n").encode()))
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as zf:
        for path, data in files:
            _entry(zf, path, data)
    return f"{name}-{version}-py3-none-any.whl", buf.getvalue()


def build(wheels: Path, out: Path) -> dict:
    meta = project()
    version = meta["version"]
    deps = sorted(p for p in wheels.glob("*.whl"))
    if not deps:
        raise SystemExit(f"{wheels} 裡沒有相依套件的 wheel")
    bad = [p.name for p in deps if not p.name.endswith("-none-any.whl")]
    if bad:
        raise SystemExit(f"相依套件必須是純 Python wheel（Windows／Linux 共用）：{', '.join(bad)}")
    wheel_name, wheel = build_wheel(meta)
    folder = f"ai-platform-importer-{version}"
    filename = f"{folder}.zip"
    readme = (HERE / "README.md").read_bytes()
    out.mkdir(parents=True, exist_ok=True)
    with zipfile.ZipFile(out / filename, "w") as zf:
        _entry(zf, f"{folder}/README.md", readme)
        _entry(zf, f"{folder}/install.bat", (HERE / "dist-files" / "install.bat").read_bytes())
        _entry(zf, f"{folder}/install.sh", (HERE / "dist-files" / "install.sh").read_bytes(), 0o755)
        _entry(zf, f"{folder}/wheels/{wheel_name}", wheel)
        for dep in deps:
            _entry(zf, f"{folder}/wheels/{dep.name}", dep.read_bytes())
    data = (out / filename).read_bytes()
    manifest = {"version": version, "filename": filename, "size": len(data),
                "sha256": hashlib.sha256(data).hexdigest()}
    (out / "README.md").write_bytes(readme)
    (out / "importer.json").write_text(json.dumps(manifest, ensure_ascii=False), encoding="utf-8")
    return manifest


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--wheels", type=Path, required=True, help="相依套件 wheel 所在資料夾")
    parser.add_argument("--out", type=Path, required=True, help="輸出資料夾")
    args = parser.parse_args(argv)
    print(json.dumps(build(args.wheels, args.out), ensure_ascii=False))
    return 0


if __name__ == "__main__":
    sys.exit(main())
