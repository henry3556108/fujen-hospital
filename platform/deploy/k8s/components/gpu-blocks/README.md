# GPU 區塊（號碼牌排程＋VRAM 區塊）

規格：`docs/specs/gpu-ticket-vram.md` 第 2、9 節。平台只認「區塊」：每個區塊＝所在實體卡＋大小＋池（獨佔／共享），
驗收模式（1 張卡切 3 塊）與正式三卡用同一套。

| 項目 | 做法 |
|---|---|
| 實體卡 | overlay 的 `GPU_CARDS`（`編號:UUID:總量MiB@節點`），部署事實，不在網頁改 |
| 區塊設定 | 平台「GPU 資源設定」（資料表 `gpu_capacity_settings`），`capacity.py` 算出每塊任務上限 |
| 節點 | 平台 API 加標籤 `platform/gpu-exclusive=true`／`platform/gpu-shared=true`、註記 `platform/gpu-capacity`，status patch 宣告 `platform/gpu-block`（獨佔區塊數）、`platform/vram-mib`（共享任務上限總和）、`platform/gpu-shared`（同時執行數） |
| Kueue | ResourceFlavor 以上面兩個標籤選節點；`gpu-exclusive` 配額 `platform/gpu-block`、`gpu-shared` 配額 `platform/vram-mib`＋`platform/gpu-shared`；兩者掛 AdmissionCheck `platform-gpu-placement` |
| 放行 | Kueue 保留配額後，平台 API 同步迴圈依號碼牌選區塊（`api/app/scheduling/placement.py`），Pod 註記 `platform/gpu-blocks`、`platform/gpu-devices`、`platform/vram-limit-mib` → 容器 `PLATFORM_GPU_BLOCKS`、`NVIDIA_VISIBLE_DEVICES`、`PLATFORM_VRAM_LIMIT_MIB` |
| 常駐服務 | Ollama、MONAI Label 不經 Kueue；`NVIDIA_VISIBLE_DEVICES` 指到常駐區塊的卡（`GPU_RESIDENT_DEVICES`，本元件）。單卡（驗收模式）仍各要 1 份 `nvidia.com/gpu`（device plugin time-slicing 不變）；多卡加 `resident-direct/` 子元件，不再要 `nvidia.com/gpu`（見「正式三卡」） |
| 實際用量 | 用量代理（程式 `platform/gpu-usage-agent/`，部署定義 `deploy/production-monitoring/gpu-usage-agent.yaml`，monitoring 命名空間）`GET /usage` |
| GPU Dashboard／叢集節點 | 有區塊設定時以 `GPU_CARDS` 的實體卡呈現（卡數＝`GPU_CARDS` 張數，不是區塊數、也不是 `nvidia.com/gpu` 份數）；每張卡的份數＝獨佔區塊 1＋共享區塊「同時執行數上限」，常駐區塊另加常駐服務的份數（排在最前面，顯示為常駐服務占用） |

驗收模式的切塊是**記帳＋框架層上限**，不是硬體隔離（此卡不支援 MIG）：同一張卡上的工作運算速度會互相影響，
超用由平台的框架層上限（`PLATFORM_VRAM_LIMIT_MIB`）與超用規則處理。

檔案：

- `kustomization.yaml`：元件（api 讀 `gpu-blocks` ConfigMap、常駐服務的卡、Ollama 固定 context）
- `resident-direct/`：子元件，多卡時加在本元件之後：Ollama、MONAI Label 不再要求 `nvidia.com/gpu`
- `kueue-maies.yaml`：正式機 MAIES 的 Kueue 物件（叢集層級，不在 kustomize 裡）
- kind 的對應設定：`platform/deploy/kind/kueue/queues.yaml`、`overlays/kind` 的 `GPU_CARDS`（3 張假卡）

## 正式機切換（MAIES，time-slicing 共享 → 區塊模式）

