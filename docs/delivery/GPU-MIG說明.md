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

- 同冊第 8 頁 A-03 第 3 點（GPU 使用模式：獨占單一 GPU 訓練 1 次、共享排程 3 件工作）與第 10 頁 C-01 第 4 點（佇列「依序或依時間片共享方式分配 GPU 資源」）以獨占＋時間片為驗收方式。
- 全冊搜尋不到「MIG」字樣（修訂版已移除 MIG 條文）。
- 實作：獨占池＝Kueue ClusterQueue `gpu-exclusive`（`nvidia.com/gpu` 整卡）；共享池＝`gpu-shared`，NVIDIA device plugin time-slicing（正式機目前 1 張卡切 4 份），份數在平台「GPU／CPU 伺服器管理」→「共享排程設定」調整。多台伺服器的設定見 `docs/delivery/正式環境新增節點.md`。

> 工作計畫書對應段落與頁碼：本文件未取得工作計畫書檔案，待專案經理補上。

## 4. 若日後要啟用 MIG（只列步驟，本案未執行）

前提：甲方同意、主機廠商提供支援 MIG 的 VBIOS；該卡上沒有任何工作在執行（Ollama、MONAI Label、訓練工作都要先停）。

1. **韌體與模式**：由 OEM 更新 VBIOS；以 NVIDIA Display Mode Selector 把該卡切到無顯示輸出模式（依 NVIDIA 工具說明），重開機。
2. **驅動**：MIG 文件對此卡要求驅動 575.51.03 以上（正式機 595.91.07 已符合），確認 `nvidia-smi -q` 的 MIG Mode 由 `N/A` 變成 `Disabled`。
3. **停止使用該卡的程式**：`kubectl -n ai-platform scale deploy/ollama deploy/monai-label --replicas=0`；暫停 device plugin（`kubectl -n kube-system` 把 DaemonSet 的 nodeSelector 改成不存在的標籤），確認 `nvidia-smi` 沒有行程。
4. **開啟 MIG**：`sudo nvidia-smi -i 0 -mig 1`，再 `sudo nvidia-smi --gpu-reset -i 0`（或重開機）；`nvidia-smi -q | grep -A3 MIG` 顯示 `Current: Enabled`。
5. **建立 GPU Instance／Compute Instance**：`nvidia-smi mig -lgip` 列出此卡可用的設定檔（最多 4 個實例，例 4×24GB 或 2×48GB），
   `sudo nvidia-smi mig -i 0 -cgi <設定檔ID,…> -C` 建立；`nvidia-smi -L` 會列出 `MIG-…` 裝置。MIG 設定重開機後不會保留，需以 nvidia-mig-parted 或 systemd 開機腳本重建。
6. **device plugin**：MIG 與 time-slicing 擇一。`nvdp-config` 改為 `version: v1` 加 `flags: {migStrategy: single}`（所有實例同大小，仍回報 `nvidia.com/gpu`）或 `mixed`（回報 `nvidia.com/mig-<g>g.<mem>gb` 等資源）；
   注意平台「共享排程設定」儲存時會把 `nvdp-config` 改回 time-slicing，啟用 MIG 期間不要在該頁儲存，或先調整程式。
7. **Kueue**：`single` 策略時 `gpu-exclusive`／`gpu-shared` 的 `nvidia.com/gpu` 配額改成實例數；`mixed` 策略要在 ClusterQueue 的 `coveredResources` 改成 `nvidia.com/mig-…` 資源名稱，平台工作的 GPU 請求也要改用該資源（需改程式 `platform/api/app/scheduling/kube.py`）。
8. **平台 GPU 群組**：在「GPU／CPU 伺服器管理」→「GPU 群組」把群組的 GPU 數量改成 MIG 實例數，或新增對應 MIG 規格的池與群組。
9. **退回**：停用工作 → `sudo nvidia-smi mig -dci && sudo nvidia-smi mig -dgi` → `sudo nvidia-smi -i 0 -mig 0` → 重設 GPU → 恢復 time-slicing 的 `nvdp-config`、Kueue 配額與 Ollama／MONAI Label 副本數。
