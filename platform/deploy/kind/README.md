# kind 多節點叢集（WP4 排程與監控，Mac 開發機）

在 Mac 上模擬甲方的 GPU／CPU 叢集：多節點、假 GPU、Kueue 佇列、Prometheus／Grafana／Alertmanager、Mailpit 收告警信。
正式環境（甲方）同樣是 Kubernetes + Kueue，差別只在 GPU 是真的（NVIDIA device plugin、DCGM）。

## 需要

- Docker Desktop（VM 記憶體 8 GB 即可；整個叢集含監控約 2.5–3 GB）
- `brew install kind`（v0.33）、`kubectl`
- Docker 憑證輔助程式有問題時，先設定：
  ```bash
  export DOCKER_CONFIG=<暫存目錄>/docker-anon DOCKER_HOST=unix://$HOME/.docker/run/docker.sock
  ```

## 使用

```bash
./up.sh      # 建立叢集、假 GPU、Kueue、佇列、web-echo、監控（可重複執行）
./down.sh    # 刪除叢集（kind delete cluster --name ai-platform）
```

`kind create cluster` 會把 kubectl 目前的 context 切到 `kind-ai-platform`；刪除叢集時會一併移除。

| 服務 | 位址 |
|---|---|
| Prometheus | http://127.0.0.1:39090 |
| Alertmanager | http://127.0.0.1:39093 |
| Grafana | http://127.0.0.1:33000（帳號 admin，開發用密碼見 `monitoring/grafana.yaml`） |
| Mailpit | http://127.0.0.1:38025 |

## 拓撲

| 節點 | `platform/pool` | 假 GPU | 用途 |
|---|---|---|---|
| ai-platform-control-plane | — | — | API server；監控 NodePort 對外 |
| ai-platform-worker | `cpu-web` | — | 網頁服務（web-echo）、監控堆疊 |
| ai-platform-worker2 | `cpu-data` | — | 資料清洗工作、結構式模型的批次推論 |
| ai-platform-worker3 | `gpu-exclusive` | 2 | 獨占：一件工作一張卡，照順序排隊（影像訓練、LLM serving） |
| ai-platform-worker4 | `gpu-shared` | 4 份 = 1 張 × 時間片 4（WSL2 開發機上是**真 GPU**，見下方） | 共享：推論、自動標註、結構式訓練、小模型 |

- **假 GPU**：`fake-gpus.sh` 以 node status patch 宣告 `nvidia.com/gpu`，並替 GPU 節點加上 `nvidia.com/gpu=present:NoSchedule` taint（只有 GPU 工作會排上去）。
  共享池的份數等同 NVIDIA time-slicing 的 `replicas`；平台的「共享排程設定」改份數時會同步改節點宣告與 Kueue 配額。
  有 `platform/gpu-source=device-plugin` 標籤的節點（真 GPU）只加 taint，不 patch 份數。

## 真 GPU（WSL2 開發機，共享池 ai-platform-worker4）

Windows 開發機（WSL2 + Docker Engine + NVIDIA Container Toolkit）上，共享池節點接主機的 GPU，影像訓練 Job 真的用 GPU；
獨占池（worker3）仍是假 GPU 2 張。節點名稱、標籤、taint、份數（1 張 × 時間片 4）都與假 GPU 時相同，Kueue 配額不變。
不改主機的 Docker daemon 設定：GPU 只在節點容器內部處理。

```bash
./up.sh                                    # 有 /dev/dxg 與 nvidia-smi 時自動做下面兩步（REAL_GPU_NODE= ./up.sh 停用）
# 手動：
./remove-node.sh ai-platform-worker4
REAL_GPU=1 ./add-node.sh ai-platform-worker4 gpu-shared 1   # 掛 /dev/dxg、/usr/lib/wsl，再執行 gpu-node.sh
WITH_GPU_IMAGE=1 SKIP_BUILD=1 NODES=ai-platform-worker4 GPU_NODES=ai-platform-worker4 ./load-trainer-image.sh   # 重建後映像要重新載入
```

- `gpu-node.sh <節點>`（可重複執行）：節點內安裝與主機同版的 NVIDIA Container Toolkit（主機 `apt-get download`）、
  `/usr/lib/wsl/lib` 加進 ldconfig、containerd 預設 runtime 改 nvidia；匯入 `nvcr.io/nvidia/k8s-device-plugin:v0.18.1`；
  加標籤 `platform/gpu-source=device-plugin`；部署 `gpu/nvidia-device-plugin.yaml`（只排到有這個標籤的節點）與
  `gpu/time-slicing.yaml`（ConfigMap `kube-system/nvdp-config`，replicas 4，只在不存在時建立）；等節點回報 `nvidia.com/gpu: 4`。
- **改份數**：平台「共享排程設定」（`kube.py` `configure_shared`）在有真 GPU 節點時，改 `nvdp-config` 並以 Pod 範本註記
  `platform/time-slice-replicas` 重啟 device plugin，同時改節點宣告與 Kueue 配額。plugin 重新註冊前（約 10–20 秒）kubelet 可能短暫回報舊值，
  之後節點、plugin、Kueue 是同一個數字。平台在叢集內的 ServiceAccount 需要 `overlays/kind/rbac-fake-gpu.yaml` 的 kube-system Role。