**只寫步驟，執行前先與使用者確認時間。** 現況（2026-12-15 只讀查詢）：k3s 單節點 `maies`、1 張 RTX PRO 6000
（`GPU-1fbbcd09-2bcd-786d-00fc-41dba2d4f538`，97,887 MiB）；device plugin time-slicing 4 份（`nvidia.com/gpu: 4`）；
節點標籤 `platform/pool=gpu-shared`、`platform/gpu-physical=1`、`platform/gpu-source=device-plugin`；
ClusterQueue `gpu-exclusive`／`gpu-shared` 都是 `nvidia.com/gpu` 配額 1（`~/fujen-prod/cluster/kueue-queues.yaml.20261114`）；
沒有 AdmissionCheck；單節點導向政策 `single-node-platform-pool` 把所有 `platform/pool` 選擇器改成 `gpu-shared`。

新版平台 API 送出的 GPU 工作要求區塊資源、不再要求 `nvidia.com/gpu`，**API 與 Kueue 物件必須同一次切換**：
只換 API 時 GPU 工作永遠排不進舊的 ClusterQueue；只換 Kueue 時舊 API 的工作要 `nvidia.com/gpu`，新的 ClusterQueue 不涵蓋。

### 0. 前置檢查

```bash
nvidia-smi -q -d POWER | grep -i 'power limit'          # 階段 0 已降到 350 W（約 500 W 會斷電）；重開機後要再設
kubectl -n platform-jobs get jobs,workloads              # 不能有排隊中或執行中的 GPU 工作（舊格式的工作切換後放不行）
kubectl get clusterqueue                                  # PENDING WORKLOADS 都是 0
nvidia-smi --query-compute-apps=pid,used_memory --format=csv   # 確認背景 GPU 量測已結束
grep accept-nvidia-visible-devices-envvar /etc/nvidia-container-runtime/config.toml   # 註解或 = true（區塊工作靠 NVIDIA_VISIBLE_DEVICES 選卡；2026-12-15 為預設值）
BK=$HOME/fujen-prod/backups/$(date +%Y%m%d)-gpu-blocks; mkdir -p "$BK"
kubectl get clusterqueue,resourceflavor,localqueue,admissioncheck -o yaml > "$BK/kueue-before.yaml"
kubectl get node maies -o yaml > "$BK/node-before.yaml"
kubectl diff -f ~/fujen-prod/cluster/kueue-queues.yaml.20261114   # 沒有差異＝退回檔與現況一致（只讀比對）
```

平台的排隊中工作若有，先等跑完或取消；暫存（hold）的工作恢復排隊時會以新格式重建，不受影響。

### 1. 部署新版平台（API、網頁、RBAC、本元件）

照正式機一般部署流程（`~/fujen-prod/deploy-*.sh`：備份資料庫 → 建置映像匯入 k3s → `helm upgrade`，kustomize 後處理 overlay）。
overlay 已加 `components/gpu-blocks` 與 `gpu-blocks` ConfigMap（`GPU_CARDS=0:GPU-1fbbcd09-…:97887@maies`）。這一步會：

- `base/rbac.yaml`：API 多了 Workload 讀取與 status 修改、AdmissionCheck status、`nodes`／`nodes/status` patch、`gpu-exclusive` ClusterQueue patch
- Ollama 重啟（環境變數改了）：`OLLAMA_CONTEXT_LENGTH=8192`、`OLLAMA_NUM_PARALLEL=2`、`OLLAMA_MAX_LOADED_MODELS=2`、
  `NVIDIA_VISIBLE_DEVICES=<GPU 0>`。重啟後模型要重新載入（平台「LLM 載入設定」或第一次對話時載入）
- MONAI Label 重啟（`NVIDIA_VISIBLE_DEVICES`），約 30–60 秒載入模型
- API 啟動時 `configure_capacity`：節點加 `platform/gpu-exclusive=true`、`platform/gpu-shared=true`、註記 `platform/gpu-capacity`，
  宣告區塊資源；改 ClusterQueue 配額時若還沒套第 2 步，只記警告「還沒切換到 GPU 區塊模式」，不改。

### 2. 套用 Kueue 物件

```bash
kubectl apply -f ~/fujen-hospital/platform/deploy/k8s/components/gpu-blocks/kueue-maies.yaml
```

- ResourceFlavor `gpu-exclusive`／`gpu-shared` 的 nodeLabels 改成 `platform/gpu-exclusive`／`platform/gpu-shared`
- ClusterQueue 改成區塊配額（驗收模式預設：`platform/gpu-block` 2、`platform/vram-mib` 18,778、`platform/gpu-shared` 4），掛 `platform-gpu-placement`
- 建立 AdmissionCheck `platform-gpu-placement`：**Active 條件由平台 API 設定**（同步迴圈每輪 `ensure_capacity`），
  所以 API 沒在跑時兩個 GPU ClusterQueue 顯示 Inactive、不放行（CPU 佇列不受影響）

