#!/usr/bin/env bash
# AI 模型開發管理軟體平台：安裝與啟動（客戶安裝包）
#
#   ./ai-platform.sh prepare          第一次：安裝 Docker；有 NVIDIA 顯示卡時也安裝定版的驅動與 NVIDIA Container Toolkit（需要 sudo；裝了驅動要重開機）
#   ./ai-platform.sh install          第一次：載入映像、建立叢集、啟動服務、建立示範帳號（約 20～40 分鐘；真實 GPU 模式另需下載約 25 GB）
#   ./ai-platform.sh start            啟動服務（已在執行就不重複啟動）
#   ./ai-platform.sh stop             停止服務（資料保留）
#   ./ai-platform.sh status           服務狀態與網址
#   ./ai-platform.sh host [IP]        變更平台 IP（不給 IP 就自動偵測）
#   ./ai-platform.sh demo-reject [代碼|off]  示範用自動標注服務模擬「資料格式不允許」（測試錯誤說明）
#   ./ai-platform.sh load-trainer     重新把訓練映像載入叢集（安裝時這一步失敗才需要）
#   ./ai-platform.sh smoke            跑一次短訓練，確認訓練映像、佇列、節點都正常（安裝最後也會跑）
#   ./ai-platform.sh shortcuts        重建桌面圖示「AI 平台入口」與 AI平台入口.html（install、start、host 會自動做）
#   ./ai-platform.sh trust            這台主機信任平台根憑證（系統憑證庫需要 sudo；Firefox、Chrome 不需要）
#   ./ai-platform.sh models [pull|register|export|import|clean]
#                                     LLM 模型（不在安裝包裡）：狀態、平行下載（可續傳、核對 hash）、離線匯出／匯入（見安裝說明）
#   ./ai-platform.sh migrate import <匯出檔|資料夾> [--force] [--yes] [--keep-source-gpu-settings]
#                                     匯入舊平台（k3s）匯出的資料（說明：migrate/遷移步驟.md）
#
# 點兩下開啟：桌面「AI 平台入口」或安裝包根目錄的「開啟平台.sh」（沒在執行就先啟動，再開網址總覽頁）。
# 升級：解開新版安裝包後在新目錄執行 ./ai-platform.sh install（或 start），會載入新映像、保留資料。
# 安裝包只有映像、設定與這支腳本，不含平台原始碼。
set -euo pipefail
# 剛加入 docker 群組、還沒重新登入時：整支腳本改用 docker 群組身分重新執行一次
if command -v docker >/dev/null && ! docker info >/dev/null 2>&1 && id -nG "$USER" | grep -qw docker \
   && [ -z "${AI_PLATFORM_SG:-}" ] && [ "$(id -u)" -ne 0 ]; then
  exec sg docker -c "AI_PLATFORM_SG=1 $(printf '%q ' "$(readlink -f "$0")" "$@")"
fi
cd "$(dirname "$0")"
PKG=$(pwd)
LOCAL="$PKG/deploy/local"
KIND_DIR="$PKG/deploy/kind"
STATE_DIR="$HOME/.local/state/ai-platform"
STATE="$STATE_DIR/installed"
PKG_RECORD="$STATE_DIR/package-dir"   # 目前使用中的安裝包目錄（升級時從這裡帶過 .env 與憑證）
export PATH="$PKG/bin:$PATH"
export KUEUE_MANIFEST="$PKG/deploy/kueue-manifests.yaml"
# shellcheck source=gpu/gpu.sh
. "$PKG/lib/gpu.sh"
# shellcheck source=models.sh
. "$PKG/lib/models.sh"

say() { printf '\n== %s %s\n' "$(date '+%H:%M:%S')" "$*"; }
die() { printf '\n!! %s\n' "$*" >&2; exit 1; }

compose() { (cd "$LOCAL" && docker compose -p ai-platform "$@"); }

need_docker() {
  command -v docker >/dev/null || die "還沒安裝 Docker：請先點兩下「安裝.sh」（或執行 ./ai-platform.sh prepare）"
  docker info >/dev/null 2>&1 || die "Docker 沒有在執行，或目前帳號沒有權限（請登出再登入，或執行 sudo systemctl start docker）"
}

installed_version() { awk '{print $1}' "$STATE" 2>/dev/null; }

running() {
  # 網頁、API、Keycloak、kind 都正常才算已在執行
  local url
  url=$(grep -E '^WEB_PUBLIC_URL=' "$LOCAL/.env" 2>/dev/null | cut -d= -f2-)
  curl -fsSk -o /dev/null "${url:-http://localhost:9082}/" || return 1
  compose exec -T api /app/.venv/bin/python -c "import urllib.request;urllib.request.urlopen('http://localhost:8000/healthz')" >/dev/null 2>&1 || return 1
  docker ps --format '{{.Names}}' | grep -q '^ai-platform-control-plane$' || return 1
}

