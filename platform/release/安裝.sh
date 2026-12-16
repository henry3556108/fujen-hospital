#!/usr/bin/env bash
# 點兩下安裝 AI 平台（客戶安裝包根目錄）。在檔案管理員點兩下時若詢問，選「執行」；
# 若直接開成文字檔，請右鍵 →「以程式執行」（Run as a Program）。
# 會開一個終端機視窗依序做：
#   1. 沒有 Docker → 安裝 Docker（會要求輸入這台電腦的登入密碼，sudo）
#   2. 載入映像、建立叢集、啟動服務、建立示範帳號（第一次約 20～40 分鐘，需要網路）
#   3. 在桌面建立「AI 平台入口」圖示，最後用瀏覽器開網址總覽頁
# 已安裝過再點一次：只會啟動服務（或升級到這一版），資料保留。
set -uo pipefail
HERE=$(cd "$(dirname "$(readlink -f "$0")")" && pwd)
AP="$HERE/ai-platform.sh"
SELF="$HERE/$(basename "$(readlink -f "$0")")"

run_install() {
  chmod +x "$AP" "$HERE/開啟平台.sh" 2>/dev/null || true
  echo "== AI 平台安裝（請不要關閉這個視窗）"
  if ! command -v docker >/dev/null 2>&1; then
    echo "== 第 1 步：安裝 Docker（請輸入這台電腦的登入密碼）"
    "$AP" install-docker || { echo; echo "!! Docker 安裝失敗，請把上面的訊息截圖給平台管理者。"; read -r -p "按 Enter 關閉視窗" _; exit 1; }
  fi
  echo "== 第 2 步：安裝平台（約 20～40 分鐘）"
  if "$AP" install; then
    "$HERE/deploy/local/platform-host.sh" open >/dev/null 2>&1 || true
    echo
    echo "== 安裝完成。之後請點桌面的「AI 平台入口」開啟平台。"
    read -r -p "按 Enter 關閉視窗" _ || true
  else
    echo
    echo "!! 安裝失敗：請把上面的訊息截圖給平台管理者（或執行 ./ai-platform.sh status 查看）。"
    read -r -p "按 Enter 關閉視窗" _ || true
    exit 1
  fi
}

if [ "${1:-}" = --in-terminal ] || [ -t 1 ]; then run_install; exit $?; fi
for t in gnome-terminal ptyxis x-terminal-emulator xterm; do
  command -v $t >/dev/null || continue
  case $t in
    gnome-terminal) exec gnome-terminal --title="AI 平台安裝" -- "$SELF" --in-terminal ;;
    ptyxis) exec ptyxis --new-window -- "$SELF" --in-terminal ;;
    *) exec $t -e "$SELF" --in-terminal ;;
  esac
done
command -v zenity >/dev/null && zenity --error --text "找不到終端機程式：請開終端機，在安裝包目錄執行 ./安裝.sh" 2>/dev/null
exit 1
