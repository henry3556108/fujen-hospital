# GPU 分割方式：MIG 與本案的獨占池＋共享池（招標九-7）

## 1. 正式機查詢結果（2026-12-03，唯讀，未變更 GPU 設定）

```text
$ nvidia-smi --query-gpu=name,driver_version,mig.mode.current,mig.mode.pending,vbios_version --format=csv
name, driver_version, mig.mode.current, mig.mode.pending, vbios_version
NVIDIA RTX PRO 6000 Blackwell Workstation Edition, 595.91.07, [N/A], [N/A], 98.02.81.00.07

$ nvidia-smi -q | grep -i -A3 mig
    MIG Mode
        Current                                        : N/A
        Pending                                        : N/A

$ nvidia-smi -L
GPU 0: NVIDIA RTX PRO 6000 Blackwell Workstation Edition (UUID: GPU-1fbbcd09-…)
```

`N/A`（不是 `Disabled`）表示**這張卡以目前的 VBIOS／顯示模式，驅動不提供 MIG 功能**；支援 MIG 但未啟用的卡會顯示 `Disabled`。
`nvidia-smi -q` 的 `Display Mode` 欄位顯示 `Requested functionality has been deprecated`，無法從這裡判斷顯示模式；卡片未曾以 Display Mode Selector 切換過（出廠預設為有顯示輸出的工作站模式）。

## 2. 是否支援 MIG

| 來源 | 內容 |
|---|---|
| NVIDIA MIG User Guide「Supported GPUs」 | RTX PRO 6000 Blackwell Workstation Edition 列為支援 MIG，最多 4 個實例、96 GB（Server、Max-Q 版相同）。https://docs.nvidia.com/datacenter/tesla/mig-user-guide/latest/supported-gpus.html |
| NVIDIA 開發者論壇（使用者回報＋NVIDIA 人員回覆，非正式文件） | Workstation Edition 要先以 NVIDIA Display Mode Selector 關閉顯示輸出（切到運算模式），且 VBIOS 要夠新；出廠 VBIOS 會出現 MIG `N/A`／`Not Supported`。NVIDIA 人員回覆部分 600W 版本需更新到 98.02.81.00.08 之後的 VBIOS 才修正 MIG 不支援的問題，VBIOS 由板卡廠商（OEM）提供。https://forums.developer.nvidia.com/t/mig-support-on-rtx-pro-6000-blackwell/334906 、https://forums.developer.nvidia.com/t/mig-not-available-on-rtx-pro-6000-blackwell-vbios-requirement/366155 |

結論：**此型號在 NVIDIA 規格上支援 MIG，但正式機這張卡目前（VBIOS 98.02.81.00.07、顯示模式）無法啟用 MIG**；
要啟用須先由板卡廠商更新 VBIOS、以 Display Mode Selector 切到無顯示輸出的運算模式（會停用該卡的螢幕輸出，NVIDIA 工具警告未經認證的系統使用有使卡片無法開機的風險），屬於硬體韌體層變更，需甲方與主機廠商同意。

## 3. 本案改採獨占池＋共享池的依據

- 契約附件冊（檔名「AI模型開發管理軟體平台_契約附件冊_R2_MIG移除修訂版(含追蹤修訂)」）**第 20 頁末～第 21 頁**的表「把 3 張卡分成兩種池」：

  | 池 | 分配方式 | 放什麼工作 | 特性 |
  |---|---|---|---|
  | 獨占池（2 張） | 依序排隊，一次一個工作占整張卡 | 影像模型訓練、LLM 服務 | 速度快、互不干擾，但要等 |
  | 共享池（1 張） | 時間片共享，同時放多個工作 | 即時推論服務、自動影像標注、結構式資料訓練、小模型 | 不用等，但彼此會拖慢，記憶體沒有隔離 |

