#!/usr/bin/env bash
# 平台對外 IP 設定：讓區網其他電腦用 https://<IP>:9443 使用平台。
#
#   ./platform-host.sh show            顯示目前設定與各服務網址
#   ./platform-host.sh list            列出這台機器可用的 IP
#   ./platform-host.sh auto            自動偵測 IP（對外連線用的網卡）並套用
#   ./platform-host.sh set <IP>        手動指定 IP 並套用
#   ./platform-host.sh check           比對目前偵測到的 IP 與已記錄的 IP（不同時結束碼 3）
#   ./platform-host.sh sync-keycloak   只把目前 IP 的網址寫進 Keycloak（第一次安裝時，Keycloak 啟動後執行）
#   ./platform-host.sh open            用瀏覽器開網址總覽頁（安裝包的「開啟平台.sh」、桌面圖示「AI 平台入口」使用）
#   ./platform-host.sh pages           依目前 IP 重新產生網址總覽頁與 AI平台入口.html（不重啟服務）
#   ./platform-host.sh refresh         用已記錄的 IP 重新產生設定（升級時使用；憑證有效就沿用，不重簽）
#   ./platform-host.sh trust           讓這台主機的 Firefox、Chrome 信任平台根憑證（不需要 sudo；開啟平台前自動執行）
#   ./platform-host.sh gui             圖形視窗：選擇或輸入 IP
#   選項：--no-restart                 只產生設定，不重啟服務（安裝流程在服務啟動前使用）
#
# 憑證：平台有自己固定的根憑證（本機 CA，10 年），放在安裝包目錄以外的 ~/.local/state/ai-platform/tls/，
#       升級、重裝都沿用；伺服器憑證由它簽發，只有 IP 變了、快到期或不是這個 CA 簽的才重簽。
#       每台電腦匯入一次根憑證（網址總覽頁可下載 ai-platform-ca.crt）就不會再跳憑證警告。
# 登入服務（Keycloak）也走 9443（/realms/ai-platform/、/resources/），區網只要信任一個網址；
# Keycloak 管理台只在主機本機 http://localhost:8080/admin。
# 套用時：寫 .env（compose 會自動讀）→ 產生伺服器憑證、Gateway 設定、網址總覽頁、
#        單檔入口頁 AI平台入口.html（寫死目前 IP，可複製給院內其他電腦；generated/）
#        → 重啟受影響的服務 → 把新網址加進 Keycloak 允許的登入轉址。資料庫與種子資料不受影響。
set -euo pipefail
cd "$(dirname "$0")"
HERE=$(pwd)
ENV_FILE="$HERE/.env"
GEN="$HERE/generated"
TLS_STATE="${AI_PLATFORM_STATE_DIR:-$HOME/.local/state/ai-platform}/tls"
CA_CRT="$TLS_STATE/ai-platform-ca.crt"
CA_KEY="$TLS_STATE/ai-platform-ca.key"
DEFAULT_COMPOSE_FILE="compose.yaml:compose.kind.yaml:compose.labeling.yaml:compose.training.yaml:compose.fhir.yaml:compose.llm.yaml:compose.compliance.yaml:compose.web.yaml:compose.lan.yaml"
KC_ADMIN_USER=kcadmin
KC_ADMIN_PASSWORD=kcadmin-dev   # 本機測試值，與 compose.yaml 相同

die() { echo "錯誤：$*" >&2; exit 1; }

# 目前使用者剛加入 docker 群組、尚未重新登入時，以 sg 執行 docker
docker_cmd() {
  if docker info >/dev/null 2>&1; then docker "$@"
  else sg docker -c "$(printf '%q ' docker "$@")"; fi
}

env_get() { [ -f "$ENV_FILE" ] && sed -n "s/^$1=//p" "$ENV_FILE" | tail -1 || true; }

env_set() {  # env_set KEY VALUE：有就改、沒有就加，其他內容保留
  python3 - "$ENV_FILE" "$1" "$2" <<'PY'
import sys, os
path, key, value = sys.argv[1:]
lines = open(path, encoding='utf-8').read().splitlines() if os.path.exists(path) else []
out, done = [], False
for line in lines:
    if line.startswith(key + '='):
        if not done:
            out.append(f'{key}={value}'); done = True
        continue
    out.append(line)
if not done:
    out.append(f'{key}={value}')
open(path, 'w', encoding='utf-8').write('\n'.join(out) + '\n')
PY
}

detect_ip() {  # 預設路由所用網卡的 IPv4
  ip -4 route get 1.1.1.1 2>/dev/null | sed -n 's/.* src \([0-9.]*\).*/\1/p' | head -1
}

