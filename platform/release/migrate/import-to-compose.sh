#!/usr/bin/env bash
# 把 export-from-k8s.sh 匯出的資料匯入「已安裝好」的客戶安裝包平台（docker compose，專案 ai-platform）。
#
#   import-to-compose.sh [--package-dir 安裝包目錄] [--force] [--yes] [--keep-source-gpu-settings] <匯出檔.tar | 匯出資料夾>
#
#   --package-dir   安裝包目錄（預設：~/.local/state/ai-platform/package-dir 記錄的目前使用中安裝包）
#   --force         目標平台已有影像、標註、訓練、知識庫等資料，或已匯入過時仍然匯入（整個覆蓋掉）
#   --yes           不詢問確認（非互動執行）
#   --keep-source-gpu-settings
#                   連「GPU 容量與區塊」「節點設定」也用來源主機的（預設保留這台主機自己的，因為是硬體設定）
#
# 流程：核對檢查碼 → 確認目標是空的 → 記下這台主機自己的服務密碼（Keycloak 管理帳號、API client secret、Wiki 服務帳號）
#      → 停止平台服務 → 還原四個資料庫 → 寫回這台主機的服務密碼 → 逐表核對筆數 → 還原物件儲存、Orthanc、MLflow
#      → 啟動（db-init 自動補新版欄位）→ Keycloak 登入網址設定 → 核對並印出摘要。
# 帳號（Keycloak 使用者 ID、密碼）、專案、成員、影像、標註、資料集、訓練、模型、知識庫、稽核紀錄全部照來源。
# 不含 LLM 模型權重（Ollama 模型另外處理）。匯入後不可以重跑 app.seed（會刪除全部專案與帳號）。
# 結束代碼：0 成功；3 匯入完成但有需要注意的項目（摘要最後列出）；其他 失敗。
#
# 測試用環境變數：MIGRATE_COMPOSE_DIR（compose 目錄）、MIGRATE_PROJECT（compose 專案名稱）、
#                 MIGRATE_SKIP_HOST_SYNC=1（不執行 platform-host.sh sync-keycloak）、MIGRATE_NO_LOCK=1、
#                 MIGRATE_STATE_DIR（預設 ~/.local/state/ai-platform）
set -euo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
PKG=""
FORCE=0
YES=0
KEEP_SRC_GPU=0
BUNDLE=""
while [ $# -gt 0 ]; do
  case "$1" in
    --package-dir) PKG=$2; shift 2 ;;
    --force) FORCE=1; shift ;;
    --yes|-y) YES=1; shift ;;
    --keep-source-gpu-settings) KEEP_SRC_GPU=1; shift ;;
    -h|--help) sed -n '2,24p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    -*) echo "不認得的參數：$1" >&2; exit 2 ;;
    *) [ -z "$BUNDLE" ] || { echo "只能指定一個匯出檔" >&2; exit 2; }; BUNDLE=$1; shift ;;
  esac
done

say() { printf '\n== %s %s\n' "$(date '+%H:%M:%S')" "$*"; }
die() { printf '\n!! %s\n' "$*" >&2; exit 1; }
WARNINGS=()
warn() { printf '  !! %s\n' "$*" >&2; WARNINGS+=("$*"); }
START=$(date +%s)
[ -n "$BUNDLE" ] || die "請指定匯出檔（.tar）或匯出資料夾。用法：$0 --help"
{ command -v docker >/dev/null && docker info >/dev/null 2>&1; } || die "Docker 沒有在執行，或目前帳號沒有權限"
command -v python3 >/dev/null || die "找不到 python3"

STATE_DIR=${MIGRATE_STATE_DIR:-$HOME/.local/state/ai-platform}
if [ -n "${MIGRATE_COMPOSE_DIR:-}" ]; then
  LOCAL=$(cd "$MIGRATE_COMPOSE_DIR" && pwd)
else
  [ -n "$PKG" ] || PKG=$(cat "$STATE_DIR/package-dir" 2>/dev/null || true)
  [ -n "$PKG" ] && [ -d "$PKG/deploy/local" ] || die "找不到安裝包目錄：請用 --package-dir 指定（例如 ~/ai-platform-20261222-xxxxxxx）"
  [ -f "$STATE_DIR/installed" ] || die "這台主機還沒有安裝平台：請先執行安裝包的 ./ai-platform.sh install，再匯入"
  LOCAL="$PKG/deploy/local"
