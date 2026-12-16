#!/usr/bin/env bash
# 點兩下開啟 AI 平台（客戶安裝包根目錄；桌面圖示「AI 平台入口」也是執行這支）：
#   平台已在執行 → 直接用瀏覽器開網址總覽頁 https://<IP>:9443/services.html
#   平台沒在執行 → 開一個終端機視窗執行 ./ai-platform.sh start 顯示進度，完成後再開網址總覽頁
# 在檔案管理員點兩下時若詢問，選「執行」（或右鍵「以程式執行」）。
set -uo pipefail
HERE=$(cd "$(dirname "$(readlink -f "$0")")" && pwd)
AP="$HERE/ai-platform.sh"
SELF="$HERE/$(basename "$(readlink -f "$0")")"

open_overview() {  # 先讓這台主機的瀏覽器信任平台根憑證（已信任就略過），再開網址總覽頁
  "$HERE/deploy/local/platform-host.sh" trust >/dev/null 2>&1 || true
  "$HERE/deploy/local/platform-host.sh" open
}

start_and_open() {  # 在終端機裡執行
  echo "== AI 平台沒有在執行，現在啟動（約 3～10 分鐘，請不要關閉這個視窗）"
  if "$AP" start; then
    open_overview
    echo
    echo "== 已用瀏覽器開啟網址總覽頁。這個視窗 15 秒後自動關閉。"
    read -r -t 15 _ || true
  else
    echo
    echo "!! 啟動失敗：請把上面的訊息截圖給平台管理者（或執行 ./ai-platform.sh status 查看）。"
    read -r -p "按 Enter 關閉視窗" _ || true
    exit 1
  fi
}

if [ "${1:-}" = --in-terminal ]; then start_and_open; exit $?; fi

if "$AP" is-running >/dev/null 2>&1; then open_overview; exit 0; fi

# 已經在終端機裡（例如直接執行 ./開啟平台.sh）：就在這裡顯示進度
if [ -t 1 ]; then start_and_open; exit $?; fi

# 從桌面點兩下：開終端機視窗顯示進度
if command -v gnome-terminal >/dev/null; then exec gnome-terminal --title="AI 平台啟動中" -- "$SELF" --in-terminal; fi
if command -v ptyxis >/dev/null; then exec ptyxis --new-window -- "$SELF" --in-terminal; fi
if command -v x-terminal-emulator >/dev/null; then exec x-terminal-emulator -e "$SELF" --in-terminal; fi
if command -v xterm >/dev/null; then exec xterm -T "AI 平台啟動中" -e "$SELF" --in-terminal; fi

# 沒有終端機程式：用 zenity 顯示進度（install-docker 已安裝 zenity）
if command -v zenity >/dev/null; then
  log=$(mktemp)
  if "$AP" start >"$log" 2>&1; then
    open_overview
  else
    zenity --error --width 560 --title "AI 平台" --text "啟動失敗：\n$(tail -n 8 "$log")" 2>/dev/null
    exit 1
  fi &
  pid=$!
  ( while kill -0 "$pid" 2>/dev/null; do echo "# $(tail -n 1 "$log" 2>/dev/null)"; sleep 2; done ) \
    | zenity --progress --pulsate --auto-close --no-cancel --width 520 --title "AI 平台" --text "啟動中（約 3～10 分鐘）…" 2>/dev/null
  wait "$pid"
  exit $?
fi
"$AP" start && open_overview
