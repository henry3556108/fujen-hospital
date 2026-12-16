# shellcheck shell=bash
# 客戶安裝包：真實 GPU 模式（由 ai-platform.sh source；用到它的 PKG、LOCAL、KIND_DIR、STATE_DIR、say、die、compose）。
#
# 偵測到 NVIDIA 顯示卡、驅動與 Docker 的 nvidia runtime 都就緒 → 真實 GPU 模式：
#   kind 的 GPU 節點接上真卡（deploy/kind/gpu-node-native.sh）、自動影像標注改用 MONAI Label、LLM 改用 Ollama、
#   GPU 訓練映像在安裝時建置；大型映像與模型都從網路平行下載，不放在安裝包裡。
# 否則 → 示範模式（模擬 GPU、示範用自動標注與 LLM），畫面會明確標示。
# AI_PLATFORM_GPU=off 可強制示範模式。
#
# 定版（2026-12-16 在 RTX PRO 6000 Blackwell、Ubuntu 24.04、kernel 7.0、Secure Boot 開啟的主機上實測）：
#   驅動：Ubuntu 官方已簽章的 595-server-open 模組（linux-modules-nvidia-595-server-open-<kernel>）——
#         Secure Boot 直接接受，不需要 MOK 密碼；不走 DKMS 現場編譯
#   NVIDIA Container Toolkit 1.20.2-1；驅動與 Toolkit 安裝後 apt-mark hold，不隨系統更新改版
GPU_DRIVER_SERIES=595-server-open
GPU_DRIVER_VERSION=595.91.07-0ubuntu0.24.04.1
GPU_TOOLKIT_VERSION=1.20.2-1
GPU_TOOLKIT_PACKAGES="nvidia-container-toolkit nvidia-container-toolkit-base libnvidia-container1 libnvidia-container-tools"
GPU_NODE=ai-platform-gpu
GPU_TRAINER_IMAGE=platform-trainer-gpu:release
GPU_MONAI_IMAGE=platform-monailabel:dev
GPU_MIN_FREE_GB=150          # GPU 訓練映像約 40 GB，建置時在 Docker、載入後在 kind 節點各一份
GPU_SINGLE_CARD_MIN_MIB=80000  # 單卡預設配置（獨佔 24 GB × 2＋共享含常駐 24 GB）至少要的 VRAM

gpu_present() {  # 有 NVIDIA 顯示卡（不論驅動）
  lspci -nn 2>/dev/null | grep -iE '(VGA|3D|Display)[^:]*: .*\[10de:[0-9a-f]{4}\]' >/dev/null
}

gpu_driver_ok() { command -v nvidia-smi >/dev/null && nvidia-smi -L >/dev/null 2>&1; }

gpu_ready() {
  gpu_driver_ok && docker info --format '{{json .Runtimes}}' 2>/dev/null | grep -q '"nvidia"'
}

gpu_mode() {  # real | demo
  [ "${AI_PLATFORM_GPU:-}" = off ] && { echo demo; return; }
  if gpu_ready; then echo real; else echo demo; fi
}