fi
PROJECT=${MIGRATE_PROJECT:-ai-platform}
compose() { (cd "$LOCAL" && docker compose -p "$PROJECT" "$@"); }
if [ -z "${MIGRATE_NO_LOCK:-}" ]; then
  mkdir -p "$STATE_DIR"
  exec 9>"$STATE_DIR/launcher.lock"
  flock -n 9 || die "另一個安裝／啟動流程正在執行中，請等它結束再匯入。"
fi

# ---------- 1. 匯出檔 ----------
say "匯出檔"
if [ -f "$BUNDLE" ]; then
  tarfile=$(readlink -f "$BUNDLE")
  if [ -f "$tarfile.sha256" ]; then
    echo "  核對 $(basename "$tarfile") 的檢查碼（約 1 分鐘）"
    (cd "$(dirname "$tarfile")" && sha256sum -c --quiet "$(basename "$tarfile").sha256") || die "匯出檔檢查碼不符（複製不完整？）"
  fi
  name=$(tar -tf "$tarfile" | sed -n 1p | cut -d/ -f1)
  case "$name" in ai-platform-migrate-*) ;; *) die "$(basename "$tarfile") 不是平台匯出檔" ;; esac
  B="$(dirname "$tarfile")/$name"
  if [ -d "$B" ]; then
    echo "  已解開過：$B"
  else
    need=$(( $(stat -c %s "$tarfile") / 1024 / 1024 / 1024 + 2 ))
    free=$(df -BG --output=avail "$(dirname "$tarfile")" | tail -1 | tr -dc 0-9)
    [ "$free" -ge "$need" ] || die "$(dirname "$tarfile") 可用空間 ${free} GB，解開需要約 ${need} GB"
    echo "  解開到 $B"
    tar -C "$(dirname "$tarfile")" -xf "$tarfile"
  fi
else
  B=$(cd "$BUNDLE" && pwd)
fi
[ -f "$B/manifest.json" ] && [ -f "$B/SHA256SUMS" ] || die "$B 不是平台匯出資料夾（沒有 manifest.json／SHA256SUMS）"
echo "  核對資料檔檢查碼"
(cd "$B" && sha256sum -c --quiet SHA256SUMS) || die "匯出資料檔檢查碼不符：請重新複製"
TOOL=(python3 -I "$HERE/migrate_tool.py")
[ -f "$HERE/migrate_tool.py" ] || TOOL=(python3 -I "$B/tools/migrate_tool.py")
mget() { "${TOOL[@]}" manifest-get "$B/manifest.json" "$1"; }
S3_RESTORE="$HERE/s3_restore.py"; [ -f "$S3_RESTORE" ] || S3_RESTORE="$B/tools/s3_restore.py"
echo "  來源：$(mget source.host)（$(mget source.api_image)），匯出時間 $(mget created_at)"

WORK=$(mktemp -d "$B/.import.XXXXXX")
chmod 700 "$WORK"
STAGE=""   # 開始改動目標後記錄目前步驟；中途失敗時告訴使用者狀態與恢復方式
on_exit() {
  local rc=$?
  rm -rf "$WORK"
  if [ "$rc" != 0 ] && [ "$rc" != 3 ] && [ -n "$STAGE" ]; then
    cat >&2 <<MSG

!! 匯入沒有完成，停在：$STAGE
!! 目前狀態：平台服務已停止，這台主機的資料可能只還原了一部分（原本只有安裝時的示範資料，沒有遺失其他資料）。
!! 處理上面的錯誤後，重新執行一次匯入並加 --force（會從頭整個覆蓋）：
!!   $( if [ -n "$PKG" ] && [ -f "$PKG/ai-platform.sh" ]; then echo "cd $PKG && ./ai-platform.sh migrate import --force \"$BUNDLE\""; else echo "$0 --force \"$BUNDLE\""; fi )
!! 若要先讓平台恢復服務：./ai-platform.sh start（資料可能不完整，之後仍要重新匯入）
MSG
  fi
}
trap on_exit EXIT

