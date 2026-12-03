#!/usr/bin/env bash
# 正式環境（k3s）新增 GPU／CPU 伺服器（招標一-2、九-1、九-5）。完整說明：docs/delivery/正式環境新增節點.md
# 開發環境（kind）用 platform/deploy/kind/add-node.sh，不是這支。
#
# 預設只印出要執行的指令（dry-run）；確認無誤後加 --apply 才真的執行。不會印出 join token 內容。
#
# 在「新主機」上執行（root／sudo）：
#   add-node-k3s.sh check  [--gpu]                                       檢查 OS、k3s 版本、NVIDIA 驅動與 container toolkit
#   add-node-k3s.sh join   --server https://<主機IP>:6443 --token-file /root/k3s-node-token \
#                          --pool <cpu-web|cpu-data|gpu-exclusive|gpu-shared> [--gpu] [--node-name <名稱>] \
#                          [--k3s-version v1.37.2+k3s1] [--offline] [--apply]
#
# 在「控制節點」（MAIES，有 kubectl）上執行：
#   add-node-k3s.sh label   --node <名稱> --pool <池> [--gpus <實體卡數>] [--taint] [--apply]
#   add-node-k3s.sh images  --node-host <新主機 ssh 位址> [--apply]        把平台自建映像匯入新主機（正式機沒有內部 registry）
#   add-node-k3s.sh policy  --host-pool <MAIES 的池> --redirect "<池,池>" [--apply]
#                                                                       單節點政策改成「只把沒有節點的池導到 MAIES」
#   add-node-k3s.sh policy  --remove [--apply]                          每個池都有自己的節點後，移除導向政策
#   add-node-k3s.sh verify  --node <名稱>                               唯讀檢查：節點 Ready、標籤、GPU 份數、Kueue、放置
#   add-node-k3s.sh remove  --node <名稱> [--apply]                     drain 後從叢集移除（新主機上再執行 k3s-agent-uninstall.sh）
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
APPLY=""
CMD="${1:-}"; shift || true
SERVER="" TOKEN_FILE="" POOL="" NODE="" NODE_NAME="" GPU="" GPUS="" TAINT="" OFFLINE="" NODE_HOST=""
HOST_POOL="" REDIRECT="" REMOVE=""
K3S_VERSION="${K3S_VERSION:-v1.37.2+k3s1}"   # 與正式機 MAIES 相同（kubectl get nodes 的 VERSION）
POOLS="cpu-web cpu-data gpu-exclusive gpu-shared"

usage() { sed -n '2,24p' "$0" | sed 's/^# \{0,1\}//'; exit 2; }
while [ $# -gt 0 ]; do
  case "$1" in
    --apply) APPLY=1 ;;
    --server) SERVER="$2"; shift ;;
    --token-file) TOKEN_FILE="$2"; shift ;;
    --pool) POOL="$2"; shift ;;
    --node) NODE="$2"; shift ;;
    --node-name) NODE_NAME="$2"; shift ;;
    --node-host) NODE_HOST="$2"; shift ;;
    --gpu) GPU=1 ;;
    --gpus) GPUS="$2"; shift ;;
    --taint) TAINT=1 ;;
    --offline) OFFLINE=1 ;;
    --k3s-version) K3S_VERSION="$2"; shift ;;
    --host-pool) HOST_POOL="$2"; shift ;;
    --redirect) REDIRECT="$2"; shift ;;
    --remove) REMOVE=1 ;;
    -h|--help) usage ;;
    *) echo "不認得的參數：$1" >&2; usage ;;
  esac
  shift
done

log() { printf '== %s\n' "$*"; }
die() { printf '錯誤：%s\n' "$*" >&2; exit 1; }
# run：dry-run 時只印出指令；--apply 才執行
run() {
  if [ -n "$APPLY" ]; then printf '+ %s\n' "$*"; "$@"
  else printf '[dry-run] %s\n' "$*"; fi
}
check_pool() {
  case " $POOLS " in *" $1 "*) ;; *) die "池名稱只能是：$POOLS（收到：$1）" ;; esac
}
dry_note() { [ -n "$APPLY" ] || echo "（以上為 dry-run，確認後加 --apply 執行）"; }

