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
#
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
export PATH="$PKG/bin:$PATH"
export KUEUE_MANIFEST="$PKG/deploy/kueue-manifests.yaml"

say() { printf '\n== %s %s\n' "$(date '+%H:%M:%S')" "$*"; }
die() { printf '\n!! %s\n' "$*" >&2; exit 1; }

compose() { (cd "$LOCAL" && docker compose -p ai-platform "$@"); }

need_docker() {
  command -v docker >/dev/null || die "還沒安裝 Docker：請先執行 ./ai-platform.sh install-docker"
  docker info >/dev/null 2>&1 || die "Docker 沒有在執行，或目前帳號沒有權限（請登出再登入，或執行 sudo systemctl start docker）"
}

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
    (cd "$KIND_DIR" && ./fake-gpus.sh >/dev/null)
  else
    (cd "$KIND_DIR" && ./up.sh)
  fi
  kind get kubeconfig --name ai-platform --internal > "$LOCAL/kubeconfig.kind"
  chmod 644 "$LOCAL/kubeconfig.kind"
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
  [ -f "$STATE" ] && { echo "已安裝過（$(cat "$STATE")），改為啟動服務"; cmd_start; return; }
  local free
  free=$(df -BG --output=avail "$PKG" | tail -1 | tr -dc 0-9)
  [ "$free" -ge 40 ] || die "磁碟可用空間只有 ${free} GB，至少需要 40 GB"

  say "載入平台映像（約 5～10 分鐘）"
  for f in "$PKG"/images/*.tar.gz; do echo "  $(basename "$f")"; gzip -dc "$f" | docker load -q; done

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

  say "訓練映像載入叢集（約 3～5 分鐘）"
  (cd "$KIND_DIR" && SKIP_BUILD=1 bash ./load-trainer-image.sh) || echo "  （訓練映像載入失敗：模型訓練無法執行，其他功能正常）"

  echo "$(cat "$PKG/VERSION") $(date '+%F %T')" > "$STATE"
  cmd_status
}

cmd_start() {
  need_docker
  [ -f "$STATE" ] || die "還沒安裝：請先執行 ./ai-platform.sh install"
  exec 9>"$STATE_DIR/launcher.lock"
  flock -n 9 || die "另一個啟動流程正在執行中，請稍候"
  if running; then echo "平台已在執行，不重複啟動。"; cmd_status; return; fi
  # IP 變了就問要不要改用新的 IP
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
  cmd_status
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
  install) cmd_install ;;
  start) cmd_start ;;
  stop) cmd_stop ;;
  status) cmd_status ;;
  host) shift; cmd_host "$@" ;;
  demo-reject) shift; cmd_demo_reject "$@" ;;
  *) sed -n '2,11p' "$0" | sed 's/^# \{0,1\}//'; exit 1 ;;
esac