# ---------- 2. 目標平台 ----------
say "目標平台（compose 專案 $PROJECT）"
[ -n "$(compose ps -a -q postgres 2>/dev/null)" ] || die "找不到平台的資料庫容器：請先完成安裝（./ai-platform.sh install）"
compose up -d --no-deps --no-build postgres >/dev/null 2>&1 || compose start postgres >/dev/null
for _ in $(seq 1 60); do compose exec -T postgres pg_isready -U platform -q && break; sleep 2; done
psql_() { compose exec -T postgres psql -U platform -v ON_ERROR_STOP=1 -X -q "$@"; }
psql_ -d postgres -Atc "select 1" >/dev/null || die "連不上目標資料庫"
has_db() { [ "$(psql_ -d postgres -Atc "select 1 from pg_database where datname='$1'")" = 1 ]; }
has_db keycloak || die "目標沒有 keycloak 資料庫：安裝沒有完成"

count_if() {  # 資料表不存在時算 0
  psql_ -d platform -Atc "select case when to_regclass('$1') is null then 0 else (xpath('/row/c/text()', query_to_xml('select count(*) as c from $1', false, true, '')))[1]::text::int end" 2>/dev/null || echo 0
}
existing=0
for t in imaging_studies label_annotations training_runs llm_kb_documents tabular_datasets; do
  existing=$(( existing + $(count_if "$t") ))
done
echo "  目前：專案 $(count_if projects) 個（剛安裝時只有示範專案）、影像／標註／訓練／知識庫文件／資料集共 $existing 筆"

API_IMG=$(docker inspect -f '{{.Image}}' "$(compose ps -a -q api | head -1)") || die "找不到平台 API 容器"
vol() { docker volume ls -q --filter "label=com.docker.compose.project=$PROJECT" --filter "label=com.docker.compose.volume=$1" | head -1; }
# 剛安裝的平台：Orthanc 只有索引檔（沒有影像）、物件儲存 bucket 是空的（示範資料不建立物件）
OR_VOL=$(vol orthanc-db); MINIO_VOL=$(vol minio-data)
[ -n "$OR_VOL" ] || die "找不到 Orthanc 的資料卷（orthanc-db）：安裝沒有完成"
[ -n "$MINIO_VOL" ] || die "找不到物件儲存的資料卷（minio-data）：安裝沒有完成"
or_files=$(docker run --rm --user 0 --network none --entrypoint sh -v "$OR_VOL":/v:ro "$API_IMG" -c \
  "find /v -type f ! -name 'index' ! -name 'index-*' | wc -l") || die "讀不到 Orthanc 資料卷"
