# GPU 資源分配：號碼牌排程與 VRAM 預估　實作文件

版本：v2（2026-12-15）。依使用者上傳的草案 v1 修訂，差異見第 0 節。
狀態：階段 0 已在正式機實測（第 6 節）；階段 1～3 實作中。

---

## 0. 與草案 v1 的差異（已與使用者確認）

| # | 修訂 | 原因 |
|---|---|---|
| D1 | 改以「**區塊**」為單位：每個區塊＝所在實體卡＋大小＋池（獨佔／共享） | 單卡與三卡同一套邏輯 |
| D2 | **驗收模式**（現在 1 張卡）：GPU 0 切 3 塊＝獨佔 ×2＋共享 ×1；**正式三卡**：GPU 1、2 獨佔整張、GPU 0 共享 | 正式機現在只有 1 張 RTX PRO 6000（96 GB） |
| D3 | 驗收模式的切塊是**記帳＋框架層上限**，不是硬體隔離；運算速度會互相影響 | 此卡 VBIOS 不支援 MIG（`docs/delivery/GPU-MIG說明.md`） |
| D4 | 平台範本**全部是 Keras／TensorFlow**；框架層上限以 TensorFlow `set_logical_device_configuration(memory_limit=…)` 為主，PyTorch `set_per_process_memory_fraction` 給自訂程式用 | 實測與程式確認（6.2 T0-7） |
| D5 | 階段 0 在**正式機**做（唯一有實體 GPU 的機器），先 `nvidia-smi -pl 350` 降功耗 | 主機約 500 W 會斷電；安裝包的 kind 是假 GPU |
| D6 | Ollama 必須固定 context 長度與同時請求數，否則一個 27B 模型可吃掉 59 GB | 6.2 T0-3 實測 |
| D7 | 驗收案例數字依區塊大小改寫（第 7 節） | 驗收模式每塊只有約 30 GB |

R1～R10 其餘規則不變；5% 緩衝採「讀法 A」（誰都不能用，常駐服務另外扣）。

---

## 1. 規則（同 v1）

R1 兩池各自發號碼牌；R2 嚴格照號碼；R3 資源夠才放行；R4 超過上限送出即失敗；R5 後台可調排隊中順序、不中斷執行中；
R6 獨佔池以「張數 × 每張 VRAM」申請，最多＝獨佔區塊數（驗收模式 2、正式 2）；R7 每張卡扣驅動後保留 5%；
R8 共享池看 VRAM，時間片份數只當同時執行數上限；R9 常駐服務（Ollama、MONAI Label）不拿號碼牌，從共享區塊扣；
R10 VRAM 預估：後台覆寫 → 使用者指定 → 歷史 → 對照表 → 範本預設，不試跑。

---

## 2. 容量怎麼算

### 2.1 實體卡

```
可分配   = 卡片總量 − 驅動保留
安全緩衝 = 可分配 × 緩衝比例（5%）
任務空間 = 可分配 − 安全緩衝
```

### 2.2 區塊

區塊設定是一份清單：`[{card, pool, size_mib}]`。同一張卡上的區塊大小總和不能超過該卡的任務空間；`size_mib` 留空＝「這張卡剩下的全部」（每張卡最多一個）。

| 池 | 每塊任務上限 | 池的總量 |
|---|---|---|
| 獨佔 | 區塊大小 | 區塊數（一個任務最多申請＝區塊數張） |
| 共享 | 區塊大小 − 常駐服務保留總和 | 共享區塊任務上限總和（記 VRAM）；同時執行數上限另計 |

### 2.3 兩種配置（以實測值計算，見 6.2）

驗收模式（GPU 0：97,887 MiB）：

| 項目 | 數值 |
|---|---|
| 驅動保留 | 512 MiB（實測閒置 18 MiB；保留一點給 persistence daemon 與驅動） |
| 可分配 | 97,375 MiB |
| 安全緩衝 5% | 4,869 MiB |
| 任務空間 | 92,506 MiB（約 90.3 GB） |
| 區塊 1：獨佔 | 30,720 MiB（30 GB） |
| 區塊 2：獨佔 | 30,720 MiB（30 GB） |
| 區塊 3：共享（其餘） | 31,066 MiB |
| 常駐保留：Ollama | 16,384 MiB（固定 context 後的上限，見 T0-3） |
| 常駐保留：MONAI Label | 8,192 MiB（實測 5,933 MiB＋餘裕） |
| **共享池任務上限** | **6,490 MiB** ← 太小，見 2.4 |

