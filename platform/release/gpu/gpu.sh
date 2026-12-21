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
#         Secure Boot 直接接受，不需要 MOK 密碼；不走 DKMS 現場編譯（已用 apt-get install -s 確認不會拉進 nvidia-dkms）
#         驅動程式與核心模組的版本必須一致，所以固定「系列」：安裝當下 Ubuntu 提供的 595-server-open 版本
#   NVIDIA Container Toolkit 1.20.2-1
#   定版：裝完後把驅動、NVIDIA 核心模組、核心本身（linux-*-generic[-hwe-24.04]）、Toolkit 全部 apt-mark hold，
#         系統更新不會改到任何一個；要更新核心或驅動時由管理者 unhold 後一起更新（安裝說明有寫）
GPU_DRIVER_SERIES=595-server-open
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
    DEBIAN_FRONTEND=noninteractive apt-get install -y "nvidia-driver-$GPU_DRIVER_SERIES" "$kmod" "$meta"
    gpu_hold_versions "$meta"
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

gpu_hold_versions() {  # $1 = NVIDIA 模組的 meta 套件
  local p pkgs="nvidia-driver-$GPU_DRIVER_SERIES $1 linux-modules-nvidia-$GPU_DRIVER_SERIES-$(uname -r)"
  for p in linux-generic linux-image-generic linux-headers-generic \
           linux-generic-hwe-24.04 linux-image-generic-hwe-24.04 linux-headers-generic-hwe-24.04; do
    dpkg -s "$p" >/dev/null 2>&1 && pkgs="$pkgs $p"
  done
  apt-mark hold $pkgs >/dev/null
  echo "  已鎖定版本（apt-mark hold）：$pkgs"
}

# ---------------------------------------------------------------- 安裝／啟動時的檢查
# 有 NVIDIA 卡卻還沒就緒：停下來（除非 AI_PLATFORM_GPU=off），避免在有 GPU 的機器上默默裝成示範版
gpu_check_or_die() {
  [ "${AI_PLATFORM_GPU:-}" = off ] && return 0
  if [ -f "$STATE_DIR/needs-reboot" ]; then
    if gpu_driver_ok; then rm -f "$STATE_DIR/needs-reboot"
    else die "$(gpu_reboot_msg)"; fi
  fi
  gpu_present || return 0
  gpu_ready && return 0
  die "偵測到 NVIDIA 顯示卡，但 GPU 環境還沒設定好（$(gpu_driver_ok && echo 'Docker 沒有 nvidia runtime' || echo '沒有 NVIDIA 驅動')）。
   請點兩下「安裝.sh」（或執行 ./ai-platform.sh prepare），它會安裝定版的驅動與 NVIDIA Container Toolkit。
   若要先用示範模式（模擬 GPU）：AI_PLATFORM_GPU=off ./ai-platform.sh install"
}

gpu_rebooted_since_mark() {  # 開機時間比「需要重開機」標記晚
  local boot mark
  boot=$(( $(date +%s) - $(cut -d. -f1 /proc/uptime) ))
  mark=$(stat -c %Y "$STATE_DIR/needs-reboot" 2>/dev/null || echo 0)
  [ "$boot" -gt "$mark" ]
}

gpu_reboot_msg() {
  if gpu_rebooted_since_mark; then
    echo "已經重新開機，但 NVIDIA 驅動沒有載入（nvidia-smi 失敗）。
   請執行 nvidia-smi、mokutil --sb-state、lsmod | grep nvidia，並把結果截圖給平台管理者。
   若要先用示範模式：AI_PLATFORM_GPU=off ./ai-platform.sh install"
  else
    echo "NVIDIA 驅動已安裝但還沒重新開機：請重新開機後再點兩下「安裝.sh」。"
  fi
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
  # LLM 模型暫存目錄（models.sh）：放在安裝包目錄以外，升級沿用；compose up 前先建立（否則 Docker 會以 root 建立）
  grep -q '^LLM_PRELOAD_HOST_DIR=' "$LOCAL/.env" || env_put LLM_PRELOAD_HOST_DIR "$STATE_DIR/llm-models"
  mkdir -p "$(models_dir)" && chmod 755 "$(models_dir)"
  echo "  GPU：$(nvidia-smi -L | wc -l) 張（GPU_CARDS=$cards）；常駐服務（Ollama、MONAI Label）放在 GPU $resident"
  if [ "$(nvidia-smi -L | wc -l)" = 1 ] && [ "$(nvidia-smi --query-gpu=memory.total --format=csv,noheader,nounits | head -1)" -lt "$GPU_SINGLE_CARD_MIN_MIB" ]; then
    echo "  注意：只有 1 張卡且 VRAM 小於 80 GB，預設的區塊配置（獨佔 24 GB × 2＋共享）放不下；"
    echo "        安裝後請到管理後台「GPU 容量與區塊」調整區塊大小。"
  fi
}

