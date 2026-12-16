#!/usr/bin/env bash
# 點兩下安裝 AI 平台（客戶安裝包根目錄）。在檔案管理員點兩下時若詢問，選「執行」；
# 若直接開成文字檔，請右鍵 →「以程式執行」（Run as a Program）。
# 會開一個終端機視窗依序做：
#   1. 準備主機（需要這台電腦的登入密碼，sudo）：沒有 Docker 就安裝；有 NVIDIA 顯示卡就安裝定版的驅動與 NVIDIA Container Toolkit
#      ——裝了驅動要重新開機，開機後再點兩下這個檔案就會接著裝
#   2. 載入映像、建立叢集、啟動服務、建立示範帳號；有 GPU 時同時從網路平行下載 GPU 服務的映像與模型
#   3. 在桌面建立「AI 平台入口」圖示，最後用瀏覽器開網址總覽頁
# 已安裝過再點一次：只會啟動服務（或升級到這一版、補做沒完成的步驟），資料保留。
set -uo pipefail
HERE=$(cd "$(dirname "$(readlink -f "$0")")" && pwd)
AP="$HERE/ai-platform.sh"
SELF="$HERE/$(basename "$(readlink -f "$0")")"
STATE_DIR="$HOME/.local/state/ai-platform"
say() { printf '\n== %s\n' "$*"; }
die() { printf '\n!! %s\n' "$*" >&2; exit 1; }
# shellcheck source=gpu/gpu.sh
. "$HERE/lib/gpu.sh"

fail() { echo; echo "!! $1"; read -r -p "按 Enter 關閉視窗" _ || true; exit 1; }

run_install() {
  chmod +x "$AP" "$HERE/開啟平台.sh" 2>/dev/null || true
  echo "== AI 平台安裝（請不要關閉這個視窗）"
  if [ -f "$STATE_DIR/needs-reboot" ] && ! gpu_driver_ok; then
    fail "NVIDIA 驅動已安裝，但這台電腦還沒重新開機。請重新開機後再點兩下「安裝.sh」。"
  fi
  if ! command -v docker >/dev/null 2>&1 || ! command -v certutil >/dev/null 2>&1 \
     || { [ "${AI_PLATFORM_GPU:-}" != off ] && gpu_present && ! gpu_ready; }; then
    echo "== 第 1 步：準備主機（Docker、憑證工具$(gpu_present && echo '、NVIDIA 驅動與 Container Toolkit')；請輸入這台電腦的登入密碼）"
    "$AP" prepare || fail "主機準備失敗，請把上面的訊息截圖給平台管理者。"
    if [ -f "$STATE_DIR/needs-reboot" ]; then
      echo
      echo "== 請現在重新開機。開機後再點兩下「安裝.sh」，會從這裡接著安裝。"
      read -r -p "按 Enter 關閉視窗" _ || true
      exit 0
    fi
  fi
  echo "== 第 2 步：安裝平台（約 20～40 分鐘；有 GPU 時另需下載約 25 GB）"
  if "$AP" install; then
    "$HERE/deploy/local/platform-host.sh" open >/dev/null 2>&1 || true
    echo
    echo "== 安裝完成。之後請點桌面的「AI 平台入口」開啟平台。"
    read -r -p "按 Enter 關閉視窗" _ || true
  else
    fail "安裝沒有完成：請把上面的訊息截圖給平台管理者。處理後再點兩下「安裝.sh」會從中斷處繼續。"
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
