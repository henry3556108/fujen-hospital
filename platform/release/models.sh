# shellcheck shell=bash
# 客戶安裝包：LLM 模型（由 ai-platform.sh source；用到它的 PKG、LOCAL、STATE_DIR、say、die、compose、need_docker、env_put）。
#
# 模型不放在安裝包裡。平台要三個模型，名稱與測試機相同（平台的「LLM 模型管理」以這些名稱登錄、Ollama 也用同一個名稱）：
#   gemma-3-27b-it-qat-q4_0-gguf  對話（測試機的預設對話模型），約 18 GB，Hugging Face 受限模型：要同意 Gemma 授權並提供 Token
#   gemma-3-4b-it                 對話（安裝後的預設），4-bit＋8-bit 兩種量化共約 6.6 GB，公開
#   embeddinggemma-300m           知識庫向量模型（RAG 必要），約 0.33 GB，公開
# 清單：deploy/local/llm/models.json（安裝時自動下載的兩個）、models-optional.json（27B）。每個模型固定 commit 與內容 hash。
#
# 流程：主機上用 curl 平行下載到模型暫存目錄（可續傳）→ 核對 hash（與平台相同的算法）→ 寫 manifest.json
#      → 平台 API 以「離線預載」登錄（LLM_MODEL_SOURCE=none：不再從網路下載、不需要 Token，一樣核對 commit 與 hash）
#      → 依清單的載入設定載入 Ollama（4B、向量模型）。27B 只登錄不載入：預設的 Ollama 常駐保留（8 GB）放不下，
#        要先在管理後台「GPU 容量與區塊」把 Ollama 常駐保留調到約 28 GB（平台估計最少約 21 GB），再到「LLM 模型管理」載入。
# 模型暫存目錄：.env 的 LLM_PRELOAD_HOST_DIR（預設 ~/.local/state/ai-platform/llm-models，不隨安裝包目錄，升級沿用），
#              掛進 api 容器的 /opt/llm-preload。
MODELS_PY="$PKG/lib/llm_models.py"

models_specs() {  # 存在的清單檔，給 llm_models.py 的 --spec 參數
  local f
  for f in "$LOCAL/llm/models.json" "$LOCAL/llm/models-optional.json"; do
    [ -f "$f" ] && printf -- '--spec\n%s\n' "$f"
  done
}
mpy() {  # mpy 子指令 參數…
  local sub=$1; shift
  local specs=()
  mapfile -t specs < <(models_specs)
  python3 "$MODELS_PY" "$sub" "${specs[@]}" "$@"
}
models_dir() {
  local d
  d=$(grep -E '^LLM_PRELOAD_HOST_DIR=' "$LOCAL/.env" 2>/dev/null | tail -1 | cut -d= -f2-)
  printf '%s\n' "${d:-$STATE_DIR/llm-models}"
}
models_all() { mpy names; }
models_required() { python3 "$MODELS_PY" names --spec "$LOCAL/llm/models.json"; }
gb() { awk -v b="${1:-0}" 'BEGIN{printf "%.1f", b/1e9}'; }
models_plan_bytes() { awk -F'\t' '{s+=$2} END{print s+0}' "$(models_dir)/.plan/$1.tsv" 2>/dev/null || echo 0; }

# 磁碟空間：下載到模型暫存目錄（扣掉已下載的部分）＋登錄時再複製一份到平台資料區（Docker 的 volume，DockerRootDir）。
# 兩者在同一個檔案系統就合計。各留 5 GB 餘裕。不夠時 MODELS_SPACE_MSG 說明原因
models_space_ok() {  # models_space_ok 名稱…（檔案清單已在 .plan/）
  local dir n dl=0 copy=0 rows root="" free_m free_r dev_m dev_r head=5000000000
  dir=$(models_dir)
  rows=$(models_platform_rows)
  for n in "$@"; do
    dl=$((dl + $(models_plan_bytes "$n") - $(dir_bytes "$dir/$n")))
    grep -q "^$n|" <<< "$rows" || copy=$((copy + $(models_plan_bytes "$n")))
  done
  free_m=$(df -B1 --output=avail "$dir" | tail -1 | tr -dc 0-9)
  if docker info >/dev/null 2>&1; then root=$(docker info -f '{{.DockerRootDir}}' 2>/dev/null || true)
  elif command -v docker >/dev/null 2>&1; then root=/var/lib/docker   # 有 Docker 但目前帳號沒權限查：用預設位置估算
  fi
  if [ -z "$root" ] || ! df "$root" >/dev/null 2>&1; then   # 這台沒有 Docker（例如只用來下載、匯出）：只算下載
    [ "$free_m" -gt $((dl + head)) ] && return 0
    MODELS_SPACE_MSG="模型目錄 $dir 的磁碟空間不夠：還要下載 $(gb $dl) GB（另留 5 GB），可用 $(gb "$free_m") GB"
    return 1
  fi
  free_r=$(df -B1 --output=avail "$root" | tail -1 | tr -dc 0-9)
  dev_m=$(df --output=source "$dir" | tail -1); dev_r=$(df --output=source "$root" | tail -1)
  if [ "$dev_m" = "$dev_r" ]; then
    [ "$free_m" -gt $((dl + copy + head)) ] && return 0
    MODELS_SPACE_MSG="磁碟空間不夠：下載 $(gb $dl) GB＋登錄時複製到平台資料區 $(gb $copy) GB（另留 5 GB），可用 $(gb "$free_m") GB（$dir）"
    return 1
  fi
  if [ "$free_m" -le $((dl + head)) ]; then
    MODELS_SPACE_MSG="模型目錄 $dir 的磁碟空間不夠：還要下載 $(gb $dl) GB（另留 5 GB），可用 $(gb "$free_m") GB"; return 1
  fi
  if [ "$free_r" -le $((copy + head)) ]; then
    MODELS_SPACE_MSG="平台資料區（Docker：$root）的磁碟空間不夠：登錄時要複製 $(gb $copy) GB（另留 5 GB），可用 $(gb "$free_r") GB"; return 1
  fi
  return 0
}
dir_bytes() {  # 目錄內檔案大小總和（不含 manifest.json）；目錄不存在時是 0
  { find "$1" -type f ! -name manifest.json -printf '%s\n' 2>/dev/null || true; } | awk '{s+=$1} END{print s+0}'
}

