#!/usr/bin/env bash
# 產生客戶安裝包（不含平台原始碼）。在我方開發機執行：
#
#   platform/release/build-release.sh [輸出目錄]        預設輸出到 ~/ai-platform-release
#   DEMO_DATA=~/demo-data/hcc-tace-seg platform/release/build-release.sh   一併附上演示資料（也可指向上一版安裝包的 demo-data/）
#   DEMO_LLM_DOCS=~/demo-data/llm-docs                                      一併附上 LLM 演示文件
#
# 1. 從目前的 git commit 取出乾淨的原始碼（未提交的修改不會進安裝包）
# 2. 建置發行版映像：API、trainer、假服務的 Python 程式編譯成機器碼（.so）；網頁是壓縮過的 JS，沒有 source map
# 3. 檢查映像內沒有平台原始碼（.py、Dockerfile、tests、source map）
# 4. 組成安裝包：映像、設定、安裝啟動腳本（ai-platform.sh、開啟平台.sh）、kind／kubectl、Kueue manifest、測試手冊、演示資料
set -euo pipefail
# 剛加入 docker 群組、還沒重新登入時：整支腳本改用 docker 群組身分重新執行一次
if command -v docker >/dev/null && ! docker info >/dev/null 2>&1 && id -nG "$USER" | grep -qw docker \
   && [ -z "${AI_PLATFORM_SG:-}" ] && [ "$(id -u)" -ne 0 ]; then
  exec sg docker -c "AI_PLATFORM_SG=1 $(printf '%q ' "$(readlink -f "$0")" "$@")"
fi
HERE=$(cd "$(dirname "$0")" && pwd)
REPO=$(cd "$HERE/../.." && pwd)
OUT_ROOT=${1:-$HOME/ai-platform-release}
COMMIT=$(git -C "$REPO" rev-parse --short HEAD)
VERSION="$(date +%Y%m%d)-$COMMIT"
NAME="ai-platform-$VERSION"
WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT
DEST="$OUT_ROOT/$NAME"
KUEUE_VERSION=v0.19.6
KIND_VERSION=v0.33.0   # 要能讀 deploy/kind/kind-config.yaml 的 kindest/node:v1.37.0（舊版 kind 載入映像會失敗：unknown containerd config version）

say() { printf '\n== %s %s\n' "$(date '+%H:%M:%S')" "$*"; }
die() { printf "\n!! %s\n" "$*" >&2; exit 1; }

[ -z "$(git -C "$REPO" status --porcelain --untracked-files=no)" ] || echo "注意：有未提交的修改，安裝包只用 HEAD（$COMMIT）的內容"

say "取出 $COMMIT 的原始碼"
git -C "$REPO" archive HEAD platform | tar -x -C "$WORK"
P="$WORK/platform"

say "建置發行版映像"
docker build -q -f "$P/api/Dockerfile" --target release -t ai-platform-api:latest "$P"
docker build -q -f "$P/training/Dockerfile" --target release -t platform-trainer:dev "$P"
docker build -q --target release --build-context releasetools="$P/release" -t ai-platform-fakes:latest "$P/fakes"
docker build -q -t ai-platform-web:latest "$P/web"
# 真實 GPU 模式：MONAI Label 轉接服務（平台程式，編譯）與 GPU 訓練映像要用的平台程式（編譯後的 payload）。
# 大型基底（NGC TensorFlow、PyTorch、MONAI Label、Ollama）不進安裝包，客戶端安裝時從網路下載／建置。
docker buildx build --load -q --target release --build-context releasetools="$P/release" -t platform-autolabel:dev "$P/autolabel/adapter"
docker build -q -f "$P/release/gpu/Dockerfile.payload" -t ai-platform-gpu-payload "$P"
docker build -q -f "$P/release/gpu/Dockerfile.usage-agent" -t platform-gpu-usage-agent:release "$P"

