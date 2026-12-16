#!/usr/bin/env bash
# AI 模型開發管理軟體平台：安裝與啟動（客戶安裝包）
#
#   ./ai-platform.sh install-docker   第一次：安裝 Docker（需要 sudo，只做一次；做完請登出再登入）
#   ./ai-platform.sh install          第一次：載入映像、建立叢集、啟動服務、建立示範帳號（約 20～40 分鐘）
#   ./ai-platform.sh start            啟動服務（已在執行就不重複啟動）
#   ./ai-platform.sh stop             停止服務（資料保留）
#   ./ai-platform.sh status           服務狀態與網址
#   ./ai-platform.sh host [IP]        變更平台 IP（不給 IP 就自動偵測）
#   ./ai-platform.sh demo-reject [代碼|off]  示範用自動標注服務模擬「資料格式不允許」（測試錯誤說明）
#   ./ai-platform.sh load-trainer     重新把訓練映像載入叢集（安裝時這一步失敗才需要）
#   ./ai-platform.sh shortcuts        重建桌面圖示「AI 平台入口」與 AI平台入口.html（install、start、host 會自動做）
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

say() { printf '\n== %s %s\n' "$(date '+%H:%M:%S')" "$*"; }
die() { printf '\n!! %s\n' "$*" >&2; exit 1; }

compose() { (cd "$LOCAL" && docker compose -p ai-platform "$@"); }

need_docker() {
  command -v docker >/dev/null || die "還沒安裝 Docker：請先執行 ./ai-platform.sh install-docker"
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
    docker ps -a --filter name=ai-platform- --format '{{.Names}}' | grep -E '^ai-platform-(control-plane|worker[0-9]*)$' \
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
  (cd "$KIND_DIR" && SKIP_BUILD=1 bash ./load-trainer-image.sh)
}

trainer_loaded() {  # 每個要跑訓練的節點都有 platform-trainer:dev
  local n
  for n in ai-platform-worker2 ai-platform-worker3 ai-platform-worker4; do
    docker exec "$n" crictl images 2>/dev/null | grep -q 'platform-trainer' || return 1
  done
}