API 下一輪同步（或重啟 API）就會把配額改成「GPU 資源設定」的實際值。

### 3. 節點（API 會自動做；API 起不來時可手動）

```bash
kubectl label node maies platform/gpu-exclusive=true platform/gpu-shared=true --overwrite
kubectl annotate node maies platform/gpu-capacity='{"platform/gpu-block": 2, "platform/gpu-shared": 4, "platform/vram-mib": 18778}' --overwrite
kubectl patch node maies --subresource=status --type merge \
  -p '{"status":{"capacity":{"platform/gpu-block":"2","platform/vram-mib":"18778","platform/gpu-shared":"4"}}}'
```

`platform/pool=gpu-shared` 保留（CPU 工作、常駐服務仍用它）；device plugin 與 time-slicing（`nvdp-config`）**不改**：
驗收模式的常駐服務繼續各要 1 份 `nvidia.com/gpu`，區塊工作不要求 `nvidia.com/gpu`、以 `NVIDIA_VISIBLE_DEVICES` 指到卡
（k3s `default-runtime: nvidia`，與 dcgm-exporter 相同）。GPU 工作的 nodeSelector 只有區塊標籤、沒有 `platform/pool`，單節點導向政策不會改到。

### 4. 用量代理

已併入正式機監控堆疊（`platform/deploy/production-monitoring` 的 `gpu-usage-agent.yaml`＋`networkpolicy.yaml`）。
先建置映像並匯入 k3s，再照 `production-monitoring/README.md`「GPU 用量代理」套用：

```bash
cd ~/fujen-hospital
docker build -t platform-gpu-usage-agent:20261215a platform/gpu-usage-agent
docker save platform-gpu-usage-agent:20261215a | sudo k3s ctr -n k8s.io images import -
rsync -a --delete --exclude README.md platform/deploy/production-monitoring/ ~/fujen-prod/monitoring/
kubectl apply -f ~/fujen-prod/monitoring/gpu-usage-agent.yaml -f ~/fujen-prod/monitoring/networkpolicy.yaml
kubectl -n monitoring rollout status ds/gpu-usage-agent
kubectl -n monitoring get endpoints gpu-usage-agent      # maies 的 Pod IP:9411
```

平台 API 以 `gpu-usage-agent.monitoring.svc.cluster.local:9411`（headless，`kube.py` 的 `GPU_USAGE_AGENT_URL`）查；
網路政策 `gpu-usage-agent-from-platform-api` 只開給 `ai-platform` 的 `app=api`（與 api Pod 標籤一致）。讀不到時平台只是沒有實際用量（超用規則不作用），排程不受影響。

### 5. 驗證

```bash
kubectl get admissioncheck platform-gpu-placement -o jsonpath='{.status.conditions[?(@.type=="Active")].status}'   # True
kubectl get clusterqueue                                     # gpu-exclusive、gpu-shared 都 Active
kubectl get node maies -o jsonpath='{.status.allocatable}' | tr , '\n' | grep platform/
kubectl get clusterqueue gpu-shared -o jsonpath='{.spec.resourceGroups[0].flavors[0].resources}'
```

送一件獨佔 1 塊、一件共享的測試工作（驗收案例 E1、S1）：

```bash
kubectl -n platform-jobs get workloads -o custom-columns=NAME:.metadata.name,CHECK:.status.admissionChecks[0].state,BLOCKS:.status.admissionChecks[0].podSetUpdates[0].annotations
kubectl -n platform-jobs get pod -l platform/job-id -o jsonpath='{range .items[*]}{.metadata.name} {.metadata.annotations}{"\n"}{end}'
kubectl -n platform-jobs exec <pod> -- env | grep -E 'NVIDIA_VISIBLE_DEVICES|PLATFORM_'
kubectl -n ai-platform exec deploy/api -- python -c "import urllib.request,socket;print([urllib.request.urlopen(f'http://{a[4][0]}:9411/usage').read() for a in socket.getaddrinfo('gpu-usage-agent.monitoring.svc.cluster.local',9411)])"
```