compose up -d --no-deps --no-build minio >/dev/null 2>&1 || compose start minio >/dev/null
s3_objs=$(compose run --rm --no-deps -T --entrypoint /app/.venv/bin/python api -c "
import os, time
from minio import Minio
c = Minio(os.environ['S3_ENDPOINT'], access_key=os.environ['S3_ACCESS_KEY'], secret_key=os.environ['S3_SECRET_KEY'], secure=False)
for _ in range(30):
    try:
        print(sum(1 for _ in c.list_objects(os.environ['S3_BUCKET'], recursive=True))); break
    except Exception:
        time.sleep(2)
else:
    raise SystemExit(1)" 2>/dev/null | tail -1) || die "讀不到目標的物件儲存（MinIO）"
echo "  Orthanc 影像檔 $or_files 個、物件儲存 $s3_objs 個物件（剛安裝時都是 0）"
if { [ "$existing" -gt 0 ] || [ "$or_files" -gt 0 ] || [ "$s3_objs" -gt 0 ]; } && [ "$FORCE" = 0 ]; then
  die "目標平台已經有資料（資料庫 $existing 筆、Orthanc 影像檔 $or_files 個、物件 $s3_objs 個）。匯入會整個覆蓋掉；確定要覆蓋請加 --force"
fi
if [ -f "$STATE_DIR/migrated-from" ] && [ "$FORCE" = 0 ]; then
  die "這台主機已經匯入過（$(cat "$STATE_DIR/migrated-from")）。要重新匯入（覆蓋）請加 --force"
fi

ctr_env() {  # ctr_env 服務 變數：讀容器設定的環境變數（不印出）
  local id; id=$(compose ps -a -q "$1" | head -1)
  [ -n "$id" ] || return 1
  docker inspect -f '{{range .Config.Env}}{{println .}}{{end}}' "$id" | sed -n "s/^$2=//p" | head -1
}
KC_ADMIN=$(ctr_env keycloak KC_BOOTSTRAP_ADMIN_USERNAME || true); KC_ADMIN=${KC_ADMIN:-kcadmin}
KC_ADMIN_PW=$(ctr_env keycloak KC_BOOTSTRAP_ADMIN_PASSWORD || true)
API_CLIENT_SECRET=$(ctr_env api KEYCLOAK_CLIENT_SECRET || true)
API_CLIENT_ID=$(ctr_env api KEYCLOAK_CLIENT_ID || true); API_CLIENT_ID=${API_CLIENT_ID:-ai-platform-api}
WIKI_EMAIL=$(ctr_env api WIKI_ADMIN_EMAIL || true)
[ -n "$API_CLIENT_SECRET" ] || die "讀不到這台主機 API 的 Keycloak client secret"

# ---------- 匯入前檢查（停止任何服務之前；之後就不能中途放棄）----------
say "匯入前檢查"
for db in platform keycloak; do [ -s "$B/postgres/$db.dump" ] || die "匯出檔缺少 $db 資料庫"; done
for f in minio/objects.tar orthanc/orthanc-db.tar mlflow/mlflow.tar; do [ -s "$B/$f" ] || die "匯出檔缺少 $f"; done
# 來源的 Keycloak 要有 master realm 的管理帳號（之後要把這台主機的密碼寫回該帳號）
compose exec -T postgres pg_restore --data-only -t realm -t user_entity -f - < "$B/postgres/keycloak.dump" \
  | "${TOOL[@]}" kc-has-admin "$KC_ADMIN" >/dev/null || die "來源的 Keycloak 沒有 master realm 的管理帳號 $KC_ADMIN：無法匯入（請告知平台管理者）"
echo "  來源 Keycloak 有管理帳號 $KC_ADMIN"
# Docker 資料目錄的空間：物件、影像、MLflow、API 檔案原樣大小；資料庫還原後約為 dump 的 10 倍；另留 3 GB
need_b=$(python3 - "$B/manifest.json" <<'PY'
import json, sys
m = json.load(open(sys.argv[1], encoding="utf-8"))
b = m["minio"]["bytes"] + m["orthanc"]["tar"]["bytes"] + m["mlflow"]["tar"]["bytes"] + m["api_objects"]["tar"]["bytes"]
b += 10 * sum(d.get("bytes", 0) for d in m["postgres"].values())
print(b + 3 * 1024 ** 3)
PY
)
DROOT=$(docker info -f '{{.DockerRootDir}}' 2>/dev/null || echo /var/lib/docker)
if free_b=$(df -B1 --output=avail "$DROOT" 2>/dev/null | tail -1 | tr -dc 0-9) && [ -n "$free_b" ]; then
  echo "  Docker 資料目錄 $DROOT：可用 $(( free_b / 1024 ** 3 )) GB，需要約 $(( need_b / 1024 ** 3 + 1 )) GB"
  [ "$free_b" -ge "$need_b" ] || die "Docker 資料目錄 $DROOT 空間不足：可用 $(( free_b / 1024 ** 3 )) GB，需要約 $(( need_b / 1024 ** 3 + 1 )) GB"
else
  warn "無法查 Docker 資料目錄 $DROOT 的可用空間，請自行確認至少有 $(( need_b / 1024 ** 3 + 1 )) GB"
fi
[ -n "$(vol mlflow)" ] || warn "找不到 MLflow 的資料卷（這台主機沒有啟用訓練服務？）：訓練紀錄不會還原"

if [ "$YES" = 0 ] && [ -t 0 ]; then
  echo
  echo "  將以 $(mget source.host) 的資料覆蓋這台主機的平台（帳號、專案、影像、訓練、知識庫等全部換成來源的）。"
  echo "  匯入期間平台會停止約 10～30 分鐘。"
  read -r -p "  確定要匯入嗎？[y/N] " ans || ans=""
  case "$ans" in y|Y|yes|YES) ;; *) die "已取消，沒有做任何變更" ;; esac
fi