say "檢查映像內沒有平台原始碼"
check() {  # $1 映像 $2 要檢查的目錄（空白分隔）
  local found
  found=$(docker run --rm --entrypoint sh "$1" -c "
    for d in $2; do [ -d \"\$d\" ] || continue
      find \"\$d\" \\( -name '*.py' -o -name '*.pyc' -o -name '*.c' -o -name '*.map' -o -name Dockerfile -o -name 'pyproject.toml' -o -name 'uv.lock' -o -name tests \\) -print
    done" | while read -r f; do
      case "$f" in
        */trainer/templates/*|/app/training-templates/*) ;;   # 訓練範本：契約要求明文（使用者可匯出修改）
        */trainer/vram_guard/sitecustomize.py) ;;   # VRAM 框架上限：sitecustomize 必須是 .py 才會自動匯入（見 training/Dockerfile）
        *) if docker run --rm --entrypoint sh "$1" -c "head -c 60 '$f' 2>/dev/null" | grep -q '入口檔（發行版自動產生）'; then :; else echo "$f"; fi ;;
      esac
    done)
  if [ -n "$found" ]; then echo "$found" | head -20; echo "!! $1 內仍有原始碼，停止"; exit 1; fi
  echo "  $1：沒有平台原始碼"
}
SITE=/app/.venv/lib/python3.12/site-packages
check ai-platform-api:latest "/app/app $SITE/tabular"
check platform-trainer:dev "/app/trainer $SITE/trainer $SITE/tabular"
check ai-platform-fakes:latest "/app/fakes"
check ai-platform-web:latest "/usr/share/nginx/html"
check platform-autolabel:dev "/app/autolabel_adapter"
check platform-gpu-usage-agent:release "/app/gpu_usage_agent"
PAYLOAD="$WORK/trainer-gpu-payload.tar.gz"
cid=$(docker create ai-platform-gpu-payload); docker cp "$cid:/payload.tar.gz" "$PAYLOAD" >/dev/null; docker rm "$cid" >/dev/null
mkdir -p "$WORK/payload" && tar -xzf "$PAYLOAD" -C "$WORK/payload"
left=$(find "$WORK/payload" \( -name '*.py' -o -name '*.c' -o -name '*.pyc' \) ! -path '*/trainer/templates/*' ! -path '*/vram_guard/sitecustomize.py' \
       -exec sh -c 'head -c 60 "$1" | grep -q "入口檔（發行版自動產生）" || echo "$1"' _ {} \;)
[ -z "$left" ] || { echo "$left" | head; die "GPU 訓練 payload 內仍有原始碼"; }
echo "  trainer-gpu payload：沒有平台原始碼"

say "冒煙測試：編譯後的模組可以載入"
docker run --rm --entrypoint /app/.venv/bin/python ai-platform-api:latest -c "import app.main, app.seed, app.db_init, app.storage_init, app.fhir.worker, app.llm.wiki_setup; print('  api OK')"
docker run --rm --entrypoint python platform-trainer:dev -c "import trainer.runner, trainer.serve, trainer.batch, trainer.predict; print('  trainer OK')"
docker run --rm --entrypoint /app/.venv/bin/python ai-platform-fakes:latest -c "import fakes.autolabel, fakes.llm; print('  fakes OK')"
docker run --rm --entrypoint /app/.venv/bin/python platform-autolabel:dev -c "import autolabel_adapter, autolabel_adapter.app, autolabel_adapter.monai; print('  autolabel adapter OK')"
# 用映像本身的啟動指令跑起來（python -m autolabel_adapter）：5 秒內沒有因匯入或入口錯誤而結束才算通過
cid=$(docker run -d platform-autolabel:dev); sleep 5
if [ "$(docker inspect -f '{{.State.Running}}' "$cid")" = true ]; then echo "  autolabel adapter 啟動 OK"; docker rm -f "$cid" >/dev/null
else docker logs "$cid" 2>&1 | tail -5; docker rm -f "$cid" >/dev/null; die "autolabel adapter 用映像的啟動指令跑不起來"; fi
docker run --rm --entrypoint python platform-gpu-usage-agent:release -c "import gpu_usage_agent.agent; print('  gpu usage agent OK')"