cmd_check() {
  log "作業系統與 k3s"
  grep -E '^(NAME|VERSION)=' /etc/os-release || true
  command -v k3s >/dev/null && k3s --version | head -1 || echo "尚未安裝 k3s（join 會安裝 $K3S_VERSION）"
  log "時間同步（節點時間差過大會讓憑證驗證失敗）"
  timedatectl show -p NTPSynchronized 2>/dev/null || true
  if [ -n "$GPU" ]; then
    log "NVIDIA 驅動"
    command -v nvidia-smi >/dev/null || die "沒有 nvidia-smi：先安裝 NVIDIA 驅動（版本與 MAIES 相同或更新，見文件第 3 節）"
    nvidia-smi --query-gpu=index,name,driver_version,memory.total --format=csv
    log "NVIDIA Container Toolkit"
    command -v nvidia-container-runtime >/dev/null \
      || die "沒有 nvidia-container-runtime：apt-get install -y nvidia-container-toolkit（見文件第 3 節）"
    nvidia-ctk --version | head -1
  fi
  log "與控制節點的連線（6443/tcp API、8472/udp flannel VXLAN、10250/tcp kubelet 需互通）"
  [ -n "$SERVER" ] && { curl -sk -o /dev/null -w 'API %{http_code}（401 表示連得到）\n' "$SERVER/version" || echo "連不到 $SERVER"; } \
    || echo "加 --server https://<主機IP>:6443 可順便測 API 連線"
}

cmd_join() {
  [ -n "$SERVER" ] || die "缺 --server https://<控制節點IP>:6443"
  [ -n "$TOKEN_FILE" ] || die "缺 --token-file（控制節點 /var/lib/rancher/k3s/server/node-token 的複本，權限 600）"
  [ -n "$POOL" ] || die "缺 --pool"
  check_pool "$POOL"
  case "$POOL" in gpu-*) [ -n "$GPU" ] || die "GPU 池要加 --gpu（節點需有 NVIDIA 驅動與 container toolkit）" ;; esac
  # token-file 會寫進 /etc/rancher/k3s/config.yaml，由 systemd 啟動的 k3s-agent 讀取（工作目錄不同）：一律轉成絕對路徑
  [ -f "$TOKEN_FILE" ] || die "找不到 --token-file 指定的檔案：$TOKEN_FILE（檔案不存在，或目前身分沒有權限看到它，請用 sudo 執行）"
  TOKEN_FILE="$(cd "$(dirname -- "$TOKEN_FILE")" && pwd -P)/$(basename -- "$TOKEN_FILE")"
  if [ -n "$APPLY" ]; then
    [ "$(id -u)" = 0 ] || die "join 要以 root 執行（sudo）"
    [ -r "$TOKEN_FILE" ] || die "讀不到 $TOKEN_FILE"
    [ -s "$TOKEN_FILE" ] || die "$TOKEN_FILE 是空的"
  fi
  local name="${NODE_NAME:-$(hostname | tr '[:upper:]' '[:lower:]')}"
  local gpu_source=""
  case "$POOL" in
    gpu-shared) gpu_source="device-plugin" ;;            # 讀 nvdp-config（time-slicing，平台「共享排程設定」可改份數）
    gpu-exclusive) gpu_source="device-plugin-exclusive" ;; # 整張卡不切份（multi-node/nvidia-device-plugin-exclusive.yaml）
  esac
  log "寫入 /etc/rancher/k3s/config.yaml（節點名 $name、池 $POOL）"
  local cfg
  cfg=$(cat <<EOF
# 由 platform/deploy/k8s/add-node-k3s.sh 產生（$(date +%F)）
server: $SERVER
token-file: $TOKEN_FILE
node-name: $name
node-label:
  - platform/pool=$POOL
EOF
)
  if [ -n "$GPU" ]; then
    cfg+=$'\n'"  - platform/gpu-source=$gpu_source"
    # k3s 啟動時偵測到 nvidia-container-runtime 會自動在 containerd 建立 nvidia runtime；設為預設讓 Pod 不用指定 runtimeClass
    cfg+=$'\n'"default-runtime: nvidia"
  fi
  if [ -n "$APPLY" ]; then
    mkdir -p /etc/rancher/k3s
    [ ! -e /etc/rancher/k3s/config.yaml ] || cp -a /etc/rancher/k3s/config.yaml "/etc/rancher/k3s/config.yaml.$(date +%Y%m%d%H%M%S)"
    printf '%s\n' "$cfg" > /etc/rancher/k3s/config.yaml
    chmod 600 /etc/rancher/k3s/config.yaml
  else
    printf '%s\n' "$cfg" | sed 's/^/    /'
  fi
  log "安裝 k3s agent $K3S_VERSION 並加入叢集"
  if [ -n "$OFFLINE" ]; then
    # 離線：先把 MAIES 的 /usr/local/bin/k3s 與 k3s 官方 install.sh 複製到本機同目錄（文件第 4 節）
    [ -z "$APPLY" ] || { [ -x /usr/local/bin/k3s ] && [ -f ./install.sh ]; } \
      || die "--offline 需要 /usr/local/bin/k3s 與目前目錄的 install.sh"
    run env INSTALL_K3S_SKIP_DOWNLOAD=true INSTALL_K3S_EXEC=agent sh ./install.sh
  else
    if [ -n "$APPLY" ]; then
      printf '+ curl -sfL https://get.k3s.io | INSTALL_K3S_VERSION=%s INSTALL_K3S_EXEC=agent sh -\n' "$K3S_VERSION"
      curl -sfL https://get.k3s.io | INSTALL_K3S_VERSION="$K3S_VERSION" INSTALL_K3S_EXEC=agent sh -
    else
      printf '[dry-run] curl -sfL https://get.k3s.io | INSTALL_K3S_VERSION=%s INSTALL_K3S_EXEC=agent sh -\n' "$K3S_VERSION"
    fi
  fi
  run systemctl is-active k3s-agent
  dry_note
  echo "下一步：在控制節點執行 add-node-k3s.sh label --node $name --pool $POOL${GPU:+ --gpus <實體卡數>}"
}