list_ips() {  # 排除 loopback 與 Docker／kind 的虛擬網卡
  ip -4 -o addr show | awk '{print $2, $4}' \
    | grep -Ev '^(lo|docker[0-9]*|br-[0-9a-f]+|veth[0-9a-f]+|kind[0-9a-z-]*) ' \
    | while read -r dev cidr; do echo "${cidr%/*}  ($dev)"; done
}

valid_ip() {
  [[ "$1" =~ ^([0-9]{1,3})\.([0-9]{1,3})\.([0-9]{1,3})\.([0-9]{1,3})$ ]] || return 1
  for o in "${BASH_REMATCH[@]:1}"; do [ "$o" -le 255 ] || return 1; done
}

print_urls() {
  local ip="$1"
  cat <<EOF
平台 IP：$ip（設定時間 $(env_get PLATFORM_HOST_SET_AT)）

區網其他電腦（匯入一次平台根憑證就不會跳警告：https://$ip:9443/ai-platform-ca.crt；
沒匯入時第一次開會出現憑證警告，按「進階」→「繼續前往」）：
  網址總覽      https://$ip:9443/services.html
  網頁          https://$ip:9443
  OHIF 檢視器   https://$ip:9444
  登入服務      https://$ip:9443/realms/ai-platform/   （與網頁同一個網址，不必另外接受憑證）
只能在這台機器開：
  Keycloak 管理台 http://localhost:8080/admin   （管理帳號見 compose.yaml）
  Grafana       http://127.0.0.1:33000
  Prometheus    http://127.0.0.1:39090
  Mailpit       http://127.0.0.1:8025
EOF
}

ensure_ca() {  # 平台根憑證：沒有才建立；之後升級、重裝都沿用（不放在安裝包目錄、不會被網頁提供）
  [ -s "$CA_CRT" ] && [ -s "$CA_KEY" ] && return 0
  [ "$(id -u)" -ne 0 ] || die "第一次建立平台根憑證請用一般使用者執行（不要用 sudo）"
  mkdir -p "$TLS_STATE"; chmod 700 "$TLS_STATE"
  local tag; tag="$(hostname -s 2>/dev/null || echo host) $(date +%Y%m%d)-$(openssl rand -hex 4)"
  echo "  建立平台根憑證（本機 CA，10 年）：$CA_CRT"
  ( umask 077
    openssl req -x509 -newkey rsa:3072 -nodes -days 3650 -sha256 \
      -keyout "$CA_KEY" -out "$CA_CRT" \
      -subj "/O=AI Platform/OU=$tag/CN=AI Platform Local CA ($tag)" \
      -addext "basicConstraints=critical,CA:TRUE,pathlen:0" \
      -addext "keyUsage=critical,keyCertSign,cRLSign" \
      -addext "subjectKeyIdentifier=hash" 2>/dev/null ) || die "建立平台根憑證失敗"
  chmod 600 "$CA_KEY"; chmod 644 "$CA_CRT"
}

leaf_ok() {  # 伺服器憑證可沿用：是這個 CA 簽的、含這個 IP、30 天內不會到期、金鑰相符
  local ip="$1" crt="$GEN/tls/platform.crt" key="$GEN/tls/platform.key"
  [ -s "$crt" ] && [ -s "$key" ] || return 1
  openssl verify -CAfile "$CA_CRT" "$crt" >/dev/null 2>&1 || return 1
  openssl x509 -in "$crt" -noout -checkend 2592000 >/dev/null 2>&1 || return 1
  openssl x509 -in "$crt" -noout -ext subjectAltName 2>/dev/null | grep -q "IP Address:$ip\(,\|$\)" || return 1
  [ "$(openssl x509 -in "$crt" -noout -pubkey 2>/dev/null)" = "$(openssl pkey -in "$key" -pubout 2>/dev/null)" ]
}