models_token() {  # Hugging Face Token：--token、HF_TOKEN、HUGGING_FACE_HUB_TOKEN、~/.cache/huggingface/token（huggingface-cli login 存的）
  local t=${MODELS_TOKEN:-${HF_TOKEN:-${HUGGING_FACE_HUB_TOKEN:-}}}
  [ -n "$t" ] || t=$(cat "${HF_HOME:-$HOME/.cache/huggingface}/token" 2>/dev/null || true)
  printf '%s' "$t" | tr -d '[:space:]'
}

models_real_mode() { grep -E '^COMPOSE_FILE=' "$LOCAL/.env" 2>/dev/null | grep 'compose.ollama.yaml' >/dev/null; }

models_register_if_possible() {  # pull、import 之後：平台（真實 GPU 模式）在執行就登錄，否則說明何時會登錄
  if [ ! -f "$LOCAL/.env" ]; then
    echo "  平台還沒安裝：安裝（真實 GPU 模式）時會自動登錄這些模型。"
  elif ! models_real_mode; then
    echo "  目前是示範模式（模擬 GPU，LLM 是示範服務）：切換到真實 GPU 模式時會自動登錄。"
  elif ! docker info >/dev/null 2>&1 || [ -z "$(compose ps -q --status running api 2>/dev/null)" ]; then
    echo "  平台沒有在執行：啟動後執行 ./ai-platform.sh models register 登錄到平台。"
  else
    models_register
  fi
}

models_cached() {  # 已下載並核對過（不重算 hash：看 manifest.json 與核對紀錄）
  local dir; dir=$(models_dir)
  [ -f "$dir/$1/manifest.json" ] && [ -f "$dir/.verified/$1.json" ]
}

models_platform_rows() {  # 平台已登錄的模型：「名稱|t/f(已載入)|sha256」；資料庫沒在執行就不輸出
  compose exec -T postgres psql -U platform -d platform -At -F '|' \
    -c "select name, loaded, sha256 from llm_models_installed" 2>/dev/null || true
}

# ---------------------------------------------------------------- 下載
models_curl() {  # models_curl 網址 輸出檔 Token：續傳（-C -），中斷自動重試；401/403 直接失敗
  # -f：錯誤回應的內容不寫進檔案（否則會接在續傳的檔案後面）。Token 經 stdin（-K -）給 curl，不出現在程序清單
  local url=$1 out=$2 tok=$3 try code
  for try in $(seq 1 30); do
    code=$( { [ -z "$tok" ] || printf 'header = "Authorization: Bearer %s"\n' "$tok"; } \
            | curl -f -sS -L -C - --connect-timeout 20 --speed-limit 1024 --speed-time 60 -o "$out" -w '%{http_code}' -K - "$url" ) \
      && [ "${code:0:1}" = 2 ] && return 0
    case "$code" in
      401|403) echo "  Hugging Face 拒絕下載（$code）：Token 無效，或這個帳號還沒同意模型的授權條款"; return 4 ;;
      404) echo "  來源沒有這個檔案（404）：$url"; return 1 ;;
      416) return 0 ;;   # 已經是完整檔案
    esac
    echo "  連線中斷（HTTP ${code:-無回應}），10 秒後從中斷處繼續（第 $try 次）"
    sleep 10
  done
  return 1
}