### 退回（回到 time-slicing 共享）

順序：先退 API（否則新 API 會把節點標籤、資源、配額補回去），再退 Kueue 與節點。

```bash
helm -n ai-platform rollback ai-platform <切換前的 REVISION>     # 舊 API、舊 overlay（Ollama 等也回到舊設定）
kubectl apply -f ~/fujen-prod/cluster/kueue-queues.yaml.20261114   # nvidia.com/gpu 配額、nodeLabels platform/pool、拿掉 admissionChecksStrategy
kubectl delete admissioncheck platform-gpu-placement
kubectl label node maies platform/gpu-exclusive- platform/gpu-shared-
kubectl annotate node maies platform/gpu-capacity-
kubectl patch node maies --subresource=status --type json -p '[
  {"op":"remove","path":"/status/capacity/platform~1gpu-block"},
  {"op":"remove","path":"/status/capacity/platform~1vram-mib"},
  {"op":"remove","path":"/status/capacity/platform~1gpu-shared"}]'
kubectl delete -f ~/fujen-prod/monitoring/gpu-usage-agent.yaml     # 用量代理（可留著，不影響排程）
```

`kubectl apply` 依 last-applied-configuration 合併：從 `kueue-maies.yaml` 換回舊檔時 `admissionChecksStrategy` 會被移除。
退回時若有區塊模式送出的 GPU 工作還在排隊，它們要的是區塊資源，舊 ClusterQueue 放不行：先取消或等跑完。
overlay 的 `components/gpu-blocks` 與 `gpu-blocks` ConfigMap 退回後若要再部署舊版，從 overlay 註解掉。

### 風險與注意

- **API 停止＝GPU 佇列停止放行**：AdmissionCheck 的 Active 與每件工作的區塊都靠平台 API 的同步迴圈；API 重啟期間排隊不前進，已在跑的不受影響。
- **kubelet／k3s 重啟**會清掉 status patch 宣告的區塊資源，API 依節點註記補回（每輪 `ensure_capacity`）；補回前新工作在節點上會 Pending（不是失敗）。
- **不是硬體隔離**：區塊只是記帳；平台範本靠 `PLATFORM_VRAM_LIMIT_MIB`（TensorFlow memory_limit／PyTorch fraction），自訂程式超用由平台停止。常駐服務沒有上限，Ollama 靠固定 context。
- **功耗**：同一張卡同時跑獨佔 2 件＋共享工作＋常駐服務，功耗可能逼近 500 W 斷電點；切換前確認 `nvidia-smi -pl 350` 仍有效（重開機會恢復預設）。
- 正式三卡：見下一節。**不要**同時啟用 `components/gpu-pinned-shared`（它讓常駐服務要 `platform/gpu-shared`，這個名稱在區塊模式是共享池同時執行數）。
- `GPU_RESIDENT_DEVICES` 與常駐區塊（號碼最小的共享區塊）所在卡不同時，API 啟動與每次儲存設定都會記警告
  「常駐區塊 … 但 GPU_RESIDENT_DEVICES＝…」：改 overlay 並重啟 ollama、monai-label。

## 正式三卡（之後換回 3 張卡：GPU 0 共享＋常駐，GPU 1、2 獨佔整張）

**只寫設定，不套用；換卡當天與使用者確認後照做。** 前提：已完成上面的區塊模式切換（Kueue 物件、AdmissionCheck 不用再改，配額由 API 依設定自動改）。

### device plugin 怎麼處理

| 做法 | 說明 |
|---|---|
| **建議：常駐服務不經 device plugin**（`resident-direct/`） | Ollama、MONAI Label 不再要求 `nvidia.com/gpu`，只以 `NVIDIA_VISIBLE_DEVICES=<GPU 0 UUID>` 指到常駐區塊的卡（與區塊工作相同機制）。節點上就沒有任何 Pod 要求 `nvidia.com/gpu`，device plugin 與 `nvdp-config` **原樣保留**（無害；節點會顯示 `nvidia.com/gpu: 12`，平台在區塊模式不讀它）。不必改 kube-system 的任何東西，退回也只是 overlay。 |
| 不建議：device plugin 只留給常駐服務 | 讓 plugin 只看得到 GPU 0（DaemonSet 加 `NVIDIA_VISIBLE_DEVICES=<GPU 0 UUID>`）、time-slicing 2 份，常駐服務各要 1 份。可行但要改 kube-system 的 DaemonSet（叢集層級、helm 外），而且多一個要跟 `GPU_RESIDENT_DEVICES` 保持一致的地方。 |
| 不可以：保留 time-slicing 全部 3 張卡、常駐服務照樣要 `nvidia.com/gpu` | plugin 會自己挑卡並注入 `NVIDIA_VISIBLE_DEVICES`，可能挑到獨佔卡，與 Pod 自己設的值衝突（生效的是哪個取決於 kubelet／runtime 合併順序），常駐服務會吃到獨佔區塊的記憶體。 |