正式三卡：GPU 1、2 各一塊獨佔（任務空間整張，約 90 GB）；GPU 0 一塊共享，任務上限＝約 90 GB − 常駐 24 GB ≈ 66 GB。

### 2.4 驗收模式的區塊大小（待使用者確認）

共享區塊要放常駐服務（約 24 GB），所以驗收模式建議 **獨佔 24 GB × 2、共享其餘（約 44 GB，扣常駐後任務約 20 GB）**。
T0-6 實測（6.3）：除了 resnet50 的 512 分割／偵測（約 27 GB，需申請 2 塊），所有範本組合都放得進 24 GB 的一塊。區塊大小可在設定頁調整。

---

## 3. 設定（取代「共享排程設定」）

| 欄位 | 預設 | 說明 |
|---|---|---|
| `driver_reserve_mib` | 512 | 每張卡驅動保留 |
| `safety_margin_pct` | 5 | 安全緩衝比例 |
| `resident_reserve_mib` | `{"ollama": 16384, "monai-label": 8192}` | 常駐服務保留（從共享區塊扣） |
| `blocks` | 驗收模式三塊 | 區塊清單：卡（UUID 或編號）、池、大小（MiB，或留空＝其餘） |
| `max_concurrent_shared` | 4 | 共享池同時執行數上限（＝現在的時間片份數） |
| `job_timeout_minutes` | 60 | 沿用 |

實體卡清單（UUID、總量、所在節點）是部署事實，由 overlay 的環境變數 `GPU_CARDS` 提供（例：`GPU-1fbbcd09…:97887@maies`），不在網頁上改。
畫面即時顯示每張卡的任務空間、每個區塊的任務上限、共享池任務上限。
改設定時，若排隊中的任務會超過新上限，先列出並請 Admin 確認，確認後這些任務失敗並通知（R4）。

---

## 4. VRAM 需求來源（同 v1 4.1～4.3）

對照表的鍵：`範本 × 骨幹 × 影像大小 × batch × GPU 型號`（v1 漏了骨幹；實測骨幹差異最大）。
查到的值＋CUDA context（TensorFlow 約 554 MiB、PyTorch 約 676 MiB）＋15% 係數。

---

## 5. 實作

### 5.1 資料（`api/app/scheduling/models.py`，新欄位由 `db_init.add_columns` 補上）

- `Job` 加：`ticket_no`（每池遞增，送出時發）、`gpu_count`、`vram_mib`（每張）、`vram_source`、`peak_vram_mib`、`queue_position`（調整後的目前順位，可由 Kueue 順序推算則不存）。
- 新表 `gpu_capacity_settings`（單列）：第 3 節欄位。部署時若只有舊的 `shared_scheduling_settings`，搬 `time_slice_replicas`→`max_concurrent_shared`、`job_timeout_minutes`。
- 新表 `vram_benchmarks`：`template, backbone, image_size, batch_size, gpu_product, peak_mib, measured_at, measured_by`。第 6.2 T0-6 的結果當初始資料。
- 新表（或 Job 欄位）`ticket_counters`：`pool → next_no`，取號在同一交易內 `SELECT … FOR UPDATE`。

### 5.2 Kubernetes 端（`kube.py`、`backend.py`）

- **節點選擇**：GPU 任務不再用 `platform/pool` 選節點（單節點只能有一個值）。改用區塊所在節點的標籤：`platform/gpu-blocks-exclusive=true`、`platform/gpu-blocks-shared=true`（同一節點可兩者皆有）；ResourceFlavor `gpu-exclusive`／`gpu-shared` 的 nodeLabels 跟著改。CPU 池維持 `platform/pool`。
- **獨佔池資源**：
  - 獨佔區塊都在同一張卡（驗收模式）：自訂資源 `platform/gpu-exclusive`＝區塊數，節點 status patch 宣告；容器 `NVIDIA_VISIBLE_DEVICES=<該卡 UUID>`。
  - 獨佔區塊在不同卡（三卡）：NVIDIA device plugin 只管獨佔卡（現有 `components/gpu-pinned-shared` 做法），任務要 `nvidia.com/gpu: N`。
