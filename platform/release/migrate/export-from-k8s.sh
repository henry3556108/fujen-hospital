#!/usr/bin/env bash
# 從 k3s 上的平台（namespace ai-platform）匯出全部資料，給 import-to-compose.sh 匯入客戶安裝包（docker compose）。
#
#   export-from-k8s.sh [--out 目錄] [--context default] [--namespace ai-platform] [--include-llm-models] [--no-tar]
#
# 唯讀叢集：不停服務、不改任何資源、不寫入任何 PVC（kubectl exec 只執行 pg_dump、tar、讀取物件）。
# 匯出期間請不要上傳影像、送訓練或修改資料；資料庫先匯出、物件後匯出，匯出中途新增的資料可能只有一半。
# 需要絕對一致時（例如正式交付前最後一次匯出），先暫停寫入：見 遷移步驟.md「完全一致的匯出」。
#
# 產出：<out>/ai-platform-migrate-<主機>-<日期時間>/
#   postgres/<db>.dump            pg_dump 自訂格式（platform、keycloak、wiki、hapi）
#   postgres/<db>.counts.json     由 dump 本身算出的每表筆數（匯入後逐表核對）
#   minio/objects.tar             平台 bucket 的全部物件（S3 API 讀出；最後一個成員 _index.jsonl 有 sha256）
#   orthanc/orthanc-db.tar        Orthanc 的 StorageDirectory（SQLite 索引＋DICOM 檔）
#   mlflow/mlflow.tar             MLflow 的 /mlflow（sqlite 與 artifacts）
#   api-objects/objects.tar       API 的 /data/objects（預設不含 llm-models 模型權重；--include-llm-models 才含）
#   tools/                        匯入用的程式（import-to-compose.sh 等），資料夾本身就能帶去匯入（也在 SHA256SUMS 內）
#   manifest.json                 來源、筆數、物件數、大小、檢查結果
#   SHA256SUMS
# 以及同名的單一 tar 檔（--no-tar 不產生）。
set -euo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
CTX=default
NS=ai-platform
OUT=${MIGRATE_OUT:-$HOME/fujen-prod/migrate}
INCLUDE_MODELS=0
MAKE_TAR=1
DBS=(platform keycloak wiki hapi)
while [ $# -gt 0 ]; do
  case "$1" in
    --out) OUT=$2; shift 2 ;;
    --context) CTX=$2; shift 2 ;;
    --namespace) NS=$2; shift 2 ;;
    --include-llm-models) INCLUDE_MODELS=1; shift ;;
    --no-tar) MAKE_TAR=0; shift ;;
    -h|--help) sed -n '2,24p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "不認得的參數：$1" >&2; exit 2 ;;
  esac
done

say() { printf '\n== %s %s\n' "$(date '+%H:%M:%S')" "$*"; }
die() { printf '\n!! %s\n' "$*" >&2; exit 1; }
K=(kubectl --context "$CTX" -n "$NS")
TOOL=(python3 -I "$HERE/migrate_tool.py")
START=$(date +%s)

command -v kubectl >/dev/null || die "找不到 kubectl"
command -v python3 >/dev/null || die "找不到 python3"
"${K[@]}" get sts postgres >/dev/null || die "連不上叢集或找不到 $NS/postgres（--context／--namespace）"

NAME="ai-platform-migrate-$(hostname -s)-$(date +%Y%m%d-%H%M)"
D="$OUT/$NAME"
[ -e "$D" ] && die "$D 已存在"
mkdir -p "$D"/{postgres,minio,orthanc,mlflow,api-objects,tools}
chmod 700 "$D"   # 內含病人影像與帳號密碼雜湊：只給目前帳號讀
M="$D/manifest.json"
need_gb=$(( (INCLUDE_MODELS ? 40 : 12) * (MAKE_TAR + 1) ))
free=$(df -BG --output=avail "$OUT" | tail -1 | tr -dc 0-9)
[ "$free" -ge "$need_gb" ] || die "$OUT 可用空間 ${free} GB，至少需要約 ${need_gb} GB"