### overlay 設定（`overlays/production/kustomization.yaml`，換卡當天才改）

```yaml
components:
  # …（其他元件不變）
  - ../../components/gpu-blocks
  - ../../components/gpu-blocks/resident-direct   # 新增：常駐服務不要求 nvidia.com/gpu
configMapGenerator:
  - name: gpu-blocks
    options: {disableNameSuffixHash: true}
    literals:
      # nvidia-smi --query-gpu=index,uuid,memory.total --format=csv,noheader,nounits 的結果，編號與 nvidia-smi 一致
      # 2026-11-17～12-02 的 GPU 0 是 GPU-f4da852f-2ec3-18fd-56f6-cbfd5fecaec0；GPU 1、2 的 UUID 換卡當天查
      - GPU_CARDS=0:GPU-f4da852f-2ec3-18fd-56f6-cbfd5fecaec0:97887@maies,1:<GPU 1 UUID>:97887@maies,2:<GPU 2 UUID>:97887@maies
      - GPU_RESIDENT_DEVICES=GPU-f4da852f-2ec3-18fd-56f6-cbfd5fecaec0   # GPU 0：常駐區塊所在卡
```

2026-12-15 以暫存複本驗證過：加 `resident-direct` 後 `kubectl kustomize overlays/production` 的 ollama、monai-label 沒有 `nvidia.com/gpu`，
`NVIDIA_VISIBLE_DEVICES` 取自 `gpu-blocks` 的 `GPU_RESIDENT_DEVICES`，Ollama 環境變數仍是 context 8192／2 個並行／最多 2 個模型。

### 步驟

```bash
nvidia-smi -L; nvidia-smi --query-gpu=index,uuid,memory.total,power.limit --format=csv   # 3 張卡、填 GPU_CARDS
sudo nvidia-smi -i 0,1,2 -pl 350                       # 每張卡都要降功耗（主機斷電紀錄：約 500 W；3 張卡合計更高，先與硬體端確認電源）
kubectl -n platform-jobs get workloads                  # 沒有執行中的 GPU 工作
# 1. 改 overlay（上面兩處）→ 照一般部署流程（helm upgrade＋kustomize 後處理）
# 2. 確認常駐服務重啟後在 GPU 0
kubectl -n ai-platform exec deploy/ollama -- sh -c 'echo $NVIDIA_VISIBLE_DEVICES'
nvidia-smi --query-compute-apps=pid,gpu_uuid,used_memory --format=csv   # ollama、monai-label 的行程都在 GPU 0
# 3. 平台「GPU 資源設定」：區塊清單清空（＝預設：GPU 0 共享、GPU 1、2 各一個獨佔整張）或依需求設定後儲存。
#    沒改的話資料庫裡仍是驗收模式的 3 個區塊（都在 GPU 0），GPU 1、2 不會被使用
# 4. 驗證
kubectl get node maies -o jsonpath='{.metadata.annotations.platform/gpu-capacity}'    # platform/gpu-block 2
kubectl get clusterqueue gpu-exclusive -o jsonpath='{.spec.resourceGroups[0].flavors[0].resources}'
```

GPU Dashboard 顯示 3 張實體卡（不是區塊數、也不是 `nvidia.com/gpu` 的 12 份）；GPU 0 前 2 份是常駐服務。

退回單卡：拿掉 `resident-direct` 那一行、`GPU_CARDS`／`GPU_RESIDENT_DEVICES` 改回單卡值、重新部署，再到「GPU 資源設定」把區塊改回驗收模式（或清空＝單卡預設）。