- **共享池資源**：自訂資源 `platform/vram-mib`＝共享區塊任務空間總和、`platform/gpu-shared`＝同時執行數上限；任務要 `platform/vram-mib: vram_mib` 與 `platform/gpu-shared: 1`；容器 `NVIDIA_VISIBLE_DEVICES=<共享卡 UUID>`。ClusterQueue `gpu-shared` 的 `platform/vram-mib` 配額＝總和 − 常駐保留。
- 常駐服務（Ollama、MONAI Label）不經 Kueue；驗收模式繼續用 device plugin 的 time-slicing（`nvidia.com/gpu`），三卡用 `NVIDIA_VISIBLE_DEVICES` 指到共享卡。
- 改設定時同步：節點標籤、節點自訂資源容量（含節點註記，kubelet 清掉時由 `ensure_*_capacity` 補回）、ClusterQueue 配額。
- 容器環境變數 `PLATFORM_VRAM_LIMIT_MIB`＝`vram_mib × gpu_count`（驗收模式多塊在同一張卡）或 `vram_mib`（三卡，每張各自）。
- `JobSpec` 加 `gpu_count`、`vram_mib`；`gpus` 改為 `gpu_count`。
- `backend.py` 的假後端（kind、單元測試）同樣支援區塊：預設模擬三卡；測試可切成驗收模式。

### 5.3 送出（`service.submit_job`）

1. 決定 `gpu_count`（獨佔 1～區塊數；共享固定 1）與 `vram_mib`（4.1）。
2. 檢查上限（R4）：獨佔 `gpu_count > 獨佔區塊數` 或 `vram_mib > 最小獨佔區塊大小`；共享 `vram_mib > 共享池任務上限`。
3. 拒絕：HTTP 422，四段訊息（不允許什麼／為什麼／怎麼辦／技術代碼 `vram_exceeds_pool`、`gpu_count_exceeds_pool`），寫稽核 `job.reject`、通知送出者。
4. 通過：取號、送 Kueue。

### 5.4 號碼牌、順序、等待原因

- 調整順序沿用 `reorder_queue`；號碼牌不變，回傳時附「目前順位」。
- 等待原因（API 回傳，畫面顯示）：前面還有 N 個號碼；或「輪到你了，等待資源：需要 2 塊，目前空 1 塊」／「需要 20 GB，目前剩 6.3 GB」；或「達到同時執行數上限」。
- 池標題：任務上限、使用中、常駐保留、剩餘。

### 5.5 執行期（階段 3）

- 範本 `runtime` 讀 `PLATFORM_VRAM_LIMIT_MIB`：TensorFlow 設 `memory_limit`；若偵測到 PyTorch 也設 fraction。
- 監控：dcgm-exporter（已部署在 monitoring）或 `nvidia-smi --query-compute-apps`，每 10 秒；共享池超過宣告＋1 GB 持續 30 秒 → 停止並說明；結束時寫 `peak_vram_mib`。
- 記憶體不足失敗：訊息寫實際用量與建議值（最高用量 × 1.15，進位到 GB），提供「用建議值重新送出」。
- `reconcile`：排隊中的任務需求超過目前上限（區塊改小、常駐調高、卡移除）→ 失敗並通知。
- 通知沿用 `alert_routing` 的「平台工作失敗」。

### 5.6 Ollama

overlay 固定 `OLLAMA_CONTEXT_LENGTH=8192`、`OLLAMA_NUM_PARALLEL=2`、`OLLAMA_MAX_LOADED_MODELS=2`；LLM 載入設定送出時檢查「已載入模型預估用量 ≤ 常駐保留」，超過就拒絕並說明（27B 在驗收模式放不下）。

### 5.7 階段

| 階段 | 內容 |
|---|---|
| 0 | 正式機實測（第 6 節）— **已完成**（T0-6 108 組 2026-12-15 完成） |
| 1 | 5.1～5.4、5.6、設定頁、佇列頁、訓練精靈進階設定 |
| 2 | 對照表（T0-6 初始資料）、歷史校正、預估來源顯示 |
| 3 | 5.5 執行期保護、監控、建議值、排不到自動失敗、通知 |
| 4 | 評估硬隔離（HAMi、MIG 需 VBIOS）— 只評估 |