API_POD=$("${K[@]}" get pod -l app=api -o jsonpath='{.items[0].metadata.name}')
api_image=$("${K[@]}" get deploy api -o jsonpath='{.spec.template.spec.containers[0].image}')
"${TOOL[@]}" json-merge "$M" "format=1" "created_at=\"$(date -Iseconds)\"" "source.host=\"$(hostname)\"" \
  "source.context=\"$CTX\"" "source.namespace=\"$NS\"" "source.api_image=\"$api_image\"" \
  "source.git_commit=\"$(git -C "$HERE" rev-parse --short HEAD 2>/dev/null || echo unknown)\"" \
  "options.include_llm_models=$INCLUDE_MODELS"

# 1. PostgreSQL：每個資料庫一個 pg_dump（自訂格式）。不用 pg_dumpall：角色與密碼留給目標端自己的設定
say "PostgreSQL"
for db in "${DBS[@]}"; do
  if [ "$("${K[@]}" exec postgres-0 -- psql -U platform -d postgres -Atc "select 1 from pg_database where datname='$db'")" != 1 ]; then
    echo "  $db：來源沒有這個資料庫，略過"; continue
  fi
  t0=$(date +%s)
  "${K[@]}" exec postgres-0 -- pg_dump -U platform -d "$db" -Fc -Z 6 > "$D/postgres/$db.dump"
  [ "$(head -c 5 "$D/postgres/$db.dump")" = PGDMP ] || die "$db.dump 不是 pg_dump 自訂格式"
  # 筆數由 dump 本身算（與 dump 同一個快照，匯入後必須完全相同）；同時證明 dump 可以讀回
  "${K[@]}" exec -i postgres-0 -- pg_restore --data-only -f - < "$D/postgres/$db.dump" | "${TOOL[@]}" pgcounts > "$D/postgres/$db.counts.json"
  rows=$(python3 -c "import json,sys;d=json.load(open(sys.argv[1]));print(len(d), sum(d.values()))" "$D/postgres/$db.counts.json")
  echo "  $db：$(du -h "$D/postgres/$db.dump" | cut -f1)，資料表／筆數 ${rows/ /／}（$(( $(date +%s) - t0 )) 秒）"
  "${TOOL[@]}" json-merge "$M" "postgres.$db.counts=@$D/postgres/$db.counts.json" \
    "postgres.$db.bytes=$(stat -c %s "$D/postgres/$db.dump")"
done
# 平台資料庫一定要有
[ -s "$D/postgres/platform.dump" ] || die "沒有匯出平台資料庫"
# 外部模型的 API Key 以 LLM_SECRET_KEY 加密，目標端金鑰不同就解不開：提醒（不視為失敗）
ext=$(python3 -c "import json,sys;print(json.load(open(sys.argv[1])).get('public.llm_external_models',0))" "$D/postgres/platform.counts.json")
[ "$ext" = 0 ] || echo "  注意：有 $ext 個外部模型設定；API Key 在新主機要由管理者重新輸入"

# 2. 物件儲存（MinIO 平台 bucket）：以 API 的物件儲存帳號逐一讀出
say "物件儲存（MinIO）"
t0=$(date +%s)
"${K[@]}" exec -i "$API_POD" -c api -- /app/.venv/bin/python - < "$HERE/s3_dump.py" > "$D/minio/objects.tar"
s3=$("${TOOL[@]}" s3-verify "$D/minio/objects.tar") || die "物件 tar 核對失敗：$s3"
"${TOOL[@]}" s3-index "$D/minio/objects.tar" > "$D/minio/objects-index.jsonl"
echo "  $s3（$(( $(date +%s) - t0 )) 秒）"
"${TOOL[@]}" json-merge "$M" "minio=$s3" "minio.bucket=\"$("${K[@]}" exec "$API_POD" -c api -- printenv S3_BUCKET)\""
# 抽查：平台資料庫引用的物件鍵是否都在（只提醒）
"${K[@]}" exec -i postgres-0 -- pg_restore --data-only -t imaging_files -t trained_models -t training_runs -t tabular_datasets \
  -t label_annotations -t llm_kb_documents -t imaging_import_files -f - < "$D/postgres/platform.dump" > "$D/.keys.sql" 2>/dev/null || true
