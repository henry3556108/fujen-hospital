# 水平擴充（components/autoscaling）

招標九-4（負載平衡）、十一-11（水平擴充）。平台的無狀態服務各有一個 HorizontalPodAutoscaler（HPA）：
**最少 1 份、最多 3 份；所有份數的 CPU 平均使用率超過 requests 的 70% 就加 1 份**，負載下降 5 分鐘後每 2 分鐘縮 1 份。
份數增加後，請求由 Kubernetes Service（HAPI 為 Gateway 的 DNS 服務發現）分到每一份，不需另外設定負載平衡器。

前提：叢集有 metrics-server。k3s 內建（`kubectl get apiservice v1beta1.metrics.k8s.io` 為 `True`、`kubectl top pods -n ai-platform` 有數字）。

## 啟用

在 overlay（例如 `overlays/production/kustomization.yaml`）的 `components` 加一行，再照常 `./deploy.sh production`：

```yaml
components:
  - ../../components/images
  - ../../components/autoscaling
```

元件做的事：
- 新增 6 個 HPA（`hpa.yaml`）。
- 拿掉這 6 個 Deployment 的 `spec.replicas`：份數交給 HPA；否則每次 `helm upgrade` 都會把份數改回 1 而和 HPA 互搶。
- web、ohif 的 CPU requests 由 10m 提高到 50m（HPA 的百分比以 requests 為分母，10m 時開一頁就超過 70%，份數會來回跳）。

不啟用時一切照舊（各 1 份）。停用：從 `components` 拿掉這行再部署，然後 `kubectl -n ai-platform scale deploy/<名稱> --replicas=1` 縮回。

## 各服務能不能多份

| 服務 | 自動擴充 | 依據 |
|---|---|---|
| api | ✔ | 使用者以 Keycloak OIDC Bearer token 呼叫，伺服器端沒有 session；資料都在 PostgreSQL、MinIO。並行處理已以資料庫保證：排程與叢集變更用 `pg_advisory_xact_lock`（`app/scheduling/service.py`）、FHIR 流量告警以唯一鍵防重複（`app/fhir/traffic.py`）、LLM 下載進度與「下載中」狀態寫在資料庫（另一份 API 看得到）。啟動時的 `create_all` 在表已存在時不做事。`/data/objects`（LLM 模型檔）是 RWO 的 local-path PVC：Kubernetes 會把所有 api 份數排在 PVC 所在的同一台節點（同節點可共用 RWO），所以 api 只能在那台節點上擴充。 |
| web | ✔ | nginx 靜態檔。 |
| apisix | ✔ | standalone 模式，路由來自 ConfigMap，每份內容相同；沒有用計數型限流外掛（limit-count 等），不會因多份而放寬限制。 |
| hapi | ✔ | 資料在 PostgreSQL 的 hapi 資料庫；headless Service 讓 Gateway 以 DNS 服務發現分給每一份（TC-C03-11 以 2 份驗收過）。每份 requests 896Mi 記憶體，3 份約 2.7 GB。 |
| fhir-worker | ✔ | 以 `SELECT … FOR UPDATE SKIP LOCKED` 認領到期排程並在同一交易推進下次時間（`app/fhir/scheduler.py`），多份不會重複執行同一排程。 |
| ohif | ✔ | 靜態檔與 ConfigMap 設定。 |
| keycloak | ✘ | 多份需設定 Infinispan 叢集快取（登入 session 存在記憶體），目前沒有設定。 |
| wiki | ✘ | Wiki.js 頁面與渲染快取在各份記憶體內，多份需另開 HA 模式。 |
| inference | ✘ | 模型推送後放在該份的記憶體（`trainer/serve.py`）；查無模型時 API 會補推，所以功能可用，但專案刪除時的卸下只送到其中一份，其他份會留著已刪專案的模型直到重啟，不自動擴充。 |
| monai-autolabel | ✘ | 標籤體積快取在記憶體，多份時同一序列會重複推論（見 `overlays/production/autolabel-monai.yaml`）。 |
| ollama、monai-label | ✘ | 各占 GPU 共享池一份，份數由 GPU 配額決定（`GPU_SHARED_RESERVED`），不能自動加。 |
| postgres、minio、orthanc、mlflow、clamav | ✘ | StatefulSet，有自己的資料目錄。 |

注意事項：
- 同一佇列相鄰提交的 1.05 秒間隔（讓 Kueue 依提交順序排隊，`SAME_QUEUE_GAP_SECONDS`）是各份 API 各自計算；多份 API 在同一秒各自送出工作時，這兩件的先後可能對調（其他工作的順序不受影響）。
- 縮減份數時被停掉的 api 若正在背景下載 LLM 模型，該次下載會中斷，下載紀錄會顯示「下載中斷（服務重新啟動），請重新執行下載」，重新執行即可。
- APISIX 到 api、web 的連線會重複使用（keepalive），少量長連線時流量不一定平均；壓測或多人使用時才看得出分流。

## 單節點示範（目前正式機只有一台也能做）

```bash
kubectl get apiservice v1beta1.metrics.k8s.io       # AVAILABLE 為 True
kubectl -n ai-platform get hpa                      # TARGETS 為「目前%/70%」，REPLICAS 1
kubectl -n ai-platform top pods                     # 各份實際 CPU
# 另開一個終端持續觀察
kubectl -n ai-platform get hpa -w
# 對 Gateway 製造負載（任何壓測工具皆可；以下用 hey，持續 60 秒、50 個並行）
hey -z 60s -c 50 https://<平台網址>/
```

約 30～60 秒後 apisix、web 的 REPLICAS 會由 1 變 2、3；`kubectl -n ai-platform get pods -l app=apisix -o wide` 可看到新的份數（單節點時都在同一台）。
停止負載 5 分鐘後開始每 2 分鐘縮 1 份，回到 1 份。`kubectl -n ai-platform describe hpa apisix` 的 Events 有每次加減份數的原因。

## 正式機以指令手動擴充

**沒有啟用本元件時**（目前正式機），直接改份數：

```bash
kubectl -n ai-platform scale deploy/hapi --replicas=2         # 擴充到 2 份
kubectl -n ai-platform rollout status deploy/hapi             # 等新的份數就緒
kubectl -n ai-platform get deploy hapi; kubectl -n ai-platform get pods -l app=hapi -o wide
kubectl -n ai-platform scale deploy/hapi --replicas=1         # 縮回
```

可擴充的名稱：`api`、`web`、`apisix`、`hapi`、`fhir-worker`、`ohif`（理由見上表；其餘服務不要加份數）。
手動改的份數在下次 `./deploy.sh production`（helm upgrade）時會被 manifest 的 `replicas: 1` 改回。

**啟用本元件後**，HPA 會覆蓋 `kubectl scale` 的結果（下一次評估就改回它算出的份數）。要固定份數請改 HPA 的上下限：

```bash
kubectl -n ai-platform patch hpa hapi -p '{"spec":{"minReplicas":2}}'   # 至少 2 份（max 仍 3）
kubectl -n ai-platform get hpa hapi
kubectl -n ai-platform patch hpa hapi -p '{"spec":{"minReplicas":1}}'   # 恢復
```

長期要改上下限或門檻，改本目錄 `hpa.yaml` 再部署（直接 patch 的值下次部署會被改回）。

## 多台節點時

所有平台 Pod 的 `nodeSelector` 是 `platform/pool: cpu-web`；有多台 cpu-web 節點時，HPA 加出來的份數由 Kubernetes 分散到各台（api 例外，見上表）。
單節點政策 `single-node-platform-pool` 與新增節點步驟另見新增節點文件。
