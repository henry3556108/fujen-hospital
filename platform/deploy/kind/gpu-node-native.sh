#!/usr/bin/env bash
# 在 kind 叢集加入一個接上主機真 NVIDIA GPU 的節點（Ubuntu 實體機；WSL2 請用 REAL_GPU=1 add-node.sh＋gpu-node.sh）。可重複執行。
#   ./gpu-node-native.sh            節點名稱 ai-platform-gpu，看得到主機全部的卡
#
# 作法（2026-12-16 在 RTX PRO 6000 Blackwell＋kindest/node:v1.37.0 實測）：
#   1. 節點容器以 Docker 的 nvidia runtime 啟動（--runtime=nvidia、NVIDIA_VISIBLE_DEVICES=all）：驅動程式庫與 /dev/nvidia* 由主機帶入
#   2. 節點內安裝與主機同版本的 NVIDIA Container Toolkit（主機 apt-get download 的 .deb），containerd 預設 runtime 改為 nvidia
#   3. kubeadm join、節點標籤：platform/gpu-exclusive＝platform/gpu-shared＝true（單一 GPU 節點兩池都在這裡，
#      實際用哪張卡由平台的區塊配置以 NVIDIA_VISIBLE_DEVICES 指定）、platform/gpu-physical＝卡數、taint nvidia.com/gpu
#   4. NVIDIA device plugin（映像由主機拉好再匯入節點）
# 需要：主機已裝 NVIDIA 驅動與 NVIDIA Container Toolkit，且 Docker 已登錄 nvidia runtime（ai-platform.sh prepare 會做）。
# 不改主機 Docker daemon 的預設 runtime。
set -euo pipefail
cd "$(dirname "$0")"
CLUSTER=ai-platform
CONTEXT="kind-$CLUSTER"
NODE="${NODE:-ai-platform-gpu}"
PLUGIN_IMAGE="${PLUGIN_IMAGE:-nvcr.io/nvidia/k8s-device-plugin:v0.18.1}"
TOOLKIT_VERSION="${TOOLKIT_VERSION:-$(dpkg-query -W -f='${Version}' nvidia-container-toolkit 2>/dev/null || true)}"
DEB_DIR="${DEB_DIR:-$HOME/.cache/ai-platform/gpu-debs/$TOOLKIT_VERSION}"
PACKAGES="nvidia-container-toolkit nvidia-container-toolkit-base libnvidia-container1 libnvidia-container-tools"
k() { kubectl --context "$CONTEXT" "$@"; }
log() { printf '[%s] %s\n' "$(date +%H:%M:%S)" "$*"; }
die() { printf '!! %s\n' "$*" >&2; exit 1; }

command -v nvidia-smi >/dev/null && nvidia-smi -L >/dev/null 2>&1 || die "主機的 nvidia-smi 無法執行：請先執行 ./ai-platform.sh prepare 安裝 NVIDIA 驅動並重開機"
docker info --format '{{json .Runtimes}}' | grep -q '"nvidia"' || die "Docker 沒有 nvidia runtime：請先執行 ./ai-platform.sh prepare"
[ -n "$TOOLKIT_VERSION" ] || die "主機沒有安裝 nvidia-container-toolkit：請先執行 ./ai-platform.sh prepare"
CARDS=$(nvidia-smi -L | wc -l)

if ! docker ps -a --format '{{.Names}}' | grep -qx "$NODE"; then
  IMAGE=$(docker inspect "$CLUSTER-control-plane" --format '{{.Config.Image}}')
  log "啟動 GPU 節點 $NODE（$CARDS 張卡）"
  docker run -d --name "$NODE" --hostname "$NODE" --network kind --privileged \
    --runtime=nvidia -e NVIDIA_VISIBLE_DEVICES=all -e NVIDIA_DRIVER_CAPABILITIES=all \
    --security-opt seccomp=unconfined --security-opt apparmor=unconfined --security-opt label=disable \
    --tmpfs /run --tmpfs /tmp --volume /var --volume /lib/modules:/lib/modules:ro \
    --cgroupns=private --restart=on-failure:1 -e container=docker \
    --label "io.x-k8s.kind.cluster=$CLUSTER" --label io.x-k8s.kind.role=worker \
    "$IMAGE" >/dev/null
else
  docker start "$NODE" >/dev/null