keys=$("${TOOL[@]}" db-keys "$D/.keys.sql" "$D/minio/objects-index.jsonl"); rm -f "$D/.keys.sql"
echo "  資料庫引用的物件鍵抽查：$keys"
"${TOOL[@]}" json-merge "$M" "checks.db_object_keys=$keys"

# 3. Orthanc：StorageDirectory 整個打包（SQLite 索引＋檔案）。索引在使用中：前後比對修改時間，變了就重來
say "Orthanc（DICOM 影像）"
"${K[@]}" exec orthanc-0 -- cat /etc/orthanc/orthanc.json > "$D/.orthanc.json"
ORTHANC_DIR=$(python3 - "$D/.orthanc.json" <<'PY'
import re, sys
text = open(sys.argv[1], encoding="utf-8").read()
# 設定檔可能含 ${PACS_PORT} 之類的環境變數（不是合法 JSON）：只用正規表示式取需要的值
if re.search(r'"IndexDirectory"|PostgreSQL|libOrthancPostgre', text):
    sys.exit("Orthanc 設定有 IndexDirectory 或 PostgreSQL 外掛：這支腳本只處理索引放在 StorageDirectory 的 SQLite")
m = re.search(r'"StorageDirectory"\s*:\s*"([^"]+)"', text)
print(m.group(1) if m else "/var/lib/orthanc/db")
PY
) || die "Orthanc 設定不支援"
rm -f "$D/.orthanc.json"
stamp() { "${K[@]}" exec orthanc-0 -- sh -c "cd '$ORTHANC_DIR' && stat -c '%n %Y %s' index index-wal 2>/dev/null; find . -type f | wc -l"; }
t0=$(date +%s)
for try in 1 2 3; do
  before=$(stamp)
  "${K[@]}" exec orthanc-0 -- tar -C "$ORTHANC_DIR" -cf - . > "$D/orthanc/orthanc-db.tar"
  after=$(stamp)
  [ "$before" = "$after" ] && break
  echo "  匯出中 Orthanc 索引有寫入（第 $try 次），重來"
  [ "$try" = 3 ] && die "Orthanc 一直有寫入：請暫停影像接收／上傳後再匯出"