- 同冊第 8 頁 A-03 第 3 點（GPU 使用模式：獨占單一 GPU 訓練 1 次、共享排程 3 件工作）與第 10 頁 C-01 第 4 點（佇列「依序或依時間片共享方式分配 GPU 資源」）以獨占＋時間片為驗收方式。區塊模式下，「依序」＝獨占池依號碼牌排隊、「時間片共享」＝共享池多件工作同時在同一區塊執行（GPU 運算單元仍由驅動以時間片輪流使用）。
- 全冊搜尋不到「MIG」字樣（修訂版已移除 MIG 條文）。
- 實作（2026-12-15 起，規格 `docs/specs/gpu-ticket-vram.md`）：平台以「**區塊**」為單位分配 GPU。每個區塊＝所在實體卡＋大小（MiB）＋池（獨占／共享）；單卡與三卡用同一套邏輯，只是區塊設定不同。工作送出時宣告 VRAM，平台在每個池各自發號碼牌、嚴格照號碼放行（Kueue ClusterQueue `gpu-exclusive`／`gpu-shared`，`StrictFIFO`）。區塊在平台「GPU／CPU 伺服器管理」→「GPU 容量與區塊」調整。多台伺服器的設定見 `docs/delivery/正式環境新增節點.md`。

> 工作計畫書對應段落與頁碼：本文件未取得工作計畫書檔案，待專案經理補上。

## 3.1 單卡驗收模式（目前：1 張 RTX PRO 6000）

正式機現在只有 1 張卡（97,887 MiB），驗收時把 GPU 0 切成 3 個區塊：

| 項目 | 數值 |
|---|---|
| 驅動保留 | 512 MiB |
| 可分配 | 97,375 MiB |
| 安全緩衝 5% | 4,869 MiB |
| 任務空間 | 92,506 MiB（約 90.3 GB） |
| 區塊 1：獨占池 | 24,576 MiB（24 GB） |
| 區塊 2：獨占池 | 24,576 MiB（24 GB） |
| 區塊 3：共享池（其餘） | 43,354 MiB |
| 常駐服務保留（從區塊 3 扣） | Ollama 16,384 MiB、MONAI Label 8,192 MiB |
| 共享池任務上限 | 18,778 MiB（約 18.3 GB），同時執行上限 4 件 |

- 獨占池：一件工作占 1 塊（最多 2 塊），每塊 VRAM 上限 24,576 MiB；全滿時新工作排隊，依號碼牌放行。
- 共享池：多件工作共用區塊 3，宣告的 VRAM 加總不超過 18,778 MiB 就直接執行（驗收用的「訓練（GPU）」測試工作每件 4,096 MiB，最多同時 4 件）。
- Ollama 固定 `OLLAMA_CONTEXT_LENGTH=8192`、`OLLAMA_NUM_PARALLEL=2`、`OLLAMA_MAX_LOADED_MODELS=2`，否則一個 27B 模型可用到約 59 GB；27B 在驗收模式放不下。
- 各訓練範本在不同影像大小、batch 下的實際用量：見規格 6.3（量測中）。
- 驗收期間不要改區塊設定（改設定會影響排隊中與之後送出的工作）。

## 3.2 正式三卡模式（日後 3 張卡）

| 卡 | 區塊 | 任務上限 |
|---|---|---|
| GPU 0 | 1 塊共享池（整張） | 92,506 − 常駐 24,576 ＝ 67,930 MiB（約 66 GB） |
| GPU 1 | 1 塊獨占池（整張） | 92,506 MiB（約 90 GB） |
| GPU 2 | 1 塊獨占池（整張） | 92,506 MiB（約 90 GB） |

即契約附件冊表格的「獨占池 2 張＋共享池 1 張」。獨占的區塊各在不同的卡上，運算互不干擾；常駐服務（Ollama、MONAI Label）放在 GPU 0。新卡裝好後，在部署設定 `GPU_CARDS` 加上卡片，區塊設定用預設即可（多卡預設就是這個配置）。

## 3.3 切塊是什麼、不是什麼

- **是記帳＋框架層上限，不是硬體隔離**。驗收模式的 3 個區塊在同一張實體卡上：平台用「宣告的 VRAM」記帳決定能不能放行，訓練容器再以框架設定限制每件工作可配置的 GPU 記憶體：
  - TensorFlow／Keras（平台範本全部是 Keras，後端預設 TensorFlow）：匯入時自動設 `memory_limit`＝上限 − 600 MiB（600 MiB 留給 CUDA context）。
  - PyTorch（`KERAS_BACKEND=torch` 或使用者自訂程式）：匯入時自動設 `set_per_process_memory_fraction`，可用＝上限 − 700 MiB。
  - 由訓練容器的 `trainer/vram_guard/sitecustomize.py` 在框架被匯入時套用，使用者程式不用改；上限由平台以環境變數 `PLATFORM_VRAM_LIMIT_MIB` 傳入（獨占多塊在同一張卡時＝每塊 × 塊數）。訓練輸出會有一行「VRAM 上限 N MiB 已套用（TensorFlow）」或「（PyTorch）」。