---

## 6. 階段 0 實測（正式機 MAIES，2026-12-15，功耗上限 350 W、persistence mode 開啟）

### 6.1 環境

RTX PRO 6000 Blackwell Workstation Edition，97,887 MiB，驅動 595.91.07；k3s 單節點 `maies`，Kueue 三個 ClusterQueue 皆 `StrictFIFO`。

### 6.2 結果

| # | 項目 | 結果 |
|---|---|---|
| T0-1 | 卡片總量 | 97,887 MiB |
| T0-2 | 驅動保留 | 閒置 18 MiB；CUDA context：PyTorch 676 MiB、TensorFlow 554 MiB |
| T0-3 | Ollama | gemma-3-4b＋embeddinggemma，4 個約 1.2 萬 token 的對話並行＋向量查詢：整卡最高 15,215 MiB。目前未設 context 長度，Ollama 預設 131,072；27B（qat q4）同樣負載最高 60,845 MiB → 必須固定 context（5.6） |
| T0-4 | StrictFIFO | 以 `cpu-data` 佇列做同一情境（A 10 核、1 號 12 核、2 號 4 核，配額 16）：2 號資源足夠仍等待，A 結束後 1、2 號同時放行 → 確認不插隊 |
| T0-5 | MONAI Label | 240 張切面 CT 分割：最高 5,933 MiB，推論後常駐不釋放 |
| T0-6 | 範本實際用量 | 見 6.3 |
| T0-7 | 框架層上限 | PyTorch fraction、TensorFlow memory_limit 皆在 4 GB 前失敗（配置到 3.5 GB），同卡 MONAI Label 不受影響 |

### 6.3 T0-6 範本用量對照表

正式機 RTX PRO 6000（功耗 350 W），以平台三個影像範本的 build／build_pretrained 建模型、骨幹解凍、隨機資料訓練 4 步，記 TensorFlow 回報的最高用量（MiB，不含 CUDA context 約 554 MiB）。資料已寫入 `platform/api/app/scheduling/vram_benchmarks.json`（對照表初始值）。

| 範本 | 骨幹 | 128 b4 | 128 b8 | 128 b16 | 256 b4 | 256 b8 | 256 b16 | 512 b4 | 512 b8 | 512 b16 |
|---|---|---|---|---|---|---|---|---|---|---|
| image_classification | densenet121 | 409 | 412 | 610 | 1,180 | 1,250 | 2,034 | 4,047 | 4,282 | 7,672 |
| image_classification | efficientnetb0 | 411 | 413 | 419 | 426 | 650 | 1,226 | 1,208 | 2,374 | 4,681 |
| image_classification | resnet50 | 1,348 | 1,365 | 1,401 | 1,350 | 1,378 | 2,057 | 2,495 | 3,804 | 7,109 |
| image_classification | simple | 153 | 171 | 246 | 246 | 275 | 404 | 404 | 644 | 960 |
| image_detection | densenet121 | 2,426 | 2,468 | 2,553 | 4,655 | 4,732 | 4,952 | 17,488 | 17,787 | 18,560 |
| image_detection | efficientnetb0 | 2,315 | 2,358 | 2,442 | 4,438 | 4,519 | 4,694 | 16,643 | 16,976 | 17,718 |
| image_detection | resnet50 | 3,651 | 3,709 | 3,840 | 7,001 | 7,123 | 7,361 | 26,165 | 26,650 | 27,629 |
| image_detection | simple | 153 | 171 | 246 | 246 | 275 | 404 | 404 | 644 | 960 |
| image_segmentation | densenet121 | 2,426 | 2,468 | 2,563 | 4,665 | 4,776 | 4,986 | 17,522 | 17,882 | 18,578 |
| image_segmentation | efficientnetb0 | 2,318 | 2,362 | 2,443 | 4,446 | 4,565 | 4,734 | 16,683 | 17,012 | 17,720 |
| image_segmentation | resnet50 | 3,651 | 3,718 | 3,848 | 7,009 | 7,158 | 7,415 | 26,219 | 26,780 | 27,801 |
| image_segmentation | simple | 245 | 236 | 432 | 480 | 574 | 1,040 | 1,552 | 2,024 | 4,000 |

