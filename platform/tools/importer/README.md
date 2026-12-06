# 批次匯入程式（importer）

把電腦上一整個資料夾的醫療影像（DICOM、NIfTI、ITK .mha、makesense .json）經平台的 Gateway 匯入到指定專案。
適合大量檔案；網頁「匯入資料」適合少量檔案。匯入結果會出現在平台「數據管理 → 醫療影像 → 匯入紀錄」，
資料來源欄顯示「批次匯入程式」。

需要的權限：你在該專案要有「標註（labeling）」權限，和網頁匯入相同。

## 1. 需要的環境

- Windows 10／11 或 Linux（Ubuntu 22.04 以上）。
- Python 3.12 以上。
  - Windows：到 python.org 下載安裝，安裝時勾選「Add python.exe to PATH」。
  - Ubuntu：`sudo apt install python3 python3-venv`（Ubuntu 24.04 內建 Python 3.12，但**沒有** python3-venv，要另外裝）。
    已安裝 [uv](https://docs.astral.sh/uv/) 的電腦可以不裝 python3-venv，`install.sh` 會自動改用 uv。
- 不需要連外網：所有相依套件都在 `wheels` 資料夾裡。

## 2. 安裝

先把下載的 zip 解壓縮，進到解壓出來的資料夾。

### Windows

在資料夾裡按兩下 `install.bat`，或在「命令提示字元」執行：

```bat
install.bat
```

程式會裝在 `%USERPROFILE%\ai-platform-importer`，指令是 `%USERPROFILE%\ai-platform-importer\Scripts\importer.exe`。
安裝完成會顯示版本號。之後的例子都用 `importer`，請換成上面的完整路徑，或把 `...\Scripts` 加到 PATH。

### Linux

```bash
sh install.sh
```

程式會裝在 `~/.local/share/ai-platform-importer`，並建立 `~/.local/bin/importer`（請確認 `~/.local/bin` 在 PATH 裡）。

出現「這台電腦的 Python 沒有 venv 模組」：執行 `sudo apt install python3-venv` 後再 `sh install.sh` 一次
（仍出現時依訊息改裝 `python3.12-venv`）。

### 手動安裝（任何系統）

```bash
python3 -m venv 安裝位置
安裝位置/bin/pip install --no-index --find-links wheels importer     # Windows 為 安裝位置\Scripts\pip
```

確認版本：`importer --version`。

## 3. 連線設定

用環境變數告訴程式平台在哪裡（不確定請洽系統管理者）：

| 環境變數 | 說明 | 例子 |
|---|---|---|
| `GATEWAY_URL` | 平台網址，和瀏覽器開啟平台的網址相同（不含路徑） | `https://ai-platform.example` |
| `KEYCLOAK_URL` | 登入服務網址（瀏覽器登入頁網址的開頭） | `https://ai-platform.example:9443` |
| `SSL_CERT_FILE` | 平台使用院內自簽憑證時，院內 CA 憑證檔路徑（平台「匯入資料」面板或「API 存取權杖」頁的「下載院內 CA 憑證（ca.crt）」，不必登入；請核對網頁上的 SHA-256 指紋） | `C:\certs\ai-platform-ca.crt` |
| `IMPORTER_API_TOKEN` | （可選）API 存取權杖，設了就不必 `importer login` | `fjp_…` |

另有 `KEYCLOAK_REALM`（預設 ai-platform）、`IMPORTER_CLIENT_ID`（預設 ai-platform-importer）、
`IMPORTER_TOKEN_FILE`（登入資訊存放位置，預設 `~/.config/ai-platform/importer-token.json`）通常不用改。

Windows（PowerShell）：

```powershell
$env:GATEWAY_URL = "https://ai-platform.example"
$env:KEYCLOAK_URL = "https://ai-platform.example:9443"
$env:SSL_CERT_FILE = "C:\certs\ai-platform-ca.crt"
```

Windows（命令提示字元）：`set GATEWAY_URL=https://ai-platform.example`（其他同理）。

Linux：

```bash
export GATEWAY_URL=https://ai-platform.example KEYCLOAK_URL=https://ai-platform.example:9443
export SSL_CERT_FILE=~/certs/ai-platform-ca.crt
```

## 4. 登入

擇一：

- **瀏覽器登入（建議）**：`importer login`，畫面會顯示網址與代碼，用瀏覽器開啟網址、以平台帳號登入並核准。
- **API 存取權杖**：先在平台右上角帳號選單「API 存取權杖」建立權杖（綁定要匯入的專案，權限選「讀寫」），
  再執行 `importer login --api-token`，貼上權杖（輸入時不會顯示）。
  權杖只能用在它綁定的專案；到期或被停用後要重新建立。
  也可以不登入，直接設定環境變數 `IMPORTER_API_TOKEN`。

登入資訊只存在自己的電腦（只有自己可讀）。用完可以 `importer logout` 刪除。

## 5. 匯入

```bash
importer upload --project 專案名稱或ID 資料夾
```

- 會把資料夾（含子資料夾）裡的檔案依副檔名分批送出：DICOM（`.dcm`、`.dicom`、`.ima` 或沒有副檔名）先送，
  再送 NIfTI（`.nii`、`.nii.gz`）、ITK（`.mha`）、makesense（`.json`），makesense 標註才配得到已匯入的影像。
- `--exclude 樣式` 略過檔案（可重複，例如 `--exclude manifest.json --exclude "*.txt"`）。
- `--batch-size 20` 每批檔案數（預設 20）。
- 以 `.` 開頭的檔案與資料夾會略過。

執行完會列出每個檔案的結果（imported 新增／pending 待審核／duplicate 重複／failed 失敗）與原因，最後是合計。
同一專案以 SOP Instance UID 判斷重複，重複的影像不會再存一份。

專案設有 Accession Number 清單時，單號不在清單內的 DICOM 會存進平台但列為 pending（待審核）：
要等該專案的計畫主持人或系統管理者在網頁「數據管理 → 醫療影像 → 待審核」通過，才會出現在影像清單；駁回則刪除。
沒有 Accession Number 的 DICOM 在這種專案會失敗（無法送審）。

結束碼：0 全部成功（含重複、待審核）；1 有檔案失敗或資料夾沒有檔案；2 未登入、登入失效、參數或專案錯誤。

## 6. 常見問題

- 「尚未登入或登入已失效」：重新 `importer login`。
- 「找不到專案或你不是成員」：確認專案名稱，或請專案的計畫主持人把你加入專案。
- 「連線失敗：… CERTIFICATE_VERIFY_FAILED」：設定 `SSL_CERT_FILE` 指到平台的院內 CA 憑證（下載位置見第 3 節）。
- 某些檔案 failed「你沒有 labeling 權限」：請計畫主持人給你該專案的標註權限。