gen_cert() {
  local ip="$1" tmp ext
  ensure_ca
  mkdir -p "$GEN/tls"
  install -m 644 "$CA_CRT" "$GEN/tls/ai-platform-ca.crt"   # 公開的根憑證（網頁提供下載）；私鑰不複製
  if leaf_ok "$ip"; then echo "  沿用既有的伺服器憑證（$ip，由平台根憑證簽發）"; return 0; fi
  echo "  簽發新的伺服器憑證（$ip，由平台根憑證簽發，825 天）"
  tmp=$(mktemp -d); ext="$tmp/ext.cnf"
  cat > "$ext" <<EOF
basicConstraints=critical,CA:FALSE
keyUsage=critical,digitalSignature,keyEncipherment
extendedKeyUsage=serverAuth
subjectAltName=IP:$ip,IP:127.0.0.1,DNS:localhost,DNS:platform.local
subjectKeyIdentifier=hash
authorityKeyIdentifier=keyid
EOF
  ( umask 077
    openssl req -new -newkey rsa:2048 -nodes -keyout "$tmp/leaf.key" -out "$tmp/leaf.csr" \
      -subj "/O=AI Platform/CN=$ip" 2>/dev/null &&
    openssl x509 -req -in "$tmp/leaf.csr" -CA "$CA_CRT" -CAkey "$CA_KEY" \
      -set_serial "0x$(openssl rand -hex 16)" -days 825 -sha256 -extfile "$ext" \
      -out "$tmp/leaf.crt" 2>/dev/null ) || { rm -r "$tmp"; die "簽發伺服器憑證失敗"; }
  mv "$tmp/leaf.key" "$GEN/tls/platform.key"; mv "$tmp/leaf.crt" "$GEN/tls/platform.crt"
  rm -r "$tmp"
  chmod 600 "$GEN/tls/platform.key"; chmod 644 "$GEN/tls/platform.crt"
}

gen_apisix() {  # apisix/apisix.yaml ＋ 自簽憑證，結尾維持 #END
  python3 - "$HERE/apisix/apisix.yaml" "$GEN/tls/platform.crt" "$GEN/tls/platform.key" "$GEN/apisix.yaml" "$1" <<'PY'
import sys
src, crt, key, dst, ip = sys.argv[1:]
base = open(src, encoding='utf-8').read().rstrip()
assert base.endswith('#END'), 'apisix.yaml 應以 #END 結尾'
base = base[:-len('#END')].rstrip()
ind = lambda t: '\n'.join('      ' + l for l in open(t).read().strip().splitlines())
block = f'''
# ---- 以下由 platform-host.sh 產生（區網 HTTPS，自簽憑證）----
ssls:
  - id: platform-lan
    snis: ["platform.local", "localhost", "{ip}"]
    cert: |
{ind(crt)}
    key: |
{ind(key)}
#END
'''
open(dst, 'w', encoding='utf-8').write('# 自動產生，請勿手動修改（來源 apisix/apisix.yaml，產生工具 platform-host.sh）\n' + base + '\n' + block)
PY
}

