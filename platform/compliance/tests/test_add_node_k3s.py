"""add-node-k3s.sh join：--token-file 一律以絕對路徑寫入 k3s 設定檔（相對路徑 systemd 讀不到）。只跑 dry-run，不動主機。"""
import subprocess
from pathlib import Path

SCRIPT = Path(__file__).resolve().parents[2] / "deploy" / "k8s" / "add-node-k3s.sh"


def _join(cwd: Path, token_file: str):
    return subprocess.run(
        ["bash", str(SCRIPT), "join", "--server", "https://192.0.2.1:6443", "--token-file", token_file,
         "--pool", "cpu-web", "--node-name", "test-node"],
        cwd=cwd, capture_output=True, text=True,
    )


def test_relative_token_file_written_as_absolute(tmp_path):
    (tmp_path / "sub").mkdir()
    token = tmp_path / "sub" / "node-token"
    token.write_text("dummy\n")
    r = _join(tmp_path, "sub/node-token")
    assert r.returncode == 0, r.stderr
    expected = str(token.resolve())
    assert f"token-file: {expected}\n" in r.stdout
    assert "token-file: sub/node-token" not in r.stdout
    assert "dummy" not in r.stdout  # 不印 token 內容


def test_bare_filename_token_file(tmp_path):
    (tmp_path / "node-token").write_text("dummy\n")
    r = _join(tmp_path, "node-token")
    assert r.returncode == 0, r.stderr
    assert f"token-file: {(tmp_path / 'node-token').resolve()}\n" in r.stdout


def test_absolute_token_file_unchanged(tmp_path):
    token = tmp_path / "node-token"
    token.write_text("dummy\n")
    r = _join(Path("/"), str(token.resolve()))
    assert r.returncode == 0, r.stderr
    assert f"token-file: {token.resolve()}\n" in r.stdout


def test_missing_token_file_errors(tmp_path):
    r = _join(tmp_path, "no-such-token")
    assert r.returncode != 0
    assert "找不到 --token-file" in r.stderr
    assert "token-file:" not in r.stdout