wait_keycloak() {
  say "等 Keycloak 就緒"
  for _ in $(seq 1 90); do
    compose exec -T keycloak bash -c 'exec 3<>/dev/tcp/127.0.0.1/8080' >/dev/null 2>&1 && \
      curl -fsS -o /dev/null http://localhost:8080/realms/ai-platform/.well-known/openid-configuration && return 0
    sleep 5
  done
  die "Keycloak 7 分鐘內沒有就緒：請執行 ./ai-platform.sh status 查看"
}

kind_up() {
  say "kind 叢集（訓練排程、監控）"
  if docker ps -a --format '{{.Names}}' | grep -q '^ai-platform-control-plane$'; then
    docker ps -a --filter name=ai-platform- --format '{{.Names}}' | grep -E '^ai-platform-(control-plane|worker[0-9]*|gpu)$' \
      | xargs -r docker start >/dev/null
    for _ in $(seq 1 60); do
      kubectl --context kind-ai-platform get nodes >/dev/null 2>&1 && break; sleep 3
    done
    kubectl --context kind-ai-platform wait --for=condition=Ready node --all --timeout=180s >/dev/null
    # 假 GPU：taint、nvidia.com/gpu 份數，以及區塊模式的節點標籤 platform/gpu-exclusive／platform/gpu-shared
    (cd "$KIND_DIR" && ./fake-gpus.sh >/dev/null)
    kueue_blocks
  else
    (cd "$KIND_DIR" && ./up.sh)
  fi
  kind get kubeconfig --name ai-platform --internal > "$LOCAL/kubeconfig.kind"
  chmod 644 "$LOCAL/kubeconfig.kind"
}

# GPU 號碼牌＋VRAM 區塊（2026-12-15）：舊版安裝的叢集，Kueue 佇列還是 nvidia.com/gpu 配額，升級時切換一次。
# 新安裝走 kind/up.sh，已套用同一份 kueue/queues.yaml。已是區塊模式就不再套用：配額由平台 API 依
# 「GPU 容量與區塊」設定同步，每次啟動都重套會把配額蓋回預設值。
kueue_blocks() {
  local k=(kubectl --context kind-ai-platform) ex sh rf
  ex=$("${k[@]}" get clusterqueue gpu-exclusive -o jsonpath='{.spec.resourceGroups[*].coveredResources}' 2>/dev/null || true)
  sh=$("${k[@]}" get clusterqueue gpu-shared -o jsonpath='{.spec.resourceGroups[*].coveredResources}' 2>/dev/null || true)
  rf=$("${k[@]}" get resourceflavor gpu-shared -o jsonpath='{.spec.nodeLabels}' 2>/dev/null || true)
  if [[ "$ex" == *platform/gpu-block* && "$sh" == *platform/vram-mib* && "$rf" == *platform/gpu-shared* ]] \
     && "${k[@]}" get admissioncheck platform-gpu-placement >/dev/null 2>&1; then
    return 0
  fi
  say "GPU 佇列切換為區塊模式（號碼牌＋VRAM 區塊）"
  # 舊格式的 GPU 工作（要求 nvidia.com/gpu）切換後：執行中的會跑完，排隊中的不會再被放行
  local rows running=0 queued=0
  rows=$("${k[@]}" -n platform-jobs get workloads -o jsonpath='{range .items[*]}{.spec.queueName}{"|"}{.status.conditions[?(@.type=="Finished")].status}{"|"}{.status.conditions[?(@.type=="Admitted")].status}{"\n"}{end}' 2>/dev/null || true)
  while IFS='|' read -r queue finished admitted; do
    case "$queue" in gpu-*) ;; *) continue ;; esac
    [ "$finished" = True ] && continue
    if [ "$admitted" = True ]; then running=$((running + 1)); else queued=$((queued + 1)); fi
  done <<< "$rows"
  if [ $((running + queued)) -gt 0 ]; then
    cat <<EOF

  注意：GPU 佇列目前有 ${running} 件執行中、${queued} 件排隊中的工作（舊版格式）。
  切換後：執行中的工作會照常跑完；排隊中的工作不會再被放行，請在平台取消後重新送出
  （管理後台 →「GPU／CPU 伺服器管理」→「佇列排程」，或研究者的訓練紀錄）。
  建議等執行中的工作結束、排隊中的取消後再切換。