gen_services_page() {  # generated/services.html：網址總覽（Gateway 9443 提供）
  mkdir -p "$GEN"
  python3 - "$GEN/services.html" "$1" "$(env_get PLATFORM_HOST_SET_AT)" <<'PY'
import sys, html
dst, ip, at = sys.argv[1:]
lan = [
    ("網頁（平台主畫面）", f"https://{ip}:9443", "登入後使用所有功能"),
    ("OHIF 影像檢視器", f"https://{ip}:9444", "通常從網頁的標註頁開啟"),
    ("登入服務（Keycloak）", f"https://{ip}:9443/realms/ai-platform/", "與網頁同一個網址；網頁登入時自動使用"),
    ("API Gateway", f"https://{ip}:9443/api", "程式呼叫用，與網頁同源"),
]
local = [
    ("網頁（http）", "http://localhost:9082"),
    ("OHIF（http）", "http://localhost:9081"),
    ("Keycloak 管理台（帳號管理）", "http://localhost:8080/admin"),
    ("Grafana 監控", "http://127.0.0.1:33000"),
    ("Prometheus", "http://127.0.0.1:39090"),
    ("Alertmanager", "http://127.0.0.1:39093"),
    ("Mailpit 收信（FHIR 通知）", "http://127.0.0.1:8025"),
    ("Mailpit 收信（叢集告警）", "http://127.0.0.1:38025"),
]
e = html.escape
rows = ''.join(f'<tr><td>{e(n)}</td><td><a href="{e(u)}">{e(u)}</a></td><td>{e(d)}</td></tr>' for n, u, d in lan)
lrows = ''.join(f'<tr><td>{e(n)}</td><td><code>{e(u)}</code></td></tr>' for n, u in local)
open(dst, 'w', encoding='utf-8').write(f'''<!DOCTYPE html>
<html lang="zh-Hant"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>AI 平台服務網址</title>
<style>
 body{{font-family:system-ui,"Noto Sans TC",sans-serif;max-width:860px;margin:2rem auto;padding:0 1rem;color:#1f2933;line-height:1.6}}
 h1{{font-size:1.5rem;margin-bottom:.25rem}} .meta{{color:#52606d;margin-top:0}}
 table{{border-collapse:collapse;width:100%;margin:.5rem 0 1.5rem}} td,th{{border-bottom:1px solid #e4e7eb;padding:.5rem;text-align:left;vertical-align:top}}
 th{{background:#f5f7fa}} a{{color:#0b63ce}} code{{font-size:.9em}}
 .note{{background:#fffbea;border-left:4px solid #f0b429;padding:.75rem 1rem;margin:1rem 0}}
 @media (prefers-color-scheme:dark){{body{{background:#111827;color:#e5e7eb}} th{{background:#1f2937}} td,th{{border-color:#374151}} a{{color:#60a5fa}} .meta{{color:#9ca3af}} .note{{background:#2d2a1a}}}}
</style></head><body>
<h1>AI 模型開發管理平台：服務網址</h1>
<p class="meta">平台 IP：<strong>{e(ip)}</strong>　設定時間：{e(at)}</p>
<div class="note">
 <strong>不想看到「不安全／憑證無效」警告：每台電腦匯入一次 <a href="/ai-platform-ca.crt">平台根憑證（ai-platform-ca.crt）</a></strong>，
 之後升級、重新安裝、甚至平台 IP 變更都不用再處理。<br>
 Windows：點兩下憑證 →「安裝憑證」→「本機電腦」→ 存放區選「受信任的根憑證授權單位」，裝完重開瀏覽器（Chrome、Edge、Firefox 都適用）。<br>
 Mac：點兩下加入「系統」鑰匙圈 → 在鑰匙圈存取點兩下這張憑證 →「信任」設為「永遠信任」。<br>
 Linux 的 Firefox：設定 →「隱私權與安全性」→「檢視憑證…」→「憑證機構」→「匯入…」→ 勾選「信任由此憑證機構來辨識網站」。<br>
 沒有匯入也能用：第一次開啟時按「進階」→「繼續前往」一次即可（登入服務與網頁是同一個網址）。
</div>
<h2>區網電腦可用</h2>
<table><tr><th>服務</th><th>網址</th><th>說明</th></tr>{rows}</table>
<h2>只能在平台主機上開</h2>
<table><tr><th>服務</th><th>網址</th></tr>{lrows}</table>
<p class="meta">IP 變更：在平台主機執行 <code>platform/deploy/local/platform-host.sh auto</code>（自動偵測）或 <code>set &lt;IP&gt;</code>（手動）。</p>
</body></html>
''')
PY
}