- 超過上限的工作會在框架內配置失敗（記憶體不足），工作失敗訊息開頭是 `VRAM_OOM：訓練時 GPU 記憶體不足（上限 N MiB）`，並附實際錯誤摘要；平台依實際用量給建議值，可用建議值重新送出。同一張卡上的其他工作（含 MONAI Label、Ollama）不受影響（階段 0 實測）。
- 不用 TensorFlow／PyTorch 的程式（例如直接呼叫 CUDA 的程式），或程式在框架初始化 GPU 之後才被套上限，框架上限不會生效；共享池由平台監控實際用量，超過宣告＋1 GB 持續 30 秒會停止該工作並說明。
- **運算會互相拖慢**：記憶體分開記帳，但 GPU 的運算單元仍是同一張卡共用。同一張卡上同時跑多件工作時，每件的速度都會變慢（驗收時工作耗時不列入驗收）。要真正的硬體隔離需 MIG（第 4 節）或三卡模式。

## 4. 若日後要啟用 MIG（只列步驟，本案未執行）

前提：甲方同意、主機廠商提供支援 MIG 的 VBIOS；該卡上沒有任何工作在執行（Ollama、MONAI Label、訓練工作都要先停）。

1. **韌體與模式**：由 OEM 更新 VBIOS；以 NVIDIA Display Mode Selector 把該卡切到無顯示輸出模式（依 NVIDIA 工具說明），重開機。
2. **驅動**：MIG 文件對此卡要求驅動 575.51.03 以上（正式機 595.91.07 已符合），確認 `nvidia-smi -q` 的 MIG Mode 由 `N/A` 變成 `Disabled`。
3. **停止使用該卡的程式**：`kubectl -n ai-platform scale deploy/ollama deploy/monai-label --replicas=0`；暫停 device plugin（`kubectl -n kube-system` 把 DaemonSet 的 nodeSelector 改成不存在的標籤），確認 `nvidia-smi` 沒有行程。
4. **開啟 MIG**：`sudo nvidia-smi -i 0 -mig 1`，再 `sudo nvidia-smi --gpu-reset -i 0`（或重開機）；`nvidia-smi -q | grep -A3 MIG` 顯示 `Current: Enabled`。
5. **建立 GPU Instance／Compute Instance**：`nvidia-smi mig -lgip` 列出此卡可用的設定檔（最多 4 個實例，例 4×24GB 或 2×48GB），
   `sudo nvidia-smi mig -i 0 -cgi <設定檔ID,…> -C` 建立；`nvidia-smi -L` 會列出 `MIG-…` 裝置。MIG 設定重開機後不會保留，需以 nvidia-mig-parted 或 systemd 開機腳本重建。
6. **device plugin**：MIG 與 time-slicing 擇一（區塊模式下平台訓練工作不經 device plugin，只有常駐服務使用）。`nvdp-config` 改為 `version: v1` 加 `flags: {migStrategy: single}`（所有實例同大小，仍回報 `nvidia.com/gpu`）或 `mixed`（回報 `nvidia.com/mig-<g>g.<mem>gb` 等資源）；
   注意平台的區塊仍以實體卡記帳，啟用 MIG 後要改程式讓區塊對應 MIG 實例。
7. **Kueue**：區塊模式的 ClusterQueue 用平台自訂資源（`platform/gpu-block`、`platform/vram-mib`、`platform/gpu-shared`），不是 `nvidia.com/gpu`；改用 MIG 時要讓平台以 MIG 實例 UUID 當作區塊所在的「卡」（需改程式 `platform/api/app/scheduling/kube.py`、`placement.py`）。
8. **平台區塊與群組**：在「GPU／CPU 伺服器管理」→「GPU 容量與區塊」把區塊改成對應 MIG 實例；「GPU 群組」的 GPU 數量改成區塊數。
9. **退回**：停用工作 → `sudo nvidia-smi mig -dci && sudo nvidia-smi mig -dgi` → `sudo nvidia-smi -i 0 -mig 0` → 重設 GPU → 恢復 time-slicing 的 `nvdp-config`、區塊設定與 Ollama／MONAI Label 副本數。