trainer_failed_banner() {
  printf '\n!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!\n' >&2
  printf '!! 訓練映像沒有載入叢集：模型訓練與批次推論無法執行（其他功能正常）。\n' >&2
  printf '!! 請把上面的錯誤訊息截圖給平台管理者，處理後執行：./ai-platform.sh load-trainer\n' >&2
  printf '!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!\n' >&2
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

# 升級：沿用上一版安裝包目錄的 .env（IP、設定）與 generated/（憑證，瀏覽器不必重新接受）
carry_over_settings() {
  local old
  old=$(cat "$PKG_RECORD" 2>/dev/null || true)
  [ -n "$old" ] && [ "$old" != "$PKG" ] && [ -f "$old/deploy/local/.env" ] || return 0
  [ -f "$LOCAL/.env" ] && return 0
  echo "  沿用上一版的設定：$old/deploy/local/.env"
  cp "$old/deploy/local/.env" "$LOCAL/.env"
  [ -d "$old/deploy/local/generated" ] && cp -r "$old/deploy/local/generated" "$LOCAL/"
  return 0
}

cmd_install_docker() {
  [ "$(id -u)" -eq 0 ] || exec sudo SUDO_USER="$USER" "$0" install-docker
  apt-get update
  apt-get install -y ca-certificates curl zenity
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
  echo; echo "== Docker 安裝完成。接著執行：./ai-platform.sh install"
}

cmd_install() {
  need_docker
  mkdir -p "$STATE_DIR"
  if [ -f "$STATE" ]; then
    if [ "$(installed_version)" = "$(cat "$PKG/VERSION")" ]; then echo "已安裝過（$(cat "$STATE")），改為啟動服務"
    else echo "已安裝舊版（$(cat "$STATE")），升級到 $(cat "$PKG/VERSION")（資料保留）"; fi
    cmd_start; return
  fi
  local free
  free=$(df -BG --output=avail "$PKG" | tail -1 | tr -dc 0-9)
  [ "$free" -ge 40 ] || die "磁碟可用空間只有 ${free} GB，至少需要 40 GB"

  load_images

  say "平台 IP 與 HTTPS 憑證"
  (cd "$LOCAL" && ./platform-host.sh auto --no-restart)

  kind_up
  say "第三方映像下載與服務啟動（第一次約 10～20 分鐘，需要網路）"
  compose up -d --no-build --wait
  wait_keycloak
  (cd "$LOCAL" && ./platform-host.sh sync-keycloak)

  say "建立示範專案與帳號（只在第一次安裝時執行）"
  compose exec -T api /app/.venv/bin/python -m app.seed
  compose exec -T api /app/.venv/bin/python -m app.llm.wiki_setup || echo "  （Wiki 設定失敗，不影響其他功能）"

  local trainer_ok=1
  load_trainer || trainer_ok=0

  record_install
  say "桌面圖示"
  make_shortcuts || true
  cmd_status
  [ "$trainer_ok" = 1 ] || { trainer_failed_banner; exit 1; }
}

cmd_start() {
  need_docker
  [ -f "$STATE" ] || die "還沒安裝：請先執行 ./ai-platform.sh install"
  exec 9>"$STATE_DIR/launcher.lock"
  flock -n 9 || die "另一個啟動流程正在執行中，請稍候"
  # 這個安裝包比已安裝的新：升級（載入新映像；資料庫等 Docker volume 保留）
  local upgrade=0
  [ "$(installed_version)" = "$(cat "$PKG/VERSION")" ] || upgrade=1
  if [ "$upgrade" = 0 ] && running; then echo "平台已在執行，不重複啟動。"; make_shortcuts >/dev/null || true; cmd_status; return; fi
  if [ "$upgrade" = 1 ]; then
    say "升級：已安裝 $(installed_version) → 這個安裝包 $(cat "$PKG/VERSION")（資料保留）"
    carry_over_settings
    load_images
  fi
  # IP 變了（或新安裝包目錄還沒有設定）就改用目前的 IP
  local rc=0
  (cd "$LOCAL" && ./platform-host.sh check >/dev/null 2>&1) || rc=$?
  if [ "$rc" -eq 3 ]; then
    echo "偵測到這台電腦的 IP 已變動，改用新的 IP。"
    (cd "$LOCAL" && ./platform-host.sh auto --no-restart)
  fi
  kind_up
  say "啟動服務"
  compose up -d --no-build --wait
  wait_keycloak
  (cd "$LOCAL" && ./platform-host.sh sync-keycloak)
  local trainer_ok=1
  # 升級要載入新版訓練映像；平常啟動時若節點上沒有（例如上次載入失敗）也補載入
  if [ "$upgrade" = 1 ] || ! trainer_loaded; then load_trainer || trainer_ok=0; fi
  [ "$upgrade" = 1 ] && record_install
  printf '%s\n' "$PKG" > "$PKG_RECORD"
  make_shortcuts >/dev/null || true
  cmd_status
  [ "$trainer_ok" = 1 ] || { trainer_failed_banner; exit 1; }
}

cmd_stop() {
  need_docker
  say "停止服務（資料保留）"
  compose stop
  docker ps --filter name=ai-platform- --format '{{.Names}}' | grep -E '^ai-platform-(control-plane|worker[0-9]*)$' \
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
網址總覽：${web:-https://localhost:9443}/services.html （第一次開啟時瀏覽器會警告憑證，見測試手冊）
平台 IP：${ip:-（未設定）}
EOF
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
  install-docker) cmd_install_docker ;;
  load-trainer) cmd_load_trainer ;;
  install) cmd_install ;;
  start) cmd_start ;;
  stop) cmd_stop ;;
  status) cmd_status ;;
  host) shift; cmd_host "$@" ;;
  demo-reject) shift; cmd_demo_reject "$@" ;;
  shortcuts) make_shortcuts ;;
  is-running) command -v docker >/dev/null && docker info >/dev/null 2>&1 && [ -f "$STATE" ] && running ;;   # 開啟平台.sh 用
  *) sed -n '2,15p' "$0" | sed 's/^# \{0,1\}//'; exit 1 ;;
esac