say "組成安裝包 $DEST"
rm -rf "$DEST"; mkdir -p "$DEST"/{images,bin,deploy,docs}
echo "$VERSION" > "$DEST/VERSION"
cp "$HERE/ai-platform.sh" "$HERE/開啟平台.sh" "$HERE/安裝.sh" "$HERE/安裝說明.txt" "$DEST/"
chmod +x "$DEST/ai-platform.sh" "$DEST/開啟平台.sh" "$DEST/安裝.sh"   # 安裝.sh：點兩下安裝；開啟平台.sh：點兩下啟動並開網址總覽
# 設定：compose 的 build: 換成 image:（客戶端不建置）；不帶開發機的 .env、憑證、kubeconfig
mkdir -p "$DEST/deploy/local"
(cd "$P/deploy/local" && tar --exclude=.env --exclude=generated --exclude=kubeconfig.kind --exclude=README.md -cf - .) | tar -x -C "$DEST/deploy/local"
mkdir -p "$DEST/deploy/local/llm/preload"
python3 "$HERE/release_compose.py" "$DEST/deploy/local"
cp -r "$P/deploy/kind" "$DEST/deploy/kind"; rm -f "$DEST/deploy/kind/README.md"
# GPU 模組與客戶端建置用的檔案（基底映像與權重在客戶端從網路下載）
mkdir -p "$DEST/lib" "$DEST/gpu/trainer" "$DEST/gpu/monailabel"
cp "$HERE/gpu/gpu.sh" "$DEST/lib/gpu.sh"
cp "$HERE/models.sh" "$HERE/llm_models.py" "$DEST/lib/"   # LLM 模型下載、離線匯出／匯入（./ai-platform.sh models）
# 資料遷移工具（./ai-platform.sh migrate import；保留執行權限）
cp -a "$HERE/migrate" "$DEST/migrate"; rm -rf "$DEST/migrate/__pycache__"
python3 "$HERE/gpu/usage_agent_manifest.py" "$P/deploy/production-monitoring/gpu-usage-agent.yaml" > "$DEST/lib/gpu-usage-agent.yaml"
cp "$HERE/gpu/Dockerfile.trainer-gpu" "$P/training/constraints-gpu.txt" "$P/training/requirements-gpu.txt" "$PAYLOAD" "$DEST/gpu/trainer/"
cp "$P/autolabel/Dockerfile.monailabel" "$DEST/gpu/monailabel/"; cp -r "$P/autolabel/monailabel" "$DEST/gpu/monailabel/monailabel"
chmod +x "$DEST"/deploy/kind/*.sh "$DEST/deploy/local/platform-host.sh"
curl -fsSL -o "$DEST/deploy/kueue-manifests.yaml" "https://github.com/kubernetes-sigs/kueue/releases/download/$KUEUE_VERSION/manifests.yaml"
KIND_BIN=${KIND_BIN:-$(command -v kind || true)}; KUBECTL_BIN=${KUBECTL_BIN:-$(command -v kubectl || true)}
[ -x "$KIND_BIN" ] && [ -x "$KUBECTL_BIN" ] || die "找不到 kind 或 kubectl：放進 PATH，或用 KIND_BIN=… KUBECTL_BIN=… 指定"
kv=$("$KIND_BIN" version | awk '{print $2}')
[ "$kv" = "$KIND_VERSION" ] || die "kind 版本是 $kv，安裝包需要 $KIND_VERSION（可用上一版安裝包的 bin/kind，或從 https://github.com/kubernetes-sigs/kind/releases 下載）"
cp "$KIND_BIN" "$KUBECTL_BIN" "$DEST/bin/"

say "匯出映像（約 5 分鐘）"
docker save ai-platform-api:latest ai-platform-web:latest ai-platform-fakes:latest platform-autolabel:dev platform-gpu-usage-agent:release | gzip -1 > "$DEST/images/platform.tar.gz"
docker save platform-trainer:dev | gzip -1 > "$DEST/images/trainer.tar.gz"

cp "$HERE/測試手冊.md" "$DEST/docs/"
cp "$REPO/docs/delivery/第三方授權清單.md" "$DEST/docs/" 2>/dev/null || true
if [ -n "${DEMO_DATA:-}" ]; then
  say "附上演示資料"
  D="$DEST/demo-data"
  if [ -d "$DEMO_DATA/影像-訓練" ]; then
    # 已是安裝包裡的格式（例如上一版安裝包的 demo-data/）：原樣複製
    cp -r "$DEMO_DATA" "$D"
  else
  mkdir -p "$D/影像-訓練" "$D/影像-測試" "$D/專家標註-參考"
  for split in train test; do
    t=$([ $split = train ] && echo 影像-訓練 || echo 影像-測試)
    for pdir in "$DEMO_DATA/dicom/$split"/*/; do
      id=$(basename "$pdir")
      cp -r "$pdir/CT" "$D/$t/$id"
      cp -r "$pdir/SEG" "$D/專家標註-參考/$id"
    done
  done
  cp "$DEMO_DATA/clinical.csv" "$D/臨床資料.csv"
  cp "$DEMO_DATA/README.md" "$D/README.md"
  fi
  # LLM 演示文件（模擬病歷、研究文件、Wiki、工作流）：DEMO_LLM_DOCS 指定
  [ -n "${DEMO_LLM_DOCS:-}" ] && [ -d "$DEMO_LLM_DOCS" ] && cp -r "$DEMO_LLM_DOCS" "$D/LLM文件"
  # 備份檔、編輯器暫存檔不給客戶
  find "$D" -type f \( -name '*.bak*' -o -name '*~' -o -name '.*.swp' \) -print -delete
fi

(cd "$DEST" && find . -type f ! -name SHA256SUMS -print0 | sort -z | xargs -0 sha256sum > SHA256SUMS)
say "完成"
du -sh "$DEST"
echo "$DEST"