# ---------- 3. 記下這台主機自己的服務密碼與硬體設定（還原後寫回）----------
say "記下這台主機的服務帳號設定"
# SQL 字串常值（單引號加倍）；值只經 stdin 給 psql，不出現在畫面與指令列
lit() { python3 -c 'import sys; v = sys.stdin.read().rstrip("\n"); print("'"'"'" + v.replace("'"'"'", "'"''"'") + "'"'"'")'; }
printf '%s' "$KC_ADMIN" | lit > "$WORK/kc_admin.lit"
psql_ -d keycloak -At > "$WORK/kc_admin_cred.json" <<SQL
select row_to_json(c) from credential c join user_entity u on u.id = c.user_id join realm r on r.id = u.realm_id
 where r.name = 'master' and u.username = $(cat "$WORK/kc_admin.lit") and c.type = 'password';
SQL
[ "$(grep -c . "$WORK/kc_admin_cred.json")" = 1 ] || die "這台主機的 Keycloak 管理帳號 $KC_ADMIN 沒有（或有多筆）密碼紀錄"
if [ -n "$WIKI_EMAIL" ] && has_db wiki; then
  printf '%s' "$WIKI_EMAIL" | lit > "$WORK/wiki_email.lit"
  psql_ -d wiki -At > "$WORK/wiki_pw" <<SQL || true
select password from users where email = $(cat "$WORK/wiki_email.lit");
SQL
fi
for t in gpu_capacity_settings node_settings; do
  psql_ -d platform -At -c "select coalesce(json_agg(t), '[]') from $t t" > "$WORK/$t.json" 2>/dev/null || echo '[]' > "$WORK/$t.json"
done
echo "  Keycloak 管理帳號 $KC_ADMIN、API client secret、Wiki 服務帳號、GPU 容量與節點設定：已記下"

# ---------- 4. 停止平台服務（資料庫與物件儲存留著）----------
say "停止平台服務"
STAGE="停止平台服務"
compose stop
compose start postgres minio >/dev/null
for _ in $(seq 1 60); do compose exec -T postgres pg_isready -U platform -q && break; sleep 2; done