cmd_label() {
  [ -n "$NODE" ] || die "缺 --node"
  [ -n "$POOL" ] || die "缺 --pool"
  check_pool "$POOL"
  kubectl get node "$NODE" >/dev/null || die "叢集裡沒有節點 $NODE（先在新主機執行 join）"
  log "節點 $NODE：platform/pool=$POOL"
  run kubectl label node "$NODE" "platform/pool=$POOL" --overwrite
  case "$POOL" in
    gpu-*)
      [ -n "$GPUS" ] || die "GPU 池要加 --gpus <實體卡數>（nvidia-smi -L 的行數）"
      local src=device-plugin; [ "$POOL" = gpu-exclusive ] && src=device-plugin-exclusive
      run kubectl label node "$NODE" "platform/gpu-physical=$GPUS" "platform/gpu-source=$src" --overwrite
      if [ "$POOL" = gpu-exclusive ] && ! kubectl -n kube-system get ds nvidia-device-plugin-exclusive >/dev/null 2>&1; then
        log "第一台獨占 GPU 伺服器：部署不切份的 device plugin"
        run kubectl apply -f "$HERE/multi-node/nvidia-device-plugin-exclusive.yaml"
      fi
      if [ -n "$TAINT" ]; then
        # 平台的 GPU 工作與 Ollama／MONAI Label 都容忍這個 taint；其他 Pod 不會被排到 GPU 伺服器
        run kubectl taint node "$NODE" nvidia.com/gpu=present:NoSchedule --overwrite
      fi
      ;;
  esac
  dry_note
  echo "下一步：調整 Kueue 配額（文件第 6 節），再執行 add-node-k3s.sh verify --node $NODE"
}

cmd_images() {
  [ -n "$NODE_HOST" ] || die "缺 --node-host <新主機 ssh 位址>"
  # 平台自建映像（platform-*）只匯入在 MAIES 的 containerd（build-images.sh），新主機上沒有：
  # 會在新主機執行的工作（訓練、資料清洗、推論）用到的映像要先匯入，否則 Pod 會 ErrImageNeverPull／ImagePullBackOff。
  local refs
  refs=$(sudo k3s ctr -n k8s.io images ls -q | grep -E '^docker\.io/library/platform-' | grep -v '@sha256' || true)
  [ -n "$refs" ] || die "MAIES 上找不到 platform-* 映像"
  log "要匯入 $NODE_HOST 的映像："
  printf '  %s\n' $refs
  for r in $refs; do
    if [ -n "$APPLY" ]; then
      # 與 build-images.sh 相同：docker save 後以 k3s ctr 匯入（docker 裡的名稱沒有 docker.io/library/ 前綴）
      printf '+ docker save %s | ssh %s k3s ctr images import -\n' "${r#docker.io/library/}" "$NODE_HOST"
      sudo docker save "${r#docker.io/library/}" | ssh "$NODE_HOST" 'sudo k3s ctr -n k8s.io images import -'
    else
      printf '[dry-run] sudo docker save %s | ssh %s "sudo k3s ctr -n k8s.io images import -"\n' "${r#docker.io/library/}" "$NODE_HOST"
    fi
  done
  dry_note
}