EOF
    if [ -t 0 ]; then
      local ans
      read -r -p "  現在就切換嗎？[y/N] " ans || ans=""
      case "$ans" in
        y|Y|yes|YES) ;;
        *) die "已暫停升級：處理完 GPU 工作後再執行一次 ./ai-platform.sh start（GPU 佇列要切換後新版平台才能排程 GPU 工作）" ;;
      esac
    else
      echo "  （非互動執行，直接切換）"
    fi
  fi
  # Kueue webhook 在節點剛重啟時可能還沒就緒：重試
  local i
  for i in $(seq 1 30); do
    "${k[@]}" apply -f "$KIND_DIR/kueue/queues.yaml" >/dev/null 2>&1 && break
    [ "$i" = 30 ] && "${k[@]}" apply -f "$KIND_DIR/kueue/queues.yaml"
    sleep 5
  done
  echo "  已切換：獨佔池以區塊數、共享池以 VRAM 計配額；平台 API 啟動後依「GPU 容量與區塊」設定同步。"
}

desktop_dir() {
  local d
  d=$(xdg-user-dir DESKTOP 2>/dev/null || true)
  [ -n "$d" ] && [ "$d" != "$HOME" ] || d="$HOME/Desktop"
  printf '%s\n' "$d"
}

# 桌面圖示「AI 平台入口」（點兩下：沒在執行就先啟動，再開網址總覽頁）與可複製給院內其他電腦的 AI平台入口.html。
# 失敗不影響安裝與啟動（例如沒有桌面環境）。
make_shortcuts() {
  [ "$(id -u)" -ne 0 ] || return 0
  local desk launcher="$PKG/開啟平台.sh" portal="$LOCAL/generated/AI平台入口.html" f exec_path
  desk=$(desktop_dir)
  mkdir -p "$desk" 2>/dev/null || return 0
  [ -f "$launcher" ] && chmod +x "$launcher"
  # 舊版產生的 generated/ 沒有入口頁：依目前 IP 補產生（不重啟服務）
  [ -f "$portal" ] || (cd "$LOCAL" && ./platform-host.sh pages >/dev/null 2>&1) || true
  if [ -f "$portal" ]; then
    cp "$portal" "$PKG/AI平台入口.html"
    cp "$portal" "$desk/AI平台入口.html" 2>/dev/null || true
  fi
  f="$desk/AI 平台入口.desktop"
  # Exec 的雙引號內要跳脫 " ` $ \，% 要寫成 %%
  exec_path=$(printf '%s' "$launcher" | sed -e 's/[\\"`$]/\\&/g' -e 's/%/%%/g')
  cat > "$f" <<EOF
[Desktop Entry]
Type=Application
Version=1.0
Name=AI 平台入口
Comment=開啟 AI 模型開發管理平台（沒在執行會先啟動，再開網址總覽頁）
Exec="$exec_path"
Path=$PKG
Icon=web-browser
Terminal=false
Categories=Network;
EOF
  chmod +x "$f"
  # GNOME 桌面要「信任」才能點兩下執行（等同右鍵「允許啟動」）；沒有桌面工作階段時會失敗，略過
  gio set "$f" metadata::trusted true >/dev/null 2>&1 || true
  echo "  桌面圖示：$f"
  (cd "$LOCAL" && ./platform-host.sh trust) >&2 || true   # 顯示在畫面上（make_shortcuts 的一般輸出會被呼叫端隱藏）
  [ -f "$PKG/AI平台入口.html" ] && echo "  入口頁（可複製給院內其他電腦）：$PKG/AI平台入口.html"
  return 0
}