- **重開機**：節點容器內的安裝與 containerd 設定都在容器的檔案系統，`啟動平台.cmd`（`docker start`）後不必重做；device plugin 由 DaemonSet 重新啟動。
- **限制**：WSL2 只有 `/dev/dxg` 一個裝置，不能指定給某張卡，節點容器內所有用 nvidia runtime 的容器都看得到 GPU
  （沒有要求 `nvidia.com/gpu` 的 Pod 也看得到；平台的 Job 都有 limit，排程數字仍正確）。時間片只是排程份數，
  不隔離記憶體與算力，與 compose 的 Ollama、MONAI Label 共用同一張卡。GPU Dashboard 的卡號仍依開始時間推算（沒有 DCGM）。
- **Kueue v0.19.6**（`kueue/queues.yaml`）：每個池一個 ResourceFlavor、ClusterQueue（`StrictFIFO`）、`platform-jobs` 內同名 LocalQueue。
  GPU 區塊（2026-12-15，`docs/specs/gpu-ticket-vram.md`）：兩個 GPU 池改以節點標籤 `platform/gpu-exclusive`／`platform/gpu-shared` 選節點、
  配額是區塊資源（`platform/gpu-block`、`platform/vram-mib`、`platform/gpu-shared`），並掛放行前檢查 `platform-gpu-placement`
  （平台 API 選區塊、設定 Active；API 沒在跑時 GPU 佇列不放行）。3 張假卡由 `overlays/kind` 的 `GPU_CARDS` 宣告，
  節點資源由平台 API 啟動時宣告（`k8s/components/gpu-blocks/README.md`）。
- **調整順序與暫存**（平台「排程與叢集 → 佇列順序」，API `GET /api/admin/queues`、`PUT /api/admin/queues/{queue}/order`）：
  沒有優先權，Kueue 依 Workload 建立時間放行，所以平台把要往後移的等待中 Job（仍是 `suspend`）刪掉、以新名稱
  `job-{id}-{亂數}` 照原定義重建，相鄰間隔 1.05 秒（建立時間是秒級）。刪除帶 `resourceVersion` 前置條件，
  Job 已被放行就刪不掉，途中有工作開始時回 409 並說明哪些已移到最後。平台標籤不變，Dashboard 與訓練同步照常。
  暫存（`POST …/jobs/{id}/hold`）把排隊中的 Job 定義存進資料表 `job_holds` 並刪除 Job；恢復排隊照原定義重建，排到最後。
  已開始執行的工作不能暫存（不支援中途保存進度）。驗收：`uv run pytest -m kind ../acceptance/test_queue_order_kind.py`（在 `platform/api`）。
- **工作**：只有平台 API 會送工作。每個 Job 帶 `kueue.x-k8s.io/queue-name`、`platform/project-id`、`platform/job-id`、`platform/training-id`（訓練類）、`platform/user`；
  GPU Dashboard 與 Grafana 只讀這些標籤（Mac 上沒有 DCGM）。假工作用 `busybox:1.36`：配置一點記憶體、睡指定秒數、依需要以 1 結束。

## 擴充節點（TC-C01-07）

```bash
./add-node.sh ai-platform-extra-1 cpu-data     # 啟動節點容器、kubeadm join、加標籤、等 Ready
./remove-node.sh ai-platform-extra-1   # 連同節點的 /var volume（節點上的映像）一起刪
```

kind 不支援擴充既有叢集，所以 `add-node.sh` 用與 kind worker 相同的容器參數啟動節點映像再 `kubeadm join`。平台節點清單直接讀 Kubernetes，不需要另外設定。

## 監控與告警

- Prometheus 抓：自身、Alertmanager、Grafana、kube-state-metrics、Kueue controller、每個節點的 kubelet 與 cAdvisor，
  以及平台（`ai-platform`）有 `/metrics` 的服務：api、apisix、keycloak、minio（工作 `ai-platform-pods`，依 Pod 註記探索，見 `platform/deploy/k8s/README.md`「監控」）。
  抓取工作名稱與 Deployment／StatefulSet 同名，方便比對覆蓋率。沒有 `/metrics` 的服務（Mailpit、web-echo、平台的 postgres、orthanc 等）
  以 cAdvisor 的容器指標覆蓋，清單與原因在 `platform/compliance/policy/monitoring.yaml`。覆蓋檢查：`cd platform/compliance && uv run python -m compliance monitoring`。