policy_yaml() {
  # 只把「還沒有自己節點的池」導到 MAIES 的池；已有節點的池（例：cpu-data）照原本選擇器放到新伺服器
  local list="" p
  IFS=',' read -r -a arr <<<"$REDIRECT"
  for p in "${arr[@]}"; do check_pool "$p"; list+="${list:+, }'$p'"; done
  cat <<EOF
# 多節點過渡期：沒有自己節點的池導到 MAIES（platform/pool=$HOST_POOL）。由 add-node-k3s.sh policy 產生（$(date +%F)）
# 取代 single-node-platform-pool。每個池都有節點後：add-node-k3s.sh policy --remove --apply
apiVersion: admissionregistration.k8s.io/v1
kind: MutatingAdmissionPolicy
metadata:
  name: platform-pool-redirect
spec:
  failurePolicy: Fail
  reinvocationPolicy: IfNeeded
  matchConstraints:
    namespaceSelector:
      matchExpressions:
        - {key: kubernetes.io/metadata.name, operator: In, values: [ai-platform, platform-jobs, monitoring]}
    resourceRules:
      - apiGroups: [""]
        apiVersions: [v1]
        operations: [CREATE]
        resources: [pods]
  matchConditions:
    - name: pool-without-node
      expression: >-
        has(object.spec.nodeSelector) && 'platform/pool' in object.spec.nodeSelector &&
        object.spec.nodeSelector['platform/pool'] in [$list]
  mutations:
    - patchType: JSONPatch
      jsonPatch:
        expression: >-
          [JSONPatch{op: 'replace', path: '/spec/nodeSelector/' + jsonpatch.escapeKey('platform/pool'), value: '$HOST_POOL'}]
---
apiVersion: admissionregistration.k8s.io/v1
kind: MutatingAdmissionPolicyBinding
metadata:
  name: platform-pool-redirect
spec:
  policyName: platform-pool-redirect
EOF
}

cmd_policy() {
  if [ -n "$REMOVE" ]; then
    log "移除池導向政策（每個池都已有自己的節點）"
    for n in platform-pool-redirect single-node-platform-pool; do
      run kubectl delete mutatingadmissionpolicybinding "$n" --ignore-not-found
      run kubectl delete mutatingadmissionpolicy "$n" --ignore-not-found
    done
  else
    [ -n "$HOST_POOL" ] || die "缺 --host-pool（MAIES 目前的 platform/pool，正式機是 gpu-shared）"
    [ -n "$REDIRECT" ] || die "缺 --redirect \"池,池\"（還沒有自己節點、要留在 MAIES 的池）"
    check_pool "$HOST_POOL"
    local out; out="$(mktemp)"; policy_yaml > "$out"
    if [ -n "$APPLY" ]; then
      run kubectl apply -f "$out"
      log "新政策生效後才移除單節點政策（中間不會有 Pod 用錯選擇器）"
      run kubectl delete mutatingadmissionpolicybinding single-node-platform-pool --ignore-not-found
      run kubectl delete mutatingadmissionpolicy single-node-platform-pool --ignore-not-found
    else
      cat "$out"
      echo "[dry-run] kubectl apply -f <上面的 YAML>；再刪除 single-node-platform-pool（policy 與 binding）"
    fi
    rm -f "$out"
  fi
  echo "政策只影響新建立的 Pod：要搬到新節點的服務以 kubectl -n ai-platform rollout restart deploy/<名稱> 重建（文件第 7 節）"
  dry_note
}

cmd_verify() {
  [ -n "$NODE" ] || die "缺 --node"
  log "節點狀態與標籤"
  kubectl get node "$NODE" -o wide
  kubectl get node "$NODE" -L platform/pool,platform/gpu-physical,platform/gpu-source --no-headers
  log "可分配資源（GPU 節點的 nvidia.com/gpu：共享池＝卡數×時間片份數，獨占池＝卡數）"
  kubectl get node "$NODE" -o jsonpath='{.status.allocatable}'; echo
  log "Kueue 配額"
  kubectl get clusterqueue -o custom-columns='佇列:.metadata.name,配額:.spec.resourceGroups[*].flavors[*].resources[*].nominalQuota'
  kubectl get resourceflavor -o custom-columns='池:.metadata.name,節點標籤:.spec.nodeLabels'
  log "池導向政策（單節點政策應已移除或改成 platform-pool-redirect）"
  kubectl get mutatingadmissionpolicy 2>/dev/null || true
  log "各池的節點"
  kubectl get nodes -L platform/pool --no-headers
  log "在 $NODE 上執行的平台 Pod"
  kubectl get pods -A -o wide --field-selector "spec.nodeName=$NODE" | grep -E 'ai-platform|platform-jobs|monitoring|NAMESPACE' || echo "（目前沒有）"
}

cmd_remove() {
  [ -n "$NODE" ] || die "缺 --node"
  log "移除節點 $NODE：先停止排程並把 Pod 移走"
  run kubectl cordon "$NODE"
  run kubectl drain "$NODE" --ignore-daemonsets --delete-emptydir-data --timeout=10m
  run kubectl delete node "$NODE"
  dry_note
  echo "接著在 $NODE 主機上執行：sudo /usr/local/bin/k3s-agent-uninstall.sh"
  echo "並把 Kueue 配額減回（文件第 6 節）；若該池已沒有節點，以 policy --redirect 把該池導回 MAIES"
}

case "$CMD" in
  check) cmd_check ;;
  join) cmd_join ;;
  label) cmd_label ;;
  images) cmd_images ;;
  policy) cmd_policy ;;
  verify) cmd_verify ;;
  remove) cmd_remove ;;
  *) usage ;;
esac