- 對照表估計值＝(peak＋600)×1.15；108 組全部 ≥ 實際用量（第 5 組驗收）。
- 這個量法偏保守：同一組 resnet50／256／b8 用平台 runner 實跑，nvidia-smi 只量到 2,644 MiB（表上 7,158）。歷史校正會逐步把估計值拉回實際用量。
- 超過 24 GB 獨佔區塊的只有 resnet50 的 512 分割與偵測（實際 26～28 GB）：要申請 2 塊（48 GB）。


---

## 7. 驗收案例（驗收模式：獨佔 2 塊 × 24 GB、共享任務上限約 20 GB）

### 7.1 獨佔池

| # | 情境 | 預期 |
|---|---|---|
| E1 | 1 塊 × 20 GB，池子全空 | 立即放行 |
| E2 | 2 塊 × 24 GB | 通過；等 2 塊都空才放行 |
| E3 | 1 塊 × 25 GB | 送出即失敗：超過每塊 24 GB |
| E4 | 3 塊 | 送出即失敗：獨佔池只有 2 塊 |
| E5 | A 跑 1 塊；1 號要 2 塊、2 號要 1 塊 | 2 號等待（不插隊）→ A 結束 → 1 號 → 2 號 |
| E6 | 同 E5，Admin 把 2 號調到 1 號前 | 2 號立即放行；A 不中斷；有稽核紀錄 |

### 7.2 共享池

| # | 情境 | 預期 |
|---|---|---|
| S1 | 15 GB，池子全空 | 立即放行 |
| S2 | 21 GB | 送出即失敗：超過共享池任務上限 |
| S3 | 執行中 12 GB；1 號要 10 GB、2 號要 2 GB | 1 號等待；2 號也等待；顯示等待原因 |
| S4 | 已有 4 個任務在跑（各 1 GB） | 第 5 個等待：同時執行數上限 |
| S5 | 1 號要 18 GB 排隊；Admin 把 MONAI 保留調高到上限低於 18 GB | 先列出 1 號受影響，確認後失敗並通知 |

### 7.3 執行期

R1 宣告 4 GB、實際要 6 GB（平台範本）→ 該任務 OOM 失敗，同卡其他不受影響，訊息有實際用量與建議值；
R2 自訂程式未套上限、超過宣告＋1 GB 持續 30 秒 → 平台停止；R3 成功結束 → 記錄最高用量，下次預估來源「依歷史紀錄」。

正式三卡時，以 v1 第 7 節的數字（每張約 90 GB）重跑 E1～E6。

---

## 9. 實作介面約定（分工依據，2026-12-15）

所有人依這一節開發；要改介面先回報，不要各自改。容量計算已寫好：`platform/api/app/scheduling/capacity.py`（`Card`、`BlockDef`、`CapacitySettings`、`Block`、`Layout`、`compute()`、`default_blocks()`、`cards_from_env()`、常數 `EXCLUSIVE`／`SHARED`）。

### 9.1 資料（A）

- `gpu_capacity_settings`（單列 id=1）：`driver_reserve_mib`、`safety_margin_pct`、`resident_reserve`（JSON）、`blocks`（JSON，`BlockDef.to_dict()` 清單；空＝`default_blocks`）、`max_concurrent_shared`、`job_timeout_minutes`、`updated_by`、`updated_at`。第一次建立時從 `shared_scheduling_settings` 搬 `time_slice_replicas`→`max_concurrent_shared`、`job_timeout_minutes`。舊表保留不刪。
- `gpu_tickets`：`pool`（PK）、`next_no`。取號 `SELECT … FOR UPDATE`，與建立 Job 同一交易；送出失敗回滾時號碼也一起回滾（不跳號）。
- `jobs` 新欄位（`db_init.add_columns`）：`ticket_no` int null、`gpu_count` int default 0、`vram_mib` int default 0（每塊）、`vram_source` varchar(16) default ''（`admin`｜`user`｜`history`｜`benchmark`｜`default`）、`peak_vram_mib` int null、`gpu_blocks` varchar(64) default ''（放行後的區塊代號，逗號分隔）、`estimate_key` JSON null（範本、骨幹、影像大小、batch，歷史校正用）。
- `vram_benchmarks`：`id`、`template`、`backbone`、`image_size`、`batch_size`、`gpu_product`、`peak_mib`、`measured_at`、`source`（`stage0`｜`admin`）。初始資料：`platform/api/app/scheduling/vram_benchmarks.json`（主控填入 T0-6 結果；格式 `[{template, backbone, image_size, batch_size, peak_mib}]`，gpu_product 一律 `NVIDIA RTX PRO 6000 Blackwell`）。