done
pod_files=$(echo "$after" | tail -1)
tar_sum=$("${TOOL[@]}" tar-summary "$D/orthanc/orthanc-db.tar")
tar_files=$(python3 -c "import json,sys;print(json.loads(sys.argv[1])['files'])" "$tar_sum")
[ "$tar_files" = "$pod_files" ] || die "Orthanc tar 檔案數 $tar_files 與來源 $pod_files 不同"
oc=$("${TOOL[@]}" sqlite-check "$D/orthanc/orthanc-db.tar" orthanc) || die "Orthanc 索引檢查失敗：$oc"
stats=$("${K[@]}" exec "$API_POD" -c api -- /app/.venv/bin/python -c "
import os, httpx
r = httpx.get(os.environ['ORTHANC_URL'] + '/statistics', auth=(os.environ['ORTHANC_USERNAME'], os.environ['ORTHANC_PASSWORD']), timeout=60)
r.raise_for_status(); s = r.json()
import json; print(json.dumps({k: s[k] for k in ('CountPatients', 'CountStudies', 'CountSeries', 'CountInstances', 'TotalDiskSize')}))")
echo "  $(du -h "$D/orthanc/orthanc-db.tar" | cut -f1)，索引 $oc（$(( $(date +%s) - t0 )) 秒）"
echo "  Orthanc 統計：$stats"
"${TOOL[@]}" json-merge "$M" "orthanc.dir=\"$ORTHANC_DIR\"" "orthanc.tar=$tar_sum" "orthanc.index=$oc" "orthanc.statistics=$stats"

# 4. MLflow：/mlflow（sqlite 後端＋artifacts）
say "MLflow"
for try in 1 2 3; do
  before=$("${K[@]}" exec mlflow-0 -- sh -c 'find /mlflow -type f -exec stat -c "%n %Y %s" {} +')
  "${K[@]}" exec mlflow-0 -- tar -C /mlflow -cf - . > "$D/mlflow/mlflow.tar"
  after=$("${K[@]}" exec mlflow-0 -- sh -c 'find /mlflow -type f -exec stat -c "%n %Y %s" {} +')
  [ "$before" = "$after" ] && break
  [ "$try" = 3 ] && die "MLflow 一直有寫入：請等訓練結束後再匯出"
done
mc=$("${TOOL[@]}" sqlite-check "$D/mlflow/mlflow.tar" mlflow) || die "MLflow 資料庫檢查失敗：$mc"
echo "  $(du -h "$D/mlflow/mlflow.tar" | cut -f1)，$mc"
"${TOOL[@]}" json-merge "$M" "mlflow.tar=$("${TOOL[@]}" tar-summary "$D/mlflow/mlflow.tar")" "mlflow.db=$mc"

# 5. API 的 /data/objects（STORAGE_BACKEND=s3 時只有 LLM 模型權重 llm-models；預設不帶）
say "API 檔案區（/data/objects）"
excl=(--exclude=./llm-models --exclude=./llm-models/*)
[ "$INCLUDE_MODELS" = 1 ] && excl=(--exclude=./llm-models/.staging)
"${K[@]}" exec "$API_POD" -c api -- tar -C /data/objects "${excl[@]}" -cf - . > "$D/api-objects/objects.tar"
ao=$("${TOOL[@]}" tar-summary "$D/api-objects/objects.tar")
skipped=$("${K[@]}" exec "$API_POD" -c api -- sh -c 'du -sh /data/objects/llm-models 2>/dev/null | cut -f1' || true)
echo "  $ao$([ "$INCLUDE_MODELS" = 1 ] || echo "（未含 LLM 模型權重 llm-models ${skipped:-0}）")"
"${TOOL[@]}" json-merge "$M" "api_objects.tar=$ao" "api_objects.llm_models_included=$INCLUDE_MODELS"

# 6. 匯入工具一起放進去：這個資料夾帶到新主機就能匯入
cp "$HERE"/import-to-compose.sh "$HERE"/migrate_tool.py "$HERE"/s3_restore.py "$D/tools/"
[ -f "$HERE/遷移步驟.md" ] && cp "$HERE/遷移步驟.md" "$D/"
chmod +x "$D/tools/import-to-compose.sh"

say "檢查碼"
"${TOOL[@]}" json-merge "$M" "export_seconds=$(( $(date +%s) - START ))" "bytes=$(du -sb "$D" | cut -f1)"
(cd "$D" && find . -type f ! -name SHA256SUMS -print0 | sort -z | xargs -0 sha256sum > SHA256SUMS)

if [ "$MAKE_TAR" = 1 ]; then
  say "打包成單一檔案"
  tar -C "$OUT" -cf "$OUT/$NAME.tar" "$NAME"
  (cd "$OUT" && sha256sum "$NAME.tar" > "$NAME.tar.sha256")
  chmod 600 "$OUT/$NAME.tar"
fi

say "完成（$(( $(date +%s) - START )) 秒）"
du -sh "$D"
[ "$MAKE_TAR" = 1 ] && ls -l "$OUT/$NAME.tar" "$OUT/$NAME.tar.sha256"
echo "$D"