# ---------------------------------------------------------------- 主機準備（root；安裝.sh 的 sudo 步驟）
gpu_prepare_host() {
  gpu_present || { echo "  沒有偵測到 NVIDIA 顯示卡：使用示範模式（模擬 GPU）"; return 0; }
  local reboot=0
  if ! gpu_driver_ok; then
    say "安裝 NVIDIA 驅動（$GPU_DRIVER_SERIES，Ubuntu 官方已簽章模組）"
    local kmod="linux-modules-nvidia-$GPU_DRIVER_SERIES-$(uname -r)" meta
    apt-get update -q
    apt-cache show "$kmod" >/dev/null 2>&1 || die "Ubuntu 沒有提供目前核心 $(uname -r) 的已簽章 NVIDIA 模組（$kmod）。
   請先把系統更新到 Ubuntu 支援的核心（sudo apt full-upgrade 後重開機），再執行一次安裝。
   不建議改用 DKMS 現場編譯：Secure Boot 開啟時需要在主機前輸入 MOK 密碼。"
    if dpkg -s linux-image-generic-hwe-24.04 >/dev/null 2>&1; then meta="linux-modules-nvidia-$GPU_DRIVER_SERIES-generic-hwe-24.04"
    else meta="linux-modules-nvidia-$GPU_DRIVER_SERIES-generic"; fi
    local drv="nvidia-driver-$GPU_DRIVER_SERIES"
    if apt-cache madison "$drv" | grep -q " $GPU_DRIVER_VERSION "; then drv="$drv=$GPU_DRIVER_VERSION"
    else echo "  注意：Ubuntu 已不提供定版 $GPU_DRIVER_VERSION，改裝同系列（$GPU_DRIVER_SERIES）目前的版本"; fi
    DEBIAN_FRONTEND=noninteractive apt-get install -y "$drv" "$kmod" "$meta"
    apt-mark hold "nvidia-driver-$GPU_DRIVER_SERIES" >/dev/null
    reboot=1
  fi
  if [ "$(dpkg-query -W -f='${Version}' nvidia-container-toolkit 2>/dev/null)" != "$GPU_TOOLKIT_VERSION" ]; then
    say "安裝 NVIDIA Container Toolkit $GPU_TOOLKIT_VERSION"
    curl -fsSL https://nvidia.github.io/libnvidia-container/gpgkey \
      | gpg --dearmor --yes -o /usr/share/keyrings/nvidia-container-toolkit-keyring.gpg
    curl -fsSL https://nvidia.github.io/libnvidia-container/stable/deb/nvidia-container-toolkit.list \
      | sed 's#deb https://#deb [signed-by=/usr/share/keyrings/nvidia-container-toolkit-keyring.gpg] https://#g' \
      > /etc/apt/sources.list.d/nvidia-container-toolkit.list
    apt-get update -q
    apt-mark unhold $GPU_TOOLKIT_PACKAGES >/dev/null 2>&1 || true
    DEBIAN_FRONTEND=noninteractive apt-get install -y --allow-downgrades --allow-change-held-packages \
      $(for p in $GPU_TOOLKIT_PACKAGES; do printf '%s=%s ' "$p" "$GPU_TOOLKIT_VERSION"; done)
    apt-mark hold $GPU_TOOLKIT_PACKAGES >/dev/null
  fi
  if ! docker info --format '{{json .Runtimes}}' 2>/dev/null | grep -q '"nvidia"'; then
    say "Docker 登錄 nvidia runtime（不改預設 runtime）"
    nvidia-ctk runtime configure --runtime=docker >/dev/null
    systemctl restart docker
  fi
  if [ "$reboot" = 1 ]; then
    mkdir -p "$STATE_DIR"; touch "$STATE_DIR/needs-reboot"; chown -R "${SUDO_USER:-root}" "$STATE_DIR" 2>/dev/null || true
    cat <<'EOF'

####################################################################
##  NVIDIA 驅動已安裝，需要重新開機才會生效。
##  請重新開機，開機後再點兩下「安裝.sh」繼續安裝。
##  （使用 Ubuntu 官方已簽章的驅動，Secure Boot 開著也不需要輸入 MOK 密碼）
####################################################################
EOF
  fi
}

# ---------------------------------------------------------------- 安裝／啟動時的檢查
# 有 NVIDIA 卡卻還沒就緒：停下來（除非 AI_PLATFORM_GPU=off），避免在有 GPU 的機器上默默裝成示範版
gpu_check_or_die() {
  [ "${AI_PLATFORM_GPU:-}" = off ] && return 0
  if [ -f "$STATE_DIR/needs-reboot" ]; then
    if gpu_driver_ok; then rm -f "$STATE_DIR/needs-reboot"
    else die "NVIDIA 驅動已安裝但還沒重新開機：請重新開機後再點兩下「安裝.sh」。"; fi
  fi
  gpu_present || return 0
  gpu_ready && return 0
  die "偵測到 NVIDIA 顯示卡，但 GPU 環境還沒設定好（$(gpu_driver_ok && echo 'Docker 沒有 nvidia runtime' || echo '沒有 NVIDIA 驅動')）。
   請點兩下「安裝.sh」（或執行 ./ai-platform.sh prepare），它會安裝定版的驅動與 NVIDIA Container Toolkit。
   若要先用示範模式（模擬 GPU）：AI_PLATFORM_GPU=off ./ai-platform.sh install"
}