### 9.2 後端介面（A 定義、B 實作 Kubernetes 版、A 實作假後端）

`backend.py`：

- `JobSpec` 加 `gpu_count: int = 0`、`vram_mib: int = 0`（每塊）；`gpus` 保留，值＝`gpu_count`。
- `JobBackend` Protocol 加：
  - `configure_capacity(layout: Layout) -> None`：依區塊設定更新節點自訂資源與 ClusterQueue 配額，並記住 layout 供放行時選區塊。設定儲存時、API 啟動時呼叫。取代 `configure_shared`（保留舊方法但不再被呼叫）。
  - `ensure_capacity() -> None`：kubelet 重啟清掉自訂資源時補回；同步迴圈每次呼叫。
  - `place_admitted() -> None`：放行前檢查（9.3）；同步迴圈每次呼叫。假後端為 no-op。
  - `block_usage() -> dict[str, list[tuple[str, int]]]`：區塊代號 → [(k8s Job 名稱, 宣告 VRAM MiB)]，只含已放行（執行中或正在啟動）的工作。
  - `gpu_usage() -> dict[str, int]`：k8s Job 名稱 → 目前實際 VRAM MiB（9.5 的用量代理）；讀不到回 `{}`。
- 假後端 `FakeJobBackend`：`add_gpu_card(index, uuid, total_mib, node)` 宣告卡；排程語意與 9.3 相同：每個池嚴格 FIFO（隊首放不下，後面的都不放行）、獨佔取號碼最小的空區塊、共享放剩餘最多且放得下的區塊、共享同時執行數上限。

### 9.3 Kubernetes（B）

- 節點自訂資源（status patch＋節點註記 `platform/gpu-capacity`＝JSON，供 `ensure_capacity` 補回）：
  - `platform/gpu-block`＝這個節點上的獨佔區塊數
  - `platform/vram-mib`＝這個節點上共享區塊任務上限總和（MiB）
  - `platform/gpu-shared`＝共享池同時執行數上限（只宣告在常駐區塊所在節點；多節點時按共享區塊數比例分配，至少 1）
