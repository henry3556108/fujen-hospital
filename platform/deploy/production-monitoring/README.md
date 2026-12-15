# 正式機監控與告警通知（production-monitoring）

招標十-2（Grafana）、十-4、十一-9（告警通知：Email 或通訊軟體）。正式機的監控堆疊不在平台的 Helm release 內，
以本目錄 `kubectl apply -k` 部署（正式機上的副本是 `~/fujen-prod/monitoring`）。

| 元件 | 用途 | 網頁 |
|---|---|---|
| Prometheus、Alertmanager、kube-state-metrics | 指標、3 類告警規則與 3 條發送規則 | 僅叢集內 |
| Grafana | 儀表板「平台叢集總覽」 | `https://<主機>:3443` |
| Mailpit | 叢集內收信伺服器（SMTP `mailpit.monitoring.svc:1025`）與收件匣 | `https://<主機>:8025`（basicAuth） |
| alert-webhook | 通訊軟體通知的示範接收端，列出收到的 Webhook 訊息 | `https://<主機>:8026`（basicAuth） |
| dcgm-exporter | 每台 GPU 節點的 GPU 使用率、顯存、溫度、功耗 | 僅叢集內 |

`base/` 是 `platform/deploy/kind/monitoring` 的複本；要改請改 kind 的檔再複製（`platform/compliance/tests/test_production_monitoring.py` 檢查兩邊一致）。

## 套用到正式機

```bash
# 1. Traefik 加兩個入口（8025、8026）。取代 ~/fujen-prod/cluster/traefik-config.yaml
cp platform/deploy/production-monitoring/traefik-config.yaml ~/fujen-prod/cluster/traefik-config.yaml
kubectl apply -f ~/fujen-prod/cluster/traefik-config.yaml
kubectl -n kube-system rollout status deploy/traefik

# 2. Mailpit／Webhook 記錄器網頁的帳密（htpasswd 格式；密碼自訂，不寫進檔案）
read -rsp '監控網頁密碼：' PW; echo
printf 'ops:%s\n' "$(openssl passwd -apr1 "$PW")" > /tmp/users
kubectl -n monitoring create secret generic monitoring-ui-auth --from-file=users=/tmp/users
rm /tmp/users; unset PW

# 3. 監控堆疊（整個目錄取代 ~/fujen-prod/monitoring；Secret grafana-admin 沿用既有的）
rsync -a --delete --exclude README.md platform/deploy/production-monitoring/ ~/fujen-prod/monitoring/
kubectl apply -k ~/fujen-prod/monitoring
# Alertmanager 不會自動重讀設定；Prometheus 的 Pod 範本版本號變了會自動換新
kubectl -n monitoring rollout restart deploy/alertmanager deploy/grafana
kubectl -n monitoring rollout status deploy/alertmanager
kubectl -n monitoring get pods -o wide        # 多出 mailpit、alert-webhook、dcgm-exporter-xxxxx
```

平台 API 的 FHIR 流量告警寄信（`ALERT_SMTP_*`）：base 預設已指到 Mailpit。正式 overlay
（`overlays/production/kustomization.yaml` 的 api-env）若還有 `ALERT_SMTP_HOST=`（空）、`ALERT_EMAIL_TO=`（空）這幾行，
要刪掉（改用 base 預設）或填院方 SMTP，然後重新部署平台（`./deploy.sh production`）。

網頁「系統監控」的連結：overlay 的 web Deployment 加環境變數
`WEB_MAILPIT_URL=https://<主機>:8025`、`WEB_ALERT_WEBHOOK_URL=https://<主機>:8026`。

## GPU 用量代理（gpu-usage-agent，2026-12-15）

GPU 區塊（`../k8s/components/gpu-blocks/README.md`）的超用規則與最高用量要讀每個工作實際的 VRAM：
`gpu-usage-agent.yaml`（DaemonSet＋headless Service `gpu-usage-agent:9411`，每台 GPU 節點一份）每 5 秒跑
`nvidia-smi --query-compute-apps`，以 `/proc/<pid>/cgroup` 對出 Pod，`GET /usage` 回報；平台 API（`kube.py` 的
`GPU_USAGE_AGENT_URL`，預設 `http://gpu-usage-agent.monitoring.svc.cluster.local:9411`）解析 Service 的每個 Pod IP 逐一查詢。
連入只開給 `ai-platform` 命名空間的 `app=api`（`networkpolicy.yaml` 的 `gpu-usage-agent-from-platform-api`）。

映像是平台自建的（程式在 `platform/gpu-usage-agent/`），**套用監控堆疊前先建置並匯入 k3s**，否則 Pod 會停在 ErrImageNeverPull／ImagePullBackOff
（不影響其他監控元件；平台只是讀不到用量，超用規則不作用）：

```bash
TAG=20261215a          # 與 gpu-usage-agent.yaml 的 image 相同；改程式時換新 tag 並同步改 yaml
docker build -t platform-gpu-usage-agent:$TAG platform/gpu-usage-agent
docker save platform-gpu-usage-agent:$TAG | sudo k3s ctr -n k8s.io images import -
# 之後照上面「套用到正式機」第 3 步（rsync＋kubectl apply -k ~/fujen-prod/monitoring）
kubectl -n monitoring rollout status ds/gpu-usage-agent
kubectl -n monitoring get endpoints gpu-usage-agent        # 每台 GPU 節點一個 IP:9411
# 平台 API 讀得到（與 API 同一條網路政策路徑）：
kubectl -n ai-platform exec deploy/api -- python -c "import socket,urllib.request as u;print([u.urlopen(f'http://{a[4][0]}:9411/usage',timeout=3).read()[:300] for a in socket.getaddrinfo('gpu-usage-agent.monitoring.svc.cluster.local',9411)])"
```