gpu_banner() {  # status 結尾顯示目前模式
  if [ "$(gpu_mode)" = real ]; then
    echo "GPU 模式：真實 GPU（$(nvidia-smi --query-gpu=name --format=csv,noheader | sort | uniq -c | sed 's/^ *//' | paste -sd'、')）；自動影像標注 MONAI Label、LLM Ollama"
  else
    echo "GPU 模式：示範版——GPU 是模擬的，自動影像標注與 LLM 是示範服務，結果不是真的。"
    gpu_present && echo "  這台有 NVIDIA 顯示卡：點兩下「安裝.sh」設定 GPU 環境後即改為真實 GPU 模式。"
  fi
  return 0
}

# ---------------------------------------------------------------- 真實 GPU 模式：設定、下載、叢集
env_put() {  # env_put KEY VALUE（deploy/local/.env）
  local f="$LOCAL/.env"
  touch "$f"; sed -i "/^$1=/d" "$f"; printf '%s=%s\n' "$1" "$2" >> "$f"
}

gpu_configure_env() {
  local cards resident cf
  cards=$(nvidia-smi --query-gpu=index,uuid,memory.total --format=csv,noheader,nounits \
          | awk -F', *' -v n="$GPU_NODE" '{printf "%s%s:%s:%s@%s", (NR>1?",":""), $1, $2, $3, n}')
  resident=$(nvidia-smi --query-gpu=index --format=csv,noheader | sort -n | head -1)
  env_put GPU_CARDS "$cards"
  env_put RESIDENT_GPU_INDEX "$resident"
  cf=$(grep -E '^COMPOSE_FILE=' "$LOCAL/.env" | cut -d= -f2-)
  for f in compose.ollama.yaml compose.monai.yaml compose.gpu.yaml; do
    case ":$cf:" in *":$f:"*) ;; *) cf="$cf:$f" ;; esac
  done
  env_put COMPOSE_FILE "$cf"
  echo "  GPU：$(nvidia-smi -L | wc -l) 張（GPU_CARDS=$cards）；常駐服務（Ollama、MONAI Label）放在 GPU $resident"
  if [ "$(nvidia-smi -L | wc -l)" = 1 ] && [ "$(nvidia-smi --query-gpu=memory.total --format=csv,noheader,nounits | head -1)" -lt "$GPU_SINGLE_CARD_MIN_MIB" ]; then
    echo "  注意：只有 1 張卡且 VRAM 小於 80 GB，預設的區塊配置（獨佔 24 GB × 2＋共享）放不下；"
    echo "        安裝後請到管理後台「GPU 容量與區塊」調整區塊大小。"
  fi
}

gpu_backup_once() {  # 第一次從示範模式切換到真實 GPU 時備份資料庫（升級客戶的既有機器）
  local mark="$STATE_DIR/gpu-switch-backup" out
  [ -f "$mark" ] && return 0
  compose ps --status running --services 2>/dev/null | grep -qx postgres || return 0
  out="$STATE_DIR/backup-before-gpu-$(date +%Y%m%d-%H%M).sql.gz"
  say "切換到真實 GPU 前備份資料庫：$out"
  compose exec -T postgres pg_dumpall -U platform | gzip > "$out" || die "資料庫備份失敗，已停止切換（平台維持原狀）"
  touch "$mark"
}