models_fetch_one() {  # 背景工作：下載一個模型的所有檔案（已完成的略過、沒完成的續傳）
  local name=$1 tok=$2 dir plan file size url keep=()
  dir="$(models_dir)/$name"; mkdir -p "$dir"
  plan="$(models_dir)/.plan/$name.tsv"
  while IFS=$'\t' read -r file size _ url; do
    [ -n "$file" ] || continue
    keep+=("$file")
    mkdir -p "$(dirname "$dir/$file")"
    if [ -f "$dir/$file" ] && [ "$(stat -c %s "$dir/$file")" = "$size" ]; then continue; fi
    rm -f "$dir/$file"
    if [ ! -f "$dir/$file.part" ] || [ "$(stat -c %s "$dir/$file.part")" -lt "$size" ]; then
      echo "  下載 $name/$file（$(gb "$size") GB）"
      models_curl "$url" "$dir/$file.part" "$tok" || return $?
    fi
    [ "$(stat -c %s "$dir/$file.part")" = "$size" ] || { echo "  $file 大小不符，已刪除，請重新執行"; rm -f "$dir/$file.part"; return 1; }
    mv "$dir/$file.part" "$dir/$file"
  done < "$plan"
  # 模型資料夾裡不屬於這個模型的檔案（舊版、手動放的）會讓平台核對失敗：移除
  local f rel k found
  while IFS= read -r f; do
    rel=${f#"$dir"/}; found=0
    [ "$rel" = manifest.json ] && continue
    for k in "${keep[@]}"; do [ "$k" = "$rel" ] && found=1; done
    [ "$found" = 1 ] || { echo "  移除多餘的檔案 $name/$rel"; rm -f "$f"; }
  done < <(find "$dir" -type f)
}

models_progress() {  # 下載進度：每個模型 已下載／總共（每 5 秒；不是終端機時每 60 秒一行）
  local names=("$@") n dir total have line i=0 st
  st="$(models_dir)/.plan"
  while :; do
    local running=0
    line=""
    for n in "${names[@]}"; do
      # 背景工作意外結束（沒有寫結果）：當作失敗。結果是「寫暫存檔再改名」，程序結束前一定已改名，
      # 所以確認程序已結束後再看一次 .status，還沒有才補 99，不會蓋掉剛寫好的結果
      if [ ! -f "$st/$n.status" ] && ! kill -0 "$(cat "$st/$n.pid" 2>/dev/null || echo 0)" 2>/dev/null; then
        [ -f "$st/$n.status" ] || echo 99 > "$st/$n.status"
      fi
      [ -f "$st/$n.status" ] || running=1
      dir="$(models_dir)/$n"
      total=$(awk -F'\t' '{s+=$2} END{print s+0}' "$st/$n.tsv" 2>/dev/null || echo 0)
      have=$(dir_bytes "$dir")
      if [ -f "$st/$n.status" ]; then
        if [ "$(cat "$st/$n.status")" = 0 ]; then line="$line  $n 完成"; else line="$line  $n 失敗"; fi
      else
        line="$line  $n $(gb "$have")/$(gb "$total") GB"
      fi
    done
    if [ -t 1 ]; then printf '\r%s   ' "$line"; elif [ $((i % 12)) = 0 ] || [ "$running" = 0 ]; then echo "$line"; fi
    [ "$running" = 1 ] || break
    i=$((i + 1)); sleep 5
  done
  [ -t 1 ] && echo
  return 0
}

models_verify() {  # models_verify 名稱 [目錄]：核對 hash、寫 manifest.json；不符時刪掉 hash 不對的檔案（只在模型暫存目錄）
  local name=$1 base=${2:-$(models_dir)} out rc=0 file got want
  out=$(mpy verify --name "$name" --dir "$base") || rc=$?
  printf '%s\n' "$out" | grep -v $'^FILE\t' | grep -v $'^OK\t' | sed 's/^/  /' || true
  if [ "$rc" = 0 ]; then echo "  $name：檔案齊全，hash 與清單相符"; return 0; fi
  if [ "$rc" = 1 ] && [ "$base" = "$(models_dir)" ] && [ -f "$(models_dir)/.plan/$name.tsv" ]; then
    while IFS=$'\t' read -r _ file got; do
      want=$(awk -F'\t' -v f="$file" '$1==f{print $3}' "$(models_dir)/.plan/$name.tsv")
      if [ -n "$want" ] && [ "$want" != - ] && [ "$want" != "$got" ]; then
        echo "  $name/$file 內容不符，已刪除（重新執行會重新下載）"; rm -f "$(models_dir)/$name/$file"
      fi
    done < <(printf '%s\n' "$out" | grep $'^FILE\t')
  fi
  return 1
}

# ./ai-platform.sh models pull [--no-register] [模型名稱…]   Token：詢問時貼上，或 HF_TOKEN 環境變數（--token 也可用，但會留在指令紀錄）
#   --installer：安裝流程用（不詢問；27B 只在找得到 Token 時下載；只有必要的兩個失敗才算失敗）
models_pull() {
  local names=() register=1 installer=0 n tok="" rc=0 want_gated=() info
  while [ $# -gt 0 ]; do
    case "$1" in
      --token) MODELS_TOKEN=${2:?}; shift 2
               echo "  注意：Token 寫在指令上會留在終端機的指令紀錄（history）並出現在程序清單；建議改用詢問時貼上，" >&2
               echo "        或 HF_TOKEN=hf_xxx ./ai-platform.sh models pull（指令前加一個空白可不留紀錄）。" >&2 ;;
      --no-register) register=0; shift ;;
      --installer) installer=1; shift ;;
      -*) die "不認得的選項：$1" ;;
      *) names+=("$1"); shift ;;
    esac
  done
  local all; all=$(models_all)
  [ "${#names[@]}" -gt 0 ] || mapfile -t names <<< "$all"
  for n in "${names[@]}"; do grep -qx -- "$n" <<< "$all" || die "沒有這個模型：$n（可用：$(paste -sd'、' <<< "$all")）"; done
  command -v curl >/dev/null || die "需要 curl（sudo apt install curl）"
  local dir; dir=$(models_dir); mkdir -p "$dir/.plan"
  exec 8>"$dir/.lock"
  flock -n 8 || die "另一個模型下載正在執行（例如安裝流程在背景下載）：請等它結束，或用 ./ai-platform.sh models 查看狀態"

  say "LLM 模型下載（存放：$dir）"
  local todo=()
  for n in "${names[@]}"; do
    if models_cached "$n" && models_verify "$n" >/dev/null 2>&1; then echo "  $n：已下載並核對過"; continue; fi
    todo+=("$n")
  done
  # 受限模型（27B）要 Token
  tok=$(models_token)
  local go=()
  for n in "${todo[@]}"; do
    info=$(mpy info --name "$n")
    if [ "$(cut -f3 <<< "$info")" = yes ] && [ -z "$tok" ]; then want_gated+=("$n"); else go+=("$n"); fi
  done
  if [ "${#want_gated[@]}" -gt 0 ]; then
    local repo; repo=$(mpy info --name "${want_gated[0]}" | cut -f1)
    cat <<EOF

  ${want_gated[*]} 是 Hugging Face 的受限模型（Google Gemma），下載前要：
    1. 用 Hugging Face 帳號登入 https://huggingface.co/$repo ，閱讀並同意 Gemma 授權條款（按「Acknowledge license」）
    2. 在 https://huggingface.co/settings/tokens 建立一個 Read 權限的 Token（hf_ 開頭）
  Token 只用在這次下載，不會存檔；平台登錄時不會用到 Token。