# ---------- 5. 資料庫 ----------
say "還原資料庫"
STAGE="還原資料庫"
DBS=()
for f in "$B"/postgres/*.dump; do DBS+=("$(basename "$f" .dump)"); done
for db in "${DBS[@]}"; do
  t0=$(date +%s)
  psql_ -d postgres -c "drop database if exists \"$db\" with (force)" -c "create database \"$db\" owner platform" >/dev/null
  compose exec -T postgres pg_restore -U platform -d "$db" --exit-on-error < "$B/postgres/$db.dump" \
    || die "還原 $db 失敗（上面是 PostgreSQL 的訊息）"
  echo "  $db：完成（$(( $(date +%s) - t0 )) 秒）"
done

say "寫回這台主機的服務帳號設定"
# Keycloak：API 的 client secret 與 master 管理帳號密碼要和這台主機的 compose 設定一致（sync-keycloak、平台 API 都要用）
psql_ -d keycloak >/dev/null <<SQL || die "寫回 Keycloak 設定失敗"
begin;
update client set secret = $(printf '%s' "$API_CLIENT_SECRET" | lit)
 where client_id = $(printf '%s' "$API_CLIENT_ID" | lit) and realm_id = (select id from realm where name = 'ai-platform');
create temp table saved as select * from json_populate_record(null::credential, $(lit < "$WORK/kc_admin_cred.json")::json);
update saved set user_id = (select u.id from user_entity u join realm r on r.id = u.realm_id
                             where r.name = 'master' and u.username = $(cat "$WORK/kc_admin.lit"));
do \$\$ begin if (select user_id from saved) is null then raise exception 'source master realm has no admin user'; end if; end \$\$;
delete from credential where type = 'password' and user_id = (select user_id from saved);
delete from credential where id = (select id from saved);
insert into credential select * from saved;
commit;
SQL
echo "  Keycloak：API client secret、管理帳號 $KC_ADMIN 的密碼 → 這台主機的設定"
if [ -s "$WORK/wiki_pw" ] && [[ " ${DBS[*]} " == *" wiki "* ]]; then
  psql_ -d wiki >/dev/null <<SQL || warn "Wiki 服務帳號密碼寫回失敗"
update users set password = $(lit < "$WORK/wiki_pw") where email = $(cat "$WORK/wiki_email.lit");
SQL
  echo "  Wiki：服務帳號的密碼 → 這台主機的設定"
fi
SKIP_TABLES=""
if [ "$KEEP_SRC_GPU" = 0 ]; then
  for t in gpu_capacity_settings node_settings; do
    psql_ -d platform >/dev/null <<SQL || warn "$t 寫回失敗（請到管理後台確認 GPU 設定）"
begin;
delete from $t;
insert into $t select * from json_populate_recordset(null::$t, $(lit < "$WORK/$t.json")::json);
commit;
SQL
  done
  SKIP_TABLES="public.gpu_capacity_settings,public.node_settings"
  echo "  GPU 容量與區塊、節點設定：保留這台主機的"
fi

say "核對資料庫筆數（與來源逐表比對）"
DB_RESULT=()
for db in "${DBS[@]}"; do
  mget "postgres.$db.counts" > "$WORK/$db.expected.json"
  "${TOOL[@]}" count-sql "$WORK/$db.expected.json" > "$WORK/$db.count.sql"
  psql_ -d "$db" -At -F'|' < "$WORK/$db.count.sql" > "$WORK/$db.actual.tsv" || die "$db 筆數查詢失敗"
  skip=""; [ "$db" = platform ] && skip=$SKIP_TABLES
  r=$("${TOOL[@]}" compare-counts "$WORK/$db.expected.json" "$WORK/$db.actual.tsv" --skip "$skip") \
    || { echo "  $db：$r"; die "$db 筆數與來源不同"; }
  echo "  $db：$r"
  DB_RESULT+=("$db $(python3 -c 'import json,sys;d=json.loads(sys.argv[1]);print(d["tables"], d["rows"])' "$r")")
done

# ---------- 6. 物件儲存（MinIO）----------
STAGE="還原物件儲存"
say "還原物件儲存（約 $(( $(mget minio.bytes) / 1024 / 1024 / 1024 + 1 )) GB）"
S3_OUT=$(compose run --rm --no-deps -T --user 0 -v "$(dirname "$S3_RESTORE")":/migrate-tools:ro -v "$B/minio":/migrate-data:ro \
  --entrypoint /app/.venv/bin/python api "/migrate-tools/$(basename "$S3_RESTORE")" /migrate-data/objects.tar --wipe) \
  || die "物件儲存還原失敗：$(printf '%s' "${S3_OUT:-}" | tail -3)"
S3_JSON=$(printf '%s\n' "$S3_OUT" | tail -1)
echo "  $S3_JSON"

# ---------- 7. 檔案型的資料卷：Orthanc、MLflow、API 檔案區 ----------
restore_volume() {  # restore_volume 資料卷 tar 檔 是否先清空(1/0)；印出還原後的檔案數
  local v t=$2
  v=$(vol "$1")
  [ -n "$v" ] || { echo "-"; return 0; }   # 在子 shell 執行：警告由呼叫端加
  docker run --rm --user 0 --network none --entrypoint sh -e WIPE="$3" -e TARNAME="$(basename "$t")" \
    -v "$v":/dst -v "$(dirname "$t")":/src:ro "$API_IMG" -c \
    'set -e; if [ "$WIPE" = 1 ]; then find /dst -mindepth 1 -delete; fi; tar -xpf "/src/$TARNAME" --numeric-owner -C /dst; find /dst -type f | wc -l'
}
STAGE="還原 Orthanc、MLflow 資料卷"
say "還原 Orthanc（DICOM 影像）"
OR_FILES=$(restore_volume orthanc-db "$B/orthanc/orthanc-db.tar" 1)
echo "  檔案 $OR_FILES 個（來源 $(mget orthanc.tar.files) 個）"
[ "$OR_FILES" != - ] || die "找不到 Orthanc 的資料卷（orthanc-db）"
[ "$OR_FILES" = "$(mget orthanc.tar.files)" ] || die "Orthanc 還原後檔案數不同"
say "還原 MLflow（訓練紀錄）"
ML_FILES=$(restore_volume mlflow "$B/mlflow/mlflow.tar" 1)
echo "  檔案 $ML_FILES 個（來源 $(mget mlflow.tar.files) 個）"
if [ "$ML_FILES" = - ]; then warn "找不到資料卷 mlflow（這台主機沒有啟用訓練服務？）：訓練紀錄沒有還原"
else [ "$ML_FILES" = "$(mget mlflow.tar.files)" ] || die "MLflow 還原後檔案數不同"; fi
AO_N=$(mget api_objects.tar.files)
if [ "$AO_N" -gt 0 ]; then
  say "還原 API 檔案區（$AO_N 個檔案；不刪除這台主機已有的 LLM 模型）"
  [ "$(restore_volume objects "$B/api-objects/objects.tar" 0)" != - ] || warn "找不到資料卷 objects：API 檔案區沒有還原"
fi

# ---------- 8. 啟動 ----------
STAGE="啟動平台"
say "啟動平台（db-init 會補上新版的資料表欄位）"
compose up -d --no-build --wait || warn "有服務沒有在時限內就緒（見 ./ai-platform.sh status）"
for _ in $(seq 1 90); do
  compose exec -T keycloak bash -c 'exec 3<>/dev/tcp/127.0.0.1/8080' >/dev/null 2>&1 && break; sleep 5
done
KC_LOGIN=失敗
for _ in $(seq 1 30); do
  if [ -n "$KC_ADMIN_PW" ] && compose exec -T keycloak /opt/keycloak/bin/kcadm.sh config credentials --config /tmp/kcadm-migrate.config \
       --server http://localhost:8080 --realm master --user "$KC_ADMIN" --password "$KC_ADMIN_PW" >/dev/null 2>&1; then
    KC_LOGIN=成功; break
  fi
  sleep 5
done
compose exec -T keycloak rm -f /tmp/kcadm-migrate.config >/dev/null 2>&1 || true
[ "$KC_LOGIN" = 成功 ] || warn "Keycloak 管理帳號登入失敗"
if [ -z "${MIGRATE_SKIP_HOST_SYNC:-}" ]; then
  (cd "$LOCAL" && ./platform-host.sh sync-keycloak) || warn "Keycloak 登入網址設定失敗：之後執行一次 ./ai-platform.sh start"
fi

# ---------- 9. 核對 ----------
say "核對"
API_OK=失敗
for _ in $(seq 1 60); do
  compose exec -T api /app/.venv/bin/python -c "import urllib.request;urllib.request.urlopen('http://localhost:8000/healthz')" >/dev/null 2>&1 \
    && { API_OK=正常; break; }
  sleep 3
done
[ "$API_OK" = 正常 ] || warn "平台 API 沒有回應"
OR_STATS=$(compose exec -T api /app/.venv/bin/python -c "
import os, json, time, httpx
for _ in range(40):
    try:
        r = httpx.get(os.environ['ORTHANC_URL'] + '/statistics', auth=(os.environ['ORTHANC_USERNAME'], os.environ['ORTHANC_PASSWORD']), timeout=30)
        r.raise_for_status(); s = r.json(); break
    except Exception:
        time.sleep(3)
else:
    raise SystemExit(1)
print(json.dumps({k: s[k] for k in ('CountPatients', 'CountStudies', 'CountSeries', 'CountInstances', 'TotalDiskSize')}))" 2>/dev/null) || OR_STATS='{}'
OR_CMP=$(python3 -c '
import json, sys
exp, got = json.loads(sys.argv[1]), json.loads(sys.argv[2] or "{}")
bad = [f"{k} 應為 {exp[k]}、實際 {got.get(k)}" for k in ("CountPatients", "CountStudies", "CountSeries", "CountInstances") if str(exp[k]) != str(got.get(k))]
print("相符" if not bad else "不符：" + "；".join(bad))' "$(mget orthanc.statistics)" "$OR_STATS")
[ "$OR_CMP" = 相符 ] || warn "Orthanc 影像數 $OR_CMP"
WIKI_OK=略過
if [ -s "$WORK/wiki_pw" ]; then
  WIKI_OK=$(compose exec -T api /app/.venv/bin/python -c "
import os, time, httpx
q = 'mutation(\$u:String!,\$p:String!){authentication{login(username:\$u,password:\$p,strategy:\"local\"){responseResult{succeeded}}}}'
for _ in range(30):
    try:
        r = httpx.post(os.environ['WIKI_URL'] + '/graphql', json={'query': q, 'variables': {'u': os.environ['WIKI_ADMIN_EMAIL'], 'p': os.environ['WIKI_ADMIN_PASSWORD']}}, timeout=30)
        print('正常' if r.json()['data']['authentication']['login']['responseResult']['succeeded'] else '登入失敗'); break
    except Exception:
        time.sleep(3)
else:
    print('沒有回應')" 2>/dev/null || echo 無法確認)
  [ "$WIKI_OK" = 正常 ] || warn "Wiki 服務帳號：$WIKI_OK"
fi
# 啟動後（db-init、稽核紀錄會新增）只要求不少於來源
for db in "${DBS[@]}"; do
  psql_ -d "$db" -At -F'|' < "$WORK/$db.count.sql" > "$WORK/$db.after.tsv" 2>/dev/null || true
  skip=""; [ "$db" = platform ] && skip=$SKIP_TABLES
  "${TOOL[@]}" compare-counts "$WORK/$db.expected.json" "$WORK/$db.after.tsv" --skip "$skip" --at-least >/dev/null \
    || warn "$db 啟動後有資料表筆數少於來源（請截圖給平台管理者）"
done
key_counts=$(psql_ -d platform -At -F'|' -c "select (select count(*) from projects), (select count(*) from users),
  (select count(*) from memberships), (select count(*) from imaging_studies), (select count(*) from label_annotations),
  (select count(*) from training_runs), (select count(*) from trained_models), (select count(*) from llm_knowledge_bases),
  (select count(*) from llm_kb_documents), (select count(*) from audit_log)" 2>/dev/null || echo "")
kc_users=$(psql_ -d keycloak -At -c "select count(*) from user_entity u join realm r on r.id = u.realm_id where r.name = 'ai-platform'" 2>/dev/null || echo "?")

mkdir -p "$STATE_DIR"
echo "$(basename "$B") $(date '+%F %T')" > "$STATE_DIR/migrated-from"
STAGE=""   # 資料已全部還原、平台已啟動：之後只剩摘要

IFS='|' read -r n_proj n_user n_mem n_study n_ann n_run n_model n_kb n_doc n_audit <<< "$key_counts"
s3_n=$(python3 -c 'import json,sys;print(json.loads(sys.argv[1])["in_bucket"])' "$S3_JSON")
models_note="另外下載或複製"; [ "$(mget api_objects.llm_models_included)" = 1 ] && models_note="已含 llm-models"
cat <<EOF

================ 匯入完成（$(( ($(date +%s) - START) / 60 )) 分鐘）================
來源：$(mget source.host)，匯出時間 $(mget created_at)

  資料庫（還原後逐表筆數與來源相同）
$(for r in "${DB_RESULT[@]}"; do read -r a b c <<< "$r"; printf '    %-9s %s 個資料表、%s 筆\n' "$a" "$b" "$c"; done)
  平台：專案 ${n_proj:-?}、帳號 ${n_user:-?}（登入帳號 $kc_users）、成員 ${n_mem:-?}、影像研究 ${n_study:-?}、標註 ${n_ann:-?}
        訓練 ${n_run:-?}、模型 ${n_model:-?}、知識庫 ${n_kb:-?}（文件 ${n_doc:-?}）、稽核紀錄 ${n_audit:-?}
  物件儲存：$s3_n 個物件（來源 $(mget minio.objects) 個）
  Orthanc 影像：$OR_CMP（來源 研究 $(mget orthanc.statistics.CountStudies)、影像 $(mget orthanc.statistics.CountInstances)）
  MLflow：$( [ "$ML_FILES" = - ] && echo "沒有還原（找不到資料卷）" || echo "檔案 $ML_FILES 個（來源 $(mget mlflow.tar.files) 個）、訓練紀錄 $(mget mlflow.db.runs) 筆")
  平台 API：$API_OK　　Keycloak 管理帳號登入：$KC_LOGIN　　Wiki 服務帳號：$WIKI_OK
  LLM 模型權重：沒有搬（$models_note）

接著請在瀏覽器確認（見 遷移步驟.md 第 6 步）：
  1. 用 admin01 登入（密碼和舊主機相同）
  2. 專案清單看得到 DEMO-1221-影像閉環／結構式／LLM知識庫 等專案
  3. 打開一個影像研究，影像看得到
  4. LLM 模型就緒後，在知識庫問一個問題
EOF
if [ ${#WARNINGS[@]} -gt 0 ]; then
  echo; echo "需要注意（${#WARNINGS[@]} 項）："; for w in "${WARNINGS[@]}"; do echo "  - $w"; done
  exit 3
fi