gen_portal_page() {  # generated/AI平台入口.html：單檔、寫死目前 IP、不引用外部檔案；Windows／Mac 點兩下用瀏覽器開
  mkdir -p "$GEN"
  python3 - "$GEN/AI平台入口.html" "$1" "$(env_get PLATFORM_HOST_SET_AT)" <<'PORTAL'
import sys, html
dst, ip, at = sys.argv[1:]
e = html.escape
entries = [  # (名稱, 網址, 用途, 可點開)
    ("平台網頁（登入）", f"https://{ip}:9443", "從這裡登入，使用數據管理、影像標註、模型訓練、部署與推論等所有功能。", True),
    ("平台根憑證（只要匯入一次）", f"https://{ip}:9443/ai-platform-ca.crt", "匯入電腦後就不會再出現憑證警告，升級或 IP 變更也不用重新匯入。匯入方式見下方說明。", True),
    ("OHIF 影像檢視器", f"https://{ip}:9444", "瀏覽 DICOM 影像；通常從平台的影像標註頁直接開啟。", True),
    ("網址總覽", f"https://{ip}:9443/services.html", "平台主機上的完整網址清單，含只能在主機上開的監控頁。", True),
    ("API Gateway", f"https://{ip}:9443/api", "程式呼叫用（要帶平台 Token），與網頁同一個網址；呼叫方式見平台「模型部署」的「呼叫說明」分頁。", False),
]
host_only = [("Keycloak 管理台（帳號管理）", "http://localhost:8080/admin"), ("Grafana 監控", "http://127.0.0.1:33000"), ("Prometheus", "http://127.0.0.1:39090"),
             ("Alertmanager", "http://127.0.0.1:39093"), ("Mailpit 收信", "http://127.0.0.1:8025")]
def card(name, url, desc, link):
    action = (f'<a class="btn" href="{e(url)}" target="_blank" rel="noopener">開啟</a>' if link
              else '<span class="tag">程式用</span>')
    return f'<li class="entry"><div><h2>{e(name)}</h2><p>{e(desc)}</p><code>{e(url)}</code></div>{action}</li>'
cards = "\n".join(card(*x) for x in entries)
local = "".join(f"<li>{e(n)}：<code>{e(u)}</code></li>" for n, u in host_only)
open(dst, "w", encoding="utf-8").write(f"""<!DOCTYPE html>
<html lang="zh-Hant"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>AI 平台入口（{e(ip)}）</title>
<style>
 :root{{--fg:#1f2933;--muted:#52606d;--line:#e4e7eb;--bg:#fff;--card:#f8fafc;--accent:#0b63ce;--warn:#fffbea}}
 @media (prefers-color-scheme:dark){{:root{{--fg:#e5e7eb;--muted:#9ca3af;--line:#374151;--bg:#111827;--card:#1f2937;--accent:#60a5fa;--warn:#2d2a1a}}}}
 *{{box-sizing:border-box}}
 body{{font-family:system-ui,"Noto Sans TC","Microsoft JhengHei","PingFang TC",sans-serif;background:var(--bg);color:var(--fg);max-width:860px;margin:2rem auto;padding:0 1rem;line-height:1.6}}
 h1{{font-size:1.5rem;margin:0 0 .25rem}} .meta{{color:var(--muted);margin:0 0 1.25rem}}
 ul.entries{{list-style:none;padding:0;margin:0 0 1.5rem;display:grid;gap:.75rem}}
 .entry{{display:flex;gap:1rem;align-items:center;justify-content:space-between;background:var(--card);border:1px solid var(--line);border-radius:10px;padding:.9rem 1rem}}
 .entry h2{{font-size:1.05rem;margin:0}} .entry p{{margin:.15rem 0;color:var(--muted)}} .entry code{{font-size:.85rem;word-break:break-all}}
 .btn{{flex:none;background:var(--accent);color:#fff;text-decoration:none;padding:.45rem 1.1rem;border-radius:6px;font-weight:600}}
 .tag{{flex:none;color:var(--muted);border:1px solid var(--line);border-radius:6px;padding:.35rem .8rem}}
 .note{{background:var(--warn);border-left:4px solid #f0b429;padding:.75rem 1rem;margin:1rem 0;border-radius:4px}}
 .note ol{{margin:.25rem 0 .25rem 1.25rem;padding:0}} h3{{font-size:1rem;margin:1.5rem 0 .25rem}} a{{color:var(--accent)}}
 footer{{color:var(--muted);font-size:.9rem;margin-top:2rem;border-top:1px solid var(--line);padding-top:.75rem}}
</style></head><body>
<h1>AI 模型開發管理平台：入口</h1>
<p class="meta">平台位址 <strong>{e(ip)}</strong>　產生時間 {e(at)}<br>這個檔案可以複製到院內其他電腦（Windows、Mac），點兩下就會用瀏覽器開啟。</p>
<ul class="entries">
{cards}
</ul>
<div class="note">
 <strong>避免「不安全」或「憑證無效」警告：每台電腦匯入一次平台根憑證</strong>（上方「平台根憑證」的開啟鈕會下載 ai-platform-ca.crt）：
 <ol>
  <li>Windows：點兩下憑證 →「安裝憑證」→「本機電腦」→ 存放區選「受信任的根憑證授權單位」，裝完重開瀏覽器（Chrome、Edge、Firefox 都適用）。</li>
  <li>Mac：點兩下加入「系統」鑰匙圈 → 在鑰匙圈存取點兩下這張憑證 →「信任」設為「永遠信任」。</li>
  <li>Linux 的 Firefox：設定 →「隱私權與安全性」→「檢視憑證…」→「憑證機構」→「匯入…」→ 勾選「信任由此憑證機構來辨識網站」。</li>
 </ol>
 院內電腦多時，可請資訊室用群組原則（GPO）一次派送這張根憑證。<br>
 還沒匯入時，第一次開啟按「進階」→「繼續前往」（Firefox：「接受風險並繼續」）一次即可；登入服務與網頁是同一個網址，不必另外接受。
</div>
<h3>帳號</h3>
<p>示範帳號：admin01（系統管理員）、pi01（計畫主持人）、md01（醫師）、ra01（研究助理）。密碼請向平台管理者索取。</p>
<h3>只能在平台主機上開</h3>
<ul>{local}</ul>
<footer>開不了？請確認這台電腦與平台主機在同一個網路、平台已啟動（平台主機桌面的「AI 平台入口」），以及平台 IP 沒有變更。
平台 IP 變更後請重新複製這個檔案（平台主機的安裝包目錄與桌面都有最新版）。</footer>
</body></html>
""")
PORTAL
}