- 節點標籤：有獨佔區塊的節點 `platform/gpu-exclusive=true`、有共享區塊的 `platform/gpu-shared=true`。ResourceFlavor `gpu-exclusive`／`gpu-shared` 的 nodeLabels 改用這兩個標籤（不再用 `platform/pool`，因為單節點兩者皆有）。GPU 工作的 nodeSelector 跟著改；CPU 工作不變。
- ClusterQueue：`gpu-exclusive` 配額 `platform/gpu-block`＝獨佔區塊數；`gpu-shared` 配額 `platform/vram-mib`＝`layout.shared_total_mib`、`platform/gpu-shared`＝`max_concurrent_shared`。兩者都保留 cpu／memory 配額、`StrictFIFO`，並加 `admissionChecks: [platform-gpu-placement]`。
- 工作請求：獨佔 `platform/gpu-block: gpu_count`；共享 `platform/vram-mib: vram_mib`＋`platform/gpu-shared: 1`。不要求 `nvidia.com/gpu`。
- 容器環境變數：`NVIDIA_VISIBLE_DEVICES` 以 downward API 讀 Pod 註記 `platform/gpu-devices`；`PLATFORM_GPU_BLOCKS` 讀 `platform/gpu-blocks`；`PLATFORM_VRAM_LIMIT_MIB`＝送出時算好（驗收模式多塊同卡＝`vram_mib × gpu_count`；不同卡＝`vram_mib`，由放行時決定，所以也用註記 `platform/vram-limit-mib` 經 downward API 給）；`NVIDIA_DRIVER_CAPABILITIES=compute,utility`。
- 放行前檢查（AdmissionCheck `platform-gpu-placement`，controllerName `platform.fujen.ai/gpu-placement`）：`place_admitted()` 列出 quota 已保留、檢查 Pending 的 Workload，依號碼牌順序（Workload 建立時間）逐一選區塊：獨佔取號碼最小的空區塊 × gpu_count；共享取「任務上限 − 已用」最大且放得下的區塊。選到就把檢查設為 Ready，`podSetUpdates` 帶註記 `platform/gpu-blocks`、`platform/gpu-devices`（區塊所在卡 UUID，去重、逗號分隔）、`platform/vram-limit-mib`。選不到維持 Pending（不 Retry：隊首繼續占著號碼，後面的不能插隊）。區塊使用中＝已放行且未結束的 Job 的 Pod 註記。
- RBAC：API 的 ServiceAccount 要能 get/list/watch `workloads`、update/patch `workloads/status`、get/list `admissionchecks`，patch nodes／nodes/status（已有）。
- 常駐服務不經 Kueue：Ollama、MONAI Label 的 `NVIDIA_VISIBLE_DEVICES` 指到常駐區塊所在卡（驗收模式就是唯一那張）。Ollama 固定 `OLLAMA_CONTEXT_LENGTH=8192`、`OLLAMA_NUM_PARALLEL=2`、`OLLAMA_MAX_LOADED_MODELS=2`。
- kind（開發環境）：3 張假卡，`GPU_CARDS` 以假 UUID 設定；queues.yaml、資源宣告同步更新。

### 9.4 送出與等待（A）

- `submit_job(…, gpu_count=None, vram_mib=None, estimate=None)`：GPU 工作先決定需求（9.6），再依 `Layout` 檢查：
  - 獨佔：`gpu_count > exclusive_count` → `gpu_count_exceeds_pool`；`vram_mib > exclusive_max_vram_mib` → `vram_exceeds_block`
  - 共享：`gpu_count != 1` 一律改 1；`vram_mib > shared_max_vram_mib` → `vram_exceeds_pool`
  - 拒絕：丟 `CapacityRejected(code, title, reason, action, technical)` → HTTP 422，`detail` 為 `{"code","title","reason","action","technical"}`；寫稽核 `job.reject`；通知送出者（`alert_routing` 的平台工作失敗分類）。不建立 Job、不取號。
- 通過：取號、`JobSpec(gpu_count, vram_mib)`、送 Kueue。後端送出失敗 → 整個交易回滾（Job、號碼、稽核都不留），回 503。
- `job_out` 加：`ticket_no`、`gpu_count`、`vram_mib`、`vram_source`、`peak_vram_mib`、`gpu_blocks`、`position`（排隊中才有，1 起算）、`wait_reason`（字串，排隊中才有）、`suggested_vram_mib`（OOM 失敗才有）。
- 等待原因（依序判斷）：「前面還有 N 個號碼（#12、#13…）」；隊首時：獨佔「需要 2 塊，目前空 1 塊（區塊 2 執行 #10）」、共享「需要 12.0 GB，可用最多 6.3 GB（區塊 3）」或「共享池已有 4 件執行中（上限 4）」。
- 佇列 API `GET /api/admin/queues` 每個池加 `capacity`：獨佔 `{blocks, used_blocks, max_vram_mib}`；共享 `{total_mib, used_mib, resident_mib, free_mib, max_vram_mib, running, max_concurrent}`；每件工作帶 `ticket_no`、`position`、`gpu_count`、`vram_mib`、`vram_source`、`wait_reason`。調整順序後號碼牌不變。
- 同步迴圈（reconcile）：`ensure_capacity()`、`place_admitted()`、記錄 `peak_vram_mib`、9.5 超用規則、「排不到」檢查（排隊中的工作需求超過目前 Layout 上限 → 失敗並通知，訊息寫明哪個設定改了）。

### 9.5 執行期（A 判斷、B 提供用量、C 範本）