load_images() {
  say "載入平台映像（約 5～10 分鐘）"
  local f
  for f in "$PKG"/images/*.tar.gz; do echo "  $(basename "$f")"; gzip -dc "$f" | docker load -q; done
}

# 訓練映像載入叢集。失敗時回傳非 0（呼叫端要明確告知；不要讓安裝顯示成功）
load_trainer() {
  say "訓練映像載入叢集（約 3～5 分鐘）"
  if [ "$(gpu_mode)" = real ]; then
    (cd "$KIND_DIR" && SKIP_BUILD=1 NODES=ai-platform-worker2,$GPU_NODE bash ./load-trainer-image.sh)
  else
    (cd "$KIND_DIR" && SKIP_BUILD=1 bash ./load-trainer-image.sh)
  fi
}

trainer_loaded() {  # 每個要跑訓練的節點都有 platform-trainer:dev
  local n
  local nodes="ai-platform-worker2 ai-platform-worker3 ai-platform-worker4"
  [ "$(gpu_mode)" = real ] && nodes="ai-platform-worker2 $GPU_NODE"
  for n in $nodes; do
    docker exec "$n" crictl images 2>/dev/null | grep -qE 'platform-trainer +dev' || return 1
  done
}

trainer_failed_banner() {
  printf '\n!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!\n' >&2
  printf '!! 訓練映像沒有載入叢集：模型訓練與批次推論無法執行（其他功能正常）。\n' >&2
  printf '!! 請把上面的錯誤訊息截圖給平台管理者，處理後執行：./ai-platform.sh load-trainer\n' >&2
  printf '!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!\n' >&2
}

# 安裝最後的短訓練：用訓練映像經 Kueue 的 cpu-data 佇列跑一次小型邏輯迴歸（約 30 秒），
# 確認「映像在節點上、Kueue 會放行、容器跑得起來」三件事都成立，才算安裝成功。結束後一律刪除測試 Job。
SMOKE_CTX=${SMOKE_CTX:-kind-ai-platform}
SMOKE_TIMEOUT=${SMOKE_TIMEOUT:-300}
trainer_smoke() {
  say "安裝檢查：跑一次短訓練（約 30 秒）"
  local k=(kubectl --context "$SMOKE_CTX" -n platform-jobs) name="install-smoke-$(date +%s)" i phase="" reason=""
  "${k[@]}" create -f - >/dev/null <<YAML || { echo "  建立測試訓練失敗" >&2; return 1; }
apiVersion: batch/v1
kind: Job
metadata:
  name: $name
  labels: {kueue.x-k8s.io/queue-name: cpu-data, platform/pool: cpu-data, platform/install-smoke: "true"}
spec:
  suspend: true
  backoffLimit: 0
  activeDeadlineSeconds: $SMOKE_TIMEOUT
  ttlSecondsAfterFinished: 600
  template:
    metadata: {labels: {platform/pool: cpu-data}}
    spec:
      restartPolicy: Never
      automountServiceAccountToken: false
      nodeSelector: {platform/pool: cpu-data}
      securityContext: {runAsNonRoot: true, runAsUser: 10001, runAsGroup: 10001}
      containers:
      - name: job
        image: platform-trainer:dev
        imagePullPolicy: Never
        command: ["python", "-c", "from sklearn.datasets import make_classification as m; from sklearn.linear_model import LogisticRegression as L; X, y = m(n_samples=200, random_state=0); print('install-smoke accuracy', round(L(max_iter=500).fit(X, y).score(X, y), 3))"]
        resources: {requests: {cpu: 100m, memory: 256Mi}, limits: {memory: 1Gi}}
        securityContext: {allowPrivilegeEscalation: false, capabilities: {drop: [ALL]}}
YAML
  for ((i = 0; i < SMOKE_TIMEOUT / 3; i++)); do
    phase=$("${k[@]}" get pods -l job-name="$name" -o jsonpath='{.items[0].status.phase}' 2>/dev/null || true)
    reason=$("${k[@]}" get pods -l job-name="$name" -o jsonpath='{.items[0].status.containerStatuses[0].state.waiting.reason}' 2>/dev/null || true)
    case "$phase:$reason" in
      Succeeded:*) break ;;
      Failed:*) break ;;
      *:ErrImageNeverPull | *:ImagePullBackOff | *:ErrImagePull | *:CreateContainerConfigError) break ;;
    esac
    sleep 3
  done
  if [ "$phase" = Succeeded ]; then
    echo "  $("${k[@]}" logs job/"$name" 2>/dev/null | tail -1)"
    "${k[@]}" delete job "$name" --wait=false >/dev/null 2>&1 || true
    echo "  短訓練通過。"
    return 0
  fi
  {
    echo "  短訓練沒有通過（狀態：${phase:-還沒排進去}${reason:+，$reason}）。"
    case "$reason" in
      ErrImageNeverPull | ImagePullBackOff | ErrImagePull) echo "  原因：訓練映像不在叢集節點上。請執行 ./ai-platform.sh load-trainer 後再執行一次安裝。" ;;
      "") [ -z "$phase" ] && echo "  原因：工作在 ${SMOKE_TIMEOUT} 秒內沒有被佇列放行（Kueue 或節點沒有就緒）。" ;;
    esac
    "${k[@]}" logs job/"$name" --tail=20 2>/dev/null | sed 's/^/  | /' || true
  } >&2
  "${k[@]}" delete job "$name" --wait=false >/dev/null 2>&1 || true
  return 1
}

smoke_failed_banner() {
  printf '\n!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!\n' >&2
  printf '!! 安裝最後的短訓練沒有通過：平台其他功能可用，但模型訓練可能無法執行。\n' >&2
  printf '!! 請把上面的訊息截圖給平台管理者；處理後再執行一次「安裝.sh」或 ./ai-platform.sh smoke。\n' >&2
  printf '!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!\n' >&2
}

cmd_smoke() {
  need_docker
  trainer_smoke || { smoke_failed_banner; exit 1; }
}

cmd_load_trainer() {
  need_docker
  [ -f "$STATE" ] || die "還沒安裝：請先執行 ./ai-platform.sh install"
  load_trainer || { trainer_failed_banner; exit 1; }
  echo "訓練映像已載入。"
}

record_install() {
  echo "$(cat "$PKG/VERSION") $(date '+%F %T')" > "$STATE"
  printf '%s\n' "$PKG" > "$PKG_RECORD"
}

# 升級：沿用上一版安裝包目錄的 .env（IP、設定）與 generated/；之後 platform-host.sh refresh 會把舊設定升級
# （伺服器憑證若不是平台根憑證簽的會重簽一次；平台根憑證本身在 ~/.local/state/ai-platform/tls/，不隨安裝包目錄）
carry_over_settings() {
  local old
  old=$(cat "$PKG_RECORD" 2>/dev/null || true)
  [ -n "$old" ] && [ "$old" != "$PKG" ] && [ -f "$old/deploy/local/.env" ] || return 0
  [ -f "$LOCAL/.env" ] && return 0
  echo "  沿用上一版的設定：$old/deploy/local/.env"
  cp "$old/deploy/local/.env" "$LOCAL/.env"
  [ -d "$old/deploy/local/generated" ] && cp -r "$old/deploy/local/generated" "$LOCAL/"
  # 上一版臨時加的疊加檔（例如現場的 hotfix）這一版沒有：從 COMPOSE_FILE 拿掉，否則 compose 會找不到檔案
  local cf keep="" f
  cf=$(grep -E '^COMPOSE_FILE=' "$LOCAL/.env" | cut -d= -f2-)
  IFS=: read -ra parts <<< "$cf"
  for f in "${parts[@]}"; do
    if [ -f "$LOCAL/$f" ]; then keep="${keep:+$keep:}$f"; else echo "  這一版不再需要：$f（已從 COMPOSE_FILE 移除）"; fi
  done
  [ -z "$cf" ] || { sed -i '/^COMPOSE_FILE=/d' "$LOCAL/.env"; echo "COMPOSE_FILE=$keep" >> "$LOCAL/.env"; }
  return 0
}

cmd_prepare() {
  [ "$(id -u)" -eq 0 ] || exec sudo SUDO_USER="$USER" "$0" prepare
  # sudo 下 $HOME 可能是 /root：狀態目錄改用原本使用者的
  STATE_DIR="$(getent passwd "${SUDO_USER:?}" | cut -d: -f6)/.local/state/ai-platform"
  if ! command -v docker >/dev/null; then install_docker_pkgs; fi
  # certutil：讓這台主機的 Firefox、Chrome 信任平台根憑證（舊版安裝過的主機也補裝）
  # apt-get update 偶爾因鏡像站同步中回錯誤（部分索引沒更新），仍照樣安裝；失敗就隔 15 秒再試一次
  if ! command -v certutil >/dev/null; then
    local try
    for try in 1 2; do
      apt-get update || true
      apt-get install -y libnss3-tools && break
      [ "$try" = 2 ] || { echo "  libnss3-tools 安裝失敗，15 秒後重試"; sleep 15; }
    done
    command -v certutil >/dev/null || echo "  !! libnss3-tools 安裝失敗（網路？）：這台主機的瀏覽器會出現憑證警告。網路正常後再點兩下「安裝.sh」會再試一次。"
  fi
  gpu_prepare_host
  echo; echo "== 準備完成。接著執行：./ai-platform.sh install（或再點兩下「安裝.sh」）"
}

install_docker_pkgs() {
  say "安裝 Docker"
  apt-get update
  apt-get install -y ca-certificates curl zenity libnss3-tools
  install -m 0755 -d /etc/apt/keyrings
  curl -fsSL https://download.docker.com/linux/ubuntu/gpg -o /etc/apt/keyrings/docker.asc
  chmod a+r /etc/apt/keyrings/docker.asc
  echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/ubuntu $(. /etc/os-release && echo "$VERSION_CODENAME") stable" \
    > /etc/apt/sources.list.d/docker.list
  apt-get update
  apt-get install -y docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin
  usermod -aG docker "${SUDO_USER:?}"
  systemctl enable --now docker
  printf 'fs.inotify.max_user_watches = 524288\nfs.inotify.max_user_instances = 8192\n' > /etc/sysctl.d/99-kind.conf
  sysctl --system >/dev/null
}

cmd_install() {
  need_docker
  mkdir -p "$STATE_DIR"
  if [ -f "$STATE" ]; then
    if [ "$(installed_version)" = "$(cat "$PKG/VERSION")" ]; then echo "已安裝過（$(cat "$STATE")），改為啟動服務"
    else echo "已安裝舊版（$(cat "$STATE")），升級到 $(cat "$PKG/VERSION")（資料保留）"; fi
    cmd_start; return
  fi
  exec 9>"$STATE_DIR/launcher.lock"
  flock -n 9 || die "另一個安裝／啟動流程正在執行中（可能在另一個終端機視窗），請等它結束再執行。"
  trap 'rc=$?; [ $rc = 0 ] || gpu_stop_downloads' EXIT
  gpu_check_or_die
  local mode free need=40 gpu_ok=1
  mode=$(gpu_mode)
  [ "$mode" = real ] && need=$GPU_MIN_FREE_GB
  free=$(df -BG --output=avail "$PKG" | tail -1 | tr -dc 0-9)
  [ "$free" -ge "$need" ] || die "磁碟可用空間只有 ${free} GB，至少需要 ${need} GB"
  say "GPU 模式：$([ "$mode" = real ] && echo '真實 GPU' || echo '示範版（模擬 GPU）')"
  [ "$mode" = real ] && gpu_downloads_start

  load_images

  say "平台 IP 與 HTTPS 憑證"
  (cd "$LOCAL" && ./platform-host.sh auto --no-restart)

  kind_up
  if [ "$mode" = real ]; then gpu_bringup_pre || die "GPU 環境設定沒有完成（見上面的訊息）：處理後再點兩下「安裝.sh」會從中斷處繼續"; fi
  say "第三方映像下載與服務啟動（第一次約 10～20 分鐘，需要網路）"
  compose up -d --no-build --wait
  wait_keycloak
  (cd "$LOCAL" && ./platform-host.sh sync-keycloak)

  say "建立示範專案與帳號（只在第一次安裝時執行）"
  compose exec -T api /app/.venv/bin/python -m app.seed
  compose exec -T api /app/.venv/bin/python -m app.llm.wiki_setup || echo "  （Wiki 設定失敗，不影響其他功能）"

  local trainer_ok=1
  load_trainer || trainer_ok=0
  if [ "$mode" = real ]; then gpu_bringup_post || gpu_ok=0; fi

  host_trust_system
  record_install
  say "桌面圖示"
  make_shortcuts || true
  cmd_status
  [ "$trainer_ok" = 1 ] || { trainer_failed_banner; exit 1; }
  [ "$gpu_ok" = 1 ] || { gpu_failed_banner; exit 1; }
  trainer_smoke || { smoke_failed_banner; exit 1; }
  say "安裝成功"
}

cmd_start() {
  need_docker
  [ -f "$STATE" ] || die "還沒安裝：請先執行 ./ai-platform.sh install"
  exec 9>"$STATE_DIR/launcher.lock"
  flock -n 9 || die "另一個安裝／啟動流程正在執行中（可能在另一個終端機視窗），請等它結束再執行。$( r=$(gpu_running_downloads); [ -n "$r" ] && echo "目前在背景下載：$r（紀錄在 $(GPU_DL_DIR)）")"
  trap 'rc=$?; [ $rc = 0 ] || gpu_stop_downloads' EXIT
  # 這個安裝包比已安裝的新：升級（載入新映像；資料庫等 Docker volume 保留）
  gpu_check_or_die
  local upgrade=0 mode gpu_ok=1
  mode=$(gpu_mode)
  [ "$(installed_version)" = "$(cat "$PKG/VERSION")" ] || upgrade=1
  # 真實 GPU 模式但還沒切換過（例如原本是示範版）：不算「已在執行」，要走一次切換
  local switched=1
  [ "$mode" = real ] && ! grep -q 'compose.gpu.yaml' "$LOCAL/.env" 2>/dev/null && switched=0
  if [ "$upgrade" = 0 ] && [ "$switched" = 1 ] && gpu_complete && running; then echo "平台已在執行，不重複啟動。"; make_shortcuts >/dev/null || true; cmd_status; return; fi
  if [ "$mode" = real ] && { [ "$switched" = 0 ] || ! docker image inspect "$GPU_TRAINER_IMAGE" >/dev/null 2>&1; }; then
    local free; free=$(df -BG --output=avail "$PKG" | tail -1 | tr -dc 0-9)
    [ "$free" -ge "$GPU_MIN_FREE_GB" ] || die "磁碟可用空間只有 ${free} GB，真實 GPU 模式至少需要 ${GPU_MIN_FREE_GB} GB"
  fi
  [ "$mode" = real ] && gpu_downloads_start
  if [ "$upgrade" = 1 ]; then
    say "升級：已安裝 $(installed_version) → 這個安裝包 $(cat "$PKG/VERSION")（資料保留）"
    carry_over_settings
    load_images
  fi
  # IP 變了（或新安裝包目錄還沒有設定）就改用目前的 IP；沒變也重新產生一次設定（憑證有效就沿用），
  # 讓舊版的設定（登入服務 8443、自簽憑證）跟著升級
  local rc=0
  (cd "$LOCAL" && ./platform-host.sh check >/dev/null 2>&1) || rc=$?
  if [ "$rc" -eq 3 ]; then
    echo "偵測到這台電腦的 IP 已變動，改用新的 IP。"
    (cd "$LOCAL" && ./platform-host.sh auto --no-restart)
  else
    (cd "$LOCAL" && ./platform-host.sh refresh --no-restart) || die "平台網址與憑證設定失敗（見上面的訊息）"
  fi
  kind_up
  if [ "$mode" = real ]; then
    if [ "$switched" = 0 ]; then gpu_backup_once; gpu_reset_custom_blocks || die "GPU 區塊設定重設失敗，已停止切換"; fi
    gpu_bringup_pre || die "切換到真實 GPU 沒有完成（見上面的訊息）；平台設定維持原狀，處理後再點兩下「安裝.sh」會從中斷處繼續"
  fi
  say "啟動服務"
  compose up -d --no-build --wait
  wait_keycloak
  (cd "$LOCAL" && ./platform-host.sh sync-keycloak)
  local trainer_ok=1
  # 升級要載入新版訓練映像；平常啟動時若節點上沒有（例如上次載入失敗）也補載入
  if [ "$upgrade" = 1 ] || ! trainer_loaded; then load_trainer || trainer_ok=0; fi
  if [ "$mode" = real ]; then gpu_bringup_post || gpu_ok=0; fi
  [ "$upgrade" = 1 ] && host_trust_system
  [ "$upgrade" = 1 ] && record_install
  printf '%s\n' "$PKG" > "$PKG_RECORD"
  make_shortcuts >/dev/null || true
  cmd_status
  [ "$trainer_ok" = 1 ] || { trainer_failed_banner; exit 1; }
  [ "$gpu_ok" = 1 ] || { gpu_failed_banner; exit 1; }
  # 升級時也跑一次短訓練；平常啟動不跑（省時間）
  if [ "$upgrade" = 1 ]; then trainer_smoke || { smoke_failed_banner; exit 1; }; say "升級成功"; fi
}

# 真實 GPU 模式：compose up 之前（GPU 節點、.env、等 Ollama 與 MONAI 映像）
gpu_bringup_pre() {
  # 先等 Ollama 與 MONAI 映像下載好才改叢集與 .env：下載失敗時平台設定維持原狀，重新執行會從這裡繼續
  # （在 || 左邊呼叫的函式不受 set -e 保護，每一步都要明確檢查）
  say "等 GPU 服務映像（Ollama、MONAI Label）"
  gpu_wait ollama monai || return 1
  say "GPU 節點（真卡）與設定"
  gpu_cluster_up || return 1
  gpu_configure_env || return 1
}

# compose up 之後：LLM 模型下載、GPU 訓練映像載入 GPU 節點（與模型下載平行）
gpu_bringup_post() {
  local rc=0
  [ -f "$STATE_DIR/models-done" ] || gpu_models
  say "等 GPU 訓練映像（第一次約 15～30 分鐘，視網路速度）"
  if gpu_wait trainer-gpu; then gpu_load_trainer_to_node || { echo "  GPU 訓練映像載入節點失敗"; rc=1; }; else rc=1; fi
  if [ ! -f "$STATE_DIR/models-done" ]; then
    if gpu_wait models; then touch "$STATE_DIR/models-done"; else rc=1; fi
  fi
  return $rc
}

cmd_stop() {
  need_docker
  say "停止服務（資料保留）"
  compose stop
  docker ps --filter name=ai-platform- --format '{{.Names}}' | grep -E '^ai-platform-(control-plane|worker[0-9]*|gpu)$' \
    | xargs -r docker stop >/dev/null || true
  echo "已停止。再次使用：./ai-platform.sh start"
}

cmd_status() {
  need_docker
  compose ps --format 'table {{.Service}}\t{{.Status}}'
  local ip web
  ip=$(grep -E '^PLATFORM_HOST=' "$LOCAL/.env" 2>/dev/null | cut -d= -f2-)
  web=$(grep -E '^WEB_PUBLIC_URL=' "$LOCAL/.env" 2>/dev/null | cut -d= -f2-)
  cat <<EOF

平台網址：${web:-https://localhost:9443}
網址總覽：${web:-https://localhost:9443}/services.html
其他電腦不想看到憑證警告：每台執行一次「信任平台」程式（網址總覽頁最上方）
  Windows       ${web:-https://localhost:9443}/trust/install-ca-windows.cmd（下載後點兩下）
  Ubuntu／Mac   ${web:-https://localhost:9443}/trust/install-ca.sh（下載後 bash install-ca.sh）
  根憑證指紋    SHA-256 $( (cd "$LOCAL" && ./platform-host.sh fingerprint) 2>/dev/null || echo '（還沒建立）')
                SHA-1   $( (cd "$LOCAL" && ./platform-host.sh fingerprint --sha1) 2>/dev/null || echo '（還沒建立）')（Windows「安全性警告」視窗顯示這個）
平台 IP：${ip:-（未設定）}
EOF
  gpu_banner
  models_banner
}

# 安裝、升級時：這台主機的系統憑證庫也信任平台根憑證（curl、Python 等程式用；瀏覽器另由 make_shortcuts 處理）。
# 要 sudo：在終端機才詢問密碼；不是終端機（例如從桌面圖示啟動）就略過，之後可執行 ./ai-platform.sh trust
host_trust_system() {
  [ -t 0 ] || return 0
  say "這台主機信任平台根憑證（系統憑證庫會詢問登入密碼；按 Ctrl-C 可略過，不影響安裝）"
  # 在密碼提示按 Ctrl-C 只略過這一步：安裝流程本身這段期間不理會 Ctrl-C；失敗也不中斷安裝
  trap '' INT
  (trap - INT; cd "$LOCAL" && ./platform-host.sh trust --system) || echo "  （沒有完成，不影響平台；之後可執行 ./ai-platform.sh trust）"
  trap - INT
  return 0
}

# 資料遷移（工具在安裝包的 migrate/，說明見 migrate/遷移步驟.md）：
#   ./ai-platform.sh migrate import <匯出檔.tar|資料夾> [--force] [--yes] [--keep-source-gpu-settings]
# 不持有 launcher.lock（import-to-compose.sh 自己用 flock 取得）；結束代碼原樣傳回（0 成功、3 完成但有注意事項、其他失敗）
cmd_migrate() {
  local dir="$PKG/migrate" sub=${1:-}
  [ -d "$dir" ] || die "這個安裝包沒有資料遷移工具（migrate/）"
  case "$sub" in
    import)
      shift
      [ -f "$dir/import-to-compose.sh" ] || die "找不到 $dir/import-to-compose.sh"
      exec bash "$dir/import-to-compose.sh" --package-dir "$PKG" "$@" ;;
    *)
      cat <<EOF
用法：./ai-platform.sh migrate import <匯出檔.tar|資料夾> [--force] [--yes] [--keep-source-gpu-settings]
  把舊平台（k3s）用 export-from-k8s.sh 匯出的資料匯入這台已安裝好的平台。步驟見 $dir/遷移步驟.md
  匯入後執行 ./ai-platform.sh models pull（沒有網路時 models import）讓 LLM 模型在這台的 Ollama 就緒。
EOF
      [ -z "$sub" ] || [ "$sub" = help ] || return 1 ;;
  esac
}

cmd_host() {
  need_docker
  if [ -n "${1:-}" ]; then (cd "$LOCAL" && ./platform-host.sh set "$1"); else (cd "$LOCAL" && ./platform-host.sh auto); fi
  make_shortcuts || true
}

cmd_demo_reject() {
  need_docker
  local code=${1:-too_few_slices} env="$LOCAL/.env"
  [ "$code" = off ] && code=""
  touch "$env"; sed -i '/^FAKE_AUTOLABEL_REJECT=/d' "$env"
  [ -z "$code" ] || echo "FAKE_AUTOLABEL_REJECT=$code" >> "$env"
  compose up -d --no-build --wait autolabel
  if [ -n "$code" ]; then echo "已開啟：之後每次自動影像標注都會被拒絕（$code）。恢復：./ai-platform.sh demo-reject off"
  else echo "已恢復正常的自動影像標注。"; fi
}

case "${1:-}" in
  prepare|install-docker) cmd_prepare ;;
  load-trainer) cmd_load_trainer ;;
  smoke) cmd_smoke ;;
  install) cmd_install ;;
  start) cmd_start ;;
  stop) cmd_stop ;;
  status) cmd_status ;;
  host) shift; cmd_host "$@" ;;
  demo-reject) shift; cmd_demo_reject "$@" ;;
  shortcuts) make_shortcuts ;;
  is-running) command -v docker >/dev/null && docker info >/dev/null 2>&1 && [ -f "$STATE" ] && running ;;   # 開啟平台.sh 用
  trust) (cd "$LOCAL" && ./platform-host.sh trust --system) ;;
  models) shift; cmd_models "$@" ;;
  migrate) shift; cmd_migrate "$@" ;;
  *) sed -n '2,22p' "$0" | sed 's/^# \{0,1\}//'; exit 1 ;;
esac