只套這一個元件（不動其他監控）：`kubectl apply -f ~/fujen-prod/monitoring/gpu-usage-agent.yaml -f ~/fujen-prod/monitoring/networkpolicy.yaml`。
退回：`kubectl delete -f ~/fujen-prod/monitoring/gpu-usage-agent.yaml`、`kubectl -n monitoring delete networkpolicy gpu-usage-agent-from-platform-api`
（平台讀不到用量時 `gpu_usage()` 回空，排程不受影響）。

## 驗證

```bash
# GPU 指標（dcgm-exporter 啟動約 30 秒）
kubectl get --raw '/api/v1/namespaces/monitoring/services/prometheus:9090/proxy/api/v1/query?query=DCGM_FI_DEV_GPU_UTIL'
# 對照：主機上
nvidia-smi --query-gpu=index,utilization.gpu,memory.used,temperature.gpu,power.draw --format=csv
# Alertmanager 設定（三類告警各一條路由：job-failure→ops-email-webhook、resource→ops-webhook、node→ops-email）
kubectl -n monitoring exec deploy/alertmanager -- amtool config show --alertmanager.url=http://localhost:9093
```

- 告警信：觸發任一告警（例如讓一個訓練工作失敗→PlatformJobFailed），在 `https://<主機>:8025` 收件匣看到主旨
  `[FIRING:1] PlatformJobFailed …`；同一則也出現在 `https://<主機>:8026`（來源「Alertmanager」）。
- FHIR 流量告警：管理後台「API Gateway 路由與流量門檻」（/admin/fhir/gateway）把「每人每分鐘門檻」調低後連續查詢 FHIR，
  「FHIR 流量監測與告警」（/admin/fhir/alerts）點告警看詳情，「通知狀態」顯示「已寄出」，
  Mailpit 收到主旨「[AI 平台] FHIR 流量異常：專案 …」。

## 選擇每一類告警的發送管道（招標十-4）

`base/alertmanager.yaml` 定義三種管道組合：`ops-email`（只寄 Email）、`ops-webhook`（只送通訊軟體）、
`ops-email-webhook`（兩者都送）。`route.routes` 一類告警一條，改該條的 `receiver` 就換管道
（預設：平台工作失敗→Email＋通訊軟體、資源異常→通訊軟體、節點失聯→Email）。改 kind 的檔再複製到 `base/`，
`kubectl apply -k` 後 `rollout restart deploy/alertmanager`。

平台「系統監控」頁的「告警分類與發送管道」讀同一份 ConfigMap（`alertmanager.yaml` 內的 Role 只給平台 API 讀
`alertmanager-config` 這一份），列出每類目前的管道、分組與重送間隔；Webhook 網址不顯示。

## 改成院方的正式通知管道

### Email（院方 SMTP）

- Alertmanager：`base/alertmanager.yaml` 的 `global.smtp_smarthost`、`smtp_from`、需要帳密時 `smtp_auth_username`／
  `smtp_auth_password_file`（密碼放 Secret 掛進容器，不寫在 ConfigMap）、`smtp_require_tls`，以及 `ops-email`、`ops-email-webhook` 的 `to`。
  改完 `kubectl apply -k` 後 `rollout restart deploy/alertmanager`。
- 平台 API：overlay 的 api-env 改 `ALERT_SMTP_HOST`、`ALERT_SMTP_PORT`、`ALERT_EMAIL_FROM`、`ALERT_EMAIL_TO`（多位以逗號分隔）。

### 通訊軟體（Webhook）

| 管道 | Alertmanager（`base/alertmanager.yaml` 的 receiver） | 平台 API（overlay 的 api-env） |
|---|---|---|
| Microsoft Teams（工作流程 Workflows 的 Webhook） | `msteamsv2_configs: [{webhook_url: …}]`（範例已註解在檔內） | `ALERT_WEBHOOK_URL=<Workflows 網址>`、`ALERT_WEBHOOK_FORMAT=teams` |
| Slack（Incoming Webhook） | `slack_configs: [{api_url: …, channel: …}]`（範例已註解在檔內） | `ALERT_WEBHOOK_URL=<Webhook 網址>`、`ALERT_WEBHOOK_FORMAT=slack` |
| LINE（Messaging API） | Alertmanager 沒有內建 LINE；可另設轉送服務，或先以 Email／Teams 通知 | `ALERT_WEBHOOK_FORMAT=line`、`ALERT_LINE_TO=<userId 或 groupId>`；channel access token 放 Secret（下方） |
| 其他接受 JSON 的系統 | `webhook_configs: [{url: …}]`（Alertmanager 標準 JSON） | `ALERT_WEBHOOK_URL=<網址>`、`ALERT_WEBHOOK_FORMAT=generic`（`{"text","title","body","source"}`） |
| 叢集內示範接收端 | 已啟用：`http://alert-webhook.monitoring.svc:8080/alertmanager` | `ALERT_WEBHOOK_URL=http://alert-webhook.monitoring.svc:8080/platform`（預設不啟用） |

需要 token 的管道（LINE、或要求 Bearer 驗證的 Webhook）：

```bash
read -rsp 'token：' T; echo
kubectl -n ai-platform create secret generic alert-webhook --from-literal=token="$T"; unset T
kubectl -n ai-platform rollout restart deploy/api
```

平台 API 同時設定 Email 與 Webhook 時兩邊都送，任一管道送達就顯示「已寄出」；Webhook 設定錯誤（格式不支援、LINE 少了 token 或對象）
時只停用 Webhook 並記在 API 日誌，不影響 Gateway。院外網址要在院方防火牆開放 api 與 alertmanager 的對外連線。