- 用量代理（B）：DaemonSet `gpu-usage-agent`（namespace monitoring，hostPID、只讀、nodeSelector 有 GPU 的節點），每 5 秒 `nvidia-smi --query-compute-apps=pid,used_memory`，由 `/proc/<pid>/cgroup` 對出 Pod UID，HTTP `GET /usage` 回 `[{pod_uid, namespace, pod, gpu_uuid, used_mib}]`。`gpu_usage()` 查它並以 Pod 的 `job-name` 標籤對回 Job。
- 超用規則（A）：共享池工作實際用量 > 宣告 + 1024 MiB 持續 30 秒 → 取消並標失敗，訊息「實際用到 X GB，超過宣告 Y GB…」＋建議值。獨佔池只記錄不停止（區塊在同卡時框架層上限負責）。
- OOM（C＋A）：訓練程式記憶體不足時，runner 回報失敗訊息含 `VRAM_OOM` 代碼；A 把 `suggested_vram_mib`＝max(peak, vram_mib) × 1.15 進位到 GB。
- 框架層上限（C）：`platform/training/trainer/vram_guard/sitecustomize.py`，runner 把該資料夾加進子程式的 `PYTHONPATH`。讀 `PLATFORM_VRAM_LIMIT_MIB`：TensorFlow 匯入後 `set_logical_device_configuration(memory_limit=limit − 600)`；PyTorch 匯入後 `set_per_process_memory_fraction((limit − 700) / total)`。以 import hook 在框架被匯入時套用，使用者程式不用改。

### 9.6 VRAM 需求（A）

- 順序：Admin 覆寫（訓練設定的 `vram_override_mib`）→ 使用者指定 → 歷史（同 `estimate_key`、成功、最近 10 件中 ≥ 3 件有 peak：P95 × 1.15）→ 對照表（同 key、同 GPU 型號；加 CUDA context 600 MiB 再 × 1.15）→ 範本預設（影像範本 8192、表格範本 2048、測試工作 `訓練（GPU）` 4096）。
- `GET /api/projects/{id}/vram-estimate?kind=&template=&backbone=&image_size=&batch_size=&gpu_count=` → `{vram_mib, source, source_label, detail, limits: {pool, max_vram_mib, max_gpu_count}}`。
- 訓練送出 API 接受 `gpu_count`、`vram_mib`（選填）。測試工作頁也接受。

### 9.7 設定 API（A）與畫面（D）

- `GET /api/admin/cluster/gpu-capacity` → `{settings, cards, layout, error}`（layout＝`Layout.to_dict()`；設定不合法時 layout 為 null、error 為清單）。
- `POST /api/admin/cluster/gpu-capacity/preview`（body 同 PUT）→ `{layout | error, affected: [{job_id, ticket_no, pool, vram_mib, gpu_count, reason}]}`。
- `PUT /api/admin/cluster/gpu-capacity`（body：settings 欄位＋`confirm: bool`）：有受影響的排隊工作且 `confirm` 不是 true → 409 `{affected}`；確認後這些工作失敗並通知，寫稽核 `gpu_capacity.update`。
- 舊的 `/api/admin/cluster/shared-scheduling` 保留讀寫（相容），寫入時轉成新設定的 `max_concurrent_shared`、`job_timeout_minutes`。

### 9.8 分工

| 代理 | 範圍（只改這些檔案） |
|---|---|
| A 平台 API | `api/app/scheduling/`（除 `kube.py`）、`api/app/training/`（送出與設定相關）、`api/app/db_init.py`、`api/app/models.py`（如需）、`api/tests/` 新測試 |
| B 叢集 | `api/app/scheduling/kube.py`、新檔 `api/app/scheduling/placement.py`（kube 用）、`deploy/`（kind、k8s base、components、overlays；production overlay 只加不刪）、新元件 `platform/gpu-usage-agent/` |
| C 訓練容器與文件 | `training/trainer/`（vram_guard、runner、範本 OOM 訊息）、`docs/acceptance-kit/`、`docs/delivery/GPU-MIG說明.md`、`docs/03-使用情境.md` 等手冊章節 |
| D 網頁 | `web/src/`（設定頁、佇列頁、工作列表、訓練精靈進階設定、失敗建議）、`web/src/mocks/`、`web/e2e*/` 中受影響的規格 |