gpu_backup_once() {  # 第一次從示範模式切換到真實 GPU 時備份資料庫（升級客戶的既有機器）
  local mark="$STATE_DIR/gpu-switch-backup" out
  [ -f "$mark" ] && return 0
  docker volume ls --format '{{.Name}}' | grep -q '^ai-platform_' || { touch "$mark"; return 0; }  # 全新安裝：沒有資料
  out="$STATE_DIR/backup-before-gpu-$(date +%Y%m%d-%H%M).sql.gz"
  say "切換到真實 GPU 前備份資料庫：$out"
  compose up -d postgres >/dev/null 2>&1 || true
  local i; for i in $(seq 1 30); do compose exec -T postgres pg_isready -U platform >/dev/null 2>&1 && break; sleep 2; done
  compose exec -T postgres pg_dumpall -U platform | gzip > "$out"
  [ "${PIPESTATUS[0]}" = 0 ] && [ "$(gzip -dc "$out" | head -c 4096 | wc -c)" -gt 100 ] \
    || { rm -f "$out"; die "資料庫備份失敗，已停止切換（平台維持原狀）"; }
  echo "  備份完成（$(du -h "$out" | cut -f1)）"
  touch "$mark"
}

# 平行下載與建置（可重複執行：已有的略過）。$1=wait-services：只等 Ollama、MONAI 完成就回傳（GPU 訓練映像在背景繼續）
GPU_DL_DIR() { echo "$STATE_DIR/downloads"; }
gpu_downloads_start() {
  local d; d=$(GPU_DL_DIR); mkdir -p "$d"; rm -f "$d"/*.status
  local ollama_image; ollama_image=$(awk '/^  ollama:/{f=1} f&&/image:/{print $2; exit}' "$LOCAL/compose.ollama.yaml")
  say "平行下載與建置（大型映像與模型都從網路下載；紀錄在 $d）"
  _bg() {  # _bg 名稱 指令…（背景工作不持有啟動鎖 fd 9；pid 記在 .pid，安裝失敗時一起停掉）
    local name=$1; shift
    ( if "$@" > "$d/$name.log" 2>&1; then echo ok > "$d/$name.status"; else echo fail > "$d/$name.status"; fi ) 9>&- &
    echo $! > "$d/$name.pid"
    echo "  開始：$name"
  }
  if docker image inspect "$ollama_image" >/dev/null 2>&1; then echo ok > "$d/ollama.status"
  else _bg ollama docker pull "$ollama_image"; fi
  if docker image inspect "$GPU_MONAI_IMAGE" >/dev/null 2>&1; then echo ok > "$d/monai.status"
  else _bg monai docker build -t "$GPU_MONAI_IMAGE" -f "$PKG/gpu/monailabel/Dockerfile.monailabel" "$PKG/gpu/monailabel"; fi
  if docker image inspect "$GPU_TRAINER_IMAGE" >/dev/null 2>&1; then echo ok > "$d/trainer-gpu.status"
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
  docker exec "$GPU_NODE" crictl images 2>/dev/null | grep -qE 'platform-trainer-gpu +release'
}

gpu_load_trainer_to_node() {
  gpu_trainer_in_node && return 0
  say "GPU 訓練映像載入 GPU 節點（約 40 GB，約 5～10 分鐘）"
  # 節點剛重啟時 Kubernetes 可能已回報 Ready，但節點內的 containerd 還沒起來
  local _i; for _i in $(seq 1 60); do docker exec "$GPU_NODE" test -S /run/containerd/containerd.sock && break; sleep 2; done
  docker save "$GPU_TRAINER_IMAGE" | docker exec -i "$GPU_NODE" ctr -n k8s.io images import --snapshotter=overlayfs - >/dev/null || return 1
  # Docker 那一份保留：GPU 節點重建（例如驅動更新後）時直接重新載入，不必再從網路建置
}

gpu_cluster_up() {  # kind_up 之後：先加入並確認真 GPU 節點，再拿掉模擬 GPU 節點
  local n fakes="" active
  # 主機驅動更新過：節點容器裡還是舊的驅動函式庫，nvidia-smi 會失敗 → 重建節點（訓練映像會重新載入）
  if docker ps --format '{{.Names}}' | grep -qx "$GPU_NODE" && ! docker exec "$GPU_NODE" nvidia-smi -L >/dev/null 2>&1; then
    echo "  GPU 節點看不到顯示卡（主機驅動可能更新過）：重建 $GPU_NODE"
    (cd "$KIND_DIR" && ./remove-node.sh "$GPU_NODE" >/dev/null) || return 1
  fi
  for n in ai-platform-worker3 ai-platform-worker4; do
    docker ps -a --format '{{.Names}}' | grep -qx "$n" || continue
    [ "$(kubectl --context kind-ai-platform get node "$n" -o jsonpath='{.metadata.labels.platform/gpu-source}' 2>/dev/null)" = device-plugin ] && continue
    fakes="$fakes $n"
  done
  if [ -n "$fakes" ]; then
    active=$(kubectl --context kind-ai-platform get pods -A --no-headers \
      --field-selector=status.phase!=Succeeded,status.phase!=Failed \
      -o custom-columns=NS:.metadata.namespace,N:.metadata.name,NODE:.spec.nodeName 2>/dev/null \
      | awk -v f="$fakes" 'BEGIN{n=split(f,a," ");for(i=1;i<=n;i++)m[a[i]]=1} ($1 !~ /^kube-system$|^kueue-system$|^monitoring$/) && m[$3]{print $1"/"$2}')
    [ -z "$active" ] || { echo "  還有工作在模擬 GPU 節點上執行：$active"; echo "  請等工作結束（或在平台上取消）後再執行一次。"; return 1; }
  fi
  (cd "$KIND_DIR" && ./gpu-node-native.sh) || return 1
  gpu_usage_agent_up || return 1
  [ -n "$(kubectl --context kind-ai-platform get node "$GPU_NODE" -o jsonpath='{.status.allocatable.nvidia\.com/gpu}' 2>/dev/null)" ] \
    || { echo "  真 GPU 節點沒有回報 nvidia.com/gpu：維持原本的模擬節點"; return 1; }
  for n in $fakes; do
    echo "  移除模擬 GPU 節點 $n"
    (cd "$KIND_DIR" && ./remove-node.sh "$n" >/dev/null) || return 1
  done
}

gpu_usage_agent_up() {  # GPU 用量代理：記錄每個工作實際用到的 VRAM（最高用量、超用判斷）
  local img=platform-gpu-usage-agent:release k=(kubectl --context kind-ai-platform)
  if ! docker exec "$GPU_NODE" crictl images 2>/dev/null | grep -qE 'platform-gpu-usage-agent +release'; then
    docker save "$img" | docker exec -i "$GPU_NODE" ctr -n k8s.io images import - >/dev/null || return 1
  fi
  "${k[@]}" create namespace monitoring >/dev/null 2>&1 || true
  "${k[@]}" apply -f "$PKG/lib/gpu-usage-agent.yaml" >/dev/null || return 1
  "${k[@]}" -n monitoring rollout status ds/gpu-usage-agent --timeout=120s >/dev/null \
    || { echo "  GPU 用量代理沒有啟動（工作的實際 VRAM 用量不會記錄）"; return 1; }
  echo "  GPU 用量代理已啟動"
}

gpu_reset_custom_blocks() {  # 原本的區塊設定是對模擬的 3 張卡做的：切換到真卡時改回依實際卡數的預設區塊
  local n
  n=$(compose exec -T postgres psql -U platform -d platform -At -c \
      "select coalesce(json_array_length(blocks::json),0) from gpu_capacity_settings where id=1" 2>/dev/null | tr -dc 0-9)
  if [ "${n:-0}" -gt 0 ]; then
    compose exec -T postgres psql -U platform -d platform -q -c "update gpu_capacity_settings set blocks='[]' where id=1" >/dev/null || return 1
    echo "  原本自訂的 GPU 區塊設定是對模擬 GPU 做的，已改回依實際卡數的預設區塊（請到管理後台「GPU 容量與區塊」確認）"
  fi
}

gpu_models() {  # LLM 模型：主機上平行下載（可續傳、核對 hash）後登錄到平台並載入，背景執行（models.sh 的 models pull）
  # 必要的是 gemma-3-4b-it、embeddinggemma-300m（公開，不需要 Token）；27B 只在找得到 Hugging Face Token 時一起下載
  local d; d=$(GPU_DL_DIR); rm -f "$d/models.status"
  ( if "$PKG/ai-platform.sh" models pull --installer > "$d/models.log" 2>&1
    then echo ok > "$d/models.status"; else echo fail > "$d/models.status"; fi ) 9>&- &
  echo $! > "$d/models.pid"
  echo "  開始：models（LLM 模型下載與登錄；紀錄 $d/models.log）"
}

gpu_running_downloads() {  # 還在跑的背景下載名稱
  local d f n; d=$(GPU_DL_DIR)
  for f in "$d"/*.pid; do
    [ -f "$f" ] || continue; n=$(basename "$f" .pid)
    [ -f "$d/$n.status" ] && continue
    kill -0 "$(cat "$f")" 2>/dev/null && printf '%s ' "$n"
  done
}

gpu_stop_downloads() {  # 安裝／啟動失敗時：停掉還在跑的背景下載（下次執行會重新開始，已下載的映像層會保留）
  local d f n pid stopped=""; d=$(GPU_DL_DIR)
  for f in "$d"/*.pid; do
    [ -f "$f" ] || continue; n=$(basename "$f" .pid); pid=$(cat "$f")
    if [ ! -f "$d/$n.status" ] && kill -0 "$pid" 2>/dev/null; then
      pkill -TERM -P "$pid" 2>/dev/null; kill "$pid" 2>/dev/null; stopped="$stopped $n"
    fi
    rm -f "$f"
  done
  [ -z "$stopped" ] || echo "  已停止背景下載：$stopped（再執行一次會從頭繼續，已下載的部分會保留）" >&2
}

gpu_failed_banner() {
  printf '\n!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!\n' >&2
  printf '!! GPU 環境有步驟沒有完成（見上面的失敗項目與紀錄檔 %s）。\n' "$(GPU_DL_DIR)" >&2
  printf '!! 網路恢復或處理後，再點兩下「安裝.sh」（或 ./ai-platform.sh start）會從中斷處繼續。\n' >&2
  printf '!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!\n' >&2
}