EOF
    if [ "$installer" = 0 ] && [ -t 0 ]; then
      read -r -s -p "  請貼上 Hugging Face Token（直接按 Enter 略過這個模型）：" tok || tok=""; echo
      tok=$(printf '%s' "$tok" | tr -d '[:space:]')
    fi
    if [ -n "$tok" ]; then go+=("${want_gated[@]}"); want_gated=()
    else echo "  略過：${want_gated[*]}（之後在終端機執行 ./ai-platform.sh models pull 時貼上 Token，或用離線匯入 ./ai-platform.sh models import）"; fi
  fi

  if [ "${#go[@]}" -gt 0 ]; then
    # 檔案清單（大小、hash）與磁碟空間：必要的模型先排；安裝流程中選用的（27B）取不到清單或空間不夠就略過，不影響必要的
    local req_list ordered=() ok=() plan_rc
    req_list=$(models_required)
    for n in "${go[@]}"; do grep -qx -- "$n" <<< "$req_list" && ordered+=("$n"); done
    for n in "${go[@]}"; do grep -qx -- "$n" <<< "$req_list" || ordered+=("$n"); done
    for n in "${ordered[@]}"; do
      local optional=0; grep -qx -- "$n" <<< "$req_list" || optional=1
      plan_rc=0; mpy plan --name "$n" > "$dir/.plan/$n.tsv" || plan_rc=$?
      if [ "$plan_rc" != 0 ]; then
        if [ "$installer" = 1 ] && [ "$optional" = 1 ]; then echo "  略過選用的 $n：取不到檔案清單（見上面的訊息）"; continue; fi
        [ "$plan_rc" = 3 ] && die "連不上 Hugging Face（huggingface.co）：請確認這台主機可以上網；沒有網路時改用離線匯入（./ai-platform.sh models import，見安裝說明）"
        die "取得 $n 的檔案清單失敗（見上面的訊息）"
      fi
      if ! models_space_ok "${ok[@]}" "$n"; then
        if [ "$installer" = 1 ] && [ "$optional" = 1 ]; then echo "  略過選用的 $n：$MODELS_SPACE_MSG"; continue; fi
        die "$MODELS_SPACE_MSG"
      fi
      ok+=("$n")
    done
    go=("${ok[@]}")
  fi
  if [ "${#go[@]}" -gt 0 ]; then
    local need=0
    for n in "${go[@]}"; do need=$((need + $(models_plan_bytes "$n") - $(dir_bytes "$dir/$n"))); done
    echo "  平行下載：${go[*]}（還要下載約 $(gb $need) GB；中斷後再執行一次會從中斷處繼續）"
    rm -f "$dir"/.plan/*.status "$dir"/.plan/*.status.tmp
    local pids=()
    for n in "${go[@]}"; do
      local t=""; [ "$(mpy info --name "$n" | cut -f3)" = yes ] && t=$tok
      # 結果先寫暫存檔再改名：進度迴圈看到 .status 時內容一定完整
      ( set +e; models_fetch_one "$n" "$t" > "$dir/.plan/$n.log" 2>&1
        echo $? > "$dir/.plan/$n.status.tmp"; mv "$dir/.plan/$n.status.tmp" "$dir/.plan/$n.status" ) 8>&- &
      echo $! > "$dir/.plan/$n.pid"; pids+=($!)
    done
    models_progress "${go[@]}"
    wait "${pids[@]}" || true
    for n in "${go[@]}"; do
      if [ "$(cat "$dir/.plan/$n.status" 2>/dev/null || echo 99)" != 0 ]; then
        echo "  $n 下載失敗："; tail -n 5 "$dir/.plan/$n.log" | sed 's/^/  | /'; rc=1; continue
      fi
      models_verify "$n" || rc=1
    done
  fi
  flock -u 8
  if [ "$register" = 1 ]; then models_register_if_possible || rc=1; fi
  if [ "$installer" = 1 ]; then   # 安裝流程：只有必要的模型失敗才算失敗
    local req; rc=0
    while IFS= read -r req; do models_cached "$req" || rc=1; done < <(models_required)
  fi
  return $rc
}

# ---------------------------------------------------------------- 登錄到平台
# ./ai-platform.sh models register [模型名稱…]：把已下載並核對的模型登錄到平台（白名單、下載紀錄、載入），可重複執行
models_register() {
  need_docker
  models_real_mode || die "目前是示範模式（模擬 GPU，LLM 是示範服務）：真實 GPU 模式才會登錄 LLM 模型"
  local names=("$@") n dir ready=() fresh=() rows row loaded rsha want ollama_has extra=() later=() fixed=() bad=()
  dir=$(models_dir)
  [ "${#names[@]}" -gt 0 ] || mapfile -t names < <(models_all)
  rows=$(models_platform_rows)
  # Ollama 裡實際有的模型（平台以白名單名稱建立，ollama list 會加上 :latest）
  ollama_has=$(compose exec -T ollama ollama list 2>/dev/null | awk 'NR>1{sub(/:latest$/,"",$1); print $1}' || true)
  for n in "${names[@]}"; do
    row=$(grep -m1 "^$n|" <<< "$rows" || true)
    if [ -z "$row" ]; then   # 還沒登錄：從離線預載登錄
      if models_cached "$n" && models_verify "$n" >/dev/null; then ready+=("$n"); fresh+=("$n"); fi
      continue
    fi
    # 已登錄（含從其他主機遷移過來的紀錄）：可重複執行，只補缺的部分，已在 Ollama 的不動
    loaded=$(cut -d'|' -f2 <<< "$row"); rsha=$(cut -d'|' -f3 <<< "$row")
    want=$(mpy info --name "$n" --field sha256)
    if ! compose exec -T api sh -c "ls /data/objects/llm-models/$n/*.gguf" >/dev/null 2>&1; then
      # 紀錄在、平台資料區沒有模型檔（例：資料遷移沒有帶模型權重）：用核對過的暫存補上（版本要與紀錄相同）
      if [ "$rsha" != "$want" ]; then bad+=("$n（平台紀錄的版本與清單不同）"); continue; fi
      if ! { models_cached "$n" && models_verify "$n" >/dev/null; }; then bad+=("$n（平台沒有模型檔，先 models pull 或 models import）"); continue; fi
      echo "  $n：平台資料區沒有模型檔，從模型暫存目錄補上"
      tar -C "$dir" -cf - --exclude=manifest.json "$n" \
        | compose exec -T api sh -c 'mkdir -p /data/objects/llm-models && tar -C /data/objects/llm-models -xf -' \
        || { bad+=("$n（複製到平台失敗）"); continue; }
      fixed+=("$n")
    fi
    if grep -qx -- "$n" <<< "$ollama_has"; then continue; fi
    # 不在 Ollama：清單有載入設定（4B、向量模型）或紀錄是「已載入」（例：遷移來的 27B）就載入
    if [ "$(mpy info --name "$n" --field load)" = yes ]; then ready+=("$n")
    elif [ "$loaded" = t ]; then
      local cfg
      cfg=$(compose exec -T postgres psql -U platform -d platform -At -F '|' -c \
        "select quantization, cpu, memory_gb, gpu_type, gpu_count from llm_model_load_configs where name='$n'" 2>/dev/null | head -1 || true)
      [ -n "$cfg" ] && { later+=("$n"); extra+=(--load "$n|$cfg"); }
    fi
  done
  [ "${#bad[@]}" -eq 0 ] || printf '  無法處理：%s\n' "${bad[@]}"
  if [ "${#ready[@]}" -eq 0 ] && [ "${#later[@]}" -gt 0 ]; then models_load_migrated; [ "${#bad[@]}" -eq 0 ]; return; fi
  if [ "${#ready[@]}" -eq 0 ]; then
    [ "${#fixed[@]}" -gt 0 ] || echo "  平台的 LLM 模型都已就緒（或沒有可登錄的模型：先執行 ./ai-platform.sh models pull 或 models import）"
    [ "${#bad[@]}" -eq 0 ]; return
  fi
  say "LLM 模型登錄／載入：${ready[*]}"
  # api 容器要看得到模型暫存目錄（/opt/llm-preload）；.env 還沒設定時補上並重建 api 容器
  if [ "${#fresh[@]}" -gt 0 ] && ! compose exec -T api test -f "/opt/llm-preload/${fresh[0]}/manifest.json" 2>/dev/null; then
    echo "  設定 api 容器的模型目錄（LLM_PRELOAD_HOST_DIR=$dir），重建 api 容器"
    env_put LLM_PRELOAD_HOST_DIR "$dir"
    compose up -d --no-build --wait api
    compose exec -T api test -f "/opt/llm-preload/${fresh[0]}/manifest.json" \
      || die "api 容器看不到 $dir/${fresh[0]}（檢查 .env 的 LLM_PRELOAD_HOST_DIR 與目錄權限）"
  fi
  local sel=()
  for n in "${ready[@]}"; do sel+=(--name "$n"); done
  # LLM_MODEL_SOURCE=none：只從離線預載登錄，不連 Hugging Face、不需要 Token；commit 與 hash 照樣核對。
  # model_setup 可重複執行：已在白名單、已登錄的略過，只做載入
  if ! mpy select "${sel[@]}" | compose exec -T -e LLM_MODEL_SOURCE=none api \
         /app/.venv/bin/python -m app.llm.model_setup /dev/stdin 2>&1 | sed 's/^/  /'; then
    echo "  有模型登錄或載入失敗（見上面的訊息；可到管理後台「LLM 模型管理」查看）"; return 1
  fi
  [ "${#later[@]}" -eq 0 ] || models_load_migrated
  if printf '%s\n' "${fresh[@]}" | grep -qx gemma-3-27b-it-qat-q4_0-gguf; then
    cat <<'EOF'
  gemma-3-27b-it-qat-q4_0-gguf 已登錄但還沒載入（實測約用 28 GB VRAM，預設的 Ollama 常駐保留 8 GB 放不下）。要使用：
    1. 管理後台「GPU 容量與區塊」把 Ollama 的常駐保留調到約 28 GB（共享區塊給工作的空間會相對變小）
    2.「LLM 模型管理」→ gemma-3-27b-it-qat-q4_0-gguf → 載入設定選 4bit、GPU → 載入
    3. 要設為預設對話模型：「LLM 模型管理」的預設模型選它
EOF
  fi
  [ "${#bad[@]}" -eq 0 ]
}

# 從其他主機遷移來、標示「已載入」但這台 Ollama 沒有、清單也沒有載入設定的模型（例：測試機的預設 27B）：
# 用平台原本的載入設定試著載入一次。這台的 GPU 設定放不下（Ollama 常駐保留太小）時只提示，不算失敗。
# 用呼叫端（models_register）的 later、extra 陣列
models_load_migrated() {
  local n sel=()
  for n in "${later[@]}"; do sel+=(--name "$n"); done
  say "載入遷移過來的模型：${later[*]}"
  if mpy select "${sel[@]}" "${extra[@]}" | compose exec -T -e LLM_MODEL_SOURCE=none api \
       /app/.venv/bin/python -m app.llm.model_setup /dev/stdin 2>&1 | sed 's/^/  /'; then
    return 0
  fi
  cat <<EOF
  ${later[*]} 這次沒有載入（上面的訊息；常見原因是這台的 Ollama 常駐保留放不下，例如 27B 實測約用 28 GB，預設保留 8 GB）。
  不影響其他功能。要使用：管理後台「GPU 容量與區塊」把 Ollama 常駐保留調到約 28 GB，再到「LLM 模型管理」載入；
  在那之前，原本設為預設的模型若沒載入，各頁面會改用目前可用的模型（gemma-3-4b-it）。
EOF
  return 0
}

# ---------------------------------------------------------------- 狀態
models_status() {
  local n rows dir state plat part
  dir=$(models_dir)
  rows=$(models_platform_rows)
  echo "LLM 模型（暫存目錄 $dir）："
  while IFS= read -r n; do
    if models_cached "$n"; then state="已下載並核對"
    else
      part=$(dir_bytes "$dir/$n")
      if [ "${part:-0}" -gt 0 ]; then state="下載未完成（已有 $(gb "$part") GB）"; else state="未下載"; fi
    fi
    case "$(grep -m1 "^$n|" <<< "$rows" | cut -d'|' -f2 || true)" in
      t) plat="平台：已登錄、已載入" ;;
      f) plat="平台：已登錄、未載入" ;;
      *) plat="平台：未登錄" ;;
    esac
    printf '  %-30s %-22s %s\n' "$n" "$state" "$plat"
  done < <(models_all)
}

models_banner() {  # status 結尾：真實 GPU 模式時列出模型狀態與取得方式
  models_real_mode || return 0
  local rows missing=0 n
  rows=$(models_platform_rows)
  while IFS= read -r n; do grep -q "^$n|" <<< "$rows" || missing=1; done < <(models_all)
  echo
  models_status
  if [ "$missing" = 1 ]; then
    echo "  取得模型：./ai-platform.sh models pull（需要網路；27B 需要 Hugging Face Token，執行時會詢問），"
    echo "            沒有網路時用其他電腦匯出的檔案：./ai-platform.sh models import <檔案>（見安裝說明「LLM 模型」）"
  fi
  return 0
}

# ---------------------------------------------------------------- 離線：匯出、匯入
# ./ai-platform.sh models export <輸出檔.tar> [模型名稱…]
#   來源：模型暫存目錄（已下載並核對）；不齊時改從執行中平台的模型資料區（/data/objects/llm-models）
models_export() {
  local out=${1:-}; [ -n "$out" ] || die "用法：./ai-platform.sh models export <輸出檔.tar> [模型名稱…]"
  shift
  local names=("$@") n dir from=cache
  dir=$(models_dir)
  [ "${#names[@]}" -gt 0 ] || mapfile -t names < <(models_all)
  for n in "${names[@]}"; do models_cached "$n" || from=platform; done
  if [ "$from" = platform ]; then
    need_docker
    for n in "${names[@]}"; do
      compose exec -T api test -d "/data/objects/llm-models/$n" 2>/dev/null \
        || die "$n 在模型暫存目錄與平台裡都沒有（先執行 ./ai-platform.sh models pull，或只匯出有的模型：./ai-platform.sh models export $out <名稱…>）"
    done
    say "從平台的模型資料區匯出：${names[*]} → $out"
    compose exec -T api tar -C /data/objects/llm-models -cf - "${names[@]}" > "$out" || die "匯出失敗"
  else
    say "從模型暫存目錄匯出：${names[*]} → $out"
    tar -C "$dir" -cf "$out" --exclude='*.part' "${names[@]}" || die "匯出失敗"
  fi
  echo "  完成：$out（$(du -h "$out" | cut -f1)）"
  echo "  帶到目標主機（隨身碟等），在安裝包目錄執行：./ai-platform.sh models import $(basename "$out")"
  echo "  模型受 Gemma 授權條款約束（https://ai.google.dev/gemma/terms），請只在院內使用與轉交。"
}

# ./ai-platform.sh models import <檔案.tar | 資料夾>
#   檔案可以是 models export 的輸出，或任何「每個模型一個資料夾（名稱同上）」的 tar／資料夾，
#   例如從 k3s 平台：kubectl --context default -n ai-platform exec deploy/api -- tar -C /data/objects/llm-models -cf - <名稱…> > models.tar
models_import() {
  local src=${1:-}; [ -n "$src" ] && [ -e "$src" ] || die "用法：./ai-platform.sh models import <檔案.tar | 資料夾>"
  local dir stage n o found got=() failed=() srcabs need avail
  dir=$(models_dir); mkdir -p "$dir"
  exec 8>"$dir/.lock"; flock -n 8 || die "另一個模型下載或匯入正在執行"
  say "匯入 LLM 模型：$src → $dir"
  rm -rf "$dir"/.import-*   # 上次中斷留下的
  for o in "$dir"/*.old; do   # 換新時中斷留下的：新版已在就刪舊版；新版不在就把舊版放回去
    [ -d "$o" ] || continue
    if [ -d "${o%.old}" ]; then rm -rf "$o"; else mv "$o" "${o%.old}"; fi
  done
  # 先放進暫存區核對，通過才換掉原本的；原本已核對過的模型在核對完成前不會被刪
  stage="$dir/.import-$$"; mkdir -p "$stage/in" "$stage/ok"
  srcabs=$(readlink -f "$src")
  if [ -d "$src" ]; then
    [ "$srcabs" != "$(readlink -f "$dir")" ] || { rm -rf "$stage"; die "$src 就是模型暫存目錄本身，不需要匯入（要核對與登錄：./ai-platform.sh models register）"; }
  else
    need=$(( $(stat -c %s "$src") + 5000000000 )); avail=$(df -B1 --output=avail "$dir" | tail -1 | tr -dc 0-9)
    [ "${avail:-0}" -gt "$need" ] || { rm -rf "$stage"; die "$dir 的磁碟空間不夠解開 $src：需要 $(gb "$need") GB（含 5 GB 餘裕），可用 $(gb "${avail:-0}") GB"; }
    tar -xf "$src" -C "$stage/in" || { rm -rf "$stage"; die "解開 $src 失敗"; }
  fi
  while IFS= read -r n; do
    if [ -d "$src" ]; then found=$(find "$srcabs" -maxdepth 4 -type d -name "$n" -print -quit)
    else found=$(find "$stage/in" -maxdepth 4 -type d -name "$n" -print -quit); fi
    [ -n "$found" ] || continue
    if [ "$(readlink -f "$found")" = "$(readlink -f "$dir/$n")" ]; then   # 來源就是暫存目錄裡的這個模型
      models_verify "$n" && got+=("$n") || failed+=("$n"); continue
    fi
    if [ -d "$src" ]; then cp -R "$found" "$stage/ok/$n"; else mv "$found" "$stage/ok/$n"; fi
    rm -f "$stage/ok/$n/manifest.json"
    chmod -R a+rX "$stage/ok/$n"
    if models_verify "$n" "$stage/ok"; then
      rm -rf "${dir:?}/$n.old"; [ -d "$dir/$n" ] && mv "$dir/$n" "$dir/$n.old"
      mv "$stage/ok/$n" "$dir/$n"
      mkdir -p "$dir/.verified"; mv "$stage/ok/.verified/$n.json" "$dir/.verified/$n.json"
      rm -rf "${dir:?}/$n.old"
      got+=("$n")
    else
      failed+=("$n")
    fi
  done < <(models_all)
  rm -rf "$stage"
  flock -u 8
  [ "${#got[@]}" -gt 0 ] || [ "${#failed[@]}" -gt 0 ] || die "$src 裡找不到任何模型資料夾（$(models_all | paste -sd'、')）"
  [ "${#failed[@]}" -eq 0 ] || echo "  核對失敗、沒有匯入（原本的不變）：${failed[*]}（檔案不完整或不是清單登記的版本）"
  [ "${#got[@]}" -gt 0 ] || die "沒有匯入任何模型"
  models_register_if_possible
  [ "${#failed[@]}" -eq 0 ]
}

# ./ai-platform.sh models clean：刪掉已登錄到平台的模型在暫存目錄的那一份（平台資料區還有一份；匯出時會改從平台取）
models_clean() {
  need_docker
  local dir rows n del=() ans size=0
  dir=$(models_dir); rows=$(models_platform_rows)
  while IFS= read -r n; do
    grep -q "^$n|" <<< "$rows" && [ -d "$dir/$n" ] && { del+=("$n"); size=$((size + $(du -sb "$dir/$n" | cut -f1))); }
  done < <(models_all)
  [ "${#del[@]}" -gt 0 ] || { echo "沒有可清除的模型暫存（只會清除已登錄到平台的模型）。"; return 0; }
  echo "會刪除暫存目錄裡已登錄到平台的模型：${del[*]}（約 $(gb $size) GB）"
  read -r -p "確定？[y/N] " ans || ans=""
  case "$ans" in y|Y|yes) ;; *) echo "已取消"; return 0 ;; esac
  for n in "${del[@]}"; do rm -rf "${dir:?}/$n" "$dir/.verified/$n.json" "$dir/.plan/$n".*; done
  echo "已清除。"
}

cmd_models() {
  local sub=${1:-status}; [ $# -gt 0 ] && shift
  case "$sub" in
    status) need_docker; models_status ;;
    pull) models_pull "$@" ;;
    register) models_register "$@" ;;
    import) models_import "$@" ;;
    export) models_export "$@" ;;
    clean) models_clean ;;
    *) cat <<'EOF'
用法：
  ./ai-platform.sh models                     模型狀態（已下載、已登錄、已載入）
  ./ai-platform.sh models pull [名稱…]        （27B 的 Hugging Face Token 會詢問；或 HF_TOKEN=… 環境變數）
                                              平行下載（可續傳、核對 hash）並登錄到平台；不給名稱就是全部三個
  ./ai-platform.sh models register [名稱…]    把已下載的模型登錄到平台（pull、import 會自動做）
  ./ai-platform.sh models export <檔案.tar> [名稱…]   匯出給沒有網路的主機
  ./ai-platform.sh models import <檔案.tar|資料夾>    匯入其他主機匯出的模型並登錄
  ./ai-platform.sh models clean               刪掉已登錄模型的下載暫存（省約一半空間）
EOF
       return 1 ;;
  esac
}
