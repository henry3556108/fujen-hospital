#!/bin/sh
# 批次匯入程式安裝（Linux）：建立 ~/.local/share/ai-platform-importer 虛擬環境，從 wheels 離線安裝。
set -e
HERE=$(cd "$(dirname "$0")" && pwd)
TARGET=${IMPORTER_HOME:-$HOME/.local/share/ai-platform-importer}
PY=${PYTHON:-python3}
"$PY" -c 'import sys; sys.exit(0 if sys.version_info >= (3, 12) else "需要 Python 3.12 以上")'
"$PY" -m venv "$TARGET" || { echo "建立虛擬環境失敗；Ubuntu 請先 sudo apt install python3-venv" >&2; exit 1; }
"$TARGET/bin/pip" install -q --no-index --find-links "$HERE/wheels" --upgrade importer
mkdir -p "$HOME/.local/bin"
ln -sf "$TARGET/bin/importer" "$HOME/.local/bin/importer"
echo "安裝完成：$HOME/.local/bin/importer"
"$TARGET/bin/importer" --version