- 告警：**3 類事件、3 條發送規則**（合約 C-02「定義告警事件分類 3 類、告警發送規則 3 條並各觸發測試 1 次」）。
  告警規則（`monitoring/prometheus.yaml`）以 `category` 標籤分類；Alertmanager（`monitoring/alertmanager.yaml`）的 `route.routes`
  一類一條路由，都寄到維運信箱（開發環境 Mailpit 的 `ops@ai-platform.local`，甲方換成甲方告警信箱），各自設定分組與重寄間隔：

  | 類別（`category`） | 告警規則 | 條件 | 發送規則（路由）的分組 | 重寄間隔 |
  |---|---|---|---|---|
  | `job-failure` 平台工作失敗 | `PlatformJobFailed`（warning） | `platform-jobs` 內有 Job 在最近 15 分鐘內失敗（失敗的 Job 保留 24 小時供查紀錄，15 分鐘後告警自動解除，每次失敗只寄一封） | `alertname, namespace, job_name`：每個 Job 一封 | 4 小時 |
  | `resource` 資源異常 | `HighPodCpu`（warning） | 單一 Pod CPU 使用超過 0.8 核持續 20 秒 | `alertname, namespace, pod, node`：每個 Pod 一封 | 4 小時 |
  | `node` 節點失聯 | `NodeNotReady`（critical） | 節點 Ready≠true 持續 10 秒（controller-manager 的 node-monitor-grace-period 設為 20 秒） | `alertname, node`：每個節點一封 | 4 小時 |

  三條路由的 `group_wait` 5 秒、`group_interval` 1 分鐘；一則告警只走一條路由（不設 `continue`），所以只寄一封。
  沒有 `category` 的告警走最上層的預設路由，仍會寄出。靜態檢查（`platform/compliance/tests/test_monitoring_config.py`）以 amtool
  確認每類告警走到自己的路由，並以 promtool 驗證 `PlatformJobFailed` 只在失敗當下觸發；TC-C02-04（`platform/acceptance/test_tc_c02.py`）
  在叢集上 3 類各觸發 1 次，每類恰好 1 封。
- 重複抑制（`monitoring/alertmanager.yaml`）：同一告警群組只寄一次，`repeat_interval` 4 小時內不重寄、不寄「已解除」；
  節點未就緒時抑制同節點上的 warning。`HighPodCpu` 另設 `keep_firing_for: 5m`、`NodeNotReady` 設 1 分鐘：條件短暫低於門檻再回來
  （例如 CPU 在 0.8 核上下抖動）不會被 Alertmanager 當成新事件重寄。反過來說，同一節點在這段時間內再次失聯也算同一件事，不會再寄。
- Grafana 預設儀表板「平台叢集總覽」：第一屏 GPU 使用率／顯示記憶體／功耗，下面 GPU 區塊（獨佔區塊使用中、共享池 VRAM 與件數）、各池 CPU、記憶體、執行中 GPU 工作（依 Job 標籤）。

## 叢集測試

在 `platform/api` 下用平台 API 的虛擬環境執行（叢集不存在時自動略過）：

```bash
cd platform/api
uv run pytest -m kind ../acceptance/test_tc_a02_gpu.py ../acceptance/test_tc_c01.py ../acceptance/test_tc_c02.py
```

測試在同一個程序裡啟動平台 API（SQLite、測試用簽章金鑰），後端接 `KubernetesJobBackend`，經 API 送工作、查狀態、看 Dashboard。

## 與 compose 堆疊的串接

compose 的 `api` 容器預設沒有連到叢集，工作 API 會回 503「排程服務尚未設定」。叢集與 compose 堆疊都起來後：

```bash
./connect-compose.sh   # 產生 ../local/kubeconfig.kind，以 compose.kind.yaml 重啟 api，並列出 api 看到的節點
```

做的事：`kind get kubeconfig --internal`（位址 `ai-platform-control-plane:6443`）寫到 `deploy/local/kubeconfig.kind`（已在 .gitignore）；
`deploy/local/compose.kind.yaml` 讓 `api` 加入 `kind` Docker 網路、唯讀掛載 kubeconfig，並設定
`JOB_BACKEND=kubernetes`、`KUBECONFIG=/etc/platform/kubeconfig.kind`、`JOB_NAMESPACE=platform-jobs`、`JOB_IMAGE=busybox:1.36`。
之後經 Gateway `POST /api/projects/{id}/jobs` 送出的工作會成為 `platform-jobs` 內的 Kubernetes Job。
解除：`cd ../local && docker compose up -d api`（不帶疊加檔即回到 503 狀態）。重建叢集後 kubeconfig 的憑證會變，要重跑一次。

正式環境（甲方）API 跑在叢集內，使用 in-cluster ServiceAccount（需要 `platform-jobs` 的 Job 建立／刪除、Pod 與 Node 讀取、
Kueue ClusterQueue 修改權限），不需要 kubeconfig。

## 只能在甲方 GPU 上驗證

真實 GPU 偵測與驅動（TC-C01-09）、DCGM 使用率／顯存／溫度（TC-C02-02 的 GPU 類）、Dashboard 的實際 GPU 編號（Mac 上依開始時間推算）、
獨占卡上沒有其他行程（`nvidia-smi`）、時間片的實際效能。所有 Mac* 案例的數字要在甲方重跑。