trust_local() {  # 這台主機的瀏覽器信任平台根憑證：Firefox 各設定檔與 Chrome／Chromium 的 NSS 資料庫（不需要 sudo）
  [ -s "$CA_CRT" ] || { echo "還沒有平台根憑證（先安裝平台）"; return 0; }
  if ! command -v certutil >/dev/null; then
    echo "  略過：沒有 certutil（sudo apt install libnss3-tools 後再執行 ./platform-host.sh trust）"; return 0
  fi
  local nick fp db n=0 added_ff=0 ff roots
  fp=$(openssl x509 -in "$CA_CRT" -noout -fingerprint -sha256 | cut -d= -f2 | tr -d : | cut -c1-12)
  nick="AI Platform Local CA $fp"
  # Firefox 設定檔位置：舊版 ~/.mozilla、新版（XDG）~/.config/mozilla，snap 版在 ~/snap/firefox/common 底下
  roots=("$HOME/.mozilla/firefox" "$HOME/.config/mozilla/firefox"
         "$HOME/snap/firefox/common/.mozilla/firefox" "$HOME/snap/firefox/common/.config/mozilla/firefox")
  ff_dbs() { find "${roots[@]}" -mindepth 2 -maxdepth 2 -name cert9.db 2>/dev/null || true; }   # 不存在的位置不算錯
  # Firefox 第一次使用前還沒有設定檔：先用無視窗模式建立預設設定檔（Firefox 沒在執行時）
  ff=$(command -v firefox || true)
  if [ -n "$ff" ] && [ -z "$(ff_dbs)" ] && ! pgrep -u "$(id -u)" -x 'firefox|firefox-bin' >/dev/null 2>&1; then
    timeout 90 "$ff" --headless --screenshot /dev/null about:blank >/dev/null 2>&1 || true
  fi
  mkdir -p "$HOME/.pki/nssdb"
  [ -f "$HOME/.pki/nssdb/cert9.db" ] || certutil -N --empty-password -d "sql:$HOME/.pki/nssdb" 2>/dev/null || true
  while IFS= read -r db; do
    db=$(dirname "$db")
    certutil -L -d "sql:$db" -n "$nick" >/dev/null 2>&1 && { n=$((n+1)); continue; }
    if certutil -A -d "sql:$db" -n "$nick" -t "C,," -i "$CA_CRT" 2>/dev/null; then
      n=$((n+1)); case "$db" in */mozilla/firefox/*) added_ff=1 ;; esac
    fi
  done < <(ff_dbs; for db in "$HOME/.pki/nssdb" "$HOME/snap/chromium/current/.pki/nssdb"; do [ -f "$db/cert9.db" ] && echo "$db/cert9.db"; done)
  echo "  這台主機的瀏覽器已信任平台根憑證（$n 個憑證資料庫）"
  if [ "$added_ff" = 1 ] && pgrep -u "$(id -u)" -x 'firefox|firefox-bin' >/dev/null 2>&1; then
    echo "  ⚠ Firefox 正在執行：請把 Firefox 全部關閉再重新開啟，才會套用平台根憑證（否則仍會看到憑證警告）。"
  fi
}

compose() {  # 在這個目錄執行 docker compose；COMPOSE_FILE 等由 .env 提供
  (cd "$HERE" && docker_cmd compose -p ai-platform "$@")
}

keycloak_running() {
  [ "$(docker_cmd ps -q --filter name=^ai-platform-keycloak-1$ 2>/dev/null)" != "" ]
}

wait_keycloak() {
  for _ in $(seq 1 60); do
    curl -fsS -o /dev/null http://localhost:8080/realms/ai-platform/.well-known/openid-configuration && return 0
    sleep 5
  done
  die "Keycloak 5 分鐘內沒有就緒"
}

update_keycloak_clients() {  # 依 realm 檔的預設網址，加上目前 IP 的 HTTPS 網址（舊 IP 的網址會移除）
  local ip="$1"
  local kc=(exec -i ai-platform-keycloak-1 /opt/keycloak/bin/kcadm.sh)
  docker_cmd "${kc[@]}" config credentials --server http://localhost:8080 --realm master \
    --user "$KC_ADMIN_USER" --password "$KC_ADMIN_PASSWORD" >/dev/null
  # 管理台（master realm）只在主機本機用：它的登入頁固定走 http://localhost:8080，不經區網 9443（9443 只轉平台的 realm）
  docker_cmd "${kc[@]}" update realms/master -s 'attributes.frontendUrl=http://localhost:8080' >/dev/null
  # 改了 master 的網址，剛才登入的 token 簽發者跟著變：重新登入一次再改 client
  docker_cmd "${kc[@]}" config credentials --server http://localhost:8080 --realm master \
    --user "$KC_ADMIN_USER" --password "$KC_ADMIN_PASSWORD" >/dev/null
  # 登入頁只提供繁體中文（realm 檔只在第一次建立時匯入；升級的舊 realm 在這裡補上，不再出現英文版與語言切換）
  docker_cmd "${kc[@]}" update realms/ai-platform -s internationalizationEnabled=true \
    -s 'supportedLocales=["zh-Hant"]' -s defaultLocale=zh-Hant >/dev/null
  for pair in "ai-platform-web:9443" "ai-platform-ohif:9444"; do
    local client="${pair%%:*}" port="${pair##*:}"
    local id
    id=$(docker_cmd "${kc[@]}" get clients -r ai-platform -q clientId="$client" --fields id --format csv --noquotes | head -1)
    [ -n "$id" ] || die "Keycloak 找不到 client $client"
    python3 - "$HERE/keycloak/realm-ai-platform.json" "$client" "https://$ip:$port" <<'PY' \
      | docker_cmd "${kc[@]}" update "clients/$id" -r ai-platform -f - >/dev/null
import json, sys
realm, client, origin = sys.argv[1:]
c = next(c for c in json.load(open(realm, encoding='utf-8'))['clients'] if c['clientId'] == client)
redirects = c['redirectUris'] + [origin + '/*']
attrs = dict(c.get('attributes', {}))
attrs['post.logout.redirect.uris'] = '##'.join(redirects)
print(json.dumps({'redirectUris': redirects, 'webOrigins': c['webOrigins'] + [origin], 'attributes': attrs}))
PY
    echo "  Keycloak $client：允許 https://$ip:$port"
  done
}

apply_ip() {
  local ip="$1" restart="$2"
  valid_ip "$ip" || die "「$ip」不是有效的 IPv4 位址"
  if ! list_ips | grep -q "^$ip "; then
    echo "注意：$ip 不是這台機器目前任何一張網卡的 IP（可用的 IP：./platform-host.sh list）。仍然套用。"
  fi
  echo "== 設定平台 IP：$ip"
  touch "$ENV_FILE"
  [ "$(env_get PLATFORM_HOST)" = "$ip" ] && [ -n "$(env_get PLATFORM_HOST_SET_AT)" ] || env_set PLATFORM_HOST_SET_AT "$(date '+%Y-%m-%d %H:%M')"
  env_set PLATFORM_HOST "$ip"
  env_set KC_PUBLIC_URL "https://$ip:9443"   # 登入服務走 Gateway 9443（舊版是 8443）
  env_set WEB_PUBLIC_URL "https://$ip:9443"
  env_set OHIF_PUBLIC_URL "https://$ip:9444"
  [ -n "$(env_get COMPOSE_FILE)" ] || env_set COMPOSE_FILE "$DEFAULT_COMPOSE_FILE"
  case ":$(env_get COMPOSE_FILE):" in *:compose.lan.yaml:*) ;; *) env_set COMPOSE_FILE "$(env_get COMPOSE_FILE):compose.lan.yaml" ;; esac
  [ -n "$(env_get JOB_IO_BASE_URL)" ] || env_set JOB_IO_BASE_URL "http://ai-platform-api-1:8000"

  echo "== 伺服器憑證、Gateway 設定、網址總覽頁（generated/）"
  gen_cert "$ip"; gen_apisix "$ip"; gen_services_page "$ip"; gen_portal_page "$ip"

  if [ "$restart" = 1 ] && keycloak_running; then
    echo "== 重啟受影響的服務（資料保留）"
    compose up -d --no-build --wait
    wait_keycloak
    echo "== 更新 Keycloak 允許的登入轉址"
    update_keycloak_clients "$ip"
  elif [ "$restart" = 1 ]; then
    echo "（服務沒有在執行：下次啟動時生效；啟動後再執行一次 ./platform-host.sh set $ip 以更新 Keycloak）"
  fi
  echo
  print_urls "$ip"
  # 客戶安裝包（deploy/local 的上兩層有 ai-platform.sh）：更新桌面「AI 平台入口」與安裝包根目錄的 AI平台入口.html
  if [ -x "$HERE/../../ai-platform.sh" ]; then "$HERE/../../ai-platform.sh" shortcuts >/dev/null 2>&1 || true; fi
}

restart=1
args=()
for a in "$@"; do
  case "$a" in --no-restart) restart=0 ;; *) args+=("$a") ;; esac
done
set -- "${args[@]}"

case "${1:-show}" in
  show)
    ip=$(env_get PLATFORM_HOST)
    if [ -z "$ip" ]; then echo "還沒有設定平台 IP（目前只能用 localhost）。執行 ./platform-host.sh auto 設定。"; exit 0; fi
    print_urls "$ip"
    now=$(detect_ip)
    [ -z "$now" ] || [ "$now" = "$ip" ] || echo -e "\n⚠ 偵測到這台機器目前的 IP 是 $now，與設定的 $ip 不同。要改用新 IP：./platform-host.sh auto"
    ;;
  list) list_ips ;;
  auto)
    ip=$(detect_ip); [ -n "$ip" ] || die "偵測不到 IP（沒有預設路由？）。請用 ./platform-host.sh set <IP> 手動設定"
    apply_ip "$ip" "$restart" ;;
  set)
    [ -n "${2:-}" ] || die "用法：./platform-host.sh set <IP>"
    apply_ip "$2" "$restart" ;;
  check)
    ip=$(env_get PLATFORM_HOST); now=$(detect_ip)
    echo "已記錄：${ip:-（未設定）}　目前偵測：${now:-（偵測不到）}"
    [ -n "$ip" ] && [ "$ip" = "$now" ] || exit 3 ;;
  open)
    ip=$(env_get PLATFORM_HOST)
    url="https://${ip:-localhost}:9443/services.html"; [ -n "$ip" ] || url="http://localhost:9082"
    xdg-open "$url" >/dev/null 2>&1 || echo "$url" ;;
  refresh)  # 升級時：用已記錄的 IP 重新產生（憑證有效就沿用；舊版的 8443 設定改成 9443）
    ip=$(env_get PLATFORM_HOST); [ -n "$ip" ] || die "還沒有設定平台 IP"
    apply_ip "$ip" "$restart" ;;
  trust) trust_local ;;
  pages)
    ip=$(env_get PLATFORM_HOST); [ -n "$ip" ] || die "還沒有設定平台 IP"
    gen_services_page "$ip"; gen_portal_page "$ip"
    echo "已產生 $GEN/services.html、$GEN/AI平台入口.html" ;;
  sync-keycloak)
    ip=$(env_get PLATFORM_HOST); [ -n "$ip" ] || die "還沒有設定平台 IP"
    wait_keycloak; update_keycloak_clients "$ip" ;;
  gui)
    command -v zenity >/dev/null || die "需要 zenity（sudo apt install zenity）"
    cur=$(env_get PLATFORM_HOST); now=$(detect_ip)
    choices=()
    while read -r ipx dev; do
      [ -n "$ipx" ] || continue
      tag="$dev"; [ "$ipx" = "$now" ] && tag="$tag，偵測到的對外 IP"; [ "$ipx" = "$cur" ] && tag="$tag，目前使用中"
      choices+=(FALSE "$ipx" "$tag")
    done < <(list_ips)
    choices+=(FALSE "手動輸入…" "")
    pick=$(zenity --list --radiolist --title "變更平台 IP" --width 560 --height 360 \
      --text "目前平台 IP：${cur:-（未設定）}\n選擇這台機器要給區網其他電腦連線的 IP：" \
      --column "選" --column "IP" --column "說明" "${choices[@]}") || exit 0
    if [ "$pick" = "手動輸入…" ]; then
      pick=$(zenity --entry --title "變更平台 IP" --text "輸入 IP（例如 192.168.1.70）：" --entry-text "${cur:-$now}") || exit 0
    fi
    valid_ip "$pick" || { zenity --error --text "「$pick」不是有效的 IPv4 位址"; exit 1; }
    zenity --question --title "變更平台 IP" --text "要把平台 IP 改成 $pick 嗎？\n會重啟網頁、Keycloak、Gateway 等服務（約 1～3 分鐘，資料保留）。" || exit 0
    log=$(mktemp)
    if apply_ip "$pick" "$restart" 2>&1 | tee "$log" | zenity --progress --pulsate --auto-close --no-cancel --title "變更平台 IP" --text "套用中…"; then :; fi
    if grep -q "^錯誤：" "$log"; then zenity --error --width 500 --text "$(grep "^錯誤：" "$log")"; exit 1; fi
    zenity --info --width 520 --title "完成" --text "平台 IP 已改成 $pick。\n區網電腦請開：https://$pick:9443/services.html"
    xdg-open "https://$pick:9443/services.html" >/dev/null 2>&1 || true ;;
  *) sed -n '2,17p' "$0" | sed 's/^# \{0,1\}//'; exit 1 ;;
esac