fi
for _ in $(seq 1 60); do docker exec "$NODE" systemctl is-active containerd >/dev/null 2>&1 && break; sleep 1; done
docker exec "$NODE" nvidia-smi -L >/dev/null 2>&1 || die "$NODE 裡看不到 GPU（docker run --runtime=nvidia 失敗？）"

if ! docker exec "$NODE" sh -c 'command -v nvidia-ctk' >/dev/null 2>&1; then
  log "$NODE：安裝 NVIDIA Container Toolkit $TOOLKIT_VERSION（同主機版本）"
  mkdir -p "$DEB_DIR"
  if ! ls "$DEB_DIR"/*.deb >/dev/null 2>&1; then
    (cd "$DEB_DIR" && apt-get download $(for p in $PACKAGES; do printf '%s=%s ' "$p" "$TOOLKIT_VERSION"; done) >/dev/null) \
      || die "下載 NVIDIA Container Toolkit .deb 失敗（需要網路與 NVIDIA apt 來源；ai-platform.sh prepare 會設定）"
  fi
  docker exec "$NODE" mkdir -p /opt/debs   # 不放 /tmp：節點的 /tmp 是 tmpfs
  for f in "$DEB_DIR"/*.deb; do docker exec -i "$NODE" sh -c "cat > /opt/debs/$(basename "$f")" < "$f"; done
  docker exec "$NODE" sh -c 'dpkg -i /opt/debs/*.deb >/dev/null'
fi
if ! docker exec "$NODE" grep -qs 'default_runtime_name = "nvidia"' /etc/containerd/conf.d/99-nvidia.toml; then
  log "$NODE：containerd 預設 runtime 改為 nvidia"
  docker exec "$NODE" nvidia-ctk runtime configure --runtime=containerd --set-as-default >/dev/null 2>&1
  docker exec "$NODE" systemctl restart containerd
  for _ in $(seq 1 60); do docker exec "$NODE" systemctl is-active containerd >/dev/null 2>&1 && break; sleep 1; done
fi

if ! k get node "$NODE" >/dev/null 2>&1; then
  log "$NODE：加入叢集"
  JOIN=$(docker exec "$CLUSTER-control-plane" kubeadm token create --print-join-command)
  # shellcheck disable=SC2086
  docker exec "$NODE" $JOIN --ignore-preflight-errors=all >/dev/null
  for _ in $(seq 1 60); do k get node "$NODE" >/dev/null 2>&1 && break; sleep 2; done
fi
k label node "$NODE" platform/pool=gpu-shared platform/gpu-exclusive=true platform/gpu-shared=true \
  platform/gpu-source=device-plugin "platform/gpu-physical=$CARDS" --overwrite >/dev/null
k taint node "$NODE" nvidia.com/gpu=present:NoSchedule --overwrite >/dev/null
k wait --for=condition=Ready "node/$NODE" --timeout=240s >/dev/null

# 公開映像：主機拉好再匯入（docker save 指定平台，避免多平台映像缺層：kind load 會失敗）
docker image inspect "$PLUGIN_IMAGE" >/dev/null 2>&1 || docker pull -q "$PLUGIN_IMAGE" >/dev/null
if ! docker exec "$NODE" ctr -n k8s.io images ls -q "name==$PLUGIN_IMAGE" | grep -q .; then
  log "$NODE：匯入 $PLUGIN_IMAGE"
  docker save --platform linux/amd64 "$PLUGIN_IMAGE" \
    | docker exec -i "$NODE" ctr -n k8s.io images import --digests --snapshotter=overlayfs - >/dev/null
fi
k get configmap -n kube-system nvdp-config >/dev/null 2>&1 || k apply -f gpu/time-slicing.yaml >/dev/null
k apply -f gpu/nvidia-device-plugin.yaml >/dev/null
k -n kube-system rollout status ds/nvidia-device-plugin-daemonset --timeout=180s >/dev/null
for _ in $(seq 1 60); do
  got=$(k get node "$NODE" -o jsonpath='{.status.allocatable.nvidia\.com/gpu}')
  [ -n "$got" ] && [ "$got" != 0 ] && break; sleep 2
done
[ -n "${got:-}" ] && [ "$got" != 0 ] || die "$NODE 沒有回報 nvidia.com/gpu（看 kube-system 的 nvidia-device-plugin log）"
log "$NODE：真 GPU $CARDS 張（nvidia.com/gpu=$got）"
