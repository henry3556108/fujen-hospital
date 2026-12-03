#!/bin/sh
# 批次匯入程式安裝（Linux）：建立 ~/.local/share/ai-platform-importer 虛擬環境，從 wheels 離線安裝。
# 需要 Python 3.12 以上與 venv 模組（Ubuntu／Debian 另需 python3-venv 套件）；沒有 venv 但有 uv 時改用 uv 建立。
set -e
HERE=$(cd "$(dirname "$0")" && pwd)
TARGET=${IMPORTER_HOME:-$HOME/.local/share/ai-platform-importer}
PY=${PYTHON:-python3}
UV=${UV:-uv}

fail() { echo "$*" >&2; exit 1; }

command -v "$PY" >/dev/null 2>&1 \
  || fail "找不到 $PY。請先安裝 Python 3.12 以上（Ubuntu：sudo apt install python3 python3-venv）"
"$PY" -c 'import sys; sys.exit(0 if sys.version_info >= (3, 12) else 1)' \
  || fail "需要 Python 3.12 以上，目前是 $("$PY" -c 'import sys; print("%d.%d" % sys.version_info[:2])')"

# python3 -m venv 需要 venv 與 ensurepip 模組；Ubuntu／Debian 的 python3 預設不含，要另裝 python3-venv。
if "$PY" -c 'import venv, ensurepip' >/dev/null 2>&1; then
  "$PY" -m venv "$TARGET" || fail "建立虛擬環境失敗（$TARGET）"
  "$TARGET/bin/python" -m pip install -q --no-index --find-links "$HERE/wheels" --upgrade importer
elif command -v "$UV" >/dev/null 2>&1; then
  echo "這台電腦的 Python 沒有 venv 模組，改用 uv 建立虛擬環境"
  "$UV" venv -q --allow-existing --python "$PY" "$TARGET" || fail "uv 建立虛擬環境失敗（$TARGET）"
  "$UV" pip install -q --python "$TARGET/bin/python" --no-index --find-links "$HERE/wheels" --upgrade importer
else
  VER=$("$PY" -c 'import sys; print("%d.%d" % sys.version_info[:2])')
  fail "這台電腦的 Python 沒有 venv 模組，無法建立虛擬環境。
請先安裝 python3-venv，再執行一次 sh install.sh：
  sudo apt install python3-venv
（Ubuntu／Debian；若仍出現這個訊息，改裝 sudo apt install python$VER-venv。
 已安裝 uv 的電腦會自動改用 uv，不必另裝。）"
fi

mkdir -p "$HOME/.local/bin"
ln -sf "$TARGET/bin/importer" "$HOME/.local/bin/importer"
echo "安裝完成：$HOME/.local/bin/importer"
"$TARGET/bin/importer" --version