# 平行下載與建置（可重複執行：已有的略過）。$1=wait-services：只等 Ollama、MONAI 完成就回傳（GPU 訓練映像在背景繼續）
GPU_DL_DIR() { echo "$STATE_DIR/downloads"; }
gpu_downloads_start() {
  local d; d=$(GPU_DL_DIR); mkdir -p "$d"; rm -f "$d"/*.status
  local ollama_image; ollama_image=$(awk '/^  ollama:/{f=1} f&&/image:/{print $2; exit}' "$LOCAL/compose.ollama.yaml")
  say "平行下載與建置（大型映像與模型都從網路下載；紀錄在 $d）"
  _bg() {  # _bg 名稱 指令…
    local name=$1; shift
    ( if "$@" > "$d/$name.log" 2>&1; then echo ok > "$d/$name.status"; else echo fail > "$d/$name.status"; fi ) &
    echo "  開始：$name"
  }
  if docker image inspect "$ollama_image" >/dev/null 2>&1; then echo ok > "$d/ollama.status"
  else _bg ollama docker pull "$ollama_image"; fi
  if docker image inspect "$GPU_MONAI_IMAGE" >/dev/null 2>&1; then echo ok > "$d/monai.status"
  else _bg monai docker build -t "$GPU_MONAI_IMAGE" -f "$PKG/gpu/monailabel/Dockerfile.monailabel" "$PKG/gpu/monailabel"; fi
  if gpu_trainer_in_node || docker image inspect "$GPU_TRAINER_IMAGE" >/dev/null 2>&1; then echo ok > "$d/trainer-gpu.status"
  else _bg trainer-gpu docker build -t "$GPU_TRAINER_IMAGE" -f "$PKG/gpu/trainer/Dockerfile.trainer-gpu" "$PKG/gpu/trainer"; fi
}

gpu_wait() {  # gpu_wait 名稱…：等這些下載完成；失敗就回傳 1
  local d; d=$(GPU_DL_DIR); local n rc=0
  for n in "$@"; do
    printf '  等待 %s' "$n"
    while [ ! -f "$d/$n.status" ]; do printf '.'; sleep 10; done
    if [ "$(cat "$d/$n.status")" = ok ]; then echo " 完成"
    else echo " 失敗"; echo "  ---- $d/$n.log（最後 15 行）"; tail -n 15 "$d/$n.log" | sed 's/^/  /'; rc=1; fi
  done
  return $rc
}

gpu_complete() {  # 示範模式，或真實 GPU 模式的模型與 GPU 訓練映像都已就緒（否則 start 要再做一次）
  [ "$(gpu_mode)" = demo ] && return 0
  [ -f "$STATE_DIR/models-done" ] && gpu_trainer_in_node
}

gpu_trainer_in_node() {
  docker exec "$GPU_NODE" crictl images 2>/dev/null | grep -q 'platform-trainer-gpu'
}

gpu_load_trainer_to_node() {
  gpu_trainer_in_node && return 0
  say "GPU 訓練映像載入 GPU 節點（約 40 GB，約 5～10 分鐘）"
  # 節點剛重啟時 Kubernetes 可能已回報 Ready，但節點內的 containerd 還沒起來
  local _i; for _i in $(seq 1 60); do docker exec "$GPU_NODE" test -S /run/containerd/containerd.sock && break; sleep 2; done
  docker save "$GPU_TRAINER_IMAGE" | docker exec -i "$GPU_NODE" ctr -n k8s.io images import --snapshotter=overlayfs - >/dev/null || return 1
  # 載入後刪掉 Docker 那一份，省下約 40 GB（之後節點重建才需要重新下載）
  docker image rm "$GPU_TRAINER_IMAGE" >/dev/null 2>&1 || true
}

gpu_cluster_up() {  # kind_up 之後：拿掉模擬 GPU 節點、加入真 GPU 節點
  local n
  for n in ai-platform-worker3 ai-platform-worker4; do
    if docker ps -a --format '{{.Names}}' | grep -qx "$n" \
       && [ "$(kubectl --context kind-ai-platform get node "$n" -o jsonpath='{.metadata.labels.platform/gpu-source}' 2>/dev/null)" != device-plugin ]; then
      echo "  移除模擬 GPU 節點 $n"
      (cd "$KIND_DIR" && ./remove-node.sh "$n" >/dev/null)
    fi
  done
  (cd "$KIND_DIR" && ./gpu-node-native.sh)
}

gpu_models() {  # LLM 模型（Hugging Face 公開模型，不需要 token），背景執行
  local d; d=$(GPU_DL_DIR)
  ( if compose exec -T api /app/.venv/bin/python -m app.llm.model_setup /opt/llm-models.json > "$d/models.log" 2>&1
    then echo ok > "$d/models.status"; else echo fail > "$d/models.status"; fi ) &
  echo "  開始：models（LLM 模型下載與載入）"
}

gpu_failed_banner() {
  printf '\n!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!\n' >&2
  printf '!! GPU 環境有步驟沒有完成（見上面的失敗項目與紀錄檔 %s）。\n' "$(GPU_DL_DIR)" >&2
  printf '!! 網路恢復或處理後，再點兩下「安裝.sh」（或 ./ai-platform.sh start）會從中斷處繼續。\n' >&2
  printf '!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!\n' >&2
}
